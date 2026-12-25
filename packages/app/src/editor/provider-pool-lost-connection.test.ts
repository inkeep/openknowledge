import { expect, onTestFinished, test, vi } from 'vitest';
import {
  loseConnection,
  type OpenPage,
  openSavedPage,
  openTab,
  reconnect,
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

  const now = tab.pool.entries.get(page.documentPath);
  expect(now === undefined ? 'closes' : now === page ? 'stays' : 'opens afresh').toBe(outcome);
  if (now === page) expect(textOf(page)).toBe(text);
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
