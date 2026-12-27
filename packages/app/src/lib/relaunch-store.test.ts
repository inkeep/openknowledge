import { afterEach, expect, test, vi } from 'vitest';
import {
  getRelaunchInFlightSnapshot,
  installRelaunchStateBridge,
  resetRelaunchStoreForTest,
  subscribeRelaunchInFlight,
} from './relaunch-store';

afterEach(() => {
  resetRelaunchStoreForTest();
  vi.unstubAllGlobals();
});

test.each([
  ['it fails', new Event('relaunch-failed')],
  [
    'somebody calls it off',
    Object.assign(new Event('downloaded'), { version: '9.9.9', relaunchEnded: true }),
  ],
])(
  'the window knows it is relaunching for an update from when that starts until %s',
  (_end, end) => {
    const main = new EventTarget();
    const on = (event: string) => (listener: () => void) => {
      main.addEventListener(event, listener);
      return () => main.removeEventListener(event, listener);
    };
    vi.stubGlobal('window', {
      okDesktop: {
        onUpdateRelaunching: on('relaunching'),
        onUpdateDownloaded: on('downloaded'),
        onUpdateRelaunchFailed: on('relaunch-failed'),
      },
    });
    installRelaunchStateBridge();
    const heard: boolean[] = [];
    subscribeRelaunchInFlight(() => heard.push(getRelaunchInFlightSnapshot()));
    expect(getRelaunchInFlightSnapshot()).toBe(false);

    main.dispatchEvent(new Event('relaunching'));
    main.dispatchEvent(new Event('relaunching'));
    main.dispatchEvent(Object.assign(new Event('downloaded'), { version: null }));
    expect(getRelaunchInFlightSnapshot()).toBe(true);
    main.dispatchEvent(end);

    expect(heard).toEqual([true, false]);
  },
);

test('a browser, which has no updater, still starts', () => {
  vi.stubGlobal('window', {});
  expect(installRelaunchStateBridge).not.toThrow();
});
