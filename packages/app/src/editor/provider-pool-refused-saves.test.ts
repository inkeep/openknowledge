import { afterEach, expect, test, vi } from 'vitest';
import { openServedPage, type ServedPage } from './served-page.test-helper';

vi.mock('./recovered-edits-notice', { spy: true });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function openWithTypedWords(): Promise<ServedPage> {
  const page = await openServedPage();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(Math, 'random').mockReturnValue(1);
  page.types('Typed.\n');
  return page;
}

async function asksDuring({ server }: ServedPage, event: () => unknown): Promise<number> {
  const before = server.timesAsked();
  await event();
  await vi.advanceTimersByTimeAsync(0);
  return server.timesAsked() - before;
}

const pass = (ms: number) => () => vi.advanceTimersByTimeAsync(ms);

const closedOnItsWords =
  ({ server }: ServedPage, reason = 'Reset Connection') =>
  () => {
    server.answers();
    server.closesPage(reason);
  };

test('a page the server closes on its words again and again asks five times at once, then waits longer each time, until they are taken', async () => {
  const page = await openWithTypedWords();
  for (let attempt = 0; attempt < 5; attempt += 1)
    expect(await asksDuring(page, closedOnItsWords(page))).toBe(1);
  for (const wait of [250, 500, 1_000]) {
    expect(await asksDuring(page, closedOnItsWords(page))).toBe(0);
    page.types('More.\n');
    page.entry.provider.forceSync();
    expect(await asksDuring(page, pass(wait - 1))).toBe(0);
    expect(await asksDuring(page, pass(1))).toBe(1);
  }
  page.server.takes();
  expect(page.server.page.getText('source').toString()).toBe(
    'Saved.\nTyped.\nMore.\nMore.\nMore.\n',
  );
  expect(await asksDuring(page, closedOnItsWords(page))).toBe(1);
});

test('a page deleted while it waits to ask again offers its words and asks no more', async () => {
  const page = await openWithTypedWords();
  for (let attempt = 0; attempt < 6; attempt += 1) await asksDuring(page, closedOnItsWords(page));
  await page.isDeletedElsewhere();
  expect(await asksDuring(page, pass(30_000))).toBe(0);
  expect(await page.offered()).toEqual(['Saved.\nTyped.\n']);
});

test('a connection that drops again and again does not use up the times a page asks at once', async () => {
  const page = await openWithTypedWords();
  for (let drop = 0; drop < 7; drop += 1) {
    page.loses('Connection failed');
    await page.connects();
  }
  expect(await asksDuring(page, closedOnItsWords(page))).toBe(1);
  page.server.takes();
  expect(page.server.page.getText('source').toString()).toBe('Saved.\nTyped.\n');
});

const FULL = [
  { storage: 'its saves no longer fit', reason: 'saves-refused-storage-full', wait: 5_000 },
  { storage: 'the brain is full', reason: 'project-storage-full', wait: 60_000 },
];

test.each(FULL)(
  'a page closed because $storage asks again later, and both sides get what they missed',
  async ({ reason, wait }) => {
    const page = await openWithTypedWords();
    await asksDuring(page, closedOnItsWords(page, reason));
    page.server.page.getText('source').insert(0, 'Theirs. ');
    expect(await asksDuring(page, pass(wait))).toBe(1);
    page.server.takes();
    expect(page.server.page.getText('source').toString()).toBe('Theirs. Saved.\nTyped.\n');
    expect(page.source.toString()).toBe('Theirs. Saved.\nTyped.\n');
  },
);

test.each(FULL)(
  'a page closed because $storage that has reconnected since stays on that connection when its wait ends',
  async ({ reason, wait }) => {
    const page = await openWithTypedWords();
    await asksDuring(page, closedOnItsWords(page, reason));
    page.loses();
    await page.connects();
    page.server.takes();
    const { effectiveName } = page.entry.provider;
    await asksDuring(page, pass(wait));
    page.server.page.getText('source').insert(0, 'Theirs. ');
    expect(page.source.toString()).toBe('Theirs. Saved.\nTyped.\n');
    expect(page.entry.provider.effectiveName).toBe(effectiveName);
  },
);
