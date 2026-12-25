import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { getCollector } from '../lib/perf/collector';
import { type LandingOutcome, type StartLandingParams, startLanding } from './landing-controller';
import {
  __resetScrollRestoreCoordination,
  getDocScrollState,
  isScrollRestoreSuppressed,
  runScrollNavigation,
} from './scroll-restore-coordination';

const PAGE = 'page.md';
const VIEW = 800;
const SETTLES_MS = 150;
const GIVES_UP_MS = 2000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => {});
  getCollector()?.reset();
  __resetScrollRestoreCoordination();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function land(options: Partial<StartLandingParams> = {}) {
  const container = document.createElement('div');
  const content = document.createElement('div');
  container.style.cssText = `height: ${VIEW}px; overflow: auto; overflow-anchor: auto`;
  content.style.height = '6000px';
  container.append(content);
  document.body.append(container);
  let target = { top: 2000, height: 60 };
  const outcomes: LandingOutcome[] = [];
  const discarded = vi.fn();
  const handle = startLanding({
    documentPath: PAGE,
    container,
    measureTarget: () => target,
    placement: 'top',
    intent: 'toggle',
    grade: 'exact',
    landedMode: 'wysiwyg',
    onOutcome: (outcome) => outcomes.push(outcome),
    onDiscardQueuedTarget: discarded,
    ...options,
  });
  onTestFinished(() => {
    handle.cancel('superseded');
    container.remove();
  });
  return {
    container,
    content,
    outcomes,
    discarded,
    handle,
    moveTarget: (top: number) => {
      target = { top, height: 60 };
    },
    layOut: () => container.dispatchEvent(new Event('contentvisibilityautostatechange')),
  };
}

const marks = (name: string) =>
  (getCollector()?.marks.toArray() ?? [])
    .filter((mark) => mark.name === name)
    .map(({ properties }) => properties);

test('goes to its target at once, holds the page until it settles, then remembers the place', () => {
  const { container, outcomes, handle, discarded } = land({
    transition: { from: 'wysiwyg', to: 'source' },
    landedMode: 'source',
  });
  expect(container.scrollTop).toBe(2000);
  expect(isScrollRestoreSuppressed(PAGE)).toBe(true);
  expect(container.style.overflowAnchor).toBe('none');
  expect(outcomes).toEqual([]);
  expect(marks('ok/mode-switch/transition')).toEqual([
    { from: 'wysiwyg', to: 'source', grade: 'exact' },
  ]);

  vi.advanceTimersByTime(SETTLES_MS);
  handle.cancel('mode-flip');
  expect(outcomes).toEqual([{ status: 'landed', delta: 0 }]);
  expect(marks('ok/landing/land')).toEqual([{ grade: 'exact', delta: 0 }]);
  expect(getDocScrollState(PAGE)).toMatchObject({ offset: 2000, mode: 'source' });
  expect(isScrollRestoreSuppressed(PAGE)).toBe(false);
  expect(container.style.overflowAnchor).toBe('auto');
  expect(discarded).not.toHaveBeenCalled();
});

test('puts the middle of its target in the middle of the view when asked to', () => {
  expect(land({ placement: 'center' }).container.scrollTop).toBe(2030 - VIEW / 2);
});

test('waits for its target to appear and follows it as the page lays out', () => {
  let resized = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      readonly callback: () => void;
      constructor(callback: () => void) {
        this.callback = callback;
      }
      observe() {
        resized = this.callback;
      }
      disconnect() {}
    },
  );
  let ready = false;
  const { container, outcomes, layOut } = land({
    measureTarget: () => (ready ? { top: 3000, height: 60 } : null),
  });
  expect(container.scrollTop).toBe(0);
  expect(isScrollRestoreSuppressed(PAGE)).toBe(true);
  ready = true;
  layOut();
  expect(container.scrollTop).toBe(3000);
  expect(outcomes).toEqual([]);

  const moving = land();
  moving.moveTarget(500);
  moving.layOut();
  expect(moving.container.scrollTop).toBe(500);
  moving.moveTarget(1400);
  resized();
  expect(moving.container.scrollTop).toBe(1400);
});

test.for(['load', 'error'])(
  'waits for media above its target until its %s, then corrects',
  (event) => {
    let ready = false;
    const { container, outcomes, moveTarget } = land({ readyToSettle: () => ready });
    vi.advanceTimersByTime(1100);
    expect(outcomes).toEqual([]);
    expect(isScrollRestoreSuppressed(PAGE)).toBe(true);
    ready = true;
    moveTarget(2500);
    container.dispatchEvent(new Event(event));
    vi.advanceTimersByTime(SETTLES_MS);
    expect(container.scrollTop).toBe(2500);
    expect(outcomes).toEqual([{ status: 'landed', delta: 0 }]);
  },
);

type Landing = ReturnType<typeof land>;
test.for([
  {
    by: 'the wheel',
    end: ({ container }: Landing) => container.dispatchEvent(new Event('wheel')),
    reason: 'user-scroll',
  },
  {
    by: 'a touch',
    end: ({ container }: Landing) => container.dispatchEvent(new Event('touchstart')),
    reason: 'user-scroll',
  },
  {
    by: 'a switch of editor',
    end: ({ handle }: Landing) => handle.cancel('mode-flip'),
    reason: 'mode-flip',
  },
  {
    by: 'a newer landing',
    end: ({ handle }: Landing) => handle.cancel('superseded'),
    reason: 'superseded',
  },
] as const)(
  'ended by $by, it lets go of the page and never moves it again',
  async ({ end, reason }) => {
    const landing = land({ readyToSettle: () => false });
    const { container, content, outcomes, moveTarget, layOut, discarded } = landing;
    end(landing);
    expect(outcomes).toEqual([{ status: 'cancelled', reason }]);
    expect(isScrollRestoreSuppressed(PAGE)).toBe(false);
    expect(discarded).toHaveBeenCalledTimes(reason === 'mode-flip' ? 1 : 0);

    container.scrollTop = 0;
    moveTarget(3000);
    layOut();
    container.dispatchEvent(new Event('load'));
    container.dispatchEvent(new Event('error'));
    content.className = 'mermaid-ready';
    await Promise.resolve();
    vi.advanceTimersByTime(GIVES_UP_MS + 500);
    expect(container.scrollTop).toBe(0);
    expect(outcomes).toHaveLength(1);
    expect(getDocScrollState(PAGE)).toBeUndefined();
  },
);

test('a key pressed elsewhere does not end it', () => {
  const { outcomes } = land();
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }));
  vi.advanceTimersByTime(SETTLES_MS);
  expect(outcomes).toEqual([{ status: 'landed', delta: 0 }]);
});

test.for([
  { why: 'its target never stops moving', options: {}, keepsMoving: true },
  { why: 'its target never appears', options: { measureTarget: () => null }, keepsMoving: false },
  {
    why: 'the media above never arrives',
    options: { readyToSettle: () => false },
    keepsMoving: false,
  },
])('gives up and lets go of the page when $why', ({ options, keepsMoving }) => {
  const { outcomes, moveTarget, layOut } = land(options);
  for (let elapsed = 0; elapsed < GIVES_UP_MS; elapsed += 100) {
    if (keepsMoving) moveTarget(elapsed % 200 === 0 ? 2500 : 1000);
    layOut();
    vi.advanceTimersByTime(100);
  }
  expect(outcomes).toEqual([{ status: 'abandoned', delta: expect.any(Number) }]);
  expect(marks('ok/landing/abandoned')).toEqual([
    { grade: 'exact', target: expect.any(Number), delta: expect.any(Number) },
  ]);
  expect(isScrollRestoreSuppressed(PAGE)).toBe(false);
  expect(getDocScrollState(PAGE)).toBeUndefined();
});

test('gives way to a navigation, whose place then stays', () => {
  const { container, outcomes, moveTarget, layOut, discarded } = land();
  expect(runScrollNavigation('another page', 'outline', () => {})).toBe(true);
  expect(outcomes).toEqual([]);
  expect(
    runScrollNavigation(PAGE, 'outline', () => {
      container.scrollTop = 1189;
    }),
  ).toBe(true);
  moveTarget(400);
  layOut();
  vi.advanceTimersByTime(GIVES_UP_MS);
  expect(container.scrollTop).toBe(1189);
  expect(outcomes).toEqual([{ status: 'cancelled', reason: 'superseded' }]);
  expect(discarded).not.toHaveBeenCalled();
  expect(getDocScrollState(PAGE)).toBeUndefined();
  expect(isScrollRestoreSuppressed(PAGE)).toBe(false);
});

test('a jump to a block refuses other navigation until it has landed', () => {
  const { container, outcomes } = land({ intent: 'jump' });
  const scroll = vi.fn();
  expect(runScrollNavigation(PAGE, 'outline', scroll)).toBe(false);
  expect(scroll).not.toHaveBeenCalled();
  expect(container.scrollTop).toBe(2000);
  vi.advanceTimersByTime(SETTLES_MS);
  expect(outcomes).toEqual([{ status: 'landed', delta: 0 }]);
  expect(runScrollNavigation(PAGE, 'outline', scroll)).toBe(true);
});

test.for([
  { when: 'at its first measurement', first: true, after: 0 },
  { when: 'as it settles', first: false, after: SETTLES_MS },
  { when: 'as it gives up', first: false, after: GIVES_UP_MS },
])('lets go of the page when its editor breaks $when', ({ first, after }) => {
  let broken = first;
  const start = () =>
    land({
      intent: 'jump',
      measureTarget: () => {
        if (broken) throw new Error('the editor is gone');
        return after === GIVES_UP_MS ? null : { top: 2000, height: 60 };
      },
    });
  if (first) {
    expect(start).toThrow('the editor is gone');
  } else {
    const { outcomes } = start();
    broken = true;
    expect(() => vi.advanceTimersByTime(after)).toThrow('the editor is gone');
    expect(outcomes).toEqual([]);
  }
  expect(isScrollRestoreSuppressed(PAGE)).toBe(false);
  expect(runScrollNavigation(PAGE, 'outline', () => {})).toBe(true);
});
