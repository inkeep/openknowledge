import { EventEmitter } from 'node:events';
import { cpus } from 'node:os';
import { PassThrough } from 'node:stream';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, cpus: vi.fn(actual.cpus) };
});

import {
  collectWindowsOsState,
  startWindowsOsState,
  WINDOWS_OS_MAX_RAW_BYTES,
  type WindowsOsCollection,
  type WindowsOsStateOptions,
  type WindowsQueryHelper,
  windowsPowerShellPath,
} from '../support/windows-os-state.test-helper.ts';
import { assertBoundedWindowsOsState } from '../support/windows-os-state-contract.test-helper.ts';

const processSample = {
  status: 'captured',
  pid: 4_242,
  parentPid: 12,
  createdAtMs: 1_700_000_000_000,
  secondCreatedAtMs: 1_700_000_000_000,
  first: { userMs: 11, kernelMs: 2, threadCount: 1 },
  second: { userMs: 13, kernelMs: 3, threadCount: 1 },
  threads: [{ id: 8, state: 'wait', waitReason: 'user-request' }],
  omittedThreads: 0,
  privateContent: 'secret title',
};
const emptyConsole = {
  status: 'captured',
  candidateCount: 0,
  candidates: [],
  unavailableCandidates: [],
  omittedCandidates: 0,
};

function recordingQuery(
  raw: string | null,
  options?: {
    pid?: number | undefined;
    ready?: boolean;
    code?: number;
    killResult?: boolean;
    killThrows?: boolean;
  },
) {
  const sends: string[] = [];
  const unrefs: string[] = [];
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    pid: options !== undefined && Object.hasOwn(options, 'pid') ? options.pid : 99_999,
    stdout,
    stderr,
    stdin,
    kill() {
      sends.push('helper-kill-request');
      if (options?.killThrows) throw new Error('private helper command');
      return options?.killResult ?? true;
    },
    unref() {
      unrefs.push('helper-unref');
    },
  });
  const spawnQuery = (_file: string, _args: string[]): WindowsQueryHelper => {
    if (options?.ready !== false) {
      queueMicrotask(() => stdout.write('READY\n'));
      stdin.once('data', () => {
        if (raw !== null) {
          stdout.write(`RESULT ${raw}\n`);
          queueMicrotask(() => child.emit('close', options?.code ?? 0, null));
        }
      });
    }
    return child;
  };
  return { spawnQuery, sends, unrefs, child, stdout, stderr, stdin };
}

afterEach(() => {
  vi.useRealTimers();
  vi.mocked(cpus).mockReset();
});

test('a projected raw result retains typed shell and machine samples without arbitrary content', async () => {
  const raw = JSON.stringify({
    version: 1,
    shells: [processSample],
    console: emptyConsole,
    privateContent: 'secret environment',
  });
  const query = recordingQuery(raw);
  const result = await collectWindowsOsState({
    pid: 4_242,
    parentPid: 12,
    platform: 'win32',
    spawnQuery: query.spawnQuery,
  });
  assertBoundedWindowsOsState(result, 4_242);
  expect(() => assertBoundedWindowsOsState({ ...result, version: 2 }, 4_242)).toThrow();
  expect(() =>
    assertBoundedWindowsOsState({ ...result, console: { status: 'unavailable' } }, 4_242),
  ).toThrow();
  expect(() =>
    assertBoundedWindowsOsState(
      { ...result, console: { status: 'unavailable', reason: 'captured' } },
      4_242,
    ),
  ).toThrow();
  if (result.shell.status === 'captured') {
    const invalidShell = {
      ...result.shell,
      value: { ...result.shell.value, first: { ...result.shell.value.first, userMs: -1 } },
    };
    expect(() =>
      assertBoundedWindowsOsState(
        { ...result, shell: invalidShell, targets: [{ requestedPid: 4_242, shell: invalidShell }] },
        4_242,
      ),
    ).toThrow();
  }
  expect(() =>
    assertBoundedWindowsOsState({ ...result, privateContent: 'secret' }, 4_242),
  ).toThrow();
  expect(result.shell).toEqual(
    expect.objectContaining({
      status: 'captured',
      value: expect.objectContaining({
        pid: 4_242,
        createdAtMs: processSample.createdAtMs,
        threads: [{ id: 8, state: 'wait', waitReason: 'user-request' }],
      }),
    }),
  );
  expect(result.machine).toEqual(expect.objectContaining({ status: 'captured' }));
  expect(result.console).toEqual(expect.objectContaining({ status: 'captured' }));
  expect(result.helper).toEqual(
    expect.objectContaining({
      requested: false,
      delivery: 'not-attempted',
      exit: 'observed-before-request',
    }),
  );
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(query.sends).toEqual([]);
});

test('a bounded multi-target request uses one helper and retains each requested process identity', async () => {
  const query = recordingQuery(
    JSON.stringify({
      version: 1,
      shells: [processSample, { ...processSample, pid: 4_243 }],
      console: emptyConsole,
    }),
  );
  let launches = 0;
  const result = await collectWindowsOsState({
    pid: 4_242,
    additionalPids: [4_243],
    platform: 'win32',
    spawnQuery: (file, args) => {
      launches += 1;
      return query.spawnQuery(file, args);
    },
  });
  expect(result.targets.map((target) => target.requestedPid)).toEqual([4_242, 4_243]);
  expect(result.targets.every((target) => target.shell.status === 'captured')).toBe(true);
  expect(launches).toBe(1);
});

const shellFrame = JSON.stringify({ version: 1, shells: [{ ...processSample, parentPid: null }] });

test('a deadline after the process frame keeps the sampled shell on a partial record', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const query = recordingQuery(null, { ready: false });
  const running = startWindowsOsState({
    pid: 4_242,
    parentPid: 12,
    platform: 'win32',
    spawnQuery: query.spawnQuery,
  });
  query.stdout.write(`READY\nSHELL ${shellFrame}\n`);
  await new Promise<void>(setImmediate);
  await vi.runAllTimersAsync();
  const result = await running.result;
  expect(result.reason).toBe('deadline');
  expect(result.status).toBe('partial');
  expect(result.shell).toEqual({
    status: 'captured',
    value: expect.objectContaining({ pid: 4_242, parentPid: null, threads: processSample.threads }),
  });
  expect(result.targets).toEqual([{ requestedPid: 4_242, shell: result.shell }]);
  expect(result.console).toEqual({ status: 'unavailable', reason: 'deadline' });
  expect(query.sends).toEqual(['helper-kill-request']);
  expect(JSON.stringify(result)).not.toContain('secret');
  assertBoundedWindowsOsState(result, 4_242);
});

const shellRetentionCases: Array<{
  caseName: string;
  frames: string;
  finish: (running: WindowsOsCollection, query: ReturnType<typeof recordingQuery>) => unknown;
  reason: string;
  status: string;
  shell: unknown;
}> = [
  {
    caseName: 'owner-loss after a valid process frame',
    frames: `SHELL ${shellFrame}\n`,
    finish: (running) => running.cancel('owner-loss'),
    reason: 'owner-loss',
    status: 'partial',
    shell: {
      status: 'captured',
      value: expect.objectContaining({
        pid: 4_242,
        parentPid: null,
        threads: processSample.threads,
      }),
    },
  },
  {
    caseName: 'a stray line after a valid process frame',
    frames: `SHELL ${shellFrame}\nunexpected\n`,
    finish: (running) => running.cancel('deadline'),
    reason: 'deadline',
    status: 'unavailable',
    shell: { status: 'unavailable', reason: 'deadline' },
  },
  {
    caseName: 'a duplicate valid process frame',
    frames: `SHELL ${shellFrame}\nSHELL ${shellFrame}\n`,
    finish: (running) => running.cancel('deadline'),
    reason: 'deadline',
    status: 'unavailable',
    shell: { status: 'unavailable', reason: 'deadline' },
  },
  {
    caseName: 'output overflow after a process frame',
    frames: `SHELL ${shellFrame}\n`,
    finish: (_running, query) => query.stderr.write('x'.repeat(WINDOWS_OS_MAX_RAW_BYTES + 1)),
    reason: 'output-limit',
    status: 'unavailable',
    shell: { status: 'unavailable', reason: 'output-limit' },
  },
  {
    caseName: 'a process frame after the result frame',
    frames: `RESULT ${JSON.stringify({ version: 1, shells: [processSample], console: emptyConsole })}\nSHELL ${shellFrame}\n`,
    finish: (_running, query) => query.child.emit('close', 0, null),
    reason: 'invalid-shape',
    status: 'unavailable',
    shell: { status: 'unavailable', reason: 'invalid-shape' },
  },
];

test.each(shellRetentionCases)(
  '$caseName settles with $reason and shell $shell.status',
  async ({ frames, finish, reason, status, shell }) => {
    const query = recordingQuery(null, { ready: false });
    const running = startWindowsOsState({
      pid: 4_242,
      parentPid: 12,
      platform: 'win32',
      spawnQuery: query.spawnQuery,
    });
    query.stdout.write(`READY\n${frames}`);
    await new Promise<void>(setImmediate);
    finish(running, query);
    const result = await running.result;
    expect(result.requestedPid).toBe(4_242);
    expect(result.targets).toEqual([{ requestedPid: 4_242, shell }]);
    expect(result.reason).toBe(reason);
    expect(result.status).toBe(status);
    expect(result.shell).toEqual(shell);
    expect(result.console).toEqual({ status: 'unavailable', reason });
  },
);

test('an owned helper with no PID receives no termination call at a deadline', async () => {
  const query = recordingQuery(null, { pid: undefined, ready: false });
  const result = await collectWindowsOsState({
    pid: 4_242,
    platform: 'win32',
    spawnQuery: query.spawnQuery,
  });
  expect(result.reason).toBe('query-start-failed');
  expect(query.child.pid).toBeUndefined();
  expect(result.helper.delivery).toBe('not-attempted');
  expect(query.sends).toEqual([]);
  expect(() => query.child.emit('error', new Error('private spawn command'))).not.toThrow();
});

test('a zero helper PID is rejected without a termination call', async () => {
  const query = recordingQuery(null, { pid: 0, ready: false });
  const result = await collectWindowsOsState({
    pid: 4_242,
    platform: 'win32',
    spawnQuery: query.spawnQuery,
  });
  expect(query.child.pid).toBe(0);
  expect(result.reason).toBe('query-start-failed');
  expect(result.helper.delivery).toBe('not-attempted');
  expect(query.sends).toEqual([]);
});

test('a helper that exits before a result frame reports query-exited', async () => {
  const query = recordingQuery(null, { ready: false });
  const running = startWindowsOsState({
    pid: 4_242,
    platform: 'win32',
    spawnQuery: query.spawnQuery,
  });
  query.child.emit('close', 88, null);
  const result = await running.result;
  expect(result.reason).toBe('query-exited');
  expect(result.helper.exit).toBe('observed-before-request');
});

test('observed helper exit prevents a later deadline from sending a termination request', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const query = recordingQuery(null, { ready: false });
  const running = startWindowsOsState({
    pid: 4_242,
    platform: 'win32',
    spawnQuery: query.spawnQuery,
  });
  query.child.emit('exit', 0, null);
  await vi.runAllTimersAsync();
  const result = await running.result;
  expect(result.helper).toEqual(
    expect.objectContaining({
      requested: true,
      delivery: 'already-exited',
      exit: 'observed-before-request',
    }),
  );
  expect(query.sends).toEqual([]);
});

test('owner disposal requests only its recording helper and seals late output', async () => {
  const query = recordingQuery(null, { ready: false });
  const running = startWindowsOsState({
    pid: 4_242,
    platform: 'win32',
    spawnQuery: query.spawnQuery,
  });
  const cancelled = running.cancel('owner-loss');
  const result = await running.result;
  expect(cancelled).toBe(result);
  expect(result.helper).toEqual(
    expect.objectContaining({
      requested: true,
      reason: 'owner-loss',
      delivery: 'accepted',
      exit: 'not-observed',
    }),
  );
  expect(query.sends).toEqual(['helper-kill-request']);
  query.child.emit('exit', 86, null);
  expect(result.helper.exit).toBe('not-observed');
});

test('a never-settling helper is cancelled through its recording handle at the collection deadline', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const query = recordingQuery(null, { ready: false });
  const running = startWindowsOsState({
    pid: 4_242,
    platform: 'win32',
    spawnQuery: query.spawnQuery,
  });
  await vi.runAllTimersAsync();
  const result = await running.result;
  expect(result.reason).toBe('deadline');
  expect(result.helper).toEqual(
    expect.objectContaining({
      requested: true,
      reason: 'deadline',
      delivery: 'accepted',
      exit: 'not-observed',
    }),
  );
  expect(query.sends).toEqual(['helper-kill-request']);
  query.child.emit('close', 1, null);
  expect(result.helper.exit).toBe('not-observed');
});

test('an unsupported platform or spent budget does not start the helper', async () => {
  const query = recordingQuery(null, { ready: false });
  let starts = 0;
  const spawnQuery: WindowsOsStateOptions['spawnQuery'] = (file, args) => {
    starts += 1;
    return query.spawnQuery(file, args);
  };
  const unsupported = await collectWindowsOsState({
    pid: 4_242,
    platform: 'darwin',
    spawnQuery,
  });
  const spent = await collectWindowsOsState({
    pid: 4_242,
    platform: 'win32',
    budgetMs: 0,
    spawnQuery,
  });
  const lessThanOneMs = await collectWindowsOsState({
    pid: 4_242,
    platform: 'win32',
    budgetMs: 0.5,
    spawnQuery,
  });
  expect(unsupported.reason).toBe('unsupported-platform');
  expect(spent.reason).toBe('no-budget');
  expect(lessThanOneMs.reason).toBe('no-budget');
  expect(starts).toBe(0);
  expect(query.sends).toEqual([]);
});

test('the Windows PowerShell path reads SystemRoot case-insensitively with Windows separators', () => {
  expect(windowsPowerShellPath({ systemroot: 'D:\\Win' })).toBe(
    'D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
  expect(windowsPowerShellPath({})).toBe(
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
});
