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

test('the window knows it is relaunching for an update from when that starts until it fails', () => {
  const main = new EventTarget();
  const on = (event: string) => (listener: () => void) => {
    main.addEventListener(event, listener);
    return () => main.removeEventListener(event, listener);
  };
  vi.stubGlobal('window', {
    okDesktop: {
      onUpdateRelaunching: on('relaunching'),
      onUpdateRelaunchFailed: on('relaunch-failed'),
    },
  });
  installRelaunchStateBridge();
  const heard: boolean[] = [];
  subscribeRelaunchInFlight(() => heard.push(getRelaunchInFlightSnapshot()));
  expect(getRelaunchInFlightSnapshot()).toBe(false);

  main.dispatchEvent(new Event('relaunching'));
  main.dispatchEvent(new Event('relaunching'));
  main.dispatchEvent(new Event('relaunch-failed'));

  expect(heard).toEqual([true, false]);
});

test('a browser, which has no updater, still starts', () => {
  vi.stubGlobal('window', {});
  expect(installRelaunchStateBridge).not.toThrow();
});
