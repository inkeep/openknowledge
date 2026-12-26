import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  type BrainIdentity,
  type BrainRef,
  brainKey,
  identityOf,
} from '@inkeep/openknowledge-core/names';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OkDesktopWindowKind } from '../../../shared/bridge-contract.ts';
import type { AppWindowId } from '../../app-windows/registry.ts';
import {
  CLOUD_SERVER,
  cloudBrain,
  cloudBrainRef,
  localBrain,
  localBrainRef,
} from '../../landing/references.test-helper.ts';
import { translateEnglish } from '../../menu-translator.ts';
import { createMoveWindows } from './move-windows.ts';

class FakeWindow {
  readonly calls: string[] = [];
  private destroyed = false;
  private readonly closedListeners: Array<() => void> = [];

  private readonly closesWhenAsked: boolean;

  constructor(closesWhenAsked: boolean) {
    this.closesWhenAsked = closesWhenAsked;
  }

  close(): void {
    this.calls.push('close');
    if (this.closesWhenAsked) this.end();
  }

  destroy(): void {
    this.calls.push('destroy');
    this.end();
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  once(_event: 'closed', listener: () => void): void {
    this.closedListeners.push(listener);
  }

  private end(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const listener of this.closedListeners.splice(0)) listener();
  }
}

interface RigWindow {
  readonly id: AppWindowId;
  readonly kind: OkDesktopWindowKind;
  readonly window: FakeWindow;
  readonly webContentsId: number;
}

function moveRig() {
  const windows: RigWindow[] = [];
  const shown = new Map<AppWindowId, { brain: BrainRef; folder: string | null }>();
  const landed: WindowTarget[] = [];
  const landedIn: { window: AppWindowId; target: WindowTarget }[] = [];
  const forgotten: BrainIdentity[] = [];
  const addWindow = (
    kind: OkDesktopWindowKind,
    show?: { brain: BrainRef; folder: string | null },
    closesWhenAsked = true,
  ): RigWindow => {
    const n = windows.length + 1;
    const entry: RigWindow = {
      id: n as AppWindowId,
      kind,
      window: new FakeWindow(closesWhenAsked),
      webContentsId: 100 + n,
    };
    windows.push(entry);
    if (show !== undefined) shown.set(entry.id, show);
    return entry;
  };

  const showMessageBox = vi.fn(async () => ({ response: 0 }));
  const { promise: firstWindowShown, resolve: showFirstWindow } = Promise.withResolvers<void>();
  const moves = createMoveWindows({
    translate: () => translateEnglish,
    showMessageBox,
    firstWindowShown: () => firstWindowShown,
    windowByContents: (webContentsId) =>
      windows.find((entry) => entry.webContentsId === webContentsId),
    shownBrainFolder: (id) => shown.get(id) ?? null,
    windowsShowing: (brain) =>
      windows
        .map((entry) => entry.id)
        .filter((id) => {
          const at = shown.get(id)?.brain;
          return at !== undefined && brainKey(identityOf(at)) === brainKey(brain);
        }),
    land: (target) => landed.push(target),
    landIn: (window, target) => landedIn.push({ window, target }),
    forgetBrain: (brain) => forgotten.push(brain),
  });

  return {
    moves,
    showMessageBox,
    showFirstWindow,
    addWindow,
    landed,
    landedIn,
    forgotten,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the windows a move to the Cloud uses', () => {
  it('offers the existing cloud brain after relaunch and only opens it on request', async () => {
    const rig = moveRig();
    const brain = cloudBrain(1);
    const recovered = {
      projectUrl: cloudBrainBaseUrl(CLOUD_SERVER, brain.brainId),
      projectName: 'Field notes',
    };
    rig.showFirstWindow();
    rig.showMessageBox.mockResolvedValueOnce({ response: 1 });
    await rig.moves.showRecoveredBrain(recovered);
    expect(rig.showMessageBox).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.stringContaining(recovered.projectName),
        buttons: ['Open in cloud', 'Close'],
        cancelId: 1,
      }),
    );
    expect(rig.landed).toEqual([]);

    await rig.moves.showRecoveredBrain(recovered);
    expect(rig.landed).toEqual([{ kind: 'brain', brain }]);
  });

  it('waits until a window is on screen before showing the recovery notice', async () => {
    const rig = moveRig();
    const notice = rig.moves.showRecoveredBrain({
      projectUrl: cloudBrainBaseUrl(CLOUD_SERVER, cloudBrain(1).brainId),
      projectName: 'Field notes',
    });
    await Promise.resolve();
    expect(rig.showMessageBox).not.toHaveBeenCalled();
    rig.showFirstWindow();
    await notice;
    expect(rig.showMessageBox).toHaveBeenCalledOnce();
  });

  it('starts from the folder of the local brain a main window shows, and from nothing else', () => {
    const rig = moveRig();
    const local = rig.addWindow('main', { brain: localBrainRef(1), folder: '/work/notes' });
    const databaseBrain = rig.addWindow('main', { brain: localBrainRef(2), folder: null });
    const cloud = rig.addWindow('main', { brain: cloudBrainRef(3), folder: '/work/synced' });
    const note = rig.addWindow('note', { brain: localBrainRef(1), folder: '/work/notes' });
    const home = rig.addWindow('main');

    expect(rig.moves.localWindow(local.webContentsId)).toEqual({
      projectPath: '/work/notes',
      brainId: localBrain(1).brainId,
    });
    expect(
      [databaseBrain, cloud, note, home].map((entry) => rig.moves.localWindow(entry.webContentsId)),
    ).toEqual([null, null, null, null]);
    expect(rig.moves.localWindow(999)).toBeNull();
    expect(
      [local, databaseBrain, cloud, note, home].map((entry) =>
        rig.moves.atHome(entry.webContentsId),
      ),
    ).toEqual([false, false, false, false, true]);
  });

  it('shows the moved Cloud brain in the main window that ran the move, also when another window on that brain was used last, and opens nothing for an address that names no Cloud brain', async () => {
    const rig = moveRig();
    rig.addWindow('main', { brain: localBrainRef(1), folder: '/work/notes' });
    const moving = rig.addWindow('main', { brain: localBrainRef(1), folder: '/work/notes' });
    rig.addWindow('main');
    const brain = cloudBrain(4);

    const brainUrl = cloudBrainBaseUrl(CLOUD_SERVER, brain.brainId);
    await expect(
      rig.moves.openCloudBrain(brainUrl, moving.webContentsId, localBrain(1).brainId),
    ).resolves.toEqual({
      ok: true,
      projectUrl: brainUrl,
    });
    await expect(
      rig.moves.openCloudBrain('not an address', moving.webContentsId, localBrain(1).brainId),
    ).resolves.toEqual({
      ok: false,
      reason: 'invalid-link',
      message: 'That is not a cloud brain link.',
    });

    expect(rig.landedIn).toEqual([
      { window: moving.id, target: { kind: 'brain', brain, reopenAfterMove: true } },
    ]);
    expect(rig.landed).toEqual([]);
    expect(moving.window.calls).toEqual([]);
  });

  it('shows the moved Cloud brain in a window waiting at its local brain when no window that ran the move is left', async () => {
    const rig = moveRig();
    const brain = cloudBrain(4);
    const brainUrl = cloudBrainBaseUrl(CLOUD_SERVER, brain.brainId);
    rig.addWindow('main');
    const waiting = rig.addWindow('main', { brain: localBrainRef(1), folder: null });

    await rig.moves.openCloudBrain(brainUrl, undefined, localBrain(1).brainId);
    expect(rig.landedIn).toEqual([
      { window: waiting.id, target: { kind: 'brain', brain, reopenAfterMove: true } },
    ]);
    expect(rig.landed).toEqual([]);

    await rig.moves.openCloudBrain(brainUrl, 999, localBrain(2).brainId);
    expect(rig.landed).toEqual([{ kind: 'brain', brain }]);
  });

  it('closes the window that ran the move and resolves once it has closed', async () => {
    const rig = moveRig();
    const moving = rig.addWindow('main', { brain: localBrainRef(1), folder: '/work/notes' });
    const other = rig.addWindow('main', { brain: localBrainRef(2), folder: '/work/other' });

    await rig.moves.closeWindow(moving.webContentsId);

    expect(moving.window.calls).toEqual(['close']);
    expect(moving.window.isDestroyed()).toBe(true);
    expect(other.window.calls).toEqual([]);
    await expect(rig.moves.closeWindow(999)).resolves.toBeUndefined();
  });

  it('destroys a window that does not close when asked, once the grace has passed', async () => {
    vi.useFakeTimers();
    const rig = moveRig();
    const stuck = rig.addWindow('main', { brain: localBrainRef(1), folder: '/work/notes' }, false);

    const closing = rig.moves.closeWindow(stuck.webContentsId);
    expect(stuck.window.calls).toEqual(['close']);
    expect(stuck.window.isDestroyed()).toBe(false);

    await vi.runOnlyPendingTimersAsync();
    await closing;

    expect(stuck.window.calls).toEqual(['close', 'destroy']);
    expect(stuck.window.isDestroyed()).toBe(true);
  });

  it('reopens the local brain in the last used window that shows it, and leaves Home and every other window where it is', async () => {
    const rig = moveRig();
    const brain = localBrain(1);
    rig.addWindow('main');
    await rig.moves.openLocalBrain(brain.brainId);
    expect(rig.landedIn).toEqual([]);

    rig.addWindow('main', { brain: localBrainRef(2), folder: '/work/other' });
    const lastUsed = rig.addWindow('main', { brain: localBrainRef(1), folder: null });
    rig.addWindow('main', { brain: localBrainRef(1), folder: null });
    await rig.moves.openLocalBrain(brain.brainId);

    expect(rig.landedIn).toEqual([
      { window: lastUsed.id, target: { kind: 'brain', brain, reopenAfterMove: true } },
    ]);
    expect(rig.landed).toEqual([]);
  });

  it('forgets only the exact moved device brain', () => {
    const rig = moveRig();
    const moved = localBrain(1);
    rig.moves.forgetLocalRecent(moved.brainId);
    expect(rig.forgotten).toEqual([moved]);
  });
});
