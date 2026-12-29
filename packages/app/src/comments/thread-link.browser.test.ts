import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { localBrainPath } from '@/cloud-web/this-computer-paths';
import { replaceRoute } from '@/lib/app-route';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { hashFromThreadId, threadIdFromHash } from '@/lib/doc-hash';
import { toast } from '@/lib/toast';

const fixture = vi.hoisted(() => ({ gone: false }));

vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  readCommentThread: async () =>
    fixture.gone
      ? { ok: false, reason: 'not-found' }
      : { ok: true, value: { path: 'guides/setup.md', messages: [{ id: 'message-first' }] } },
}));

import { COMMENT_REVEAL_WAIT_MS } from './reveal-timing';
import { cancelThreadCardFocus, emitOpenThread, getThreadCardFocusRequest } from './thread-bus';
import { openThreadLink } from './thread-link';

const THREAD_ID = 'thread-link-give-up';
let startHash = '';

beforeEach(() => {
  startHash = window.location.hash;
  fixture.gone = false;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});

afterEach(() => {
  vi.useRealTimers();
  emitOpenThread(null);
  cancelThreadCardFocus(THREAD_ID);
  window.history.replaceState(null, '', startHash === '' ? window.location.pathname : startHash);
});

function followLink({
  messageId,
  returnHash = null,
}: {
  messageId?: string;
  returnHash?: string | null;
} = {}): void {
  const link = hashFromThreadId(THREAD_ID, messageId);
  expect(threadIdFromHash(link)).toBe(THREAD_ID);
  window.history.replaceState(null, '', link);
  openThreadLink(link, returnHash, replaceRoute);
}

test('a thread link opens the document at the file path the thread names, and gives up the keyboard it asked for when the person interrupts or the document never opens', async () => {
  followLink();
  await vi.waitFor(() => expect(getThreadCardFocusRequest()).toBe(THREAD_ID));
  expect(window.location.hash).toBe('#/guides/setup.md');

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(getThreadCardFocusRequest(), 'the person interrupted').toBeNull();

  followLink();
  await vi.waitFor(() => expect(getThreadCardFocusRequest()).toBe(THREAD_ID));
  await vi.advanceTimersByTimeAsync(COMMENT_REVEAL_WAIT_MS);
  expect(getThreadCardFocusRequest(), 'the document never opened').toBeNull();
});

test('a thread link answered after the person went elsewhere leaves them there', async () => {
  followLink();
  window.history.replaceState(null, '', '#/elsewhere.md');
  await vi.advanceTimersByTimeAsync(COMMENT_REVEAL_WAIT_MS);

  expect(window.location.hash).toBe('#/elsewhere.md');
  expect(getThreadCardFocusRequest()).toBeNull();
});

test('a link to a reply that was deleted still opens the document of its thread', async () => {
  followLink({ messageId: 'message-deleted' });

  await vi.waitFor(() => expect(getThreadCardFocusRequest()).toBe(THREAD_ID));
  expect(window.location.hash).toBe('#/guides/setup.md');
});

test.each([
  { from: 'a page', returnHash: '#/guides/setup.md', shown: '#/guides/setup.md' },
  { from: 'a new tab', returnHash: null, shown: '#/' },
])(
  'a link to a thread that is gone, followed from $from, says so and opens no page',
  async ({ returnHash, shown }) => {
    fixture.gone = true;
    const said = vi.spyOn(toast, 'show');
    onTestFinished(() => said.mockRestore());

    followLink({ returnHash });

    await vi.waitFor(() =>
      expect(said).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ title: 'That comment is no longer available.', tone: 'error' }),
      ),
    );
    expect(window.location.hash).toBe(shown);
  },
);

test('the same thread link opened during a switch uses the new brain’s answer', async () => {
  const previous = getBrainScope();
  onTestFinished(() => switchBrainScope(previous));
  switchBrainScope({ brainPath: localBrainPath('0195ca00-0000-7000-8000-000000000001') });
  followLink();
  switchBrainScope({ brainPath: localBrainPath('0195ca00-0000-7000-8000-000000000002') });
  fixture.gone = true;
  followLink();
  await vi.advanceTimersByTimeAsync(COMMENT_REVEAL_WAIT_MS);
  expect(window.location.hash).toBe('#/');
});
