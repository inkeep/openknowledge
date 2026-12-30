import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  __resetStartupMarksForTest,
  firstContent,
  onStartupMark,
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
    alone: { pageListReadyMs: LOADED_AT },
    both: { pageListReadyMs: LOADED_AT, firstContentMs: LOADED_AT + 40 },
  },
  {
    name: 'the page first',
    first: firstContent,
    second: pageListReady,
    alone: { firstContentMs: LOADED_AT },
    both: { pageListReadyMs: LOADED_AT + 40, firstContentMs: LOADED_AT },
  },
])(
  '$name: the desktop app hears each mark once, when it happens, with its own time',
  ({ first, second, alone, both }) => {
    const reported: StartupMarks[] = [];
    vi.stubGlobal('window', {
      okDesktop: { startup: { reportMarks: (heard: StartupMarks) => reported.push(heard) } },
    });

    first();
    vi.setSystemTime(LOADED_AT + 40);
    first();
    expect(reported).toEqual([alone]);

    second();
    vi.setSystemTime(LOADED_AT + 90);
    second();
    first();
    expect(reported).toEqual([alone, both]);
  },
);

test('a listener hears a mark whether it subscribes before or after it, with no desktop bridge', () => {
  const before = vi.fn();
  const after = vi.fn();

  onStartupMark(before);
  firstContent();
  expect(before.mock.calls).toEqual([['firstContentMs', LOADED_AT]]);
  vi.setSystemTime(LOADED_AT + 90);
  onStartupMark(after);
  pageListReady();

  expect(after.mock.calls).toEqual([
    ['firstContentMs', LOADED_AT],
    ['pageListReadyMs', LOADED_AT + 90],
  ]);
});

test('the text of a page whose editor depends on the page list counts once the list is there', () => {
  const heard = vi.fn();
  onStartupMark(heard);

  firstContent({ waitsForPageList: true });
  expect(heard).not.toHaveBeenCalled();
  vi.setSystemTime(LOADED_AT + 90);
  pageListReady();

  expect(heard.mock.calls).toEqual([
    ['pageListReadyMs', LOADED_AT + 90],
    ['firstContentMs', LOADED_AT + 90],
  ]);
});

test('a page that waits for the page list of one brain does not count when another brain has its list', () => {
  const heard = vi.fn();
  onStartupMark(heard);

  firstContent({ waitsForPageList: true });
  switchBrainScope({ brainPath: '/acme/notes' });
  pageListReady();

  expect(heard.mock.calls).toEqual([['pageListReadyMs', LOADED_AT]]);
  switchBrainScope({ brainPath: null });
});
