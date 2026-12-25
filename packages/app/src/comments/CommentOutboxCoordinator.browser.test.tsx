import type { BrainKey } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { bindSystemChannel } from '@/lib/system-channel-liveness';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CommentOutboxCoordinator } from './CommentOutboxCoordinator';
import { CommentOutboxProvider, CommentOutboxStatus } from './CommentOutboxStatus';
import {
  type CommentDraftScope,
  listCommentOutbox,
  openCommentDraftSession,
} from './comment-draft-repository';
import { commentServer, DOC, queueComment, refuse } from './comment-outbox.test-helper';
import { setCommentsAvailable } from './provider';
import { useCommentThreads } from './v1-store';

const fixture = vi.hoisted(() => ({ account: 'me' }));
vi.mock('@/editor/DocumentContext', () => ({
  useOptionalDocumentContext: () => ({ principal: { id: fixture.account, displayName: 'Me' } }),
}));

const create = { kind: 'create' } as const;
const reply = { kind: 'reply' } as const;

let brain: string;
let server: ReturnType<typeof commentServer>;

function showNewBrain(): void {
  brain = crypto.randomUUID();
  server = commentServer(`/v1/brains/${brain}/comments`);
  setBrowserBrainId(brain);
}

function scopeOf(principalId = 'me'): CommentDraftScope {
  const place = `local/${brain}`;
  return { backendId: place, brainKey: place as BrainKey, principalId };
}

async function outbox(scope = scopeOf()) {
  return await listCommentOutbox(await openCommentDraftSession(scope));
}

async function emptied(scope = scopeOf()): Promise<void> {
  await waitFor(async () => expect(await outbox(scope)).toEqual([]));
}

function Comments() {
  const { threads } = useCommentThreads(DOC);
  return (
    <CommentOutboxProvider>
      <CommentOutboxStatus docId={DOC} threads={threads} threadIds={threads.map(({ id }) => id)} />
      <ul aria-label="Listed">
        {threads.flatMap(({ messages }) =>
          messages.map(({ id, body }) => <li key={id}>{body}</li>),
        )}
      </ul>
    </CommentOutboxProvider>
  );
}

function openApp({ anotherWindow = false } = {}) {
  const app = () => (
    <>
      <CommentOutboxCoordinator />
      {anotherWindow && <CommentOutboxCoordinator />}
      <Comments key={brain} />
    </>
  );
  const view = renderWithI18n(app());
  return { unmount: view.unmount, showAgain: () => view.rerender(app()) };
}

function gapsIn(text: string): () => number {
  let shown = false;
  let gaps = 0;
  const look = () => {
    const now = document.body.textContent?.includes(text) === true;
    if (shown && !now) gaps += 1;
    shown = now;
  };
  const observer = new MutationObserver(look);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    look();
    return shown ? gaps : Number.POSITIVE_INFINITY;
  };
}

beforeEach(() => {
  fixture.account = 'me';
  setCommentsAvailable(true);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  showNewBrain();
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('only the comments of the account and the brain on screen are sent, and none once the app is gone', async () => {
  await queueComment(scopeOf(), reply, 'mine');
  const app = openApp();
  await emptied();

  fixture.account = 'you';
  app.showAgain();
  await queueComment(scopeOf(), reply, 'mine, written before the switch');
  await queueComment(scopeOf('you'), reply, 'yours');
  await emptied(scopeOf('you'));
  expect(server.bodies()).toEqual(['The root', 'mine', 'yours']);

  const [left, leftScope] = [server, scopeOf('you')];
  act(showNewBrain);
  app.showAgain();
  await queueComment(leftScope, reply, 'yours, for the brain left');
  await queueComment(scopeOf('you'), reply, 'for the next brain');
  await emptied(scopeOf('you'));
  expect(server.bodies()).toEqual(['The root', 'for the next brain']);
  expect(left.bodies()).toEqual(['The root', 'mine', 'yours']);

  const opened = vi.spyOn(indexedDB, 'open');
  const looksAtOutbox = () => {
    opened.mockClear();
    window.dispatchEvent(new Event('focus'));
    return opened.mock.calls.length > 0;
  };
  await waitFor(() => expect(looksAtOutbox()).toBe(true));
  app.unmount();
  expect(looksAtOutbox()).toBe(false);
});

test('a comment posted while the connection drops never leaves the screen, and is there once when it is back', async () => {
  const connection = { up: true };
  const channel = bindSystemChannel(() => connection.up);
  onTestFinished(channel.release);
  channel.live();
  openApp();
  await screen.findByText('The root');
  const gaps = gapsIn('written on the train');
  const answerList = server.hold('list');
  const operationId = await queueComment(scopeOf(), create, 'written on the train');
  await waitFor(() => expect(server.requests.slice(-2)).toEqual(['create', 'list']));
  await screen.findByText('written on the train');

  act(() => {
    connection.up = false;
    channel.lost();
  });
  const dropped = () => Promise.reject(new TypeError('Failed to fetch'));
  server.always('list', dropped);
  answerList(dropped);
  await waitFor(async () => expect((await outbox())[0]?.claim).toBeUndefined());
  expect(await outbox()).toMatchObject([{ status: 'confirmed', attempts: 1 }]);
  server.recover();
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_000 });
  onTestFinished(() => void vi.useRealTimers());
  act(() => {
    connection.up = true;
    channel.live();
  });

  await emptied();
  await waitFor(() => expect(screen.getAllByText('written on the train')).toHaveLength(1));
  expect(gaps()).toBe(0);
  expect(server.keys).toEqual([operationId]);
});

test('a comment that could not be posted is still there after a reload, and Try again posts it once', async () => {
  server.always('create', refuse(507, 'INSUFFICIENT_STORAGE'));
  const operationId = await queueComment(scopeOf(), create, 'must survive');
  const app = openApp();
  await screen.findByText(/This brain is full/);
  app.unmount();
  openApp();
  await screen.findByText('must survive');
  expect(server.writes()).toEqual(['create']);

  server.recover();
  await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

  await emptied();
  expect(server.keys).toEqual([operationId, operationId]);
  await waitFor(() => expect(screen.getAllByText('must survive')).toHaveLength(1));
});

test('two open windows send each comment once between them', async () => {
  const ids = [
    await queueComment(scopeOf(), reply, 'first'),
    await queueComment(scopeOf(), reply, 'second'),
  ];
  const answers = [server.hold('reply'), server.hold('reply')];
  openApp({ anotherWindow: true });
  await waitFor(() => expect(server.writes()).toHaveLength(2));
  expect((await outbox()).map(({ attempts }) => attempts)).toEqual([1, 1]);

  for (const answer of answers) answer();
  await emptied();

  expect([...server.keys].sort()).toEqual(ids);
  expect(server.bodies()).toHaveLength(3);
});
