import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type RestoreFocusDeps,
  type RevealableWindow,
  recordUpdateRelaunch,
  shouldRevealInactiveNow,
  takeUpdateRelaunch,
  whenWindowRevealed,
} from './restore-focus.ts';
import { type AppState, emptyState, parseAppState, saveAppStateToDir } from './state-store.ts';

function makeTimers(timeoutMs = 8_000): {
  deps: RestoreFocusDeps;
  fireAll: () => void;
  pending: () => number;
} {
  const timers = new Map<number, () => void>();
  let nextId = 1;
  return {
    deps: {
      setTimeout: (cb) => {
        const id = nextId++;
        timers.set(id, cb);
        return id;
      },
      clearTimeout: (handle) => {
        timers.delete(handle as number);
      },
      timeoutMs,
    },
    fireAll: () => {
      const snapshot = [...timers.values()];
      timers.clear();
      for (const cb of snapshot) cb();
    },
    pending: () => timers.size,
  };
}

interface FakeWindow extends RevealableWindow {
  emitShow: () => void;
  emitRestore: () => void;
  destroy: () => void;
}

function makeWindow(opts: { visible?: boolean; destroyed?: boolean } = {}): FakeWindow {
  let visible = opts.visible ?? false;
  let destroyed = opts.destroyed ?? false;
  const listeners = { show: [] as Array<() => void>, restore: [] as Array<() => void> };
  const emit = (event: 'show' | 'restore') => {
    visible = true;
    const snapshot = [...listeners[event]];
    listeners[event].length = 0;
    for (const l of snapshot) l();
  };
  return {
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    once: (event, listener) => {
      listeners[event].push(listener);
    },
    emitShow: () => emit('show'),
    emitRestore: () => emit('restore'),
    destroy: () => {
      destroyed = true;
    },
  };
}

const flush = () => Promise.resolve();

describe('shouldRevealInactiveNow', () => {
  test.each([
    {
      restoreInProgress: false,
      appHasEverBeenActive: false,
      appIsActive: false,
      updateRelaunchQuiet: false,
      expected: false,
    },
    {
      restoreInProgress: false,
      appHasEverBeenActive: false,
      appIsActive: true,
      updateRelaunchQuiet: false,
      expected: false,
    },
    {
      restoreInProgress: false,
      appHasEverBeenActive: true,
      appIsActive: false,
      updateRelaunchQuiet: false,
      expected: false,
    },
    {
      restoreInProgress: false,
      appHasEverBeenActive: true,
      appIsActive: true,
      updateRelaunchQuiet: false,
      expected: false,
    },
    {
      restoreInProgress: true,
      appHasEverBeenActive: false,
      appIsActive: false,
      updateRelaunchQuiet: false,
      expected: false,
    },
    {
      restoreInProgress: true,
      appHasEverBeenActive: false,
      appIsActive: true,
      updateRelaunchQuiet: false,
      expected: false,
    },
    {
      restoreInProgress: true,
      appHasEverBeenActive: true,
      appIsActive: false,
      updateRelaunchQuiet: false,
      expected: true,
    },
    {
      restoreInProgress: true,
      appHasEverBeenActive: true,
      appIsActive: true,
      updateRelaunchQuiet: false,
      expected: false,
    },
    {
      restoreInProgress: false,
      appHasEverBeenActive: false,
      appIsActive: false,
      updateRelaunchQuiet: true,
      expected: true,
    },
    {
      restoreInProgress: false,
      appHasEverBeenActive: false,
      appIsActive: true,
      updateRelaunchQuiet: true,
      expected: false,
    },
    {
      restoreInProgress: false,
      appHasEverBeenActive: true,
      appIsActive: false,
      updateRelaunchQuiet: true,
      expected: false,
    },
    {
      restoreInProgress: false,
      appHasEverBeenActive: true,
      appIsActive: true,
      updateRelaunchQuiet: true,
      expected: false,
    },
    {
      restoreInProgress: true,
      appHasEverBeenActive: false,
      appIsActive: false,
      updateRelaunchQuiet: true,
      expected: true,
    },
    {
      restoreInProgress: true,
      appHasEverBeenActive: false,
      appIsActive: true,
      updateRelaunchQuiet: true,
      expected: false,
    },
    {
      restoreInProgress: true,
      appHasEverBeenActive: true,
      appIsActive: false,
      updateRelaunchQuiet: true,
      expected: true,
    },
    {
      restoreInProgress: true,
      appHasEverBeenActive: true,
      appIsActive: true,
      updateRelaunchQuiet: true,
      expected: false,
    },
  ])(
    'restore=$restoreInProgress everActive=$appHasEverBeenActive active=$appIsActive quiet=$updateRelaunchQuiet → $expected',
    ({ expected, ...state }) => {
      expect(shouldRevealInactiveNow(state)).toBe(expected);
    },
  );

  test('a restore that has never been frontmost reveals normally, not quietly', () => {
    expect(
      shouldRevealInactiveNow({
        restoreInProgress: true,
        appHasEverBeenActive: false,
        appIsActive: false,
        updateRelaunchQuiet: false,
      }),
    ).toBe(false);
  });
});

describe('whenWindowRevealed', () => {
  test('resolves immediately when already visible', async () => {
    const { deps, pending } = makeTimers();
    await whenWindowRevealed(makeWindow({ visible: true }), deps);
    expect(pending()).toBe(0);
  });

  test('resolves immediately when destroyed', async () => {
    const { deps, pending } = makeTimers();
    await whenWindowRevealed(makeWindow({ destroyed: true }), deps);
    expect(pending()).toBe(0);
  });

  test('resolves on show and clears the safety timer', async () => {
    const { deps, pending } = makeTimers();
    const win = makeWindow();
    let resolved = false;
    const p = whenWindowRevealed(win, deps).then(() => {
      resolved = true;
    });
    expect(pending()).toBe(1);
    win.emitShow();
    await p;
    expect(resolved).toBe(true);
    expect(pending()).toBe(0);
  });

  test('resolves when a minimized window is restored, and clears the safety timer', async () => {
    const { deps, pending } = makeTimers();
    const win = makeWindow();
    let resolved = false;
    const p = whenWindowRevealed(win, deps).then(() => {
      resolved = true;
    });
    await flush();
    expect(resolved).toBe(false);
    win.emitRestore();
    await p;
    expect(resolved).toBe(true);
    expect(pending()).toBe(0);
  });

  test('resolves via the safety timeout when show never fires', async () => {
    const { deps, fireAll } = makeTimers();
    const win = makeWindow();
    let resolved = false;
    const p = whenWindowRevealed(win, deps).then(() => {
      resolved = true;
    });
    await flush();
    expect(resolved).toBe(false);
    fireAll();
    await p;
    expect(resolved).toBe(true);
  });
});

describe('first restored window after an update relaunch', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function relaunch(state: AppState): AppState {
    const dir = mkdtempSync(join(tmpdir(), 'ok-restore-focus-'));
    dirs.push(dir);
    expect(saveAppStateToDir(dir, state)).toBe(true);
    const loaded = parseAppState(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')));
    if (loaded === null) throw new Error('state.json did not parse');
    return loaded;
  }

  function bootRevealsFirstWindowInactive(state: AppState): { inactive: boolean; state: AppState } {
    const taken = takeUpdateRelaunch(state, () => true);
    return {
      state: taken.state,
      inactive: shouldRevealInactiveNow({
        restoreInProgress: true,
        appHasEverBeenActive: false,
        appIsActive: false,
        updateRelaunchQuiet: taken.relaunchedForUpdate,
      }),
    };
  }

  const withSnapshot: AppState = {
    ...emptyState(),
    pendingWindowRestore: [{ kind: 'project', projectPath: '/Users/me/notes' }],
  };

  test('an update relaunch reveals its first restored window inactive', () => {
    expect(
      bootRevealsFirstWindowInactive(relaunch(recordUpdateRelaunch(withSnapshot))).inactive,
    ).toBe(true);
  });

  test('a cold launch with no update relaunch comes to the front', () => {
    expect(bootRevealsFirstWindowInactive(relaunch(withSnapshot)).inactive).toBe(false);
  });

  test('the launch after the update relaunch comes to the front again', () => {
    const afterUpdate = bootRevealsFirstWindowInactive(
      relaunch(recordUpdateRelaunch(withSnapshot)),
    );
    expect(afterUpdate.inactive).toBe(true);
    const nextLaunch = bootRevealsFirstWindowInactive(relaunch(afterUpdate.state));
    expect(nextLaunch.inactive).toBe(false);
  });

  test('a person who brings the app forward during the restore gets later windows in front', () => {
    expect(
      shouldRevealInactiveNow({
        restoreInProgress: true,
        appHasEverBeenActive: true,
        appIsActive: true,
        updateRelaunchQuiet: true,
      }),
    ).toBe(false);
  });

  test('an update relaunch that opens the Navigator or the last brain instead reveals it inactive', () => {
    const taken = takeUpdateRelaunch(relaunch(recordUpdateRelaunch(withSnapshot)), () => true);
    expect(
      shouldRevealInactiveNow({
        restoreInProgress: false,
        appHasEverBeenActive: false,
        appIsActive: false,
        updateRelaunchQuiet: taken.relaunchedForUpdate,
      }),
    ).toBe(true);
  });

  test('taking the flag clears it in state.json, so the next launch comes to the front', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-restore-focus-'));
    dirs.push(dir);
    const readDisk = (): AppState => {
      const loaded = parseAppState(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')));
      if (loaded === null) throw new Error('state.json did not parse');
      return loaded;
    };
    expect(saveAppStateToDir(dir, recordUpdateRelaunch(withSnapshot))).toBe(true);
    const taken = takeUpdateRelaunch(readDisk(), (next) => saveAppStateToDir(dir, next));
    expect(taken.relaunchedForUpdate).toBe(true);
    expect(readDisk().relaunchedForUpdate).toBe(false);
  });
});
