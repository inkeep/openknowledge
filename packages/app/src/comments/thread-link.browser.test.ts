import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { replaceRoute } from '@/lib/app-route';
import { hashFromThreadId, threadIdFromHash } from '@/lib/doc-hash';

vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  readCommentThread: async () => ({ ok: true, value: { path: 'guides/setup.md' } }),
}));

import { COMMENT_REVEAL_WAIT_MS } from './reveal-timing';
import { emitOpenThread, getThreadCardFocusRequest } from './thread-bus';
import { openThreadLink } from './thread-link';

const THREAD_ID = 'thread-link-give-up';
let startHash = '';

beforeEach(() => {
  startHash = window.location.hash;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});

afterEach(() => {
  vi.useRealTimers();
  emitOpenThread(null);
  window.history.replaceState(null, '', startHash === '' ? window.location.pathname : startHash);
});

const link = hashFromThreadId(THREAD_ID);

function followLink(): void {
  expect(threadIdFromHash(link)).toBe(THREAD_ID);
  window.history.replaceState(null, '', link);
  openThreadLink(link, null, replaceRoute);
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
