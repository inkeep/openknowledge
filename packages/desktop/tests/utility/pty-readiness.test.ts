import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { PtyProcessLike, PtySpawnOptions, SpawnPty } from '../../src/utility/pty-host.ts';
import {
  buildCwdFileProofCommand,
  createPtyHostProbe,
  type EvaluatedInputOptions,
  type EvaluatedInputTiming,
  HARNESS_CHILD_KILL_WAIT_MS,
  HARNESS_VERDICT_POLL_INTERVAL_MS,
  harnessTimeouts,
  type PtyStream,
  shellOutputBeyondAttach,
  type WaitOptions,
  waitForCondition,
  waitForEvaluatedInput,
  waitForShellReady,
} from '../support/pty-readiness.test-helper.ts';
import {
  type ControlledHarnessResult,
  runControlledHarness,
} from './pty-harness-environment.test-helper.ts';

interface FakeStream extends PtyStream {
  emit(chunk: string): void;
  fail(reason: string): void;
}

function createFakeStream(): FakeStream {
  let text = '';
  let failure: string | null = null;
  return {
    read: () => text,
    failure: () => failure,
    emit(chunk) {
      text += chunk;
    },
    fail(reason) {
      failure = reason;
    },
  };
}

const FAST_READY = { intervalMs: 5, quietSamples: 20, stallMs: 5_000 } as const;

function lifecycleEventIndex(
  result: ControlledHarnessResult,
  shell: number,
  event: string,
): number {
  return result.events.findIndex((entry) => entry.shell === shell && entry.event === event);
}

function scenarioVerdicts(result: ControlledHarnessResult): string[] {
  return result.lines
    .filter((line) => /^(?:PASS|FAIL|REFUSED) /u.test(line))
    .map((line) => {
      const detailAt = line.indexOf(' :: ');
      return detailAt === -1 ? line : line.slice(0, detailAt);
    });
}

function scenarioFailureLine(result: ControlledHarnessResult, scenario: string): string {
  const prefix = `FAIL ${scenario} :: `;
  const line = result.lines.find((entry) => entry.startsWith(prefix));
  if (line === undefined) throw new Error(`the harness printed no line starting ${prefix}`);
  return line;
}

function expectLifecyclePredecessors(result: ControlledHarnessResult): void {
  expect(result.lines).toContain('PASS real command round-trip at project root');
  expect(result.lines).toContain('PASS strips desktop env markers from the shell');
  expect(result.lines).toContain('PASS PowerShell executes a structured launch command');
  expect(lifecycleEventIndex(result, 3, 'launch-token')).toBeGreaterThan(-1);
  expect(lifecycleEventIndex(result, 3, 'evaluated-reply')).toBeGreaterThan(-1);
  expect(lifecycleEventIndex(result, 4, 'spawn')).toBeGreaterThan(-1);
  expect(lifecycleEventIndex(result, 4, 'output')).toBeGreaterThan(-1);
  expect(lifecycleEventIndex(result, 4, 'kill-request')).toBeGreaterThan(-1);
}

function expectLifecyclePass(result: ControlledHarnessResult): void {
  expectLifecyclePredecessors(result);
  const exited = lifecycleEventIndex(result, 4, 'exit:1');
  const respawned = lifecycleEventIndex(result, 5, 'spawn');
  expect(exited).toBeGreaterThan(lifecycleEventIndex(result, 4, 'kill-request'));
  expect(respawned).toBeGreaterThan(exited);
  expect(result.events.slice(respawned + 1)).toContainEqual(
    expect.objectContaining({ shell: 5, event: 'output' }),
  );
  expect(result.lines).toContain('PASS host survives a PTY death and respawns');
  expect(result.lines).toContain('HARNESS_RESULT ok=5 fail=0 refused=0');
  expect(result.exitCode).toBe(0);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('real harness readiness across sequential scenarios', () => {
  test('keeps an advancing later shell eligible after an earlier scenario passes slowly', async () => {
    const fast = await runControlledHarness({ firstScenario: 'fast' });
    expect(fast.lines.join('\n')).toContain('HARNESS_RESULT ok=5 fail=0 refused=0');
    expect(fast.exitCode).toBe(0);
    const slow = await runControlledHarness({ firstScenario: 'slow' });
    expect(slow.lines).toContain('PASS real command round-trip at project root');
    expect(slow.lines).toContain('PASS strips desktop env markers from the shell');
    expect(slow.lines.join('\n')).toContain('HARNESS_RESULT ok=5 fail=0 refused=0');
    expect(slow.exitCode).toBe(0);
  });

  test('accepts a silent exit acknowledgement after the kill request', async () => {
    const result = await runControlledHarness({
      firstScenario: 'slow',
      lifecycle: { launchAtMs: 44_000, exitAfterKillMs: 1_800, outputAfterKill: false },
    });
    expectLifecyclePass(result);
    const killed = lifecycleEventIndex(result, 4, 'kill-request');
    const exited = lifecycleEventIndex(result, 4, 'exit:1');
    expect(result.events.slice(killed + 1, exited)).not.toContainEqual(
      expect.objectContaining({ shell: 4, event: 'output' }),
    );
  });

  test('fails the respawn scenario when the killed shell writes on and never exits', async () => {
    const result = await runControlledHarness({
      firstScenario: 'fast',
      lifecycle: { launchAtMs: 26_000, exitAfterKillMs: null, outputAfterKill: true },
    });
    expectLifecyclePredecessors(result);
    expect(scenarioFailureLine(result, 'host survives a PTY death and respawns')).toContain(
      'exit after kill',
    );
    expect(result.lines).toContain('HARNESS_RESULT ok=4 fail=1 refused=0');
    expect(result.exitCode).toBe(1);
  });

  test.each([
    {
      ending: 'writes nothing and stays alive',
      replacement: { replacementOutputAfterCreateMs: null },
      outputs: 0,
      reason: `before its ${INITIAL_ALLOWANCE_BOUND} ended, ${NO_SHELL_OUTPUT_VERDICT}`,
      notReason: 'shell failed before',
    },
    {
      ending: 'writes nothing and then exits',
      replacement: { replacementOutputAfterCreateMs: null, replacementExitAfterCreateMs: 500 },
      outputs: 0,
      reason: `shell failed before second shell prompt (host survived): ${SHELL_EXIT}`,
      notReason: NO_SHELL_OUTPUT_VERDICT,
    },
    {
      ending: 'writes its prompt but has exited by the time it is read',
      replacement: { replacementOutputAfterCreateMs: 1, replacementExitAfterCreateMs: 1 },
      outputs: 1,
      reason: `shell failed before second shell prompt (host survived): ${SHELL_EXIT}`,
      notReason: NO_SHELL_OUTPUT_VERDICT,
    },
  ])(
    'fails the respawn scenario when the replacement $ending',
    async ({ replacement, outputs, reason, notReason }) => {
      const result = await runControlledHarness({
        firstScenario: 'fast',
        lifecycle: { launchAtMs: 26_000, exitAfterKillMs: 1_200, ...replacement },
      });
      expectLifecyclePredecessors(result);
      const exited = lifecycleEventIndex(result, 4, 'exit:1');
      const respawned = lifecycleEventIndex(result, 5, 'spawn');
      expect(exited).toBeGreaterThan(-1);
      expect(respawned).toBeGreaterThan(exited);
      expect(
        result.events.filter((entry) => entry.shell === 5 && entry.event === 'output'),
      ).toHaveLength(outputs);
      expect(result.lines.join('\n')).toContain('FAIL host survives a PTY death and respawns');
      expect(result.lines).toContain('PASS bad shell surfaces as a spawn failure');
      expect(scenarioVerdicts(result)).toEqual([
        'PASS real command round-trip at project root',
        'PASS strips desktop env markers from the shell',
        'PASS PowerShell executes a structured launch command',
        'FAIL host survives a PTY death and respawns',
        'PASS bad shell surfaces as a spawn failure',
      ]);
      expect(result.lines).toContain('HARNESS_RESULT ok=4 fail=1 refused=0');
      expect(result.exitCode).toBe(1);
      const respawnFailure = scenarioFailureLine(result, 'host survives a PTY death and respawns');
      expect(respawnFailure).toContain(reason);
      expect(respawnFailure).not.toContain(notReason);
      expect(respawnFailure).not.toContain(SHELL_PROGRESS_ADVANCED);
    },
  );

  test('reports a bounded failure for a shell that continually writes the wrong answer', async () => {
    const result = await runControlledHarness({
      firstScenario: 'fast',
      phase: 'continuous-wrong-output',
    });
    expect(result.events).toContainEqual(
      expect.objectContaining({ shell: 3, event: 'launch-token' }),
    );
    expect(result.lines).toContain('PASS real command round-trip at project root');
    expect(result.lines).toContain('PASS strips desktop env markers from the shell');
    expect(scenarioVerdicts(result)).toEqual([
      'PASS real command round-trip at project root',
      'PASS strips desktop env markers from the shell',
      'FAIL PowerShell executes a structured launch command',
      'REFUSED host survives a PTY death and respawns',
      'REFUSED bad shell surfaces as a spawn failure',
    ]);
    expect(result.lines.join('\n')).not.toContain('hard timeout during');
    expect(result.lines).toContain('HARNESS_RESULT ok=2 fail=1 refused=2');
    expect(result.exitCode).toBe(1);
    const launchFailure = scenarioFailureLine(
      result,
      'PowerShell executes a structured launch command',
    );
    expect(launchFailure).toContain(REPORT_DEADLINE_BOUND);
    expect(launchFailure).toContain(SHELL_PROGRESS_ADVANCED);
    const launchToken = lifecycleEventIndex(result, 3, 'launch-token');
    const queryStart = lifecycleEventIndex(result, 0, 'query-start');
    const release = lifecycleEventIndex(result, 3, 'kill-request');
    const failure = result.traceEvents.find(
      (entry) => entry.stage === 'snapshot' && entry.reason === 'failure',
    );
    const observation = result.traceEvents.find(
      (entry) =>
        entry.event === 'pty-host-startup' &&
        entry.stage === 'os-snapshot' &&
        entry.traceId === failure?.traceId &&
        entry.attempt === failure?.attempt,
    );
    const observed = result.events.findIndex((entry) => entry.trace === observation);
    expect(queryStart).toBeGreaterThan(launchToken);
    expect(observation).toEqual(expect.objectContaining({ observation: expect.any(Object) }));
    expect(observed).toBeGreaterThan(queryStart);
    expect(release).toBeGreaterThan(observed);
  });

  test('refuses every scenario when the run has no admissible grant', async () => {
    const result = await runControlledHarness({
      firstScenario: 'fast',
      budgetOverride: '1',
    });
    expect(result.lines.filter((line) => line.startsWith('REFUSED '))).toHaveLength(5);
    expect(result.lines).toContain('HARNESS_RESULT ok=0 fail=0 refused=5');
    expect(result.exitCode).toBe(1);
  });
});

describe('real harness POSIX quiet readiness', () => {
  test('completes all four scenarios with a prompt inside the allowance', async () => {
    const result = await runControlledHarness({ firstScenario: 'fast', platform: 'linux' });
    expect(result.lines).toContain('PASS real command round-trip at project root');
    expect(result.lines).toContain('PASS strips desktop env markers from the shell');
    expect(result.lines).toContain('PASS host survives a PTY death and respawns');
    expect(result.lines).toContain('PASS bad shell surfaces as a spawn failure');
    expect(result.lines).toContain('HARNESS_RESULT ok=4 fail=0 refused=0');
    expect(result.exitCode).toBe(0);
  });
});

describe('shell readiness gate', () => {
  test('does not report ready while the shell is still producing startup output', async () => {
    const stream = createFakeStream();
    stream.emit('\u001b[2J\u001b[H');
    const chunks = ['loading profile\r\n', 'startup notice\r\n', 'PS C:\\project> '];
    const timers = chunks.map((chunk, index) =>
      setTimeout(() => stream.emit(chunk), (index + 1) * 40),
    );
    try {
      await waitForShellReady(stream, 'shell ready', FAST_READY);
      expect(stream.read()).toContain('PS C:\\project> ');
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  });

  test('reports ready once the stream settles instead of waiting out the budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stream = createFakeStream();
    stream.emit('PS C:\\project> ');
    const startedAt = performance.now();
    let elapsedMs = Number.NaN;
    const pending = waitForShellReady(stream, 'shell ready', FAST_READY).then(() => {
      elapsedMs = performance.now() - startedAt;
    });
    await vi.advanceTimersByTimeAsync(FAST_READY.stallMs);
    await pending;
    expect(elapsedMs).toBeLessThan(FAST_READY.stallMs);
  });

  test('never reports a silent shell ready', async () => {
    const stream = createFakeStream();
    await expect(
      waitForShellReady(stream, 'shell ready', { intervalMs: 5, quietSamples: 3, stallMs: 120 }),
    ).rejects.toThrow(/shell ready/u);
  });

  test('surfaces a spawn failure that lands during startup', async () => {
    const stream = createFakeStream();
    stream.emit('\u001b[2J');
    const timer = setTimeout(() => stream.fail('spawn-error: File not found'), 20);
    try {
      await expect(waitForShellReady(stream, 'shell ready', FAST_READY)).rejects.toThrow(
        /File not found/u,
      );
    } finally {
      clearTimeout(timer);
    }
  });
});

describe('harness timeout ladder', () => {
  test('each rung leaves the one below it room to report its own verdict', () => {
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const ladder = harnessTimeouts(platform);
      expect(ladder.budgetMs).toBeGreaterThan(0);
      expect(ladder.verdictDeadlineMs).toBeGreaterThan(ladder.budgetMs);
      expect(ladder.testTimeoutMs).toBeGreaterThan(ladder.verdictDeadlineMs);
      expect(ladder.verdictDeadlineMs - ladder.budgetMs).toBeGreaterThan(
        HARNESS_VERDICT_POLL_INTERVAL_MS,
      );
      expect(ladder.testTimeoutMs - ladder.verdictDeadlineMs).toBeGreaterThan(
        HARNESS_CHILD_KILL_WAIT_MS,
      );
    }
  });
});

describe('cwd file proof command', () => {
  test('reads a relative sentinel without embedding its random contents', () => {
    expect(buildCwdFileProofCommand('win32', '.ok-cwd-proof')).toBe(
      `Write-Output "CWD_PROOF=$(Get-Content -Raw -LiteralPath './.ok-cwd-proof')"`,
    );
    expect(buildCwdFileProofCommand('linux', '.ok-cwd-proof')).toBe(
      `printf 'CWD_PROOF=%s\\n' "$(cat './.ok-cwd-proof')"`,
    );
  });
});

describe('condition waits', () => {
  test('surfaces a spawn failure instead of expiring as a timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stream = createFakeStream();
    const stallMs = 3_000;
    setTimeout(() => stream.fail('spawn-error: posix_spawnp failed'), 20);
    const startedAt = performance.now();
    const settled = waitForCondition(stream, () => false, 'evaluated command output', {
      intervalMs: 5,
      stallMs,
    }).then(
      () => ({ message: 'resolved', elapsedMs: performance.now() - startedAt }),
      (error: unknown) => ({
        message: error instanceof Error ? error.message : String(error),
        elapsedMs: performance.now() - startedAt,
      }),
    );
    await vi.advanceTimersByTimeAsync(stallMs);
    const { message, elapsedMs } = await settled;
    expect(message).toMatch(/posix_spawnp failed/u);
    expect(elapsedMs).toBeLessThan(stallMs);
  });

  test('surfaces an early exit instead of expiring as a timeout', async () => {
    const stream = createFakeStream();
    const timer = setTimeout(() => stream.fail('exited (code 1, signal none)'), 20);
    try {
      await expect(
        waitForCondition(stream, () => false, 'evaluated command output', {
          intervalMs: 5,
          stallMs: 3_000,
        }),
      ).rejects.toThrow(/exited \(code 1/u);
    } finally {
      clearTimeout(timer);
    }
  });

  test('reads an awaited exit as success rather than as a failure', async () => {
    const stream = createFakeStream();
    stream.fail('exited (code 1, signal none)');
    await expect(
      waitForCondition(stream, () => true, 'failure for unspawnable shell', {
        intervalMs: 5,
        stallMs: 200,
      }),
    ).resolves.toBeUndefined();
  });

  test('names what did arrive when a condition times out', async () => {
    const stream = createFakeStream();
    stream.emit('PS C:\\project> Write-Output "HARNESS_$((6*7))_DONE"');
    await expect(
      waitForCondition(stream, () => false, 'evaluated command output', {
        intervalMs: 5,
        stallMs: 60,
      }),
    ).rejects.toThrow(/HARNESS_/u);
  });
});

function evaluateFakePowerShellCommand(command: string): string | null {
  const arithmetic = /^Write-Output "([^"]*)_\$\(\((\d+)\*(\d+)\)\)_([^"]*)"$/u.exec(command);
  if (arithmetic !== null) {
    return `${arithmetic[1]}_${Number(arithmetic[2]) * Number(arithmetic[3])}_${arithmetic[4]}`;
  }
  return /^Write-Output "([^"]*)"$/u.exec(command)?.[1] ?? null;
}

function createStartupRaceSpawn(readyAfterMs: number): SpawnPty {
  return (_file: string, _args: string[] | string, _options: PtySpawnOptions): PtyProcessLike => {
    let emit: (data: string) => void = () => undefined;
    let accepting = false;
    const timers = [
      setTimeout(() => emit('loading profile\r\n'), readyAfterMs / 2),
      setTimeout(() => {
        accepting = true;
        emit('PS C:\\project> ');
      }, readyAfterMs),
    ];
    queueMicrotask(() => emit('\u001b[2J\u001b[H'));
    return {
      pid: 4242,
      onData(listener) {
        emit = listener;
      },
      onExit() {},
      write(data) {
        if (!accepting) return;
        const typed = data.replace(/\r$/u, '');
        emit(`${typed}\r\n`);
        const output = evaluateFakePowerShellCommand(typed);
        if (output === null) return;
        timers.push(setTimeout(() => emit(`${output}\r\n`), 0));
      },
      resize() {},
      kill() {
        for (const timer of timers) clearTimeout(timer);
      },
      pause() {},
      resume() {},
    };
  };
}

describe('driving a real host through a shell that starts slowly', () => {
  test('the command lands because the drive waits for the read loop', async () => {
    const host = createPtyHostProbe({
      spawn: createStartupRaceSpawn(60),
      env: { PATH: '/usr/bin', SHELL: '/bin/sh' },
      platform: 'linux',
      shellExists: () => true,
    });
    const io = host.streamOf('io');
    try {
      host.send({ type: 'create', ptyId: 'io', cwd: '/tmp', cols: 80, rows: 24 });
      await waitForShellReady(io, 'interactive shell ready', FAST_READY);
      host.send({
        type: 'input',
        ptyId: 'io',
        data: 'Write-Output "HARNESS_$((6*7))_DONE"\r',
      });
      await waitForCondition(io, () => io.read().includes('HARNESS_42_DONE'), 'command output', {
        intervalMs: 5,
        stallMs: 2_000,
      });
      expect(io.read()).toContain('HARNESS_42_DONE');
    } finally {
      host.killActive();
    }
  });

  test('maps a real host spawn failure into the readiness failure channel', async () => {
    const host = createPtyHostProbe({
      spawn: () => {
        throw new Error('EMFILE: too many open files');
      },
      env: { PATH: '/usr/bin', SHELL: '/bin/sh' },
      platform: 'linux',
      shellExists: () => true,
    });
    const io = host.streamOf('io');
    try {
      host.send({ type: 'create', ptyId: 'io', cwd: '/tmp', cols: 80, rows: 24 });
      await expect(
        waitForCondition(io, () => false, 'shell ready', { intervalMs: 5, stallMs: 100 }),
      ).rejects.toThrow(/shell failed before shell ready: spawn-error: EMFILE/u);
    } finally {
      host.killActive();
    }
  });

  test('maps a real host exit into the readiness failure channel', async () => {
    const spawn: SpawnPty = () => ({
      pid: 4243,
      onData() {},
      onExit(listener) {
        queueMicrotask(() => listener({ exitCode: 3, signal: undefined }));
      },
      write() {},
      resize() {},
      kill() {},
      pause() {},
      resume() {},
    });
    const host = createPtyHostProbe({
      spawn,
      env: { PATH: '/usr/bin', SHELL: '/bin/sh' },
      platform: 'linux',
      shellExists: () => true,
    });
    const io = host.streamOf('io');
    try {
      host.send({ type: 'create', ptyId: 'io', cwd: '/tmp', cols: 80, rows: 24 });
      await expect(
        waitForCondition(io, () => false, 'shell ready', { intervalMs: 5, stallMs: 100 }),
      ).rejects.toThrow(/shell failed before shell ready: exited \(code 3, signal none\)/u);
    } finally {
      host.killActive();
    }
  });
});

const INPUT_READY_MARKER = 'OK_INPUT_READY_deadbeef_42_READY';
const INPUT_READY_PROBE = {
  input: 'Write-Output "OK_INPUT_READY_deadbeef_$((6*7))_READY"\r',
  marker: INPUT_READY_MARKER,
} as const;
const INPUT_READY_FAST = { roundTripStallMs: 200, intervalMs: 5 } as const;
const BOOTED_PROMPT = 'PS C:\\project> ';
const READINESS_CEILING_MS = 16_000;
const ROUND_TRIP_CONTAINMENT_VERDICT = 'input ready was not reached inside its';
const NO_SHELL_OUTPUT_VERDICT = 'without any shell output';
const SHELL_PROGRESS_COUNTED = "characters counted from the shell's first output on";
const SHELL_PROGRESS_ADVANCED = 'last advanced';
const INITIAL_ALLOWANCE_BOUND = 'initial allowance';
const REPORT_DEADLINE_BOUND = 'report deadline';
function driveEvaluatingShell(
  stream: FakeStream,
  options: { evaluatesAfterMs?: number; evaluates?: boolean } = {},
): { sent: string[]; send: (data: string) => void; dispose: () => void } {
  const sent: string[] = [];
  const timers: ReturnType<typeof setTimeout>[] = [];
  return {
    sent,
    dispose: () => {
      for (const timer of timers) clearTimeout(timer);
    },
    send: (data) => {
      sent.push(data);
      if (options.evaluates === false) return;
      const typed = data.replace(/\r$/u, '');
      const output = evaluateFakePowerShellCommand(typed);
      if (output === null) return;
      timers.push(
        setTimeout(() => stream.emit(`${typed}\r\n${output}\r\n`), options.evaluatesAfterMs ?? 0),
      );
    },
  };
}

describe('evaluated-input readiness', () => {
  test('a shell that only echoes the probe never reports ready', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stream = createFakeStream();
    stream.emit(BOOTED_PROMPT);
    const { verdict, settled } = watchEvaluatedInput(stream, (data) => stream.emit(data), {
      ...INPUT_READY_FAST,
      budgetMs: 5_000,
    });
    await vi.advanceTimersByTimeAsync(5_000 + INPUT_READY_FAST.intervalMs);
    await settled;
    expect(verdict.settled).toBe('failed');
    expect(verdict.message).toContain(ROUND_TRIP_CONTAINMENT_VERDICT);
    expect(stream.read()).toContain('Write-Output');
    expect(stream.read()).not.toContain(INPUT_READY_MARKER);
  });

  test('a shell that never evaluates is refused at its containment having written the probe once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stream = createFakeStream();
    stream.emit(BOOTED_PROMPT);
    const shell = driveEvaluatingShell(stream, { evaluates: false });
    const { verdict, settled } = watchEvaluatedInput(stream, shell.send, {
      ...INPUT_READY_FAST,
      budgetMs: 5_000,
    });
    await vi.advanceTimersByTimeAsync(5_000 + INPUT_READY_FAST.intervalMs);
    await settled;
    expect(verdict.settled).toBe('failed');
    expect(verdict.message).toContain(ROUND_TRIP_CONTAINMENT_VERDICT);
    expect(shell.sent).toEqual([INPUT_READY_PROBE.input]);
  });

  test('rejects a probe whose own echo would satisfy it', async () => {
    const stream = createFakeStream();
    const shell = driveEvaluatingShell(stream);
    await expect(
      waitForEvaluatedInput(
        stream,
        shell.send,
        { ...INPUT_READY_PROBE, input: `echo ${INPUT_READY_MARKER}` },
        'input ready',
        { ...INPUT_READY_FAST, budgetMs: 5_000 },
      ),
    ).rejects.toThrow(/must not contain its marker/u);
    expect(shell.sent).toEqual([]);
  });

  test('a dead shell short-circuits instead of waiting out the budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stream = createFakeStream();
    const shell = driveEvaluatingShell(stream, { evaluates: false });
    stream.fail('exited (code 1, signal none)');
    const budgetMs = 5_000;
    const { verdict, settled } = watchEvaluatedInput(stream, shell.send, {
      roundTripStallMs: 5_000,
      intervalMs: 5,
      budgetMs,
    });
    await vi.advanceTimersByTimeAsync(budgetMs);
    await settled;
    expect(verdict.settled).toBe('failed');
    expect(verdict.message).toMatch(
      /shell died before producing output for input ready, probe unwritten/u,
    );
    expect(verdict.atMs).toBeLessThan(budgetMs);
    expect(shell.sent).toEqual([]);
  });
});

const ATTACH_PROLOGUE = '\u001b[?9001h\u001b[?1004h';
const BUNDLED_WINDOW_SHOWN = '\u001b[1t';
const BUNDLED_DA1_QUERY_AND_INPUT_MODES = '\u001b[c\u001b[?1004h\u001b[?9001h';
const BUNDLED_ATTACH_PROLOGUE = `${BUNDLED_WINDOW_SHOWN}${BUNDLED_DA1_QUERY_AND_INPUT_MODES}`;
const BOOT_PAST_ROUND_TRIP_MS = READINESS_CEILING_MS + 500;
const BUNDLED_CONPTY_RECORDED_WITH_NODE_PTY = '1.2.0-beta.15';

describe('shell startup is a liveness wait, not a round-trip budget', () => {
  test('a shell whose first output arrives after the round-trip ceiling still reports ready', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stream = createFakeStream();
    stream.emit(ATTACH_PROLOGUE);
    const shell = driveEvaluatingShell(stream);
    const boot = setTimeout(() => stream.emit(BOOTED_PROMPT), BOOT_PAST_ROUND_TRIP_MS);
    let outcome: string = 'pending';
    const pending = waitForEvaluatedInput(stream, shell.send, INPUT_READY_PROBE, 'input ready', {
      budgetMs: BOOT_PAST_ROUND_TRIP_MS * 4,
    }).then(
      (result): EvaluatedInputTiming | null => {
        outcome = 'resolved';
        return result;
      },
      (error: unknown): EvaluatedInputTiming | null => {
        outcome = error instanceof Error ? error.message : String(error);
        return null;
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(READINESS_CEILING_MS);
      expect(outcome).toBe('pending');
      await vi.advanceTimersByTimeAsync(BOOT_PAST_ROUND_TRIP_MS - READINESS_CEILING_MS + 100);
      expect(outcome).toBe('resolved');
      const timing = await pending;
      if (timing === null) throw new Error('the wait resolved without reporting any timing');
      expect(timing.firstOutputMs).toBeGreaterThanOrEqual(BOOT_PAST_ROUND_TRIP_MS);
      expect(timing.firstOutput).toContain('PS C:');
      expect(shell.sent).toEqual([INPUT_READY_PROBE.input]);
    } finally {
      clearTimeout(boot);
      shell.dispose();
      await pending;
    }
  });

  test('a shell that boots but never answers is named at the round trip, not at startup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const stream = createFakeStream();
    stream.emit(`${ATTACH_PROLOGUE}${BOOTED_PROMPT}`);
    const shell = driveEvaluatingShell(stream, { evaluates: false });
    try {
      const { verdict, settled } = watchEvaluatedInput(stream, shell.send, {
        budgetMs: 5_000,
        roundTripStallMs: 200,
        intervalMs: 5,
      });
      await vi.advanceTimersByTimeAsync(5_000 + 5);
      await settled;
      expect(verdict.settled).toBe('failed');
      expect(verdict.message).toContain(ROUND_TRIP_CONTAINMENT_VERDICT);
      expect(verdict.message).not.toContain('shell never produced output');
      expect(shell.sent).toEqual([INPUT_READY_PROBE.input]);
    } finally {
      shell.dispose();
    }
  });

  test('the attach handshake alone is not the shell speaking, and one byte past it is', () => {
    expect(shellOutputBeyondAttach(ATTACH_PROLOGUE)).toBe('');
    expect(shellOutputBeyondAttach(`${ATTACH_PROLOGUE}${BOOTED_PROMPT}`)).toBe(BOOTED_PROMPT);
    expect(shellOutputBeyondAttach(ATTACH_PROLOGUE.slice(0, -2))).toBe('');
    expect(shellOutputBeyondAttach('')).toBe('');
  });

  test('the shipped attach burst leaves the gate shut, and a prompt behind it opens it', async () => {
    const attaching = createFakeStream();
    attaching.emit(BUNDLED_ATTACH_PROLOGUE);
    const attachingShell = driveEvaluatingShell(attaching);
    const booted = createFakeStream();
    booted.emit(`${BUNDLED_ATTACH_PROLOGUE}${BOOTED_PROMPT}`);
    const bootedShell = driveEvaluatingShell(booted);
    try {
      await expect(
        waitForEvaluatedInput(attaching, attachingShell.send, INPUT_READY_PROBE, 'input ready', {
          budgetMs: 150,
          intervalMs: 5,
        }),
      ).rejects.toThrow(/shell never produced output before input ready/u);
      expect(attachingShell.sent).toEqual([]);

      const timing = await waitForEvaluatedInput(
        booted,
        bootedShell.send,
        INPUT_READY_PROBE,
        'input ready',
        { budgetMs: 5_000, roundTripStallMs: 2_000, intervalMs: 5 },
      );
      expect(timing.firstOutput).toContain('PS C:');
      expect(bootedShell.sent).toEqual([INPUT_READY_PROBE.input]);
    } finally {
      attachingShell.dispose();
      bootedShell.dispose();
    }
  });

  test('a handshake cut by a read boundary does not open the gate', async () => {
    const stream = createFakeStream();
    stream.emit(ATTACH_PROLOGUE.slice(0, -2));
    const shell = driveEvaluatingShell(stream);
    try {
      await expect(
        waitForEvaluatedInput(stream, shell.send, INPUT_READY_PROBE, 'input ready', {
          budgetMs: 150,
          intervalMs: 5,
        }),
      ).rejects.toThrow(/shell never produced output before input ready/u);
      expect(shell.sent).toEqual([]);
    } finally {
      shell.dispose();
    }
  });

  test('a shell that dies during startup is surfaced without writing the probe into it', async () => {
    const stream = createFakeStream();
    stream.emit(ATTACH_PROLOGUE);
    const shell = driveEvaluatingShell(stream);
    stream.fail('exited (code -1, signal none)');
    try {
      await expect(
        waitForEvaluatedInput(stream, shell.send, INPUT_READY_PROBE, 'input ready', {
          budgetMs: 5_000,
          intervalMs: 5,
        }),
      ).rejects.toThrow(
        /shell died before producing output for input ready, probe unwritten: exited \(code -1/u,
      );
      expect(shell.sent).toEqual([]);
    } finally {
      shell.dispose();
    }
  });
});

const RECORDED_ATTACH_PROLOGUES = [
  { host: 'the inbox ConPTY', prologue: ATTACH_PROLOGUE },
  { host: 'the bundled ConPTY', prologue: BUNDLED_ATTACH_PROLOGUE },
] as const;
describe('what the bundled ConPTY writes before the shell speaks is the host speaking, wherever a read cuts it', () => {
  test.each(RECORDED_ATTACH_PROLOGUES)(
    'no read of what $host writes on attach opens the gate, and a prompt behind it does',
    ({ prologue }) => {
      const reads = Array.from({ length: prologue.length + 1 }, (_, end) => prologue.slice(0, end));
      expect(reads.filter((read) => shellOutputBeyondAttach(read) !== '')).toEqual([]);
      expect(shellOutputBeyondAttach(`${prologue}${BOOTED_PROMPT}`)).toBe(BOOTED_PROMPT);
    },
  );

  test('the bundled ConPTY bytes these tests replay were recorded with the node-pty version the desktop package pins and loads', () => {
    const desktopPackage: { optionalDependencies?: Record<string, string> } = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    );
    const loadedNodePtyRoot = dirname(dirname(createRequire(import.meta.url).resolve('node-pty')));
    const loadedNodePty: { version?: string } = JSON.parse(
      readFileSync(join(loadedNodePtyRoot, 'package.json'), 'utf8'),
    );
    const recapture = `BUNDLED_CONPTY_ATTACH_SEQUENCES in the readiness helper and the bundled captures in this file were recorded from node-pty ${BUNDLED_CONPTY_RECORDED_WITH_NODE_PTY} with its bundled conpty 1.25.260303002. A passing Windows real-PTY run does not print the bytes the classifier strips: compare each INPUT_READY firstOutput head on this change's Windows run with a run before it, check any new leading sequence against the OpenConsole source of the new conpty build, re-record the captures from a Windows run that prints the raw stream, then set BUNDLED_CONPTY_RECORDED_WITH_NODE_PTY to the new version`;
    expect(desktopPackage.optionalDependencies?.['node-pty'], recapture).toBe(
      BUNDLED_CONPTY_RECORDED_WITH_NODE_PTY,
    );
    expect(loadedNodePty.version, recapture).toBe(BUNDLED_CONPTY_RECORDED_WITH_NODE_PTY);
  });
});

const ADVANCEMENT_POLL_MS = 100;
const IDENTICAL_TAIL_CHARS = 1_024;
interface OracleVerdict {
  settled: 'pending' | 'ready' | 'failed';
  atMs: number;
  message: string;
  tail: string;
  timing: EvaluatedInputTiming | null;
}

function scheduleEmissions(
  stream: FakeStream,
  steps: ReadonlyArray<{ atMs: number; chunk: string }>,
): () => void {
  const timers = steps.map((step) => setTimeout(() => stream.emit(step.chunk), step.atMs));
  return () => {
    for (const timer of timers) clearTimeout(timer);
  };
}

function watchEvaluatedInput(
  stream: FakeStream,
  send: (data: string) => void,
  options: EvaluatedInputOptions,
): { verdict: OracleVerdict; settled: Promise<void> } {
  const startedAt = performance.now();
  const verdict: OracleVerdict = {
    settled: 'pending',
    atMs: Number.NaN,
    message: '',
    tail: '',
    timing: null,
  };
  const record = (): void => {
    verdict.atMs = performance.now() - startedAt;
    verdict.tail = stream.read().slice(-IDENTICAL_TAIL_CHARS);
  };
  const settled = waitForEvaluatedInput(
    stream,
    send,
    INPUT_READY_PROBE,
    'input ready',
    options,
  ).then(
    (timing) => {
      verdict.settled = 'ready';
      verdict.timing = timing;
      record();
    },
    (error: unknown) => {
      verdict.settled = 'failed';
      verdict.message = error instanceof Error ? error.message : String(error);
      record();
    },
  );
  return { verdict, settled };
}

const CONTAINED_WAIT_WINDOW_MS = READINESS_CEILING_MS / 8;
const CONTAINED_WAIT_CONTAINMENT_MS = READINESS_CEILING_MS;
const CONTAINED_WAIT_STEP_MS = CONTAINED_WAIT_WINDOW_MS / 4;
const SHELL_WRITTEN_STEP = BOOTED_PROMPT;
const ENCODED_COMMAND_LABEL = 'PowerShell EncodedCommand output';
const CONTAINMENT_VERDICT = `${ENCODED_COMMAND_LABEL} was not reached inside its`;
interface ContainedWaitOptions extends WaitOptions {
  backstopAt: number;
}

interface ContainedWaitVerdict {
  settled: 'pending' | 'reached' | 'refused';
  atMs: number;
  message: string;
  buffer: string;
}

function evenCadence(
  chunk: string,
  stepMs: number,
  untilMs: number,
): Array<{ atMs: number; chunk: string }> {
  const steps: Array<{ atMs: number; chunk: string }> = [];
  for (let atMs = stepMs; atMs <= untilMs; atMs += stepMs) steps.push({ atMs, chunk });
  return steps;
}

function watchContainedWait(
  stream: FakeStream,
  options: ContainedWaitOptions,
  reached: () => boolean = () => false,
): { verdict: ContainedWaitVerdict; settled: Promise<void> } {
  const startedAt = performance.now();
  const verdict: ContainedWaitVerdict = {
    settled: 'pending',
    atMs: Number.NaN,
    message: '',
    buffer: '',
  };
  const record = (): void => {
    verdict.atMs = performance.now() - startedAt;
    verdict.buffer = stream.read();
  };
  const settled = waitForCondition(stream, reached, ENCODED_COMMAND_LABEL, options).then(
    () => {
      verdict.settled = 'reached';
      record();
    },
    (error: unknown) => {
      verdict.settled = 'refused';
      verdict.message = error instanceof Error ? error.message : String(error);
      record();
    },
  );
  return { verdict, settled };
}

describe("a plain wait counts progress from the shell's own first byte, whichever ConPTY spoke before it", () => {
  test.each(RECORDED_ATTACH_PROLOGUES)(
    'a wait that sees only what $host writes on attach is refused at its containment and says it saw no shell output',
    async ({ prologue }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const stream = createFakeStream();
      stream.emit(prologue);
      const { verdict, settled } = watchContainedWait(stream, {
        stallMs: CONTAINED_WAIT_WINDOW_MS,
        intervalMs: ADVANCEMENT_POLL_MS,
        backstopAt: performance.now() + CONTAINED_WAIT_CONTAINMENT_MS,
      });
      await vi.advanceTimersByTimeAsync(CONTAINED_WAIT_CONTAINMENT_MS + ADVANCEMENT_POLL_MS);
      await settled;
      expect(verdict.settled).toBe('refused');
      expect(verdict.atMs).toBeGreaterThanOrEqual(CONTAINED_WAIT_CONTAINMENT_MS);
      expect(verdict.message).toContain(CONTAINMENT_VERDICT);
      expect(verdict.message).toContain(NO_SHELL_OUTPUT_VERDICT);
      expect(verdict.message).not.toContain(SHELL_PROGRESS_COUNTED);
      expect(verdict.message).toContain(`(received ${JSON.stringify(prologue)})`);
    },
  );

  test.each(RECORDED_ATTACH_PROLOGUES)(
    'a shell that keeps writing behind what $host wrote on attach is counted from its own first byte',
    async ({ prologue }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const stream = createFakeStream();
      stream.emit(`${prologue}${SHELL_WRITTEN_STEP}`);
      const stopShell = scheduleEmissions(
        stream,
        evenCadence(SHELL_WRITTEN_STEP, CONTAINED_WAIT_STEP_MS, CONTAINED_WAIT_CONTAINMENT_MS),
      );
      const { verdict, settled } = watchContainedWait(stream, {
        stallMs: CONTAINED_WAIT_WINDOW_MS,
        intervalMs: ADVANCEMENT_POLL_MS,
        backstopAt: performance.now() + CONTAINED_WAIT_CONTAINMENT_MS,
      });
      try {
        await vi.advanceTimersByTimeAsync(CONTAINED_WAIT_CONTAINMENT_MS + ADVANCEMENT_POLL_MS);
        expect(verdict.settled).toBe('refused');
        expect(verdict.message).toContain(CONTAINMENT_VERDICT);
        expect(verdict.message).toContain(
          `${verdict.buffer.length - prologue.length} characters counted from the shell's first output on`,
        );
      } finally {
        stopShell();
        await settled;
      }
    },
  );
});

const SHELL_EXIT = 'exited (code 1, signal none)';
