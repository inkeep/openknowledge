import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import {
  cloudBrainAnswer,
  cloudWorkspaceListAnswer,
} from '@/lib/data/clients/cloud-answers.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import type { CommentsResult } from './v1-client';

const { listCommentThreads } = vi.hoisted(() => ({
  listCommentThreads: vi.fn<typeof import('./v1-client').listCommentThreads>(),
}));
vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads,
}));

import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { emitOpenThread, requestThreadCardFocus } from './thread-bus';
import { V1CommentsPanel } from './V1CommentsPanel';
import { currentCommentsScope, refreshCommentThreads } from './v1-store';

withAppStylesheet();

function thread(threadId: string, status: 'open' | 'resolved' = 'open'): CommentThread {
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: 'doc-1',
    path: 'notes/Roadmap.md',
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: { id: 'principal-me', name: '', image: null, email: '' },
    actor: null,
    status,
    createdAt: new Date(1000).toISOString(),
    updatedAt: null,
    passage: null,
    messages: [
      {
        brainId: FIXTURE_BRAIN_ID,
        documentId: 'doc-1',
        id: `message-${threadId}`,
        threadId,
        createdBy: { id: 'principal-me', name: '', image: null, email: '' },
        actor: null,
        resolvedDocuments: [],
        resolvedMentions: [],
        body: `${threadId} body`,
        createdAt: new Date(1000).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function panel() {
  return <V1CommentsPanel docId="doc-1" editor={null} principalId="principal-me" />;
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture was refused');
  return value;
}

beforeEach(() => {
  listCommentThreads.mockReset();
  installClients(
    createWebClients({
      cloudServer: issued(parseCloudServer(location.origin)),
      onSignedIn: () => {},
    }),
  );
});

afterEach(() => {
  act(() => emitOpenThread(null));
  cleanup();
  switchBrainScope(getBrainScope());
});

test('a resolved thread opened from a link is shown and focused once the panel lists it', async () => {
  const read = Promise.withResolvers<CommentsResult<readonly CommentThread[]>>();
  listCommentThreads.mockReturnValue(read.promise);
  render(panel());
  expect(listCommentThreads).toHaveBeenCalled();
  act(() => {
    requestThreadCardFocus('done');
    emitOpenThread('done');
  });

  await act(async () =>
    read.resolve({ ok: true, value: [thread('first'), thread('done', 'resolved')] }),
  );

  await waitFor(() =>
    expect(document.activeElement).toBe(screen.getByTestId('comment-thread-done')),
  );
});

test('a thread opened from the document is ringed for a moment, whatever the list does meanwhile, and leaves keyboard focus where it was', async () => {
  listCommentThreads.mockResolvedValue({ ok: true, value: [thread('first'), thread('second')] });
  render(panel());
  await screen.findByTestId('comment-thread-second');
  const outside = document.createElement('div');
  outside.tabIndex = -1;
  document.body.append(outside);
  outside.focus();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
    outside.remove();
  });
  const ring = () => getComputedStyle(screen.getByTestId('comment-thread-second')).boxShadow;

  act(() => emitOpenThread('second'));

  await vi.waitFor(() => expect(ring()).not.toBe('none'));
  expect(document.activeElement).toBe(outside);

  listCommentThreads.mockResolvedValue({
    ok: true,
    value: [thread('first'), thread('second'), thread('third')],
  });
  await act(() => refreshCommentThreads(currentCommentsScope('doc-1')));
  expect(screen.getByTestId('comment-thread-third')).toBeTruthy();
  expect(ring()).not.toBe('none');

  await act(() => vi.advanceTimersByTimeAsync(2_000));

  await vi.waitFor(() => expect(ring()).toBe('none'));
  expect(document.activeElement).toBe(outside);
});

test('a link to a thread taller than the panel shows where the thread starts', async () => {
  const tall = thread('tall');
  listCommentThreads.mockResolvedValue({
    ok: true,
    value: [
      thread('first'),
      {
        ...tall,
        createdAt: new Date(500).toISOString(),
        messages: Array.from({ length: 12 }, (_, index) => ({
          ...tall.messages[0],
          id: `tall-${index}`,
          body: `Point ${index + 1} of the discussion`,
        })),
      },
    ],
  });
  const { container } = render(panel());
  Object.assign(container.style, { height: '300px', overflow: 'hidden' });
  const card = await screen.findByTestId('comment-thread-tall');
  const list = card.closest('[data-slot="panel-body"]');
  if (list === null) throw new Error('the thread is not in the scrolling list');
  expect(card.offsetHeight).toBeGreaterThan(list.clientHeight);

  act(() => {
    requestThreadCardFocus('tall');
    emitOpenThread('tall');
  });

  await waitFor(() => expect(document.activeElement).toBe(card));
  await expect
    .element(page.elementLocator(card).getByText('Point 1 of the discussion'))
    .toBeInViewport({ ratio: 1 });
  await vi.waitFor(() =>
    expect(
      Math.abs(card.getBoundingClientRect().top - list.getBoundingClientRect().top),
    ).toBeLessThan(2),
  );
});

test('a shared thread in a local brain has no Copy link', async () => {
  listCommentThreads.mockResolvedValue({ ok: true, value: [thread('first')] });
  render(panel());

  const card = await screen.findByTestId('comment-thread-first');

  expect(within(card).getByRole('button', { name: 'Resolve' })).toBeTruthy();
  expect(within(card).queryByRole('button', { name: 'Copy link' })).toBeNull();
});

test('Copy link in the desktop app copies the web address of a reply, also after the first try failed, and of a thread from its first comment, and a comment only you can see offers none and says why', async () => {
  const server = issued(parseCloudServer('https://cloud.example.com'));
  const brainId = issued(parseCloudBrainId(FIXTURE_BRAIN_ID));
  installDesktopBridgeStandIn({ windowKind: 'main' });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: server,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => {} },
    }),
  );
  endpoint.answerCloud('brains.get', () =>
    Response.json(cloudBrainAnswer({ brainId, workspaceId: 'workspace', alias: 'docs' })),
  );
  endpoint.answerCloud('workspaces.list', () => Response.json({}, { status: 404 }));
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'principal-me' },
      workspaceId: 'workspace',
      brainId,
    },
    name: 'Docs',
  });
  const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  onTestFinished(() => {
    copied.mockRestore();
    queryClient.clear();
  });
  const asked = thread('asked');
  listCommentThreads.mockResolvedValue({
    ok: true,
    value: [
      {
        ...asked,
        messages: [
          ...asked.messages,
          { ...asked.messages[0], id: 'reply-1', body: 'Monday works' },
        ],
      },
      { ...thread('note-to-self'), visibility: 'private' },
    ],
  });
  render(panel());
  const copyLink = page
    .getByRole('listitem')
    .filter({ hasText: 'Monday works' })
    .getByRole('button', { name: 'Copy link' });

  await copyLink.click();
  await expect.element(page.getByRole('tooltip', { name: "Couldn't copy" })).toBeVisible();
  expect(copied).not.toHaveBeenCalled();

  endpoint.answerCloud('workspaces.list', () =>
    Response.json(cloudWorkspaceListAnswer([{ workspaceId: 'workspace', alias: 'acme' }])),
  );
  await copyLink.click();

  await vi.waitFor(() =>
    expect(copied).toHaveBeenCalledExactlyOnceWith(
      'https://cloud.example.com/acme/docs/?thread=asked&message=reply-1',
    ),
  );

  const linkOf = (threadId: string) =>
    page
      .getByTestId(`comment-thread-${threadId}`)
      .getByRole('button', { name: 'Copy link' })
      .first();
  await linkOf('asked').click();
  await vi.waitFor(() =>
    expect(copied).toHaveBeenLastCalledWith('https://cloud.example.com/acme/docs/?thread=asked'),
  );

  const unavailable = linkOf('note-to-self');
  await expect.element(unavailable).toBeDisabled();
  await expect
    .element(unavailable)
    .toHaveAccessibleDescription('Only you can see this comment, so it has no link.');
});
