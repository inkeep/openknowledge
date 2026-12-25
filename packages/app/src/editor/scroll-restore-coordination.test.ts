import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getCollector } from '@/lib/perf/collector';
import {
  __resetScrollRestoreCoordination,
  acquireScrollRestoreSuppression,
  getDocScrollState,
  isScrollRestoreSuppressed,
  MAX_TRACKED_DOC_SCROLL,
  registerLandingScrollOwner,
  rememberDocScrollState,
  runScrollNavigation,
  scrollFraction,
  scrollSuppressionHolder,
} from './scroll-restore-coordination';

const NAVIGATION_HOLD_ENDS_WITHIN_MS = 2_000;

beforeEach(() => {
  __resetScrollRestoreCoordination();
  vi.useFakeTimers();
  getCollector()?.reset();
});

afterEach(() => {
  __resetScrollRestoreCoordination();
  vi.useRealTimers();
});

describe('the place remembered for a page', () => {
  test('is the last one written, with the editor it was read in', () => {
    expect(getDocScrollState('doc')).toBeUndefined();
    rememberDocScrollState('doc', { offset: 42, mode: 'wysiwyg', fraction: 0 });
    rememberDocScrollState('doc', { offset: 99, mode: 'source', fraction: 0.4 });
    expect(getDocScrollState('doc')).toEqual({ offset: 99, mode: 'source', fraction: 0.4 });
  });

  test('is forgotten for the page read longest ago once too many are kept', () => {
    const place = (offset: number) => ({ offset, mode: 'wysiwyg' as const, fraction: 0 });
    for (let i = 0; i < MAX_TRACKED_DOC_SCROLL; i++) rememberDocScrollState(`k${i}`, place(i));
    rememberDocScrollState('k0', place(1000));
    rememberDocScrollState('overflow', place(-1));
    expect(getDocScrollState('k0')?.offset).toBe(1000);
    expect(getDocScrollState('k1')).toBeUndefined();
    expect(getDocScrollState('overflow')?.offset).toBe(-1);
  });

  test.each([
    { where: 'part of the way down', top: 1000, page: 5000, view: 1000, fraction: 0.25 },
    { where: 'in a page that fits', top: 0, page: 800, view: 800, fraction: 0 },
    { where: 'in a page shorter than its window', top: 50, page: 500, view: 800, fraction: 0 },
    { where: 'above the top', top: -100, page: 5000, view: 1000, fraction: 0 },
    { where: 'past the end', top: 9999, page: 5000, view: 1000, fraction: 1 },
  ])('$where is the fraction $fraction', ({ top, page, view, fraction }) => {
    expect(scrollFraction(top, page, view)).toBe(fraction);
  });
});

describe('holding a page so its remembered place is not restored', () => {
  test('lasts until every holder lets go once, and holds no other page', () => {
    const first = acquireScrollRestoreSuppression('doc', 'landing');
    const second = acquireScrollRestoreSuppression('doc', 'landing');
    expect(isScrollRestoreSuppressed('other')).toBe(false);
    first.release();
    first.release();
    expect(isScrollRestoreSuppressed('doc')).toBe(true);
    second.release();
    expect(isScrollRestoreSuppressed('doc')).toBe(false);
  });

  test('names a landing before a navigation, and whichever is left', () => {
    expect(scrollSuppressionHolder('doc')).toBeNull();
    const navigation = acquireScrollRestoreSuppression('doc', 'navigation');
    expect(scrollSuppressionHolder('doc')).toBe('navigation');
    const landing = acquireScrollRestoreSuppression('doc', 'landing');
    expect(scrollSuppressionHolder('doc')).toBe('landing');
    navigation.release();
    expect(scrollSuppressionHolder('doc')).toBe('landing');

    const next = acquireScrollRestoreSuppression('doc', 'navigation');
    landing.release();
    expect(scrollSuppressionHolder('doc')).toBe('navigation');
    next.release();
    expect(scrollSuppressionHolder('doc')).toBeNull();
  });

  test('from before a brain switch does not let go of what came after', () => {
    const stale = acquireScrollRestoreSuppression('doc', 'landing');
    runScrollNavigation('doc', 'outline', () => {});
    __resetScrollRestoreCoordination();
    const fresh = acquireScrollRestoreSuppression('doc', 'landing');

    stale.release();
    vi.advanceTimersByTime(NAVIGATION_HOLD_ENDS_WITHIN_MS);

    expect(scrollSuppressionHolder('doc')).toBe('landing');
    fresh.release();
    expect(scrollSuppressionHolder('doc')).toBeNull();
  });
});

describe('a jump the reader asks for', () => {
  function ownLanding(documentPath: string, yieldsToNavigation: boolean) {
    const supersede = vi.fn(() => registration.release());
    const registration = registerLandingScrollOwner(documentPath, {
      yieldsToNavigation,
      supersede,
    });
    return { supersede, registration };
  }

  function refusals(): unknown[] {
    return (getCollector()?.marks.toArray() ?? [])
      .filter(({ name }) => name === 'ok/scroll-nav/declined')
      .map(({ properties }) => properties);
  }

  test('holds the page while it scrolls and a moment longer, then lets go', () => {
    const heldWhileScrolling: boolean[] = [];
    const jump = () =>
      runScrollNavigation('doc', 'outline', () =>
        heldWhileScrolling.push(isScrollRestoreSuppressed('doc')),
      );
    expect(jump()).toBe(true);
    expect(jump()).toBe(true);
    expect(heldWhileScrolling).toEqual([true, true]);
    expect(isScrollRestoreSuppressed('doc')).toBe(true);
    expect(isScrollRestoreSuppressed('other')).toBe(false);

    vi.advanceTimersByTime(NAVIGATION_HOLD_ENDS_WITHIN_MS);
    expect(isScrollRestoreSuppressed('doc')).toBe(false);
    expect(jump()).toBe(true);
    expect(isScrollRestoreSuppressed('doc')).toBe(true);
    expect(refusals()).toEqual([]);
  });

  test('ends every landing that yields to it, once', () => {
    const first = ownLanding('doc', true);
    const second = ownLanding('doc', true);
    const scroll = vi.fn();
    expect(runScrollNavigation('doc', 'outline', scroll)).toBe(true);
    expect(first.supersede).toHaveBeenCalledOnce();
    expect(second.supersede).toHaveBeenCalledOnce();

    expect(runScrollNavigation('doc', 'find-match', scroll)).toBe(true);
    expect(scroll).toHaveBeenCalledTimes(2);
    expect(first.supersede).toHaveBeenCalledOnce();
    expect(second.supersede).toHaveBeenCalledOnce();
  });

  test('holds the page before the landing it ends lets go of it', () => {
    const landing = acquireScrollRestoreSuppression('doc', 'landing');
    let heldDuringHandover: boolean | undefined;
    registerLandingScrollOwner('doc', {
      yieldsToNavigation: true,
      supersede: () => {
        landing.release();
        heldDuringHandover = isScrollRestoreSuppressed('doc');
      },
    });
    expect(runScrollNavigation('doc', 'outline', () => {})).toBe(true);
    expect(heldDuringHandover).toBe(true);
  });

  test('is refused by one landing that does not yield, and then neither scrolls, holds nor ends any', () => {
    const yielding = ownLanding('doc', true);
    const keeping = ownLanding('doc', false);
    const scroll = vi.fn();
    expect(runScrollNavigation('doc', 'outline', scroll)).toBe(false);
    expect(scroll).not.toHaveBeenCalled();
    expect(yielding.supersede).not.toHaveBeenCalled();
    expect(keeping.supersede).not.toHaveBeenCalled();
    expect(isScrollRestoreSuppressed('doc')).toBe(false);
    expect(runScrollNavigation('other', 'outline', scroll)).toBe(true);

    keeping.registration.release();
    keeping.registration.release();
    expect(runScrollNavigation('doc', 'outline', scroll)).toBe(true);
    expect(keeping.supersede).not.toHaveBeenCalled();
  });

  test('is recorded as refused once for each kind of jump, and again after one gets through', () => {
    const { registration } = ownLanding('doc', false);
    for (let attempt = 0; attempt < 25; attempt += 1)
      runScrollNavigation('doc', 'deep-link', () => {});
    runScrollNavigation('doc', 'outline', () => {});
    expect(refusals()).toEqual([
      expect.objectContaining({ documentPath: 'doc', seam: 'deep-link', ownerCount: 1 }),
      expect.objectContaining({ documentPath: 'doc', seam: 'outline', ownerCount: 1 }),
    ]);

    registration.release();
    expect(runScrollNavigation('doc', 'outline', () => {})).toBe(true);
    ownLanding('doc', false);
    runScrollNavigation('doc', 'outline', () => {});
    expect(refusals()).toHaveLength(3);
  });
});
