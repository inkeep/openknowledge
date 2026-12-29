import { expect, onTestFinished, test } from 'vitest';
import { publishOpenPaths } from '../lib/deck-source-latches';
import type { EditorTeardownCause } from './editor-teardown';
import { holdPage } from './page-holds';
import {
  openLoadingPage,
  openTab,
  refuse,
  showPage,
  type Tab,
} from './provider-pool-tab.test-helper';
import { receivePageFromServer, serverPage } from './server-frames.test-helper';
import { PreSyncDisconnectError, syncPromise } from './sync-promise';

const open =
  (...names: string[]) =>
  ({ pool }: Tab) => {
    for (const name of names) pool.open(name);
  };
const show = (name: string) => (tab: Tab) => {
  showPage(tab, name);
};
const hover =
  (name: string) =>
  ({ pool }: Tab) => {
    pool.prewarm(name);
  };
const panes =
  (...names: string[]) =>
  ({ pool }: Tab) =>
    pool.setVisiblePaths(new Set(names));
const tabs =
  (...names: string[]) =>
  () => {
    onTestFinished(() => publishOpenPaths(new Set()));
    publishOpenPaths(new Set(names));
  };
const uploadInto = (name: string) => () => {
  onTestFinished(holdPage(name));
};

test.each([
  ['the page left longest ago closes', [open('a', 'b', 'c', 'd')], 'bcd'],
  [
    'a replaced preview closes before an older open tab',
    [open('a', 'b'), show('c'), tabs('a', 'c'), open('d')],
    'acd',
  ],
  [
    'the oldest tab makes room when the replaced preview is still uploading',
    [open('a', 'b'), uploadInto('b'), show('c'), tabs('a', 'c'), open('d')],
    'bcd',
  ],
  ['a page opened again counts as recent', [open('a', 'b', 'c', 'a', 'd')], 'acd'],
  ['a page switched to counts as recent', [open('b', 'c'), show('b'), show('a'), open('d')], 'abd'],
  ['the page on screen stays', [show('a'), open('b', 'c', 'd', 'e')], 'ade'],
  ['a page in another pane stays', [panes('a', 'b'), show('a'), open('b', 'c', 'd')], 'abd'],
  [
    'a page still waiting for the link of a dropped file stays',
    [open('a'), uploadInto('a'), open('b', 'c', 'd')],
    'acd',
  ],
  ['a page only hovered goes first', [open('a', 'b'), hover('c'), open('d')], 'abd'],
  [
    'every pane keeps its page past the limit',
    [panes('a', 'b', 'c', 'd'), show('a'), open('b', 'c', 'd')],
    'abcd',
  ],
  [
    'closing panes brings the pages back to the limit',
    [panes('a', 'b', 'c', 'd', 'e'), show('a'), open('b', 'c', 'd', 'e'), panes('a')],
    'ade',
  ],
] as const)('with room for three pages, %s', (_, steps, left) => {
  const tab = openTab();

  for (const step of steps) step(tab);

  expect(tab.pool.openPaths().sort().join('')).toBe(left);
});

test.each([
  ['closed', ({ pool }: Tab) => pool.close('a')],
  ['closed to make room', open('b', 'c', 'd')],
  ['opened afresh', ({ pool }: Tab) => pool.recycle('a')],
  ['left with its brain', ({ pool }: Tab) => pool.dispose()],
])('a page %s takes its editor and its wait for the server with it', async (_, leave) => {
  const tab = openTab();
  const page = tab.pool.open('a');
  if (page === null) throw new Error('Expected the page to open');
  const editorsToClose: [string, EditorTeardownCause][] = [];
  tab.pool.onEvict((path, cause) => editorsToClose.push([path, cause]));
  void syncPromise('a', page.provider).catch(() => {});

  leave(tab);

  expect(editorsToClose).toEqual([['a', 'closed']]);
  await expect(syncPromise('a', page.provider)).rejects.toBeInstanceOf(PreSyncDisconnectError);
});

test('the window hears of every change it shows', async () => {
  const tab = openTab();
  const { pool } = tab;
  const now = () => ({
    active: pool.getActivePath(),
    pages: [...pool.editorEntries.values()].map((page) => [
      page.poolEventId,
      page.syncState,
      page.collaborationError?.name,
    ]),
  });
  let shown = now();
  pool.setOnChange(() => {
    shown = now();
  });
  const seen = [JSON.stringify(shown)];
  const expectShown = () => {
    expect(shown).toEqual(now());
    expect(seen).not.toContain(JSON.stringify(shown));
    seen.push(JSON.stringify(shown));
  };

  pool.open('b.md');
  expectShown();
  pool.open('a.md', true);
  pool.open('a.md');
  expectShown();
  const page = showPage(tab, 'a.md');
  expectShown();
  await openLoadingPage(tab, 'a.md');
  refuse(page, 'document-open-failed');
  expectShown();
  receivePageFromServer(page.provider, serverPage('Saved text.'));
  expectShown();
  tab.socket().closeFromServer(1006, '');
  expectShown();
  pool.recycle('a.md');
  expectShown();
  pool.close('a.md');
  expectShown();
  expect(shown.active).toBeNull();
  pool.setActive('b.md');
  expectShown();
  pool.clearActive();
  expect(shown).toEqual(now());
});

test('the channel every tab of a brain shares is never opened as a page', () => {
  const { pool } = openTab();

  expect(pool.open('__system__')).toBeNull();
  expect(pool.prewarm('__system__')).toBeNull();
  expect(pool.openPaths()).toEqual([]);
});
