import type { OkDesktopBridge, WindowTarget } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { describe, expect, test } from 'vitest';
import { installDesktopBridgeStandIn } from './desktop-bridge-stand-in.test-helper';

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function member<Name extends keyof OkDesktopBridge>(
  name: Name,
): NonNullable<OkDesktopBridge[Name]> {
  const value = window.okDesktop?.[name];
  if (value === undefined || value === null) throw new Error(`the page sees no ${name} member`);
  return value;
}

const cloudTarget: WindowTarget = {
  kind: 'brain',
  brain: {
    host: 'cloud',
    server: issued(parseCloudServer('https://app.example')),
    brainId: issued(parseCloudBrainId(BRAIN_ID)),
  },
  destination: { kind: 'thread', thread: 't1' },
};

describe('the desktop bridge stand-in', () => {
  test('refuses a request the test gave no answer for, and names it', async () => {
    installDesktopBridgeStandIn({ windowKind: 'main' });

    await expect(member('account').signOut()).rejects.toThrow('account.signOut');
  });

  test('hands the start target once, as main does', async () => {
    const standIn = installDesktopBridgeStandIn({ windowKind: 'main', startTarget: cloudTarget });

    await expect(member('landing').takeStartTarget()).resolves.toEqual(cloudTarget);
    await expect(member('landing').takeStartTarget()).resolves.toBeNull();
    expect(standIn.requests.startTargetTaken).toBe(2);
  });

  test('hands the page a new copy of the endpoint’s value on each read, as the bridge does', () => {
    const value = { state: 'none-yet' } as const;
    installDesktopBridgeStandIn({
      windowKind: 'main',
      localEndpoint: { current: () => value, subscribe: () => () => {} },
    });
    const source = member('shellWindow').localEndpoint;

    const first = source.current();
    const second = source.current();

    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(first).not.toBe(value);
  });
});
