import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import type { PersistedMacosWindowSpatial } from './state-store.ts';

type OwnedWindow = Pick<BrowserWindow, 'isDestroyed' | 'getNativeWindowHandle'>;
type Membership = { readonly assigned: boolean; readonly spaceCount: number };

export type MoveSpaceOutcome = {
  readonly outcome:
    | 'moved'
    | 'already-there'
    | 'not-assigned'
    | 'ineligible'
    | 'target-missing'
    | 'unavailable'
    | 'attempted-unconfirmed';
};

interface NativeSpaces {
  readonly canMoveSpaces: boolean;
  isWindowOnActiveSpace(handle: Buffer): boolean | null;
  captureWindowSpace(handle: Buffer): PersistedMacosWindowSpatial | null;
  isWindowAssignedToSpace(handle: Buffer): Membership | null;
  moveWindowToSpaceUuid(handle: Buffer, spaceUuid: string, displayUuid?: string): MoveSpaceOutcome;
}

export interface MacosSpacesBridge {
  readonly available: boolean;
  readonly canMoveSpaces: boolean;
  isOnActiveSpace(win: OwnedWindow): boolean | null;
  captureSpace(win: OwnedWindow): PersistedMacosWindowSpatial | null;
  isAssignedToSpace(win: OwnedWindow): Membership | null;
  moveToSpaceUuid(win: OwnedWindow, target: PersistedMacosWindowSpatial): MoveSpaceOutcome;
}

const unavailable: MoveSpaceOutcome = { outcome: 'unavailable' };
const disabled: MacosSpacesBridge = {
  available: false,
  canMoveSpaces: false,
  captureSpace: () => null,
  isOnActiveSpace: () => null,
  isAssignedToSpace: () => null,
  moveToSpaceUuid: () => unavailable,
};

export function createMacosSpaces(options: {
  platform: NodeJS.Platform;
  app: { isPackaged: boolean; getAppPath?(): string };
  resourcesPath: string;
  warn(
    record: { event: 'desktop.macos-spaces.unavailable' } & (
      | { reason: 'load-failed'; err: unknown }
      | { reason: 'symbols-missing' }
    ),
  ): void;
}): MacosSpacesBridge {
  if (options.platform !== 'darwin') return disabled;
  const { app, resourcesPath, warn } = options;
  let native: NativeSpaces;
  try {
    const file = 'macos-spaces.node';
    const root = app.isPackaged ? join(resourcesPath, 'app.asar.unpacked') : app.getAppPath?.();
    const path = root && join(root, 'out', 'native', file);
    native = createRequire(import.meta.url)(
      path && (app.isPackaged || existsSync(path))
        ? path
        : join(import.meta.dirname, '../native', file),
    );
  } catch (err) {
    warn({ event: 'desktop.macos-spaces.unavailable', reason: 'load-failed', err });
    return disabled;
  }
  if (!native.canMoveSpaces)
    warn({ event: 'desktop.macos-spaces.unavailable', reason: 'symbols-missing' });
  return {
    available: true,
    canMoveSpaces: native.canMoveSpaces,
    captureSpace: (win) =>
      win.isDestroyed() ? null : native.captureWindowSpace(win.getNativeWindowHandle()),
    isOnActiveSpace: (win) =>
      win.isDestroyed() ? null : native.isWindowOnActiveSpace(win.getNativeWindowHandle()),
    isAssignedToSpace: (win) =>
      win.isDestroyed() ? null : native.isWindowAssignedToSpace(win.getNativeWindowHandle()),
    moveToSpaceUuid(win, { spaceUuid, displayUuid }) {
      if (win.isDestroyed()) return { outcome: 'ineligible' };
      const handle = win.getNativeWindowHandle();
      return displayUuid === undefined
        ? native.moveWindowToSpaceUuid(handle, spaceUuid)
        : native.moveWindowToSpaceUuid(handle, spaceUuid, displayUuid);
    },
  };
}
