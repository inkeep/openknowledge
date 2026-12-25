import { afterEach, describe, expect, test } from 'vitest';
import {
  consumeHashNavigationSuppression,
  recordAppShellCrashTrip,
  resetTabSessionRestoreSuppression,
  shouldSuppressTabSessionRestore,
} from './tab-session-restore-suppression';

function crash(...messages: string[]): void {
  for (const message of messages) recordAppShellCrashTrip(new Error(message));
}

afterEach(() => {
  resetTabSessionRestoreSuppression();
  consumeHashNavigationSuppression();
});

describe('starting without the last session after the app crashes again the same way', () => {
  test.each([
    { crashes: ['boom'], startsEmpty: false },
    { crashes: ['boom', 'another'], startsEmpty: false },
    { crashes: ['boom', 'boom'], startsEmpty: true },
    { crashes: ['boom', 'boom', 'another'], startsEmpty: false },
    { crashes: ['boom', 'boom', 'another', 'another'], startsEmpty: true },
  ])(
    'after $crashes neither the tabs nor the address come back: $startsEmpty',
    ({ crashes, startsEmpty }) => {
      crash(...crashes);

      expect(shouldSuppressTabSessionRestore()).toBe(startsEmpty);
      expect(consumeHashNavigationSuppression()).toBe(startsEmpty);
    },
  );

  test('skipping the address once leaves the tabs still to be skipped', () => {
    crash('boom', 'boom');

    expect(consumeHashNavigationSuppression()).toBe(true);
    expect(consumeHashNavigationSuppression()).toBe(false);
    expect(shouldSuppressTabSessionRestore()).toBe(true);
  });

  test('once the tabs were skipped, the address is still to be skipped and a new crash counts from one', () => {
    crash('boom', 'boom');
    resetTabSessionRestoreSuppression();

    expect(shouldSuppressTabSessionRestore()).toBe(false);
    expect(consumeHashNavigationSuppression()).toBe(true);

    crash('boom');
    expect(shouldSuppressTabSessionRestore()).toBe(false);
    crash('boom');
    expect(shouldSuppressTabSessionRestore()).toBe(true);
  });
});
