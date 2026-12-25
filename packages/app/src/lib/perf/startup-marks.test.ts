import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  __resetStartupMarksForTest,
  firstContent,
  onFirstContent,
  pageListReady,
  type StartupMarks,
} from './startup-marks';

const LOADED_AT = Date.UTC(2026, 11, 3, 15, 0, 0);

beforeEach(() => {
  __resetStartupMarksForTest();
  vi.useFakeTimers({ toFake: ['Date'], now: LOADED_AT });
});

afterEach(() => {
  __resetStartupMarksForTest();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test.for([
  {
    name: 'the page list first',
    first: pageListReady,
    second: firstContent,
    marks: { pageListReadyMs: LOADED_AT, firstContentMs: LOADED_AT + 40 },
  },
  {
    name: 'the page first',
    first: firstContent,
    second: pageListReady,
    marks: { pageListReadyMs: LOADED_AT + 40, firstContentMs: LOADED_AT + 40 },
  },
])(
  '$name: the desktop app hears once, when both are there, and first content is the later of the two',
  ({ first, second, marks }) => {
    const reported: StartupMarks[] = [];
    vi.stubGlobal('window', {
      okDesktop: { startup: { reportMarks: (heard: StartupMarks) => reported.push(heard) } },
    });

    first();
    vi.setSystemTime(LOADED_AT + 40);
    first();
    expect(reported).toEqual([]);

    second();
    vi.setSystemTime(LOADED_AT + 90);
    second();
    first();
    expect(reported).toEqual([marks]);
  },
);

test('a listener hears the marks whether it subscribes before or after first content, with no desktop bridge', () => {
  const before = vi.fn();
  const after = vi.fn();

  onFirstContent(before);
  pageListReady();
  expect(before).not.toHaveBeenCalled();
  firstContent();
  vi.setSystemTime(LOADED_AT + 90);
  firstContent();
  onFirstContent(after);

  const marks = { pageListReadyMs: LOADED_AT, firstContentMs: LOADED_AT };
  expect(before.mock.calls).toEqual([[marks]]);
  expect(after.mock.calls).toEqual([[marks]]);
});
