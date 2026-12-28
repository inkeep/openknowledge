import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import {
  currentRoute,
  letBackSkipShownEntry,
  pageHistory,
  pushRoute,
  pushRouteClosingSettings,
  subscribeRoute,
  writeRouteWithoutNavigation,
} from './app-route';
import { brainScopeFromPath, switchBrainScope } from './brain-scope';
import {
  clearHashWithoutNavigation,
  isManagedHashHistoryState,
  markCurrentHashHistoryEntry,
  navigateToHash,
  newManagedHashEntry,
  pushHashWithoutNavigation,
  readManagedHashHistoryEntry,
} from './doc-hash';

const BRAIN_ID = '11111111-2222-4333-8444-555555555555';

afterEach(() => {
  switchBrainScope({ brainPath: null });
});

function shownAddress(): string {
  return `${window.location.pathname}${window.location.search}`;
}

function nextPopState(): Promise<void> {
  return new Promise((resolve) =>
    window.addEventListener('popstate', () => resolve(), { once: true }),
  );
}

test('a note restored behind open brain settings keeps them open in one history entry, and Back closes them', async () => {
  const original = window.location.href;
  try {
    switchBrainScope(brainScopeFromPath('/acme/handbook/'));
    window.history.pushState({}, '', '/acme/handbook/?settings=people');

    pushRoute('#/notes');

    expect(shownAddress()).toBe('/acme/handbook/~/notes?settings=people');
    expect(window.history.state?.brainSettingsOpenedHere).toBe(false);
    const back = nextPopState();
    window.history.back();
    await back;
    expect(shownAddress()).toBe('/acme/handbook/');
  } finally {
    window.history.replaceState(null, '', original);
  }
});

test('a note someone asks to see closes open brain settings', () => {
  const original = window.location.href;
  try {
    switchBrainScope(brainScopeFromPath('/acme/handbook/'));
    window.history.pushState({}, '', '/acme/handbook/~/notes?settings=people');

    pushRouteClosingSettings('#/plan');

    expect(shownAddress()).toBe('/acme/handbook/~/plan');
  } finally {
    window.history.replaceState(null, '', original);
  }
});

test.each([
  ['with', () => pushRoute('#/plan')],
  ['without', () => writeRouteWithoutNavigation('push', '#/plan', {})],
])(
  'a This Mac note opened behind open brain settings %s announcing it keeps them open in one history entry',
  async (_announcing, openNote) => {
    const original = window.location.href;
    try {
      switchBrainScope(brainScopeFromPath(`/this-device/${BRAIN_ID}/`));
      window.history.pushState({}, '', `/this-device/${BRAIN_ID}/?settings=preferences#/notes`);

      openNote();

      expect(`${shownAddress()}${window.location.hash}`).toBe(
        `/this-device/${BRAIN_ID}/?settings=preferences#/plan`,
      );
      const back = nextPopState();
      window.history.back();
      await back;
      expect(`${shownAddress()}${window.location.hash}`).toBe(`/this-device/${BRAIN_ID}/#/notes`);
    } finally {
      window.history.replaceState(null, '', original);
    }
  },
);

test('closing the last This Mac note behind open brain settings goes home in the same page', async () => {
  const original = window.location.href;
  try {
    switchBrainScope(brainScopeFromPath(`/this-device/${BRAIN_ID}/`));
    window.history.pushState({}, '', `/this-device/${BRAIN_ID}/?settings=preferences#/notes`);
    await Promise.resolve();
    const heard: string[] = [];
    onTestFinished(subscribeRoute((previous) => heard.push(`${previous} to ${currentRoute()}`)));

    pushRoute('');

    await expect.poll(() => heard).toEqual(['#/notes to ']);
    expect(shownAddress()).toBe(`/this-device/${BRAIN_ID}/?settings=preferences`);
    const back = nextPopState();
    window.history.back();
    await back;
    expect(`${shownAddress()}${window.location.hash}`).toBe(`/this-device/${BRAIN_ID}/#/notes`);
  } finally {
    window.history.replaceState(null, '', original);
  }
});

test('opening a page from a brain settings address leaves settings for the page', () => {
  const original = window.location.href;
  try {
    switchBrainScope(brainScopeFromPath('/acme/handbook/'));
    window.history.replaceState(null, '', '/acme/handbook/~/settings/skills');

    navigateToHash('#/docs/onboarding');

    expect(shownAddress()).toBe('/acme/handbook/~/docs/onboarding');
  } finally {
    window.history.replaceState(null, '', original);
  }
});

describe('the history of a page shown without navigating', () => {
  const original = window.location.href;
  afterEach(() => {
    window.history.replaceState(null, '', original);
  });

  function show(route: string): string | undefined {
    window.history.replaceState({ preserved: 'value' }, '', `/app?workspace=ok${route}`);
    return window.navigation.currentEntry?.key;
  }

  test('a page shown without navigating gets its own entry, which keeps the path, the query and what the last one held', () => {
    const entry = show('#/old');

    pushHashWithoutNavigation('#/new', 'preview');

    expect(`${shownAddress()}${window.location.hash}`).toBe('/app?workspace=ok#/new');
    expect(window.navigation.currentEntry?.key).not.toBe(entry);
    expect(window.history.state).toMatchObject({ preserved: 'value' });
    expect(readManagedHashHistoryEntry(window.history.state)).toEqual({ disposition: 'preview' });

    pushHashWithoutNavigation('#/next', 'permanent');
    expect(readManagedHashHistoryEntry(window.history.state)).toEqual({ disposition: 'permanent' });
  });

  test('an Outline jump only returns a position on Back from that jump', async () => {
    switchBrainScope(brainScopeFromPath('/acme/handbook/'));
    window.history.replaceState(null, '', '/acme/handbook/~/notes.md');
    const positions: unknown[] = [];
    onTestFinished(
      subscribeRoute(
        (_from, _traversed, scroll) => positions.push(scroll?.source),
        (_from, to) => (to === '#/notes.md#first' ? { source: 87 } : undefined),
      ),
    );

    const settles = { timeout: 10_000 };
    pushHashWithoutNavigation('#/notes.md#first', 'permanent');
    pushHashWithoutNavigation('#/other.md', 'preview');
    window.history.back();
    await expect.poll(() => positions, settles).toEqual([undefined]);
    window.history.back();
    await expect.poll(() => positions, settles).toEqual([undefined, 87]);
    window.history.forward();
    await expect.poll(() => positions, settles).toEqual([undefined, 87, undefined]);

    positions.length = 0;
    const openedFromTheList = '/acme/handbook/~/notes.md';
    pageHistory.push(openedFromTheList, newManagedHashEntry(pageHistory.location.state));
    await expect.poll(() => positions, settles).toEqual([undefined]);
    window.history.back();
    await expect.poll(() => positions, settles).toEqual([undefined, undefined]);
  });

  test('showing the page already in the address adds no entry', () => {
    const entry = show('#/current');

    pushHashWithoutNavigation('#/current', 'permanent');

    expect(window.navigation.currentEntry?.key).toBe(entry);
  });

  test('marking the shown entry keeps what it holds, and marking it again changes nothing', () => {
    show('#/current');

    markCurrentHashHistoryEntry();
    const marked: unknown = window.history.state;
    expect(marked).toMatchObject({ preserved: 'value' });
    expect(isManagedHashHistoryState(marked)).toBe(true);

    markCurrentHashHistoryEntry();
    expect(window.history.state).toEqual(marked);
  });

  test('marking during a held Back leaves the destination its own index and key', async () => {
    pushRoute('#/first');
    const destination = pageHistory.location.state;
    pushRoute('#/second');
    let duringBack: unknown;
    onTestFinished(
      pageHistory.block({
        blockerFn: ({ action }) => {
          if (action === 'BACK') {
            markCurrentHashHistoryEntry();
            duringBack = window.history.state;
          }
          return false;
        },
        enableBeforeUnload: false,
      }),
    );

    const back = nextPopState();
    window.history.back();
    await back;
    expect(duringBack).toEqual(destination);
  });

  test.each([
    ['announced', (route: string) => pushRoute(route)],
    ['kept quiet', (route: string) => pushHashWithoutNavigation(route, 'preview')],
  ])(
    'a page %s takes the place of an entry Back skips, and the page after it does not',
    (_how, open) => {
      pushRoute('#/before');
      const { __TSR_index: before } = pageHistory.location.state;
      pushRoute('');
      letBackSkipShownEntry();
      markCurrentHashHistoryEntry();

      open('#/first');
      expect(pageHistory.location.state.__TSR_index).toBe(before + 1);
      open('#/second');
      expect(pageHistory.location.state.__TSR_index).toBe(before + 2);
    },
  );

  test('an entry made from the state of one Back skips is not skipped itself', () => {
    pushRoute('#/before');
    pushRoute('');
    letBackSkipShownEntry();
    pageHistory.push('/app?settings=sync', window.history.state);
    pageHistory.flush();
    const { __TSR_index: settings } = pageHistory.location.state;

    pushRoute('#/after');

    expect(pageHistory.location.state.__TSR_index).toBe(settings + 1);
  });

  test('clearing the page leaves the path and the query in the same entry', () => {
    const entry = show('#/current');

    clearHashWithoutNavigation();

    expect(`${shownAddress()}${window.location.hash}`).toBe('/app?workspace=ok');
    expect(window.navigation.currentEntry?.key).toBe(entry);
    expect(window.history.state).toMatchObject({ preserved: 'value' });
    expect(isManagedHashHistoryState(window.history.state)).toBe(true);
  });
});
