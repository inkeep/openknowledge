import { expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  loseConnection,
  type OpenPage,
  openSavedPage,
  openTab,
  reconnect,
  saveOnServer,
  showPage,
  type Tab,
  textOf,
  type,
} from './provider-pool-tab.test-helper';

const nothing = () => {};
const typeWords = (_: Tab, page: OpenPage) => type(page, 'Typed offline.');
const showAnother = (tab: Tab) => {
  showPage(tab, 'another.md');
};
const stayAway = () => vi.advanceTimersByTimeAsync(4_000);
const comeBack = async (tab: Tab, page: OpenPage) => {
  tab.pool.open(page.documentPath);
};
const outcomeOf = ({ pool }: Tab, page: OpenPage) => {
  const now = pool.entries.get(page.documentPath);
  return now === undefined ? 'closes' : now === page ? 'stays' : 'opens afresh';
};

test.each([
  ['a page that never connected', 'stays', null, nothing, stayAway],
  ['a page that never connected, opened again', 'stays', null, nothing, comeBack],
  ['an empty page', 'opens afresh', '', nothing, stayAway],
  ['an empty page the person opens again', 'opens afresh', '', nothing, comeBack],
  ['an empty page behind another', 'closes', '', showAnother, stayAway],
  ['an empty page returned to from another', 'opens afresh', '', showAnother, comeBack],
  ['an empty page that reconnects in time', 'stays', '', reconnect, stayAway],
  ['an empty page typed into meanwhile', 'stays', '', typeWords, stayAway],
  ['a page typed into and opened again', 'stays', '', typeWords, comeBack],
  ['a page with text', 'stays', 'Saved text.', nothing, stayAway],
  ['a page with text opened again', 'stays', 'Saved text.', nothing, comeBack],
])('when the connection is lost, %s %s', async (_, outcome, saved, meanwhile, then) => {
  const tab = openTab();
  const page = saved === null ? showPage(tab) : await openSavedPage(tab, { text: saved });
  await vi.waitFor(tab.socket);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  loseConnection(tab);
  await meanwhile(tab, page);
  const text = textOf(page);
  await then(tab, page);

  expect(outcomeOf(tab, page)).toBe(outcome);
  if (outcome === 'stays') expect(textOf(page)).toBe(text);
});

test('when the connection is lost, a page with text that is behind another stays', async () => {
  const tab = openTab();
  const page = await openSavedPage(tab);
  showAnother(tab);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  loseConnection(tab);
  await stayAway();

  expect(tab.pool.entries.get(page.documentPath)).toBe(page);
  expect(textOf(page)).toBe('Saved text.');
});

test.each([
  ['', nothing, stayAway],
  [' when it is opened again', nothing, comeBack],
  [' behind another page', showAnother, stayAway],
])(
  'when the connection is lost, a page whose words were taken back with Undo stays%s',
  async (_, meanwhile, then) => {
    const tab = openTab();
    const page = await openSavedPage(tab, { text: '' });
    const undo = new Y.UndoManager(page.provider.document.getText('source'));
    type(page, 'First words.');
    undo.undo();
    saveOnServer(tab, page);
    expect(textOf(page)).toBe('');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    loseConnection(tab);
    meanwhile(tab);
    await then(tab, page);

    expect(outcomeOf(tab, page)).toBe('stays');
    undo.redo();
    expect(textOf(page)).toBe('First words.');
  },
);
