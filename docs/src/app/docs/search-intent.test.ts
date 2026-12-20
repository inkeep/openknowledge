import { afterEach, expect, test, vi } from 'vitest';
import { initialSearch, searchIntent, searchProfile } from './search-intent';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

test('only a keyed public build offers Inkeep', () => {
  expect(searchProfile(false, 'test')).toBe('inkeep');
  expect(searchProfile(false, undefined)).toBe('disabled');
  expect(searchProfile(true, 'test')).toBe('local');
  expect(searchProfile(true, undefined)).toBe('local');
});

const searchButton = {} as HTMLElement;
const askButton = {} as HTMLElement;
const search = { mode: 'search', pathname: '/docs/changelog', opener: searchButton } as const;

test('a repeated Search activation still opens once for the original request', () => {
  const pending = searchIntent(initialSearch, { type: 'activate', request: search });
  expect(pending.phase).toBe('loading');
  const repeated = searchIntent(pending, { type: 'activate', request: { ...search } });
  const ready = searchIntent(repeated, { type: 'ready', request: search });
  expect(ready.phase).toBe('open');
  expect(ready.searchMounted).toBe(true);
  expect(ready.chatMounted).toBe(false);
});

const chat = { ...search, mode: 'chat', opener: askButton } as const;

test('the last entry wins while loading and only that entry mounts', () => {
  for (const [first, last] of [
    [search, chat],
    [chat, search],
  ] as const) {
    const pending = searchIntent(initialSearch, { type: 'activate', request: first });
    const switched = searchIntent(pending, { type: 'activate', request: last });
    const stale = searchIntent(switched, { type: 'ready', request: first });
    expect(stale.phase).toBe('loading');
    const ready = searchIntent(stale, { type: 'ready', request: last });
    expect(ready.request?.mode).toBe(last.mode);
    expect(ready.searchMounted).toBe(last === search);
    expect(ready.chatMounted).toBe(last === chat);
  }
});

test('cancellation invalidates success and failure even if the same entry reopens', () => {
  const pending = searchIntent(initialSearch, { type: 'activate', request: search });
  const cancelled = searchIntent(pending, { type: 'cancel' });
  const fresh = { ...search };
  const reopened = searchIntent(cancelled, { type: 'activate', request: fresh });
  for (const type of ['ready', 'failed'] as const) {
    expect(searchIntent(cancelled, { type, request: search }).phase).toBe('idle');
    expect(searchIntent(reopened, { type, request: search }).phase).toBe('loading');
  }
  expect(searchIntent(reopened, { type: 'ready', request: fresh }).phase).toBe('open');
});

test('a retry keeps the failed mode and can open after a new download', () => {
  const pending = searchIntent(initialSearch, { type: 'activate', request: chat });
  const failed = searchIntent(pending, { type: 'failed', request: chat });
  expect(failed.phase).toBe('error');
  expect(failed.chatMounted).toBe(false);
  const retry = searchIntent(failed, { type: 'retry', opener: null });
  expect(retry.phase).toBe('loading');
  expect(retry.request?.mode).toBe('chat');
  expect(searchIntent(retry, { type: 'failed', request: chat }).phase).toBe('loading');
  if (!retry.request) throw new Error('Missing retry');
  expect(searchIntent(retry, { type: 'ready', request: retry.request }).phase).toBe('open');
});

test('a dismissal after the return completes is ignored and each used entry stays mounted', () => {
  const pending = searchIntent(initialSearch, { type: 'activate', request: chat });
  const opened = searchIntent(pending, { type: 'ready', request: chat });
  const closing = searchIntent(opened, { type: 'dismiss', request: chat });
  expect(closing.phase).toBe('returning');
  const closed = searchIntent(closing, { type: 'cancel' });
  expect(searchIntent(closed, { type: 'dismiss', request: chat }).phase).toBe('idle');
  const next = searchIntent(closed, { type: 'activate', request: search });
  const both = searchIntent(next, { type: 'ready', request: search });
  expect(both.searchMounted && both.chatMounted).toBe(true);
  expect(searchIntent(both, { type: 'dismiss', request: chat }).phase).toBe('open');
});

test('a shortcut from Ask opens Search immediately with the original return destination', () => {
  const pending = searchIntent(initialSearch, { type: 'activate', request: chat });
  const opened = searchIntent(pending, { type: 'ready', request: chat });
  const switched = searchIntent(opened, { type: 'activate', request: search });
  expect(switched.phase).toBe('open');
  expect(switched.request?.mode).toBe('search');
  expect(switched.request?.opener).toBe(askButton);
  expect(switched.searchMounted && switched.chatMounted).toBe(true);
});

test('only a docs pathname is included in page context', async () => {
  vi.resetModules();
  vi.stubEnv('OK_DOCS_BUILD_PROFILE', undefined);
  const { pagePrompt } = await import('./search-intent');
  expect(pagePrompt('/docs/changelog?ref=test#latest')).toEqual([
    'The user is currently viewing page https://openknowledge.com/docs/changelog.',
  ]);
  expect(pagePrompt('/d/invalid-synthetic-token')).toEqual([]);
});
