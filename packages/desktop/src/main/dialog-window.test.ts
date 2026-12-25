import { describe, expect, test } from 'vitest';
import { type DialogWindow, windowInSight, windowToBringForward } from './dialog-window.ts';

interface Shown {
  readonly visible?: boolean;
  readonly minimized?: boolean;
  readonly crashed?: boolean;
  readonly loading?: boolean;
  readonly destroyed?: boolean;
}

function appWindow({
  visible = true,
  minimized = false,
  crashed = false,
  loading = false,
  destroyed = false,
}: Shown = {}): DialogWindow {
  return {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isMinimized: () => minimized,
    webContents: { isCrashed: () => crashed, isLoading: () => loading },
  };
}

const unableToShow: readonly [string, Shown][] = [
  ['crashed', { crashed: true }],
  ['still loading', { loading: true }],
  ['closed', { destroyed: true }],
];

describe('the window an uninvited dialog opens in', () => {
  test('is the one used last among those in sight', () => {
    const [first, second] = [appWindow(), appWindow()];
    expect(windowInSight([first, second])).toBe(first);
  });

  test.each([
    ['hidden', { visible: false }] as const,
    ['minimized', { minimized: true }] as const,
    ...unableToShow,
  ])('is never a %s one, even the one used last', (_state, shown) => {
    const inSight = appWindow();
    expect(windowInSight([appWindow(shown), inSight])).toBe(inSight);
    expect(windowInSight([appWindow(shown)])).toBeUndefined();
  });
});

describe('the window a chosen menu command brings forward for its dialog', () => {
  test('is one in sight before one used later that is not', () => {
    const inSight = appWindow();
    expect(windowToBringForward([appWindow({ minimized: true }), inSight])).toBe(inSight);
  });

  test('is the minimized one used last when none is in sight', () => {
    const used = appWindow({ minimized: true });
    expect(windowToBringForward([used, appWindow({ minimized: true })])).toBe(used);
  });

  test.each(unableToShow)('is never a %s one', (_state, shown) => {
    expect(windowToBringForward([appWindow(shown)])).toBeUndefined();
  });
});
