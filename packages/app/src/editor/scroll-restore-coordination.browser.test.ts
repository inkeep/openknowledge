import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { getCollector } from '@/lib/perf/collector';
import {
  __resetScrollRestoreCoordination,
  acquireScrollRestoreSuppression,
  BODY_ANCHOR_ATTR,
  claimScrollerForNavigation,
  getDocScrollState,
  isScrollRestoreSuppressed,
  MAX_TRACKED_DOC_SCROLL,
  registerLandingScrollOwner,
  rememberDocScrollState,
  runScrollNavigation,
  scrollFraction,
  scrollSuppressionHolder,
  writeLandingResult,
} from './scroll-restore-coordination';
import type { EditorModeValue } from './use-editor-mode';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  __resetScrollRestoreCoordination();
  getCollector()?.reset();
});

afterEach(() => {
  __resetScrollRestoreCoordination();
  vi.useRealTimers();
});

const place = (offset: number, mode: EditorModeValue = 'wysiwyg') => ({
  offset,
  mode,
  fraction: 0.4,
});

test('remembers the last place of each page and forgets the page written longest ago', () => {
  expect(getDocScrollState('page 0')).toBeUndefined();
  for (let page = 0; page < MAX_TRACKED_DOC_SCROLL; page += 1)
    rememberDocScrollState(`page ${page}`, place(page));
  rememberDocScrollState('page 0', place(1000, 'source'));
  rememberDocScrollState('one more', place(1));

  expect(getDocScrollState('page 0')).toEqual(place(1000, 'source'));
  expect(getDocScrollState('page 1')).toBeUndefined();
  expect(getDocScrollState('page 2')).toEqual(place(2));
});

test.for([
  { of: 'a page scrolled a quarter down', scrolled: [1000, 5000, 1000], fraction: 0.25 },
  { of: 'a page that just fits', scrolled: [0, 800, 800], fraction: 0 },
  { of: 'a page shorter than its view', scrolled: [50, 500, 800], fraction: 0 },
  { of: 'a page pulled above its top', scrolled: [-100, 5000, 1000], fraction: 0 },
  { of: 'a page pulled past its end', scrolled: [9999, 5000, 1000], fraction: 1 },
] as const)('$of is at $fraction', ({ scrolled: [top, height, view], fraction }) => {
  expect(scrollFraction(top, height, view)).toBe(fraction);
});

test.for([
  { anchor: 'marked', offset: 750 },
  { anchor: 'passed', offset: 750 },
  { anchor: 'hidden', offset: 1000 },
  { anchor: 'missing', offset: 1000 },
] as const)(
  'a landing is remembered from the start of the text when that is $anchor',
  ({ anchor, offset }) => {
    const container = document.createElement('div');
    container.style.cssText = 'position: relative; height: 1000px; overflow: auto';
    container.innerHTML = '<div style="height: 5000px"></div>';
    document.body.append(container);
    onTestFinished(() => container.remove());
    container.scrollTop = 50;
    const start = document.createElement('div');
    start.style.cssText = 'position: absolute; top: 250px';
    start.hidden = anchor === 'hidden';
    if (anchor !== 'missing') container.append(start);
    if (anchor === 'marked') start.setAttribute(BODY_ANCHOR_ATTR, '');

    writeLandingResult({
      documentPath: 'page',
      container,
      targetScrollTop: 1000,
      mode: 'source',
      anchor: anchor === 'marked' || anchor === 'missing' ? undefined : start,
    });
    expect(getDocScrollState('page')).toMatchObject({ offset, mode: 'source', fraction: 0.25 });
  },
);

test('a page is held until every landing and navigation on it lets go, a landing first', () => {
  const holder = () => scrollSuppressionHolder('page');
  expect(holder()).toBeNull();
  const navigation = acquireScrollRestoreSuppression('page', 'navigation');
  expect(holder()).toBe('navigation');
  const first = acquireScrollRestoreSuppression('page', 'landing');
  const second = acquireScrollRestoreSuppression('page', 'landing');
  expect(holder()).toBe('landing');
  expect(isScrollRestoreSuppressed('page')).toBe(true);
  expect(isScrollRestoreSuppressed('another page')).toBe(false);

  first.release();
  first.release();
  expect(holder()).toBe('landing');
  second.release();
  expect(holder()).toBe('navigation');
  navigation.release();
  expect(holder()).toBeNull();
  expect(isScrollRestoreSuppressed('page')).toBe(false);
});

test('a hold from before a brain switch cannot end one taken after it', () => {
  const stale = acquireScrollRestoreSuppression('page', 'landing');
  runScrollNavigation('page', 'outline', () => {});
  __resetScrollRestoreCoordination();
  const fresh = acquireScrollRestoreSuppression('page', 'landing');

  stale.release();
  vi.runAllTimers();
  expect(scrollSuppressionHolder('page')).toBe('landing');
  fresh.release();
  expect(scrollSuppressionHolder('page')).toBeNull();
});

function landingOn(documentPath: string, yieldsToNavigation: boolean) {
  const supersede = vi.fn(() => registration.release());
  const registration = registerLandingScrollOwner(documentPath, { yieldsToNavigation, supersede });
  return { supersede, release: registration.release };
}

test('a navigation ends every landing that gives way, and only then owns the page for a while', () => {
  const landings = [landingOn('page', true), landingOn('page', true)];
  const held = acquireScrollRestoreSuppression('page', 'landing');
  landings[1].supersede.mockImplementation(() => {
    held.release();
    expect(scrollSuppressionHolder('page')).toBe('navigation');
  });
  const scroll = vi.fn(() => expect(isScrollRestoreSuppressed('page')).toBe(true));

  expect(runScrollNavigation('page', 'outline', scroll)).toBe(true);
  expect(scroll).toHaveBeenCalledOnce();
  for (const { supersede } of landings) expect(supersede).toHaveBeenCalledOnce();
  expect(isScrollRestoreSuppressed('page')).toBe(true);
  expect(isScrollRestoreSuppressed('another page')).toBe(false);

  expect(claimScrollerForNavigation('page', 'find-match')).toBe(true);
  vi.runAllTimers();
  expect(isScrollRestoreSuppressed('page')).toBe(false);
  expect(claimScrollerForNavigation('page', 'find-match')).toBe(true);
  expect(isScrollRestoreSuppressed('page')).toBe(true);
});

test('a landing that does not give way refuses a navigation until it is over', () => {
  const givesWay = landingOn('page', true);
  const holds = landingOn('page', false);
  const scroll = vi.fn();

  expect(runScrollNavigation('page', 'outline', scroll)).toBe(false);
  expect(claimScrollerForNavigation('page', 'find-match')).toBe(false);
  expect(scroll).not.toHaveBeenCalled();
  expect(givesWay.supersede).not.toHaveBeenCalled();
  expect(isScrollRestoreSuppressed('page')).toBe(false);
  expect(claimScrollerForNavigation('another page', 'find-match')).toBe(true);

  holds.release();
  holds.release();
  expect(runScrollNavigation('page', 'outline', scroll)).toBe(true);
  expect(scroll).toHaveBeenCalledOnce();
  expect(holds.supersede).not.toHaveBeenCalled();
});

test('a refused navigation is recorded once for each kind until one gets through', () => {
  const refusals = () =>
    (getCollector()?.marks.toArray() ?? [])
      .filter(({ name }) => name === 'ok/scroll-nav/declined')
      .map(({ properties }) => properties);
  const outline = { documentPath: 'page', seam: 'outline', ownerCount: 1 };
  const link = { ...outline, seam: 'deep-link' };
  runScrollNavigation('page', 'outline', () => {});
  expect(refusals()).toEqual([]);

  const holds = landingOn('page', false);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    runScrollNavigation('page', 'deep-link', () => {});
    runScrollNavigation('page', 'outline', () => {});
  }
  expect(refusals()).toEqual([link, outline]);

  holds.release();
  runScrollNavigation('page', 'outline', () => {});
  landingOn('page', false);
  runScrollNavigation('page', 'outline', () => {});
  expect(refusals()).toEqual([link, outline, outline]);
});
