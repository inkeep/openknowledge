import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterAll, describe, expect, it } from 'vitest';
import { createTempDirFactory } from '../../../../../test-support/temp-dir.test-helper.ts';
import type { WaterfallPhase } from '../../../src/main/startup-waterfall.ts';
import {
  BOOT_HEARTBEAT_EVENTS,
  DESKTOP_BOOT_EVENT,
  SPAWN_WAIT_HEARTBEAT_MS,
  startupMarkLine,
} from '../../../src/shared/boot-narration.ts';
import {
  BOOT_LOG_CAP_MS,
  BOOT_LOG_HEARTBEAT_MS,
  BOOT_LOG_POLL_MS,
  BOOT_LOG_STALL_MS,
  type BootLogSnapshot,
  bootGapLineFor,
  bootLogDirFor,
  bootLogGapSummary,
  bootNarrationFor,
  classifyBootLog,
  EVERY_STARTUP_PHASE,
  formatBootGapLine,
  lastAdvancementMs,
  launchAdvancementPhases,
  launchDesktopApp,
  launchHomeFor,
  type ReadyDeadline,
  type ReadyWaitRecord,
  readBootLog,
  readBootLogLines,
  readyWaitsFor,
  rememberLaunchHome,
  sinceLastAdvancementMs,
  tryBootLogFor,
  tryFirstWaitFor,
  waitForReadySignal,
  waitForWindowByMode,
} from './launch-readiness.ts';

const makeTempDir = createTempDirFactory(afterAll);

function markLine(phase: WaterfallPhase, elapsedMs: number, time: string): string {
  return JSON.stringify({ time, ...startupMarkLine(phase, elapsedMs) });
}

function seedHome(lines: string[] = []): string {
  const home = makeTempDir('ok-readiness-');
  if (lines.length > 0) {
    const dir = bootLogDirFor(home);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'desktop.2026-09-03.log'), `${lines.join('\n')}\n`, 'utf8');
  }
  return home;
}

function snapshot(over: Partial<BootLogSnapshot> = {}): BootLogSnapshot {
  return {
    dir: '/tmp/x/.openknowledge/logs',
    exists: true,
    fileCount: 1,
    unreadableReason: undefined,
    unreadableFiles: [],
    lines: [],
    lineCount: 0,
    lastEvent: undefined,
    tail: '',
    ...over,
  };
}

describe('readBootLog', () => {
  it('names the boot phase the app actually emitted, not the record type', () => {
    const snap = readBootLog(
      seedHome([
        JSON.stringify({ event: 'desktop.boot', version: '1.2.3' }),
        markLine('serverSpawned', 8_500, '2026-09-04T00:00:08.500Z'),
      ]),
    );
    expect(snap.exists).toBe(true);
    expect(snap.lineCount).toBe(2);
    expect(snap.lastEvent).toBe('desktop.startup.serverSpawned');
  });

  it('separates "present but empty" from "the app never logged"', () => {
    const home = seedHome([]);
    mkdirSync(bootLogDirFor(home), { recursive: true });
    writeFileSync(join(bootLogDirFor(home), 'desktop.2026-09-03.log'), '', 'utf8');
    const snap = readBootLog(home);
    expect(snap.exists).toBe(true);
    expect(snap.fileCount).toBe(1);
    expect(snap.lineCount).toBe(0);
  });
});

describe('waitForReadySignal — progress gating', () => {
  it('returns as soon as the probe resolves', async () => {
    const found = await waitForReadySignal<string>({
      probe: async () => 'editor-page',
      home: '/unused',
      what: 'editor window',
      readLog: () => snapshot(),
      now: () => 0,
      sleep: async () => {},
    });
    expect(found).toBe('editor-page');
  });

  it('keeps waiting while the app is still logging progress, well past the stall bound', async () => {
    let clock = 0;
    let ticks = 0;
    const found = await waitForReadySignal<string>({
      probe: async () => (clock >= BOOT_LOG_CAP_MS - 2_000 ? 'editor-page' : undefined),
      home: '/unused',
      what: 'editor window',
      now: () => clock,
      sleep: async () => {
        clock += 1_000;
        ticks += 1;
      },
      readLog: () => snapshot({ lineCount: ticks, lastEvent: 'serverSpawned' }),
    });
    expect(found).toBe('editor-page');
    expect(clock).toBeGreaterThan(BOOT_LOG_STALL_MS);
  });

  it('names the boot phase and the log tail when it gives up', async () => {
    let clock = 0;
    await expect(
      waitForReadySignal<string>({
        probe: async () => undefined,
        home: '/unused',
        what: 'editor window',
        now: () => clock,
        sleep: async () => {
          clock += 1_000;
        },
        readLog: () =>
          snapshot({
            lineCount: 1,
            lastEvent: 'spawn-lock-timeout',
            tail: '{"event":"spawn-lock-timeout"}',
          }),
      }),
    ).rejects.toThrow(/spawn-lock-timeout/);
  });

  it('says the log cannot explain the wait, rather than blaming the app, on the stall path', async () => {
    let guardClock = 0;
    const error = await waitForReadySignal<string>({
      probe: async () => undefined,
      home: '/unused',
      what: 'editor window',
      now: () => guardClock,
      sleep: async () => {
        guardClock += 1_000;
      },
      readLog: () => snapshot({ exists: false }),
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('and the boot log cannot say why');
    expect((error as Error).message).not.toContain('stopped making progress');
    expect(guardClock).toBe(BOOT_LOG_STALL_MS);
  });

  it('stops at the absolute cap even while progress keeps arriving', async () => {
    let clock = 0;
    let ticks = 0;
    await expect(
      waitForReadySignal<string>({
        probe: async () => undefined,
        home: '/unused',
        what: 'editor window',
        now: () => clock,
        sleep: async () => {
          clock += 1_000;
          ticks += 1;
        },
        readLog: () => snapshot({ lineCount: ticks }),
      }),
    ).rejects.toThrow(/^editor window did not arrive within \d+ms\.$/m);
    expect(clock).toBeGreaterThanOrEqual(BOOT_LOG_CAP_MS);
  });

  it('surfaces the last probe error instead of swallowing it', async () => {
    let clock = 0;
    await expect(
      waitForReadySignal<string>({
        probe: async () => {
          throw new Error('Execution context was destroyed');
        },
        home: '/unused',
        what: 'editor window',
        now: () => clock,
        sleep: async () => {
          clock += 1_000;
        },
        readLog: () => snapshot({ lineCount: 1 }),
      }),
    ).rejects.toThrow(/Execution context was destroyed/);
  });

  it("liveness 'none' waits out a post-boot silence the stall rule would have failed", async () => {
    let clock = 0;
    const found = await waitForReadySignal<string>({
      probe: async () => (clock >= 20_000 ? 'terminal-page' : undefined),
      home: '/unused',
      what: 'terminal window',
      liveness: 'none',
      capMs: BOOT_LOG_CAP_MS,
      now: () => clock,
      sleep: async () => {
        clock += 1_000;
      },
      readLog: () => snapshot({ lineCount: 7, lastEvent: 'desktop.startup.windowShown' }),
    });
    expect(found).toBe('terminal-page');
    expect(clock).toBeGreaterThan(BOOT_LOG_STALL_MS);
  });
});

describe('waitForWindowByMode', () => {
  it('returns the page whose bridge reports the requested window kind', async () => {
    const main = { evaluate: async () => 'main' };
    const terminal = { evaluate: async () => 'terminal' };
    const found = await waitForWindowByMode({ windows: () => [terminal, main] }, 'main', {
      home: '/unused',
    });
    expect(found).toBe(main);
  });

  it('keeps scanning past a page that throws, and finds a later match', async () => {
    const broken = {
      evaluate: async (): Promise<string | undefined> => {
        throw new Error('Target closed');
      },
    };
    const main = { evaluate: async () => 'main' };
    const found = await waitForWindowByMode({ windows: () => [broken, main] }, 'main', {
      home: '/unused',
    });
    expect(found).toBe(main);
  });

  it('finds a ready page without waiting for an older pending page', async () => {
    const pending = Promise.withResolvers<string | undefined>();
    const terminal = { evaluate: () => pending.promise };
    const main = { evaluate: async () => 'main' };
    try {
      await expect(
        waitForWindowByMode({ windows: () => [terminal, main] }, 'main', {
          home: '/unused',
          capMs: 100,
          stallMs: 600_000,
          pollMs: 10,
        }),
      ).resolves.toBe(main);
    } finally {
      pending.resolve('terminal');
    }
  });

  it('finds a ready page that arrives while an older page is still pending', async () => {
    const pending = Promise.withResolvers<string | undefined>();
    const started = Promise.withResolvers<void>();
    const terminal = {
      evaluate: () => {
        started.resolve();
        return pending.promise;
      },
    };
    const main = { evaluate: async () => 'main' };
    let pages = [terminal];
    const waiting = waitForWindowByMode({ windows: () => pages }, 'main', {
      home: '/unused',
      capMs: 100,
      stallMs: 600_000,
      pollMs: 10,
    });
    await started.promise;
    pages = [terminal, main];
    try {
      await expect(waiting).resolves.toBe(main);
    } finally {
      pending.resolve('terminal');
    }
  });

  it('keeps at most one evaluation in flight per page and requests only on the poll cadence', async () => {
    const pending = Promise.withResolvers<string | undefined>();
    let pendingCalls = 0;
    let pendingInFlight = 0;
    let maxPendingInFlight = 0;
    let terminalCalls = 0;
    const held = {
      evaluate: () => {
        pendingCalls += 1;
        pendingInFlight += 1;
        maxPendingInFlight = Math.max(maxPendingInFlight, pendingInFlight);
        return pending.promise.finally(() => {
          pendingInFlight -= 1;
        });
      },
    };
    const terminal = {
      evaluate: async () => {
        terminalCalls += 1;
        return 'terminal';
      },
    };
    const waiting = waitForWindowByMode({ windows: () => [held, terminal] }, 'main', {
      home: '/unused',
      capMs: 120,
      stallMs: 600_000,
      pollMs: 10,
    });
    try {
      await expect(waiting).rejects.toThrow(/did not arrive/);
    } finally {
      pending.resolve('terminal');
    }
    expect(pendingCalls).toBe(1);
    expect(maxPendingInFlight).toBe(1);
    expect(terminalCalls).toBeGreaterThan(1);
    expect(terminalCalls).toBeLessThanOrEqual(15);
  });

  it('surfaces errors only when no settled page read cleanly', async () => {
    const first = {
      evaluate: async (): Promise<string | undefined> => {
        throw new Error('first target closed');
      },
    };
    const second = {
      evaluate: async (): Promise<string | undefined> => {
        throw new Error('second target closed');
      },
    };
    const error = await waitForWindowByMode({ windows: () => [first, second] }, 'main', {
      home: '/unused',
      capMs: 80,
      stallMs: 600_000,
      pollMs: 10,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('second target closed');

    const terminal = { evaluate: async () => 'terminal' };
    const cleanError = await waitForWindowByMode({ windows: () => [first, terminal] }, 'main', {
      home: '/unused',
      capMs: 80,
      stallMs: 600_000,
      pollMs: 10,
    }).catch((caught: unknown) => caught);
    expect(cleanError).toBeInstanceOf(Error);
    expect((cleanError as Error).message).toContain('Probe errors: none on any poll.');
    expect((cleanError as Error).message).not.toContain('first target closed');
  });
});

describe('launchDesktopApp', () => {
  it('annotates a launch timeout with the boot phase the harness could not otherwise see', async () => {
    await expect(
      launchDesktopApp(
        {
          launch: async () => {
            throw new Error('electron.launch: Timeout 30000ms exceeded.');
          },
        },
        {},
        {
          home: '/unused',
          readLog: () =>
            snapshot({ lineCount: 4, lastEvent: 'appReady', tail: '{"event":"appReady"}' }),
        },
      ),
    ).rejects.toThrow(/appReady/);
  });

  it('retains the on-disk boot log and original cause before failed-launch cleanup', async () => {
    const line = markLine('serverSpawned', 8_500, '2026-09-04T00:00:08.500Z');
    const home = seedHome([line]);
    const failure = new Error('electron.launch: Timeout 30000ms exceeded.');
    try {
      const launch = launchDesktopApp(
        {
          launch: async () => {
            throw failure;
          },
        },
        {},
        { home },
      ).catch((error) => {
        rmSync(home, { recursive: true, force: true });
        throw error;
      });
      await expect(launch).rejects.toMatchObject({
        message: expect.stringContaining(line),
        cause: failure,
      });
      expect(existsSync(home)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('launch-home registry', () => {
  it('records the home as part of a successful launch', async () => {
    const app = {};
    await launchDesktopApp({ launch: async () => app }, {}, { home: '/tmp/home-b' });
    expect(launchHomeFor(app)).toBe('/tmp/home-b');
  });

  it('explains itself when an app was not launched through the helper', () => {
    expect(() => launchHomeFor({})).toThrow(/not launched through launchDesktopApp/);
  });
});

describe("stall bound is a contract against the app's boot narration", () => {
  it("does not fail a boot that keeps heartbeating on the app's own cadence", async () => {
    let clock = 0;
    let lines = 0;
    const found = await waitForReadySignal<string>({
      probe: async () => (clock >= BOOT_LOG_CAP_MS - 2_000 ? 'editor-page' : undefined),
      home: '/unused',
      what: 'editor window',
      now: () => clock,
      sleep: async () => {
        clock += 1_000;
        if (clock % BOOT_LOG_HEARTBEAT_MS === 0) lines += 1;
      },
      readLog: () => snapshot({ lineCount: lines, lastEvent: 'desktop-spawn-wait-progress' }),
    });
    expect(found).toBe('editor-page');
    expect(clock).toBeGreaterThan(BOOT_LOG_STALL_MS);
  });
});

describe("the wait records which of the app's own startup stages arrived while it waited", () => {
  const bootLine = (time: string): string => JSON.stringify({ time, event: DESKTOP_BOOT_EVENT });
  const beatLine = (time: string, lastPhase: string): string =>
    JSON.stringify({ time, event: BOOT_HEARTBEAT_EVENTS.boot, lastPhase });

  it("names the app's own stages and nothing else, in the order it first saw each", () => {
    expect(
      launchAdvancementPhases([
        bootLine('2026-09-24T00:00:00.000Z'),
        markLine('appReady', 0, '2026-09-24T00:00:00.100Z'),
        beatLine('2026-09-24T00:00:05.000Z', 'appReady'),
        JSON.stringify({ time: '2026-09-24T00:00:06.000Z', msg: 'project window created' }),
        markLine('windowCreated', 7_000, '2026-09-24T00:00:07.000Z'),
        JSON.stringify({
          time: '2026-09-24T00:00:08.000Z',
          subsystem: 'renderer-console',
          event: 'desktop.startup.renderer-step-0',
        }),
        markLine('loadUrlResolved', 9_000, '2026-09-24T00:00:09.000Z'),
      ]),
    ).toEqual([
      'desktop.startup.appReady',
      'desktop.startup.windowCreated',
      'desktop.startup.loadUrlResolved',
    ]);
  });

  it('describes this launch, not the one before it', () => {
    expect(
      launchAdvancementPhases([
        bootLine('2026-09-24T00:00:00.000Z'),
        markLine('windowShown', 3_000, '2026-09-24T00:00:03.000Z'),
        bootLine('2026-09-24T00:01:00.000Z'),
        markLine('appReady', 0, '2026-09-24T00:01:00.100Z'),
      ]),
    ).toEqual(['desktop.startup.appReady']);
  });

  it('reports each stage once, with the elapsed time the wait observed it', async () => {
    let clock = 0;
    const seen: Array<{ event: string; atMs: number }> = [];
    const narration = [bootLine('2026-09-24T00:00:00.000Z')];
    const found = await waitForReadySignal<string>({
      probe: async () => (clock >= 4_000 ? 'editor-page' : undefined),
      home: '/unused',
      what: 'editor window',
      now: () => clock,
      sleep: async () => {
        clock += 1_000;
        if (clock === 2_000) {
          narration.push(markLine('windowCreated', 2_000, '2026-09-24T00:00:02.000Z'));
        }
        if (clock === 3_000) {
          narration.push(markLine('loadUrlResolved', 3_000, '2026-09-24T00:00:03.000Z'));
          narration.push(markLine('loadUrlResolved', 3_000, '2026-09-24T00:00:03.000Z'));
        }
      },
      readLog: () => snapshot({ lines: narration, lineCount: narration.length }),
      onAdvancement: (advancement) => {
        seen.push(advancement);
      },
    });
    expect(found).toBe('editor-page');
    expect(seen).toEqual([
      { event: 'desktop.startup.windowCreated', atMs: 2_000 },
      { event: 'desktop.startup.loadUrlResolved', atMs: 3_000 },
    ]);
  });

  it('carries the stages it read off the real boot log into the record the triage line reads', async () => {
    const home = seedHome([
      bootLine('2026-09-24T00:00:00.000Z'),
      markLine('windowCreated', 1_000, '2026-09-24T00:00:01.000Z'),
      markLine('loadUrlResolved', 2_000, '2026-09-24T00:00:02.000Z'),
    ]);
    try {
      let polls = 0;
      const main = {
        evaluate: async (): Promise<string | undefined> => {
          polls += 1;
          return polls > 1 ? 'main' : undefined;
        },
      };
      const app = { windows: () => [main] };
      await expect(waitForWindowByMode(app, 'main', { home, pollMs: 1 })).resolves.toBe(main);
      const record = tryFirstWaitFor(app);
      expect(record?.advancements.map((advancement) => advancement.event)).toEqual([
        'desktop.startup.windowCreated',
        'desktop.startup.loadUrlResolved',
      ]);
      const last = lastAdvancementMs(record as ReadyWaitRecord);
      expect(last).toBeGreaterThanOrEqual(0);
      expect(sinceLastAdvancementMs(record as ReadyWaitRecord)).toBe(
        (record as ReadyWaitRecord).elapsedMs - (last as number),
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('bootLogGapSummary', () => {
  it("reports the largest silence between the app's own stages", () => {
    const lines = [
      JSON.stringify({ time: '2026-09-04T00:00:00.000Z', event: DESKTOP_BOOT_EVENT }),
      markLine('serverSpawned', 2_000, '2026-09-04T00:00:02.000Z'),
      JSON.stringify({
        time: '2026-09-04T00:00:16.000Z',
        event: 'desktop-spawn-wait-progress',
      }),
    ];
    const s = bootLogGapSummary(lines);
    expect(s.lineCount).toBe(3);
    expect(s.maxGapMs).toBe(14_000);
    expect(s.maxGapAfterPhase).toBe('desktop.startup.serverSpawned');
    expect(s.beatsSeen).toBe(1);
    expect(s.bootComplete).toBe(false);
  });

  it("measures the app's own stages, not the liveness beat bracketing them", () => {
    const lines = [
      markLine('appReady', 0, '2026-09-04T00:00:00.000Z'),
      JSON.stringify({
        time: '2026-09-04T00:00:05.000Z',
        event: BOOT_HEARTBEAT_EVENTS.boot,
        lastPhase: 'appReady',
      }),
      JSON.stringify({
        time: '2026-09-04T00:00:10.000Z',
        event: BOOT_HEARTBEAT_EVENTS.boot,
        lastPhase: 'appReady',
      }),
      markLine('serverSpawned', 12_000, '2026-09-04T00:00:12.000Z'),
    ];
    const s = bootLogGapSummary(lines);
    expect(s.maxGapMs).toBe(12_000);
    expect(s.maxGapAfterPhase).toBe('desktop.startup.appReady');
    expect(s.beatsSeen).toBe(2);
    expect(s.lastBeatPhase).toBe('appReady');
    expect(s.phases).toEqual(['desktop.startup.appReady', 'desktop.startup.serverSpawned']);
  });

  it('reports the silence the app is still sitting in, not just the hops it finished', () => {
    const beat = (sec: number) =>
      JSON.stringify({
        time: `2026-09-04T00:00:${String(sec).padStart(2, '0')}.000Z`,
        event: BOOT_HEARTBEAT_EVENTS.boot,
        lastPhase: 'serverSpawned',
      });
    const s = bootLogGapSummary([
      JSON.stringify({ time: '2026-09-04T00:00:00.000Z', event: DESKTOP_BOOT_EVENT }),
      markLine('serverSpawned', 2_000, '2026-09-04T00:00:02.000Z'),
      beat(7),
      beat(12),
      beat(17),
      beat(22),
      beat(27),
    ]);
    expect(s.maxGapMs).toBe(25_000);
    expect(s.maxGapAfterPhase).toBe('desktop.startup.serverSpawned');
    expect(s.openStageMs).toBe(25_000);
    expect(s.lastBeatPhase).toBe('serverSpawned');
  });

  it('describes the launch in progress, not the one that already finished', () => {
    const boot = (t: string) => JSON.stringify({ time: t, event: DESKTOP_BOOT_EVENT });
    const s = bootLogGapSummary([
      boot('2026-09-04T00:00:00.000Z'),
      markLine('appReady', 0, '2026-09-04T00:00:01.000Z'),
      markLine('windowShown', 2_000, '2026-09-04T00:00:02.000Z'),
      boot('2026-09-04T00:01:00.000Z'),
      markLine('serverSpawned', 1_000, '2026-09-04T00:01:01.000Z'),
      JSON.stringify({
        time: '2026-09-04T00:01:26.000Z',
        event: BOOT_HEARTBEAT_EVENTS.boot,
        lastPhase: 'serverSpawned',
      }),
    ]);
    expect(s.bootComplete).toBe(false);
    expect(s.openStageMs).toBe(25_000);
    expect(s.maxGapAfterPhase).toBe('desktop.startup.serverSpawned');
    expect(s.phases).not.toContain('desktop.startup.appReady');
  });
});

const APP_STARTED_AT = Date.parse('2026-09-22T14:28:32.504Z');

interface NarrationLine {
  at: number;
  text: string;
}

function eventAt(at: number, body: Record<string, unknown>): NarrationLine {
  return {
    at,
    text: JSON.stringify({ time: new Date(APP_STARTED_AT + at).toISOString(), ...body }),
  };
}

function markAt(phase: WaterfallPhase, at: number): NarrationLine {
  return eventAt(at, startupMarkLine(phase, at));
}

function everyHeartbeat(
  fromMs: number,
  toMs: number,
  line: (atMs: number) => NarrationLine,
): NarrationLine[] {
  const lines: NarrationLine[] = [];
  for (let at = fromMs; at <= toMs; at += SPAWN_WAIT_HEARTBEAT_MS) lines.push(line(at));
  return lines;
}

function virtualClock(home: string, narration: readonly NarrationLine[]) {
  let clock = 0;
  const pending = new Set<{ at: number; resolve: () => void }>();
  mkdirSync(bootLogDirFor(home), { recursive: true });
  const logFile = join(bootLogDirFor(home), 'desktop.0.log');
  return {
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
      for (const entry of pending) if (entry.at <= clock) entry.resolve();
      await new Promise((resolve) => setImmediate(resolve));
    },
    startDeadline: (ms: number): ReadyDeadline => {
      const reached = Promise.withResolvers<void>();
      const entry = { at: clock + ms, resolve: reached.resolve };
      pending.add(entry);
      return { expired: reached.promise, cancel: () => pending.delete(entry) };
    },
    readLog: (from: string) => {
      const written = narration.filter((entry) => entry.at <= clock).map((entry) => entry.text);
      writeFileSync(logFile, written.map((text) => `${text}\n`).join(''));
      return readBootLog(from);
    },
  };
}

async function waitOver(narration: readonly NarrationLine[], answersAtMs = Infinity) {
  const home = seedHome();
  const { now, ...clock } = virtualClock(home, narration);
  let stages: string[] = [];
  const outcome = await waitForReadySignal<string>({
    home,
    what: 'editor window',
    probe: async () => (now() >= answersAtMs ? 'editor-page' : undefined),
    now,
    ...clock,
    onAdvancement: ({ event }) => stages.push(event),
    onNewLaunch: () => {
      stages = [];
    },
  }).then(
    (found) => ({ found, message: '' }),
    (error: unknown) => ({ found: undefined, message: (error as Error).message }),
  );
  return { ...outcome, stages, elapsedMs: now() };
}

describe('a startup stage reached late in the wait', () => {
  const logging = everyHeartbeat(0, BOOT_LOG_CAP_MS * 3, (at) =>
    eventAt(at, { event: BOOT_HEARTBEAT_EVENTS.boot, elapsedMs: at }),
  );
  const booted = [eventAt(0, { event: DESKTOP_BOOT_EVENT }), markAt('appReady', 500)];

  it('keeps the wait going for one stall bound more', async () => {
    const stageAtMs = BOOT_LOG_CAP_MS - 1_000;
    const wait = await waitOver(
      [...booted, markAt('loadUrlResolved', stageAtMs), ...logging],
      stageAtMs + BOOT_LOG_STALL_MS - 1_000,
    );
    expect(wait).toMatchObject({ found: 'editor-page', message: '' });
  });

  it('is what it takes: a launch that only keeps logging ends at the static cap', async () => {
    const wait = await waitOver([...booted, ...logging], BOOT_LOG_CAP_MS + BOOT_LOG_POLL_MS);
    expect(wait.found).toBeUndefined();
    expect(wait.elapsedMs).toBe(BOOT_LOG_CAP_MS);
  });

  it('never buys more than one stall bound past the cap, however many stages come late', async () => {
    const wait = await waitOver([
      eventAt(0, { event: DESKTOP_BOOT_EVENT }),
      ...EVERY_STARTUP_PHASE.map((phase, index) =>
        markAt(phase, BOOT_LOG_CAP_MS - 1_000 + index * (BOOT_LOG_STALL_MS - 1_000)),
      ),
      ...logging,
    ]);
    expect(wait.found).toBeUndefined();
    expect(wait.stages.length).toBeGreaterThan(1);
    expect(wait.elapsedMs).toBeLessThanOrEqual(
      BOOT_LOG_CAP_MS + BOOT_LOG_STALL_MS + 2 * BOOT_LOG_POLL_MS,
    );
  });
});

it('a launch in a home that holds an earlier launch log is judged on its own lines', async () => {
  const own = [
    eventAt(2_000, { event: DESKTOP_BOOT_EVENT }),
    markAt('serverSpawned', 9_000),
    markAt('loadUrlResolved', BOOT_LOG_CAP_MS - 1_000),
    ...everyHeartbeat(BOOT_LOG_CAP_MS, BOOT_LOG_CAP_MS * 2, (at) =>
      eventAt(at, { event: BOOT_HEARTBEAT_EVENTS.boot, elapsedMs: at }),
    ),
  ];
  const earlier = [
    eventAt(-90_000, { event: DESKTOP_BOOT_EVENT }),
    markAt('appReady', -89_000),
    markAt('loadUrlResolved', -88_000),
  ];
  const alone = await waitOver(own);
  const shared = await waitOver([...earlier, ...own]);
  expect(alone.stages).toEqual([
    startupMarkLine('serverSpawned', 0).event,
    startupMarkLine('loadUrlResolved', 0).event,
  ]);
  expect(alone.elapsedMs).toBeGreaterThan(BOOT_LOG_CAP_MS);
  expect({ stages: shared.stages, elapsedMs: shared.elapsedMs }).toEqual({
    stages: alone.stages,
    elapsedMs: alone.elapsedMs,
  });
});

describe('the stall rule applies only while boot narration is live', () => {
  const late = (kind: string) => {
    let polls = 0;
    return { evaluate: async () => (++polls >= 20 ? kind : undefined) };
  };
  const waitFor = (
    kind: OkDesktopWindowKind,
    page: { evaluate: () => Promise<string | undefined> },
    home: string,
  ) =>
    waitForWindowByMode({ windows: () => [page] }, kind, {
      home,
      stallMs: 150,
      pollMs: 20,
      capMs: 5_000,
    });

  it('arms it for a wait issued before the app has shown its first window', async () => {
    const home = seedHome([JSON.stringify({ event: DESKTOP_BOOT_EVENT })]);
    await expect(waitFor('main', late('main'), home)).rejects.toThrow(
      /logged no new boot activity/,
    );
    await expect(waitFor('lone-file', late('lone-file'), home)).rejects.toThrow(
      /logged no new boot activity/,
    );
  });

  it('drops it once boot is over, whatever the window kind — the log is silent by design then', async () => {
    const home = seedHome([
      JSON.stringify({ event: DESKTOP_BOOT_EVENT }),
      markLine('windowShown', 3_000, '2026-09-04T00:00:03.000Z'),
    ]);
    const main = late('main');
    await expect(waitFor('main', main, home)).resolves.toBe(main);
    const terminal = late('terminal');
    await expect(waitFor('terminal', terminal, home)).resolves.toBe(terminal);
  });
});

describe('boot-log evidence survives a spec that removes its own launch home', () => {
  it('remembers the narration a give-up read, so a removed log dir cannot erase it', async () => {
    const narration = [
      JSON.stringify({ time: '2026-09-04T00:00:00.000Z', event: DESKTOP_BOOT_EVENT }),
      markLine('appReady', 0, '2026-09-04T00:00:01.000Z'),
      markLine('serverSpawned', 500, '2026-09-04T00:00:01.500Z'),
    ];
    const home = seedHome(narration);
    const app = { windows: () => [] };
    rememberLaunchHome(app, home);
    await expect(
      waitForWindowByMode(app, 'main', { capMs: 300, stallMs: 600_000, pollMs: 20 }),
    ).rejects.toThrow(/did not arrive/);
    expect(tryFirstWaitFor(app)).toMatchObject({ gaveUp: true, reason: 'cap' });
    rmSync(dirname(bootLogDirFor(home)), { recursive: true, force: true });
    expect(readBootLogLines(home)).toEqual([]);
    expect(tryBootLogFor(app)).toEqual(narration);
  });

  it('keeps the fuller narration when a later wait reads a log that has since shrunk', async () => {
    const opening = JSON.stringify({ time: '2026-09-04T00:00:00.000Z', event: DESKTOP_BOOT_EVENT });
    const whole = [
      opening,
      markLine('appReady', 0, '2026-09-04T00:00:01.000Z'),
      markLine('serverSpawned', 14_428, '2026-09-04T00:00:14.428Z'),
    ];
    const home = seedHome(whole);
    const main = { evaluate: async () => 'main' };
    const app = { windows: () => [main] };
    rememberLaunchHome(app, home);
    await waitForWindowByMode(app, 'main');
    expect(tryBootLogFor(app)).toEqual(whole);

    writeFileSync(join(bootLogDirFor(home), 'desktop.2026-09-03.log'), `${opening}\n`, 'utf8');
    expect(readBootLogLines(home)).toEqual([opening]);

    await waitForWindowByMode(app, 'main');
    expect(tryBootLogFor(app)).toEqual(whole);
  });
});

describe('the teardown line reports the most complete narration the run produced', () => {
  const early = [
    JSON.stringify({ time: '2026-09-04T00:00:00.000Z', event: DESKTOP_BOOT_EVENT }),
    markLine('appReady', 0, '2026-09-04T00:00:01.000Z'),
  ];
  const whole = [
    ...early,
    markLine('serverSpawned', 14_428, '2026-09-04T00:00:14.428Z'),
    markLine('windowCreated', 14_521, '2026-09-04T00:00:14.521Z'),
    markLine('loadUrlResolved', 18_569, '2026-09-04T00:00:18.569Z'),
  ];

  it('prefers the longer on-disk log to a snapshot taken earlier in the run', () => {
    const onDisk = readBootLog(seedHome(whole));
    expect(onDisk.lines).toEqual(whole);
    const gap = bootGapLineFor({
      slot: 0,
      narration: bootNarrationFor(early, onDisk),
      readyWaitCount: 1,
      homeShared: false,
    });
    expect(gap.summary?.lineCount).toBe(whole.length);
    expect(gap.reason).toBeUndefined();
  });

  it('names the cause it can see when neither side narrated anything at all', () => {
    const onDisk = readBootLog(seedHome());
    expect(onDisk.exists).toBe(false);
    const gap = bootGapLineFor({
      slot: 0,
      narration: bootNarrationFor(undefined, onDisk),
      readyWaitCount: 1,
      homeShared: false,
    });
    expect({ summary: gap.summary, source: gap.source, reason: gap.reason }).toEqual({
      summary: undefined,
      source: 'unavailable',
      reason:
        'no desktop log file when the fixture read it; the cause is not determined here (it may have been removed, never written, or written elsewhere)',
    });
  });
});
describe('the recorded ready wait names which wait it measured', () => {
  const slowFirstPoll = () => {
    const main = { evaluate: async () => 'main' };
    let polls = 0;
    return { windows: () => (polls++ === 0 ? [] : [main]) };
  };

  it('reports the first wait, not a later re-find of an already-open window', async () => {
    const app = slowFirstPoll();
    rememberLaunchHome(app, seedHome());
    await waitForWindowByMode(app, 'main', { pollMs: 80 });
    await waitForWindowByMode(app, 'main', { capMs: 10_000 });
    const waits = readyWaitsFor(app) ?? [];
    expect(waits).toHaveLength(2);
    const launch = tryFirstWaitFor(app);
    expect(launch?.ordinal).toBe(0);
    expect(launch?.capMs).toBe(BOOT_LOG_CAP_MS);
    expect(launch?.elapsedMs).toBeGreaterThan(waits[1]?.elapsedMs ?? Number.POSITIVE_INFINITY);
  });

  it('records the wait that gave up, so the over-cap sample is not dropped', async () => {
    const app = { windows: () => [] };
    rememberLaunchHome(app, seedHome());
    await expect(waitForWindowByMode(app, 'main', { capMs: 300, pollMs: 60 })).rejects.toThrow();
    const wait = tryFirstWaitFor(app);
    expect(wait?.gaveUp).toBe(true);
    expect(wait?.capMs).toBe(300);
    expect(wait?.reason).toBe('notfound');
  });
});

describe('one classifier decides both the prose and the reason token', () => {
  it('names the fault and declines to blame the app in one message, on the unreadable path', async () => {
    let clock = 0;
    const locked = snapshot({
      exists: true,
      lineCount: 3,
      unreadableFiles: ['desktop.2026-09-04.log (EBUSY)'],
    });
    expect(classifyBootLog(locked)).toBe('unreadable');
    const error = await waitForReadySignal<string>({
      probe: async () => undefined,
      home: '/unused',
      what: 'editor window',
      capMs: 500,
      now: () => clock,
      sleep: async () => {
        clock += 100;
      },
      readLog: () => locked,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/UNREADABLE files: [\s\S]*not evidence about the app/);
    expect((error as Error).message).toContain('and the boot log cannot say why');
  });
});

describe('boot-log unreadability is not blamed on the app', () => {
  it('separates a permissions/fd failure from "the app never logged"', async () => {
    let clock = 0;
    await expect(
      waitForReadySignal<string>({
        probe: async () => undefined,
        home: '/unused',
        what: 'editor window',
        now: () => clock,
        sleep: async () => {
          clock += 1_000;
        },
        readLog: () => snapshot({ exists: false, unreadableReason: 'EACCES' }),
      }),
    ).rejects.toThrow(/UNREADABLE, EACCES .*runner\s+filesystem problem/s);
  });
});

describe('formatBootGapLine', () => {
  it('states the measured gap next to the bound it has to clear', () => {
    const line = formatBootGapLine({
      slot: 0,
      source: 'wait-snapshot',
      readyWaitCount: 2,
      firstWait: {
        ordinal: 0,
        what: 'editor window',
        elapsedMs: 2_100,
        capMs: 9_000,
        requestedCapMs: 9_000,
        gaveUp: false,
        reason: 'none',
        advancements: [
          { event: 'desktop.startup.windowCreated', atMs: 900 },
          { event: 'desktop.startup.loadUrlResolved', atMs: 1_600 },
        ],
      },
      summary: bootLogGapSummary([
        markLine('appReady', 0, '2026-09-04T00:00:00.000Z'),
        markLine('serverSpawned', 1_400, '2026-09-04T00:00:01.400Z'),
        markLine('windowShown', 3_000, '2026-09-04T00:00:03.000Z'),
      ]),
    });
    expect(line).toContain('[boot-gap] slot=0');
    expect(line).toContain('source=wait-snapshot');
    expect(line).toContain(`stallMs=${BOOT_LOG_STALL_MS}`);
    expect(line).toContain('totalBootMs=3000');
    expect(line).toContain('maxGapMs=1600');
    expect(line).toContain('firstWaitMs=2100');
    expect(line).toContain('firstWaitCapMs=9000');
    expect(line).toContain('firstWaitRequestedCapMs=9000');
    expect(line).not.toContain(`firstWaitCapMs=${BOOT_LOG_CAP_MS}`);
    expect(line).toContain('firstWaitWhat="editor window"');
    expect(line).toContain('firstWaitGaveUp=false');
    expect(line).toContain('firstWaitReason=none');
    expect(line).toContain('readyWaitCount=2');
    expect(line).toContain('bootComplete=true');
  });

  it('says why there is no measurement rather than printing a zero', () => {
    const line = formatBootGapLine({
      slot: 1,
      source: 'unavailable',
      summary: undefined,
      reason: 'log dir gone at teardown',
    });
    expect(line).toContain('slot=1');
    expect(line).toContain('source=unavailable');
    expect(line).toContain('reason="log dir gone at teardown"');
    expect(line).toContain('firstWaitMs=none');
    expect(line).toContain('firstWaitCapMs=none');
    expect(line).toContain('firstWaitRequestedCapMs=none');
    expect(line).toContain('firstWaitWhat=none');
    expect(line).toContain('firstWaitGaveUp=none');
    expect(line).toContain('firstWaitReason=none');
    expect(line).toContain('readyWaitCount=0');
    expect(line).not.toContain('maxGapMs');
  });
});

describe('the cap bounds the wait itself, not only the gaps between polls', () => {
  const RELEASE_AFTER_MS = 5_000;

  function heldProbe<T>() {
    const gate = Promise.withResolvers<T | undefined>();
    let calls = 0;
    return {
      probe: async () => {
        calls += 1;
        return gate.promise;
      },
      hit: (value: T) => gate.resolve(value),
      miss: () => gate.resolve(undefined),
      calls: () => calls,
    };
  }

  function narratingHome(): string {
    return seedHome([
      JSON.stringify({ time: '2026-09-04T00:00:00.000Z', event: DESKTOP_BOOT_EVENT }),
      markLine('appReady', 0, '2026-09-04T00:00:01.000Z'),
      markLine('serverSpawned', 500, '2026-09-04T00:00:01.500Z'),
    ]);
  }

  it('gives up at the cap while the probe is still pending', async () => {
    const gate = heldProbe<string>();
    let released = false;
    const release = setTimeout(() => {
      released = true;
      gate.miss();
    }, RELEASE_AFTER_MS);
    const error = await waitForReadySignal<string>({
      probe: gate.probe,
      home: narratingHome(),
      what: 'editor window',
      capMs: 80,
      stallMs: 600_000,
      pollMs: 10,
    }).catch((e: unknown) => e);
    clearTimeout(release);
    gate.miss();
    expect(released).toBe(false);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/did not arrive within \d+ms\./);
    expect((error as Error).message).toContain(
      'The last probe had not answered when the cap fired.',
    );
    expect(gate.calls()).toBe(1);
  });

  it('discards a hit that arrives after the cap instead of reporting it as success', async () => {
    const gate = heldProbe<string>();
    let released = false;
    const release = setTimeout(() => {
      released = true;
      gate.hit('late-editor-page');
    }, RELEASE_AFTER_MS);
    const outcome = await waitForReadySignal<string>({
      probe: gate.probe,
      home: narratingHome(),
      what: 'editor window',
      capMs: 80,
      stallMs: 600_000,
      pollMs: 10,
    }).then(
      (value) => ({ resolvedWith: value }),
      (error: unknown) => ({ rejectedWith: (error as Error).message }),
    );
    clearTimeout(release);
    gate.hit('late-editor-page');
    expect(released).toBe(false);
    expect(outcome).not.toHaveProperty('resolvedWith');
    expect(outcome).toMatchObject({ rejectedWith: expect.stringMatching(/did not arrive/) });
  });

  it('records a give-up when no main window exists and one window never answers', async () => {
    let releaseStuck: () => void = () => {};
    const stuck = {
      evaluate: () =>
        new Promise<string | undefined>((resolve) => {
          releaseStuck = () => resolve('terminal');
        }),
    };
    const terminal = { evaluate: async () => 'terminal' };
    const app = { windows: () => [stuck, terminal] };
    rememberLaunchHome(app, narratingHome());
    let released = false;
    const release = setTimeout(() => {
      released = true;
      releaseStuck();
    }, RELEASE_AFTER_MS);
    const outcome = await waitForWindowByMode(app, 'main', {
      capMs: 80,
      stallMs: 600_000,
      pollMs: 10,
    }).then(
      (page) => ({ resolvedWith: page }),
      (error: unknown) => ({ rejectedWith: (error as Error).message }),
    );
    clearTimeout(release);
    releaseStuck();
    expect(released).toBe(false);
    expect(outcome).not.toHaveProperty('resolvedWith');
    expect(outcome).toMatchObject({ rejectedWith: expect.stringMatching(/did not arrive/) });
    expect(outcome).toMatchObject({
      rejectedWith: expect.stringContaining('The last probe had not answered when the cap fired.'),
    });
    expect(tryFirstWaitFor(app)).toMatchObject({ gaveUp: true, reason: 'cap', capMs: 80 });
  });
});
