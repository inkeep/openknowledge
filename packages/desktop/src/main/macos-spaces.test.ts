import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createMacosSpaces } from './macos-spaces.ts';

test.for(['darwin', 'win32', 'linux'] as const)(
  'missing addon on %s leaves windows usable',
  (platform, { onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), 'spaces-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const warnings: object[] = [];
    const bridge = createMacosSpaces({
      platform,
      app: { isPackaged: true, getAppPath: () => root },
      resourcesPath: root,
      warn: (record) => warnings.push(record),
    });
    const window = {
      isDestroyed: () => false,
      getNativeWindowHandle: () => {
        throw new Error('not needed');
      },
    };
    expect(bridge.available).toBe(false);
    expect(bridge.canMoveSpaces).toBe(false);
    expect(bridge.captureSpace(window)).toBeNull();
    expect(bridge.isOnActiveSpace(window)).toBeNull();
    expect(bridge.isAssignedToSpace(window)).toBeNull();
    expect(bridge.moveToSpaceUuid(window, { spaceUuid: 'east' })).toEqual({
      outcome: 'unavailable',
    });
    expect(warnings).toEqual(
      platform === 'darwin'
        ? [
            {
              event: 'desktop.macos-spaces.unavailable',
              reason: 'load-failed',
              err: expect.objectContaining({ code: 'MODULE_NOT_FOUND' }),
            },
          ]
        : [],
    );
  },
);

test.for([
  ['packaged', 'app.asar.unpacked/out/native'],
  ['development', 'out/native'],
] as const)(
  'the %s app loads the addon its build stages, and says so when that file is damaged',
  ([layout, staged], { onTestFinished }) => {
    const root = mkdtempSync(join(tmpdir(), 'spaces-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, staged), { recursive: true });
    writeFileSync(join(root, staged, 'macos-spaces.node'), 'damaged');
    const warnings: object[] = [];
    const bridge = createMacosSpaces({
      platform: 'darwin',
      app: { isPackaged: layout === 'packaged', getAppPath: () => root },
      resourcesPath: root,
      warn: (record) => warnings.push(record),
    });
    expect(bridge.available).toBe(false);
    expect(warnings).toEqual([
      expect.objectContaining({ err: expect.objectContaining({ code: 'ERR_DLOPEN_FAILED' }) }),
    ]);
  },
);
