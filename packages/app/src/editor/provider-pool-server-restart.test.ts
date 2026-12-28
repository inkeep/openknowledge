import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  claimOf,
  localCopyOf,
  type OpenPage,
  openLoadingPage,
  openSavedPage,
  openTab,
  refuse,
  reopened,
  showPage,
  type Tab,
  textOf,
  type,
} from './provider-pool-tab.test-helper';
import { receivePageFromServer, serverPage } from './server-frames.test-helper';

const REFUSED = 'server-instance-mismatch';

async function openTwoPages(tab: Tab) {
  const hidden = await openSavedPage(tab);
  const shown = await openSavedPage(tab);
  return { hidden, shown };
}

async function openBeforeItsFirstSync(tab: Tab): Promise<OpenPage> {
  const page = await openLoadingPage(tab);
  await localCopyOf(page);
  return page;
}

test("when this computer's server restarts, every page keeps its unsent words, the shown one in place, though another page was still opening", async () => {
  const tab = openTab();
  const { hidden, shown } = await openTwoPages(tab);
  type(hidden, 'Typed in the hidden page. ');
  type(shown, 'Typed in the shown page. ');
  tab.pool.open('still-opening.md');

  tab.pool.setExpectedServerInstanceId('server-two');
  expect((await claimOf(shown)).expectedServerInstanceId).toBe('server-one');
  const again = await reopened(tab, shown);
  await localCopyOf(again);
  expect((await claimOf(again)).expectedServerInstanceId).toBe('server-two');
  expect(textOf(again)).toBe('Typed in the shown page. Saved text.');
  expect([...tab.pool.editorEntries.keys()]).toEqual([shown.documentPath]);
  expect(tab.pool.documentPathsUncommitted()).toEqual(
    [hidden.documentPath, shown.documentPath].sort(),
  );
  const hiddenAgain = showPage(tab, hidden.documentPath);
  await localCopyOf(hiddenAgain);
  expect(textOf(hiddenAgain)).toBe('Typed in the hidden page. Saved text.');
  expect(tab.pool.getServerRestartRecoveryState()).toEqual({ kind: 'idle' });
});

const learns = (server: string) => (tab: Tab) => tab.pool.setExpectedServerInstanceId(server);

test.each([
  ['the window hears first and a page is refused', [learns('server-two'), 'refuse shown']],
  ['a page is refused before the window hears', ['refuse shown', learns('server-two')]],
  ['both pages are refused', ['refuse shown', 'refuse hidden', learns('server-two')]],
] as const)('a server restart opens each page afresh once when %s', async (_, events) => {
  const tab = openTab();
  const { hidden, shown } = await openTwoPages(tab);
  const closed: string[] = [];
  tab.pool.onEvict((path) => closed.push(path));

  for (const event of events)
    if (typeof event === 'function') event(tab);
    else refuse(event === 'refuse shown' ? shown : hidden, REFUSED);
  await tab.pool.awaitMismatchSettled();

  expect(closed.sort()).toEqual([hidden.documentPath, shown.documentPath].sort());
});

test('the first server a window hears of, and the same one named again, leave its pages as they are and keep them on this device', async () => {
  const tab = openTab({ server: null });
  const hidden = await openSavedPage(tab);
  const page = await openSavedPage(tab);
  expect(page.persistence).toBeNull();

  tab.pool.setExpectedServerInstanceId('server-one');
  await localCopyOf(page);
  await localCopyOf(hidden);
  tab.pool.setExpectedServerInstanceId('server-one');
  await tab.pool.awaitMismatchSettled();

  expect(tab.pool.getActive()).toBe(page);
  expect(textOf(page)).toBe('Saved text.');
});

describe('a page the server restarted under before it first loaded', () => {
  test('says it is reconnecting until it loads', async () => {
    const tab = openTab();
    const page = await openBeforeItsFirstSync(tab);

    refuse(page, REFUSED);

    const state = () => tab.pool.getServerRestartRecoveryState();
    const reconnecting = { kind: 'recovering', documentPaths: [page.documentPath] };
    expect(state()).toMatchObject(reconnecting);
    const again = await reopened(tab, page);
    expect(state()).toMatchObject(reconnecting);
    receivePageFromServer(again.provider, serverPage('Saved text.'));
    expect(state()).toEqual({ kind: 'idle' });
  });

  const fails = () => Promise.reject(new Error('storage blocked'));
  const neverEnds = () => new Promise<void>(() => {});
  test.each([
    ['fails', 'the page is shown', fails, 'clear-data-failed'],
    ['fails', 'another page is shown', fails, 'clear-data-failed'],
    ['never ends', 'the page is shown', neverEnds, 'clear-data-timeout'],
    ['never ends', 'another page is shown', neverEnds, 'clear-data-timeout'],
  ])(
    'says it could not reconnect when clearing its empty copy %s and %s',
    async (_, view, clear, reason) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const tab = openTab();
      await openSavedPage(tab);
      const loading = await openBeforeItsFirstSync(tab);
      const stuck = await openBeforeItsFirstSync(tab);
      const shown = view === 'the page is shown' ? stuck : loading;
      tab.pool.setActive(shown.documentPath);
      const clears = vi.spyOn(await localCopyOf(stuck), 'clearData').mockImplementation(clear);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });

      refuse(shown, REFUSED);
      await vi.waitFor(() => expect(clears).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(10_000);
      await tab.pool.awaitMismatchSettled();
      if (shown === loading)
        receivePageFromServer((await reopened(tab, loading)).provider, serverPage('Saved text.'));

      expect(tab.pool.getServerRestartRecoveryState()).toMatchObject({
        kind: 'failed',
        reason,
        failedPaths: [stuck.documentPath],
      });
      expect(tab.pool.entries.get(stuck.documentPath)).toBe(stuck);
      expect(new Set(tab.pool.openPaths())).toEqual(
        new Set([stuck.documentPath, shown.documentPath]),
      );
    },
  );
});

test('a window frozen past the time limit while a page’s copy is cleared takes the answer the storage gave meanwhile', async () => {
  const tab = openTab({ clearDataTimeoutMs: 100 });
  const page = await openBeforeItsFirstSync(tab);
  const copy = await localCopyOf(page);
  const asked = Promise.withResolvers<void>();
  copy.clearData = () => {
    asked.resolve();
    return new Promise((answer) => setTimeout(answer, 150));
  };

  refuse(page, REFUSED);
  await asked.promise;
  const thaws = performance.now() + 300;
  while (performance.now() < thaws);
  await tab.pool.awaitMismatchSettled();

  expect(tab.pool.getServerRestartRecoveryState()).toMatchObject({
    kind: 'recovering',
    phase: 'reconnecting',
    failedPaths: [],
  });
});

test('what is logged about a server restart names the brain without its folder', async () => {
  const logged = [
    vi.spyOn(console, 'warn').mockImplementation(() => {}),
    vi.spyOn(console, 'info').mockImplementation(() => {}),
  ];
  onTestFinished(() => {
    for (const log of logged) log.mockRestore();
  });
  const tab = openTab();
  const page = await openSavedPage(tab);

  tab.pool.setExpectedServerInstanceId('server-two');
  await reopened(tab, page);

  const lines = logged.flatMap(({ mock }) => mock.calls.map((line) => line.join(' ')));
  expect(lines.join('\n')).toContain('ok-client-cache-epoch-mismatch');
  expect(lines.join('\n')).not.toContain(tab.brain.storageNamespace);
});
