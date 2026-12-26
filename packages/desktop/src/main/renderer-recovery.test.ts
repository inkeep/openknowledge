import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, type Mock, test, vi } from 'vitest';
import {
  createRendererRecovery,
  type RecoverableWebContents,
  type RecoveryAnswer,
  type RendererRecovery,
  type RendererRecoveryDeps,
  type RenderProcessGoneDetails,
} from './renderer-recovery.ts';

interface MockContents extends RecoverableWebContents {
  reload: Mock<RecoverableWebContents['reload']>;
  markDestroyed: () => void;
  showPageOfProcess: (pid: number) => void;
}

let nextContentsId = 1;

function makeContents(): MockContents {
  let destroyed = false;
  let pid = 0;
  return {
    id: nextContentsId++,
    reload: vi.fn(() => {}),
    isDestroyed: () => destroyed,
    getOSProcessId: () => pid,
    showPageOfProcess: (shown) => {
      pid = shown;
    },
    markDestroyed: () => {
      destroyed = true;
    },
  };
}

interface LogLine {
  level: 'info' | 'warn';
  obj: Record<string, unknown>;
  msg: string;
}

interface CapturedPrompt {
  contents: RecoverableWebContents;
  info: Parameters<RendererRecoveryDeps['promptManualRecovery']>[1];
}

interface Rig {
  recovery: RendererRecovery;
  prompts: CapturedPrompt[];
  logs: LogLine[];
  advance: (ms: number) => void;
  setAppEnding: (ending: boolean) => void;
  drainDeferred: () => void;
  settlePrompts: (answer?: RecoveryAnswer) => Promise<void>;
}

function makeRig(opts?: {
  loopWindowMs?: number;
  maxAutoReloads?: number;
  maxLifetimeAutoReloads?: number;
}): Rig {
  let clockMs = Date.parse('2026-08-03T17:54:19.000Z');
  let appEnding = false;
  const prompts: CapturedPrompt[] = [];
  const logs: LogLine[] = [];
  const pendingPrompts: Array<(answer: RecoveryAnswer) => void> = [];
  const deferred: Array<() => void> = [];
  const record = (level: 'info' | 'warn') => (obj: Record<string, unknown>, msg: string) => {
    logs.push({ level, obj, msg });
  };
  const recovery = createRendererRecovery({
    now: () => clockMs,
    logger: { info: record('info'), warn: record('warn') },
    appEnding: () => appEnding,
    reload: (contents) => contents.reload(),
    defer: (fn) => {
      deferred.push(fn);
    },
    promptManualRecovery: (contents, info) => {
      prompts.push({ contents, info });
      return new Promise<RecoveryAnswer>((resolve) => {
        pendingPrompts.push(resolve);
      });
    },
    ...opts,
  });
  return {
    recovery,
    prompts,
    logs,
    advance: (ms: number) => {
      clockMs += ms;
      vi.advanceTimersByTime(ms);
    },
    setAppEnding: (ending) => {
      appEnding = ending;
    },
    drainDeferred: () => {
      for (const fn of deferred.splice(0)) fn();
    },
    settlePrompts: async (answer = 'reload') => {
      for (const resolve of pendingPrompts.splice(0)) resolve(answer);
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

const crashed: RenderProcessGoneDetails = { reason: 'crashed', exitCode: 5 };
const killed: RenderProcessGoneDetails = { reason: 'killed', exitCode: 15 };

const APP_QUIT_FOLLOWS_WITHIN_MS = 6_000;
const PAGE_BACK_WITHIN_MS = 15_000;
const CLICK_SETTLED_MS = 1_000;
const MOST_OF_THE_PAUSE_MS = 300;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  return () => {
    vi.useRealTimers();
  };
});

describe('renderer crash recovery', () => {
  test('reloads a crashed renderer exactly once', () => {
    const rig = makeRig();
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(1);
    expect(rig.prompts).toHaveLength(0);
  });

  test('the reload never runs on the caller stack', () => {
    const rig = makeRig();
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);

    expect(contents.reload).not.toHaveBeenCalled();

    rig.drainDeferred();
    expect(contents.reload).toHaveBeenCalledTimes(1);
  });

  test('a window closed during the deferral gap is not reloaded, and says so', () => {
    const rig = makeRig();
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    contents.markDestroyed();
    rig.drainDeferred();

    expect(contents.reload).not.toHaveBeenCalled();
    expect(rig.logs.some((l) => l.obj.event === 'renderer-recovery.reload-abandoned')).toBe(true);
  });

  test.each([['oom' as const], ['launch-failed' as const], ['integrity-failure' as const]])(
    'reloads on abnormal reason %s',
    (reason) => {
      const rig = makeRig();
      const contents = makeContents();

      rig.recovery.handleRenderProcessGone(contents, { reason, exitCode: 1 });
      rig.drainDeferred();

      expect(contents.reload).toHaveBeenCalledTimes(1);
    },
  );

  test('leaves a page alone that Chromium evicted for memory, but logs it', () => {
    const rig = makeRig();
    const contents = makeContents();
    rig.recovery.pageLoaded(contents);

    rig.recovery.handleRenderProcessGone(contents, { reason: 'memory-eviction', exitCode: 0 });
    rig.advance(PAGE_BACK_WITHIN_MS);
    rig.drainDeferred();

    expect(contents.reload).not.toHaveBeenCalled();
    expect(rig.prompts).toHaveLength(0);
    const ignored = rig.logs.find((l) => l.obj.event === 'renderer-recovery.ignored');
    expect(ignored).toMatchObject({
      level: 'warn',
      obj: { reason: 'memory-eviction', contentsId: contents.id },
    });
  });

  test.each([['clean-exit' as const], ['killed' as const], ['abnormal-exit' as const]])(
    'brings a loaded page back that ended as %s, once a quit would have shown itself',
    (reason) => {
      const rig = makeRig();
      const contents = makeContents();
      rig.recovery.pageLoaded(contents);

      rig.recovery.handleRenderProcessGone(contents, { reason, exitCode: 0 });
      rig.advance(APP_QUIT_FOLLOWS_WITHIN_MS);
      rig.drainDeferred();
      expect(contents.reload).not.toHaveBeenCalled();

      rig.advance(PAGE_BACK_WITHIN_MS - APP_QUIT_FOLLOWS_WITHIN_MS);
      rig.drainDeferred();
      expect(contents.reload).toHaveBeenCalledTimes(1);
      expect(rig.prompts).toHaveLength(0);
    },
  );

  test('a page that came back another way during the wait is not reloaded again', () => {
    const rig = makeRig();
    const contents = makeContents();
    rig.recovery.pageLoaded(contents);

    rig.recovery.handleRenderProcessGone(contents, killed);
    contents.showPageOfProcess(4321);
    rig.advance(PAGE_BACK_WITHIN_MS);
    rig.drainDeferred();

    expect(contents.reload).not.toHaveBeenCalled();
  });

  test('an ending app gets no page back, and a cancelled quit does', () => {
    const rig = makeRig();
    const contents = makeContents();
    rig.recovery.pageLoaded(contents);

    rig.recovery.handleRenderProcessGone(contents, killed);
    rig.setAppEnding(true);
    rig.advance(10 * PAGE_BACK_WITHIN_MS);
    rig.drainDeferred();
    expect(contents.reload).not.toHaveBeenCalled();

    rig.setAppEnding(false);
    rig.advance(PAGE_BACK_WITHIN_MS);
    rig.drainDeferred();
    expect(contents.reload).toHaveBeenCalledTimes(1);
  });

  test('a page that was about to come back when the app began to end stays away, and returns if the app stays', () => {
    const rig = makeRig();
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.setAppEnding(true);
    rig.drainDeferred();
    rig.advance(10 * PAGE_BACK_WITHIN_MS);
    expect(contents.reload).not.toHaveBeenCalled();

    rig.setAppEnding(false);
    rig.advance(PAGE_BACK_WITHIN_MS);
    expect(contents.reload).toHaveBeenCalledTimes(1);
    expect(rig.prompts).toHaveLength(0);
  });

  test('Reload in the question brings the page back at once, or after a quit that was cancelled', async () => {
    const rig = makeRig();
    const [staying, quitting] = [makeContents(), makeContents()];
    for (const contents of [staying, quitting]) {
      rig.recovery.handleRenderProcessGone(contents, crashed);
      rig.drainDeferred();
      rig.recovery.handleRenderProcessGone(contents, crashed);
      contents.reload.mockClear();
      rig.setAppEnding(contents === quitting);
      await rig.settlePrompts('reload');
    }
    rig.advance(10 * PAGE_BACK_WITHIN_MS);
    expect(staying.reload).toHaveBeenCalledTimes(1);
    expect(quitting.reload).not.toHaveBeenCalled();

    rig.setAppEnding(false);
    rig.advance(PAGE_BACK_WITHIN_MS);
    expect(quitting.reload).toHaveBeenCalledTimes(1);
  });

  test('the log tells a page that was back already from an app that was ending', () => {
    const loggedAfterTheWait = (during: (rig: Rig, contents: MockContents) => void) => {
      const rig = makeRig();
      const contents = makeContents();
      rig.recovery.pageLoaded(contents);
      rig.recovery.handleRenderProcessGone(contents, killed);
      during(rig, contents);
      rig.advance(10 * PAGE_BACK_WITHIN_MS);
      return rig.logs.slice(1).map((line) => line.obj.event);
    };

    expect(loggedAfterTheWait((_rig, contents) => contents.showPageOfProcess(4321))).toEqual([
      'renderer-recovery.page-already-back',
    ]);
    expect(loggedAfterTheWait((rig) => rig.setAppEnding(true))).toEqual([
      'renderer-recovery.app-ending',
    ]);
  });

  test('a window closed during the wait is not reloaded', () => {
    const rig = makeRig();
    const contents = makeContents();
    rig.recovery.pageLoaded(contents);

    rig.recovery.handleRenderProcessGone(contents, killed);
    contents.markDestroyed();
    rig.recovery.dispose(contents);
    rig.advance(PAGE_BACK_WITHIN_MS);
    rig.drainDeferred();

    expect(contents.reload).not.toHaveBeenCalled();
  });

  test('a crash after the page came back takes over from the wait instead of counting twice', () => {
    const rig = makeRig();
    const contents = makeContents();
    rig.recovery.pageLoaded(contents);

    rig.recovery.handleRenderProcessGone(contents, killed);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.advance(PAGE_BACK_WITHIN_MS);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(1);
    expect(rig.prompts).toHaveLength(0);
  });

  test('a page that ends without a crash again within the minute leads to the question', () => {
    const rig = makeRig({ loopWindowMs: 60_000 });
    const contents = makeContents();
    rig.recovery.pageLoaded(contents);

    rig.recovery.handleRenderProcessGone(contents, killed);
    rig.advance(PAGE_BACK_WITHIN_MS);
    rig.drainDeferred();
    rig.recovery.handleRenderProcessGone(contents, killed);
    rig.advance(PAGE_BACK_WITHIN_MS);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(1);
    expect(rig.prompts.map((p) => p.contents)).toEqual([contents]);
  });

  test.each([
    ['clean-exit' as const],
    ['killed' as const],
    ['abnormal-exit' as const],
    ['memory-eviction' as const],
  ])('reloads a window whose first page had not loaded yet when it ended as %s', (reason) => {
    const rig = makeRig();
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, { reason, exitCode: 0 });
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(1);
  });

  test('an async prompt rejection clears the flag and leaves a log line', async () => {
    const logs: LogLine[] = [];
    const record = (level: 'info' | 'warn') => (obj: Record<string, unknown>, msg: string) => {
      logs.push({ level, obj, msg });
    };
    let clockMs = 0;
    let calls = 0;
    const recovery = createRendererRecovery({
      now: () => clockMs,
      logger: { info: record('info'), warn: record('warn') },
      appEnding: () => false,
      reload: (contents) => contents.reload(),
      defer: (fn) => {
        fn();
      },
      promptManualRecovery: () => {
        calls += 1;
        return Promise.reject(new Error('dialog subsystem unavailable'));
      },
    });
    const contents = makeContents();

    recovery.handleRenderProcessGone(contents, crashed);
    clockMs += 1_000;
    recovery.handleRenderProcessGone(contents, crashed);
    await Promise.resolve();
    await Promise.resolve();

    expect(logs.some((l) => l.obj.event === 'renderer-recovery.prompt-failed')).toBe(true);

    clockMs += 1_000;
    recovery.handleRenderProcessGone(contents, crashed);
    expect(calls).toBe(2);
  });

  test('a repeat crash inside the loop window prompts instead of reloading again', () => {
    const rig = makeRig({ loopWindowMs: 60_000 });
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();
    expect(contents.reload).toHaveBeenCalledTimes(1);

    rig.advance(5_000);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(1);
    expect(rig.prompts.map((p) => p.contents)).toEqual([contents]);
  });

  test('a crash exactly at the loop-window boundary is still inside the window', () => {
    const rig = makeRig({ loopWindowMs: 60_000 });
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.advance(60_000);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(1);
    expect(rig.prompts).toHaveLength(1);
  });

  test('a crash after the loop window elapses is a fresh incident and reloads again', () => {
    const rig = makeRig({ loopWindowMs: 60_000 });
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.advance(60_001);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(2);
    expect(rig.prompts).toHaveLength(0);
  });

  test('the lifetime cap stops a renderer that dies just outside the window forever', () => {
    const rig = makeRig({ loopWindowMs: 60_000, maxLifetimeAutoReloads: 3 });
    const contents = makeContents();

    for (let i = 0; i < 3; i++) {
      rig.recovery.handleRenderProcessGone(contents, crashed);
      rig.advance(60_001);
    }
    rig.drainDeferred();
    expect(contents.reload).toHaveBeenCalledTimes(3);
    expect(rig.prompts).toHaveLength(0);

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(3);
    expect(rig.prompts).toHaveLength(1);
    expect(rig.logs.some((l) => l.obj.exhausted === 'lifetime')).toBe(true);
  });

  test('only one recovery prompt is open per webContents at a time', async () => {
    const rig = makeRig({ loopWindowMs: 60_000 });
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.advance(1_000);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.advance(1_000);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(rig.prompts).toHaveLength(1);
    expect(rig.logs.some((l) => l.obj.event === 'renderer-recovery.prompt-suppressed')).toBe(true);

    await rig.settlePrompts();
    rig.advance(1_000);
    rig.recovery.handleRenderProcessGone(contents, crashed);

    expect(rig.prompts).toHaveLength(2);
  });

  test('an open prompt suppresses auto-reload across a loop-window rollover', async () => {
    const rig = makeRig({ loopWindowMs: 60_000 });
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.advance(1_000);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();
    expect(rig.prompts).toHaveLength(1);
    expect(contents.reload).toHaveBeenCalledTimes(1);

    rig.advance(60_001);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(1);
    expect(rig.prompts).toHaveLength(1);

    await rig.settlePrompts('declined');
    rig.advance(1_000);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(2);
  });

  test('maxAutoReloads above 1 allows that many silent reloads before prompting', () => {
    const rig = makeRig({ loopWindowMs: 60_000, maxAutoReloads: 2 });
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.advance(1_000);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.advance(1_000);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(2);
    expect(rig.prompts).toHaveLength(1);
  });

  test('passes the crash context to the prompt', () => {
    const rig = makeRig({ loopWindowMs: 60_000 });
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();
    rig.advance(1_000);
    rig.recovery.handleRenderProcessGone(contents, crashed);

    expect(rig.prompts[0]?.info).toMatchObject({
      reason: 'crashed',
      exitCode: 5,
      crashesInWindow: 2,
      lifetimeAutoReloads: 1,
      contentsId: contents.id,
    });
  });

  test('never reloads a destroyed webContents', () => {
    const rig = makeRig();
    const contents = makeContents();
    contents.markDestroyed();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(contents.reload).not.toHaveBeenCalled();
    expect(rig.prompts).toHaveLength(0);
  });

  test('a reload that throws is contained, not propagated', () => {
    const rig = makeRig();
    const contents = makeContents();
    contents.reload.mockImplementation(() => {
      throw new Error('Object has been destroyed');
    });

    rig.recovery.handleRenderProcessGone(contents, crashed);
    expect(() => rig.drainDeferred()).not.toThrow();

    expect(rig.logs.some((l) => l.obj.event === 'renderer-recovery.reload-failed')).toBe(true);
    expect(rig.prompts).toHaveLength(0);
  });

  test('a prompt that throws synchronously is contained and clears the pending flag', () => {
    let calls = 0;
    const logs: LogLine[] = [];
    const record = (level: 'info' | 'warn') => (obj: Record<string, unknown>, msg: string) => {
      logs.push({ level, obj, msg });
    };
    let clockMs = 0;
    const recovery = createRendererRecovery({
      now: () => clockMs,
      logger: { info: record('info'), warn: record('warn') },
      appEnding: () => false,
      reload: (contents) => contents.reload(),
      defer: (fn) => {
        fn();
      },
      promptManualRecovery: () => {
        calls += 1;
        throw new Error('dialog subsystem unavailable');
      },
    });
    const contents = makeContents();

    recovery.handleRenderProcessGone(contents, crashed);
    clockMs += 1_000;
    expect(() => recovery.handleRenderProcessGone(contents, crashed)).not.toThrow();
    expect(logs.some((l) => l.obj.event === 'renderer-recovery.prompt-failed')).toBe(true);

    clockMs += 1_000;
    recovery.handleRenderProcessGone(contents, crashed);
    expect(calls).toBe(2);
  });

  test('tracks each webContents independently', () => {
    const rig = makeRig();
    const first = makeContents();
    const second = makeContents();

    rig.recovery.handleRenderProcessGone(first, crashed);
    rig.recovery.handleRenderProcessGone(first, crashed);
    rig.recovery.handleRenderProcessGone(second, crashed);
    rig.drainDeferred();

    expect(first.reload).toHaveBeenCalledTimes(1);
    expect(second.reload).toHaveBeenCalledTimes(1);
    expect(rig.prompts.map((p) => p.contents)).toEqual([first]);
  });

  test('dispose releases per-contents state', () => {
    const rig = makeRig();
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();
    expect(rig.prompts).toHaveLength(1);

    rig.recovery.dispose(contents);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    expect(contents.reload).toHaveBeenCalledTimes(2);
    expect(rig.prompts).toHaveLength(1);
  });

  test('logs the reload and the loop detection with the crash reason', () => {
    const rig = makeRig();
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    const events = rig.logs.map((l) => l.obj.event);
    expect(events).toContain('renderer-recovery.reloading');
    expect(events).toContain('renderer-recovery.loop-detected');
    for (const line of rig.logs) {
      expect(line.obj.reason).toBe('crashed');
      expect(line.obj.contentsId).toBe(contents.id);
    }
  });

  test('the reloading log reports the post-increment counters', () => {
    const rig = makeRig();
    const contents = makeContents();

    rig.recovery.handleRenderProcessGone(contents, crashed);
    rig.drainDeferred();

    const reloading = rig.logs.find((l) => l.obj.event === 'renderer-recovery.reloading');
    expect(reloading?.obj).toMatchObject({ autoReloads: 1, lifetimeAutoReloads: 1 });
  });
});

describe('a window whose page is gone and was not reloaded', () => {
  const closeEvent = () => new Event('close', { cancelable: true });

  function deadWindow(rig: Rig, end: RenderProcessGoneDetails = crashed) {
    const contents = makeContents();
    const destroy = vi.fn();
    let focused = true;
    const window = Object.assign(new EventEmitter(), {
      webContents: contents,
      isDestroyed: () => destroy.mock.calls.length > 0,
      isFocused: () => focused,
      destroy,
    });
    const leave = () => {
      focused = false;
      window.emit('blur');
    };
    const comeBack = () => {
      focused = true;
      window.emit('focus');
    };
    rig.recovery.watchWindow(window);
    rig.recovery.pageLoaded(contents);
    for (let ends = 0; ends < 2; ends += 1) {
      rig.recovery.handleRenderProcessGone(contents, end);
      rig.advance(PAGE_BACK_WITHIN_MS);
      rig.drainDeferred();
    }
    return { contents, window, destroy, leave, comeBack };
  }

  test.each([
    ['crashed', crashed],
    ['was ended without a crash', killed],
  ])(
    'asks again each time the person leaves a window that %s and comes back, and not when the question itself closes',
    async (_how, end) => {
      const rig = makeRig();
      const { leave, comeBack } = deadWindow(rig, end);
      const asked = () => {
        rig.advance(CLICK_SETTLED_MS);
        return rig.prompts.length;
      };
      leave();
      await rig.settlePrompts('declined');
      comeBack();
      expect(asked()).toBe(1);

      leave();
      comeBack();
      comeBack();
      expect(asked()).toBe(2);

      leave();
      await rig.settlePrompts('declined');
      comeBack();
      expect(asked()).toBe(2);
      leave();
      comeBack();
      expect(asked()).toBe(3);
    },
  );

  test('does not ask somebody who only passed through, whose page came back, or who chose to reload', async () => {
    const passing = makeRig();
    const passed = deadWindow(passing);
    await passing.settlePrompts('declined');
    passed.leave();
    passed.comeBack();
    passed.leave();
    passing.advance(CLICK_SETTLED_MS);
    expect(passing.prompts).toHaveLength(1);
    passed.comeBack();
    passing.advance(MOST_OF_THE_PAUSE_MS);
    passed.leave();
    passed.comeBack();
    passing.advance(MOST_OF_THE_PAUSE_MS);
    expect(passing.prompts).toHaveLength(1);

    const reloaded = makeRig();
    const alive = deadWindow(reloaded);
    await reloaded.settlePrompts('declined');
    alive.leave();
    alive.contents.showPageOfProcess(4321);
    alive.comeBack();
    reloaded.advance(CLICK_SETTLED_MS);
    expect(reloaded.prompts).toHaveLength(1);

    const reloading = makeRig();
    const waiting = deadWindow(reloading);
    await reloading.settlePrompts('reload');
    waiting.leave();
    waiting.comeBack();
    reloading.advance(CLICK_SETTLED_MS);
    expect(reloading.prompts).toHaveLength(1);
  });

  test('does not ask while its page is on the way back or the app is ending', async () => {
    const returning = makeRig();
    const soonBack = deadWindow(returning);
    await returning.settlePrompts('declined');
    soonBack.leave();
    returning.recovery.handleRenderProcessGone(soonBack.contents, killed);
    soonBack.comeBack();
    returning.advance(CLICK_SETTLED_MS);
    expect(returning.prompts).toHaveLength(1);

    const replaced = makeRig();
    const endedAgain = deadWindow(replaced);
    replaced.recovery.handleRenderProcessGone(endedAgain.contents, killed);
    await replaced.settlePrompts('declined');
    endedAgain.leave();
    endedAgain.comeBack();
    replaced.advance(CLICK_SETTLED_MS);
    expect(replaced.prompts).toHaveLength(1);

    const ending = makeRig();
    const last = deadWindow(ending);
    await ending.settlePrompts('declined');
    last.leave();
    ending.setAppEnding(true);
    last.comeBack();
    ending.advance(CLICK_SETTLED_MS);
    expect(ending.prompts).toHaveLength(1);
  });

  test('closes when its close button is pressed, also when that click is what brought the person back', async () => {
    const rig = makeRig();
    const { window, destroy, leave, comeBack } = deadWindow(rig);
    await rig.settlePrompts('declined');
    leave();
    comeBack();
    window.emit('close', closeEvent());
    expect(destroy).not.toHaveBeenCalled();
    rig.drainDeferred();
    expect(destroy).toHaveBeenCalledTimes(1);
    rig.advance(CLICK_SETTLED_MS);
    expect(rig.prompts).toHaveLength(1);
  });

  test('stays when something else refused the close, and a living page is left to answer for itself', () => {
    const rig = makeRig();
    const { contents, window, destroy } = deadWindow(rig);
    window.once('close', (event: Event) => event.preventDefault());
    window.emit('close', closeEvent());
    rig.drainDeferred();
    contents.showPageOfProcess(4321);
    window.emit('close', closeEvent());
    rig.drainDeferred();
    expect(destroy).not.toHaveBeenCalled();
  });
});
