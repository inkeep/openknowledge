import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { currentDesktopProduct } from '@inkeep/openknowledge-core/constants/product';
import {
  backgroundHostPaths,
  ensurePrivateRunDir,
  registerHostProcess,
} from '@inkeep/openknowledge-core/server';
import { resolveLockDir } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, test } from 'vitest';
import { runDiagnose } from './diagnose.ts';
import {
  HOLDER_PID,
  HOLDER_STARTED_AT,
  inspectHolderLock,
} from './lock-holder-identity.test-helper.ts';
import type { LockState } from './lock-state.ts';

function makeTmpDir(): string {
  return mkdtempSync(resolve(tmpdir(), 'ok-diagnose-test-'));
}

function listener(port: number, pid = process.pid): string {
  return `node ${pid} user 20u IPv4 0x123 0t0 TCP 127.0.0.1:${port} (LISTEN)\n`;
}

function makeServerLock(pid: number, worktreeRoot: string, port = 5173): LockState {
  return {
    status: 'alive',
    lockPath: join(resolveLockDir(worktreeRoot), 'server.lock'),
    lock: {
      pid,
      hostname: 'test-host',
      port,
      startedAt: '2026-05-06T10:00:00.000Z',
      worktreeRoot,
    },
  };
}

function makeBaseDeps(outDir: string) {
  return {
    home: outDir,
    discover: async () => [],
    inspect: (): LockState => ({ status: 'missing', lockPath: '' }),
    resolveCommand: (_: number) => '/usr/local/bin/node /tmp/cli.ts start',
    resolveUsage: (_: number) => ({ cpuPercent: 1.2, memPercent: 0.4 }),
    collectLsofFn: (_: number) => 'COMMAND  PID  USER  FD  TYPE  DEVICE  SIZE  NAME\n',
    getEndpoints: (_: number): unknown[] | null => null,
    profiler: async () => false,
    isAlive: (_: number) => true,
    sendSignal: (_: number, __: string) => {},
    sleep: async (_: number) => {},
    output: outDir,
    log: (_: string) => {},
  };
}

function makeFakeProfile(): string {
  return JSON.stringify({
    nodes: [
      {
        id: 1,
        hitCount: 0,
        callFrame: { functionName: '(root)', url: '', lineNumber: -1, columnNumber: -1 },
        children: [2],
      },
      {
        id: 2,
        hitCount: 5,
        callFrame: {
          functionName: 'readSyncMessage',
          url: 'file:///app.mjs',
          lineNumber: 172,
          columnNumber: 10,
        },
        children: [],
      },
    ],
    samples: [2, 2, 2, 2, 2],
    startTime: 0,
    endTime: 15000000,
  });
}

let tmpDirs: string[] = [];

afterEach(() => {
  for (const d of tmpDirs) {
    if (existsSync(d)) rmSync(d, { recursive: true, force: true });
  }
  tmpDirs = [];
});

describe('runDiagnose', () => {
  test('exits early when pid does not exist', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const logs: string[] = [];

    await runDiagnose(
      { pid: 999999999, noInspector: true, output: out },
      {
        ...makeBaseDeps(out),
        isAlive: () => false,
        log: (m) => logs.push(m),
      },
    );

    expect(logs.some((l) => l.includes('No process'))).toBe(true);
    expect(existsSync(join(out, 'metadata.json'))).toBe(false);
  });

  test('writes metadata.json and lsof.txt with --no-inspector', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const profiles: string[] = [];

    await runDiagnose(
      { pid: process.pid, noInspector: true, output: out },
      {
        ...makeBaseDeps(out),
        collectLsofFn: () => listener(9229),
        getEndpoints: () => [{ webSocketDebuggerUrl: 'ws://127.0.0.1:9229/abc' }],
        profiler: async (url) => {
          profiles.push(url);
          return false;
        },
      },
    );

    const meta = JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf-8'));
    expect(meta.pid).toBe(process.pid);
    expect(meta.command).toContain('cli.ts');
    expect(meta.usage?.cpuPercent).toBe(1.2);
    expect(existsSync(join(out, 'lsof.txt'))).toBe(true);
    expect(existsSync(join(out, 'cpu.cpuprofile'))).toBe(false);
    expect(existsSync(join(out, 'inspector-endpoints.json'))).toBe(false);
    expect(profiles).toEqual([]);
  });

  test('lockInfo populated when pid matches a discovered lock', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const pid = process.pid;
    const worktreeRoot = '/tmp/my-content';

    await runDiagnose(
      { pid, noInspector: true, output: out },
      {
        ...makeBaseDeps(out),
        discover: async () => [resolveLockDir(worktreeRoot)],
        inspect: () => makeServerLock(pid, worktreeRoot),
      },
    );

    const meta = JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf-8'));
    expect(meta.lockInfo).not.toBeNull();
    expect(meta.lockInfo.lock.pid).toBe(pid);
    expect(meta.lockInfo.lock.worktreeRoot).toBe(worktreeRoot);
  });

  test.each([
    ['confirmed', undefined],
    ['unreadable', 'process-start-unreadable'],
    ['mismatch', 'process-start-mismatch'],
  ] as const)(
    'a %s lock holder records identityCause %s in lockInfo',
    async (identity, identityCause) => {
      const out = makeTmpDir();
      const lockDir = makeTmpDir();
      tmpDirs.push(out, lockDir);
      const logs: string[] = [];

      await runDiagnose(
        { pid: HOLDER_PID, noInspector: true, output: out },
        {
          ...makeBaseDeps(out),
          discover: async () => [lockDir],
          inspect: (dir) => inspectHolderLock(dir, identity),
          log: (m) => logs.push(m),
        },
      );

      const meta = JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf-8'));
      expect(meta.lockInfo).toMatchObject({ state: 'alive', lock: { pid: HOLDER_PID } });
      expect(meta.lockInfo.identityCause).toBe(identityCause);
      const unconfirmedNotes = logs.filter((line) =>
        line.includes('Lock holder identity unconfirmed'),
      );
      expect(unconfirmedNotes).toHaveLength(identityCause === undefined ? 0 : 1);
    },
  );

  test('lockInfo stays empty when the matching lock records a pid that now belongs to another process', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const pid = process.pid;
    const worktreeRoot = '/tmp/restarted-content';

    await runDiagnose(
      { pid, noInspector: true, output: out },
      {
        ...makeBaseDeps(out),
        discover: async () => [resolveLockDir(worktreeRoot)],
        inspect: () => ({
          status: 'reused-pid',
          lockPath: join(resolveLockDir(worktreeRoot), 'server.lock'),
          lock: {
            pid,
            hostname: 'test-host',
            port: 5173,
            startedAt: '2026-05-06T10:00:00.000Z',
            worktreeRoot,
          },
          text: '',
        }),
      },
    );

    const meta = JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf-8'));
    expect(meta.pid).toBe(pid);
    expect(meta.lockInfo).toBeNull();
  });

  test('output dir defaults to diagnostics in the folder state directory when lock found', async () => {
    const contentDir = makeTmpDir();
    tmpDirs.push(contentDir);
    const pid = process.pid;
    const logs: string[] = [];

    await runDiagnose(
      { pid, noInspector: true },
      {
        ...makeBaseDeps(contentDir),
        discover: async () => [resolveLockDir(contentDir)],
        inspect: () => makeServerLock(pid, contentDir),
        log: (m) => logs.push(m),
      },
    );

    const outputLine = logs.find((l) => l.startsWith('Output:')) ?? '';
    expect(outputLine).toContain(join(resolveLockDir(contentDir), 'diagnostics'));
  });

  test('writes inspector-endpoints.json, cpu.cpuprofile, and stacks.txt when endpoints available', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const fakeProfile = makeFakeProfile();

    await runDiagnose(
      { pid: process.pid, output: out },
      {
        ...makeBaseDeps(out),
        collectLsofFn: () => listener(9229),
        getEndpoints: () => [{ webSocketDebuggerUrl: 'ws://127.0.0.1:9229/abc' }],
        profiler: async (_wsUrl, _ms, _pid, outDir) => {
          writeFileSync(join(outDir, 'cpu.cpuprofile'), fakeProfile);
          return true;
        },
      },
    );

    expect(existsSync(join(out, 'inspector-endpoints.json'))).toBe(true);
    expect(existsSync(join(out, 'cpu.cpuprofile'))).toBe(true);
    expect(existsSync(join(out, 'stacks.txt'))).toBe(true);
    const stacks = readFileSync(join(out, 'stacks.txt'), 'utf-8');
    expect(stacks).toContain('readSyncMessage');
    expect(stacks).toContain('Top leaf nodes');
    expect(stacks).toContain('Top stacks');
  });

  test.each([
    { reason: 'lsof is unavailable', lsof: null },
    { reason: 'the target has no listeners', lsof: 'no listeners' },
    {
      reason: 'an open filename resembles a listener',
      lsof: `node ${process.pid} user 5r REG 1,2 0 3 /tmp/TCP 127.0.0.1:9229 (LISTEN)\n`,
    },
    { reason: 'the debugger URL points to a different port', lsof: listener(9230) },
  ])('does not profile another process when $reason', async ({ lsof }) => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const profiles: string[] = [];
    await runDiagnose(
      { pid: process.pid, output: out },
      {
        ...makeBaseDeps(out),
        collectLsofFn: () => lsof,
        getEndpoints: () => [{ webSocketDebuggerUrl: 'ws://127.0.0.1:9229/other' }],
        profiler: async (url) => {
          profiles.push(url);
          return false;
        },
      },
    );
    expect(profiles).toEqual([]);
    expect(existsSync(join(out, 'inspector-endpoints.json'))).toBe(false);
  });

  test('collects read-only diagnostics without signaling an unregistered child', async ({
    onTestFinished,
    signal,
  }) => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const child =
      process.platform === 'win32'
        ? spawn(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { env: {} })
        : spawn('/bin/cat', [], { env: {} });
    const closed = once(child, 'close');
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    });
    child.stdin.write('ready');
    await once(child.stdout, 'data', { signal });
    const pid = child.pid;
    if (pid === undefined) throw new Error('Missing child pid');
    const logs: string[] = [];
    await runDiagnose(
      { pid, output: out },
      {
        home: out,
        discover: async () => [],
        collectLsofFn: () => 'open files',
        getEndpoints: () => null,
        log: (line) => logs.push(line),
      },
    );
    child.stdin.end();
    expect(await closed).toEqual([0, null]);
    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8')).pid).toBe(pid);
    expect(readFileSync(join(out, 'lsof.txt'), 'utf8')).toBe('open files');
    expect(logs.join('\n')).toMatch(/skipp.*SIGUSR1.*start.*profile/i);
    expect(readFileSync(join(out, 'inspector-skipped.txt'), 'utf8')).toContain(' ps');
  });

  test('sends SIGUSR1 when inspector not initially available', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    let signalSent = false;

    await runDiagnose(
      { pid: HOLDER_PID, output: out },
      {
        ...makeBaseDeps(out),
        discover: async () => [out],
        inspect: (dir) => inspectHolderLock(dir, 'confirmed'),
        getEndpoints: () => null,
        sendSignal: (pid, signal) => {
          signalSent = pid === HOLDER_PID && signal === 'SIGUSR1';
        },
      },
    );

    expect(signalSent).toBe(true);
  });

  test('skips SIGUSR1 for a verified holder when lsof returns no listing', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const signals: string[] = [];
    const logs: string[] = [];
    await runDiagnose(
      { pid: HOLDER_PID, output: out },
      {
        ...makeBaseDeps(out),
        discover: async () => [out],
        inspect: (dir) => inspectHolderLock(dir, 'confirmed'),
        collectLsofFn: () => null,
        sendSignal: (_, signal) => signals.push(signal),
        log: (line) => logs.push(line),
      },
    );
    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8')).lockInfo.state).toBe(
      'alive',
    );
    expect(signals).toEqual([]);
    expect(logs.join('\n')).toMatch(/skipp.*SIGUSR1.*listener ownership/i);
    expect(readFileSync(join(out, 'inspector-skipped.txt'), 'utf8')).toMatch(
      /listener ownership.*lsof/i,
    );
  });

  test.each([
    ['mismatch', /cause: process-start-mismatch/],
    ['unreadable', /cause: process-start-unreadable/],
    ['unrecorded', /records no process start.*restart that server/],
  ] as const)(
    'skips SIGUSR1 when the server process start is %s and names why',
    async (identity, recovery) => {
      const out = makeTmpDir();
      tmpDirs.push(out);
      const signals: string[] = [];
      await runDiagnose(
        { pid: HOLDER_PID, output: out },
        {
          ...makeBaseDeps(out),
          discover: async () => [out],
          inspect: (dir) =>
            identity === 'unrecorded'
              ? makeServerLock(HOLDER_PID, dir)
              : inspectHolderLock(dir, identity),
          sendSignal: (_, signal) => signals.push(signal),
        },
      );
      expect(signals).toEqual([]);
      const skipped = readFileSync(join(out, 'inspector-skipped.txt'), 'utf8');
      expect(skipped).toMatch(recovery);
      expect(skipped).not.toContain('retry with the current server PID');
    },
  );

  test('withholds SIGUSR1 if the verified holder changes during collection', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const signals: string[] = [];
    let collected = false;
    await runDiagnose(
      { pid: HOLDER_PID, output: out },
      {
        ...makeBaseDeps(out),
        discover: async () => [out],
        inspect: (dir) => inspectHolderLock(dir, collected ? 'mismatch' : 'confirmed'),
        collectLsofFn: () => {
          collected = true;
          return 'no listeners';
        },
        sendSignal: (_, signal) => signals.push(signal),
      },
    );
    expect(JSON.parse(readFileSync(join(out, 'metadata.json'), 'utf8')).lockInfo.state).toBe(
      'alive',
    );
    expect(collected).toBe(true);
    expect(signals).toEqual([]);
  });

  test.each(['gateway', 'registry'] as const)(
    'only signals the background process matching the %s pid and start time',
    async (source) => {
      const home = makeTmpDir();
      tmpDirs.push(home);
      const paths = backgroundHostPaths(currentDesktopProduct(), home);
      const pid = process.pid;
      const startedAt = '2026-04-16T00:00:00Z';
      const startedAtMs = Date.parse(startedAt);
      if (source === 'gateway') {
        ensurePrivateRunDir(paths);
        writeFileSync(
          paths.discoveryPath,
          JSON.stringify({
            pid,
            startedAt,
            hostname: hostname(),
            processStart: { startedAtMs },
            port: 0,
            worktreeRoot: paths.stateRoot,
          }),
          { mode: 0o600 },
        );
      } else {
        registerHostProcess(paths, {
          pid,
          kind: 'folder-sync',
          hostPid: process.ppid,
          startedAt,
          osStartedAt: startedAtMs,
        });
      }
      const signals: string[] = [];
      const diagnose = (target: number, liveStart: number) =>
        runDiagnose(
          { pid: target, output: home },
          {
            ...makeBaseDeps(home),
            readProcessStart: () => ({ clock: 'creation', startedAtMs: liveStart }),
            sendSignal: (_, signal) => signals.push(signal),
          },
        );
      await diagnose(pid + 1, startedAtMs);
      expect(signals).toEqual([]);
      await diagnose(pid, startedAtMs + 60_000);
      expect(signals).toEqual([]);
      await diagnose(pid, startedAtMs);
      expect(signals).toEqual(['SIGUSR1']);
    },
  );

  test('does not signal a registered process whose start time was never recorded', async () => {
    const home = makeTmpDir();
    tmpDirs.push(home);
    registerHostProcess(backgroundHostPaths(currentDesktopProduct(), home), {
      pid: process.pid,
      kind: 'folder-sync',
      hostPid: process.ppid,
      startedAt: '2026-04-16T00:00:00Z',
      osStartedAt: null,
    });
    const signals: string[] = [];
    await runDiagnose(
      { pid: process.pid, output: home },
      {
        ...makeBaseDeps(home),
        readProcessStart: () => null,
        sendSignal: (_, signal) => signals.push(signal),
      },
    );
    expect(signals).toEqual([]);
    expect(readFileSync(join(home, 'inspector-skipped.txt'), 'utf8')).toContain(
      `could not match PID ${process.pid}`,
    );
  });

  test('does not send SIGUSR1 to a verified process when noInspector is true', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    let signalSent = false;
    const startedAtMs = Date.parse(HOLDER_STARTED_AT);
    registerHostProcess(backgroundHostPaths(currentDesktopProduct(), out), {
      pid: HOLDER_PID,
      kind: 'folder-sync',
      hostPid: process.ppid,
      startedAt: HOLDER_STARTED_AT,
      osStartedAt: startedAtMs,
    });

    await runDiagnose(
      { pid: HOLDER_PID, noInspector: true, output: out },
      {
        ...makeBaseDeps(out),
        discover: async () => [out],
        inspect: (dir) => inspectHolderLock(dir, 'confirmed'),
        readProcessStart: () => ({ clock: 'creation', startedAtMs }),
        sendSignal: () => {
          signalSent = true;
        },
      },
    );

    expect(signalSent).toBe(false);
  });

  test('process-stats.jsonl written when profiler emits stats', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const pid = process.pid;
    const fakeProfile = makeFakeProfile();

    await runDiagnose(
      { pid, output: out },
      {
        ...makeBaseDeps(out),
        collectLsofFn: () => listener(9229),
        getEndpoints: () => [{ webSocketDebuggerUrl: 'ws://127.0.0.1:9229/abc' }],
        profiler: async (_wsUrl, _ms, _pid, outDir, onStat) => {
          writeFileSync(join(outDir, 'cpu.cpuprofile'), fakeProfile);
          onStat({
            ts: '2026-05-06T10:00:00Z',
            pid,
            cpuPercent: 99.5,
            memPercent: 1.0,
            rssKb: 512000,
            vszKb: 1000000,
          });
          onStat({
            ts: '2026-05-06T10:00:01Z',
            pid,
            cpuPercent: 98.2,
            memPercent: 1.1,
            rssKb: 513000,
            vszKb: 1000000,
          });
          return true;
        },
      },
    );

    expect(existsSync(join(out, 'process-stats.jsonl'))).toBe(true);
    const lines = readFileSync(join(out, 'process-stats.jsonl'), 'utf-8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({ cpuPercent: 99.5 });
  });

  test.each([
    { movesListener: true, profiled: true },
    { movesListener: false, profiled: false },
  ])(
    'after SIGUSR1 profiles only through a listener the target owns (signal moves listener: $movesListener)',
    async ({ movesListener, profiled }) => {
      const out = makeTmpDir();
      tmpDirs.push(out);
      const fakeProfile = makeFakeProfile();
      let callCount = 0;
      let listeningPort = 9230;
      const signals: string[] = [];

      await runDiagnose(
        { pid: HOLDER_PID, output: out },
        {
          ...makeBaseDeps(out),
          discover: async () => [out],
          inspect: (dir) => inspectHolderLock(dir, 'confirmed'),
          collectLsofFn: (pid) => listener(listeningPort, pid),
          getEndpoints: (port) => {
            callCount++;
            if (port !== 9229) return null;
            return [{ webSocketDebuggerUrl: 'ws://127.0.0.1:9229/abc' }];
          },
          sendSignal: (_, signal) => {
            signals.push(signal);
            if (movesListener) listeningPort = 9229;
          },
          sleep: async () => {},
          profiler: async (_wsUrl, _ms, _pid, outDir) => {
            writeFileSync(join(outDir, 'cpu.cpuprofile'), fakeProfile);
            return true;
          },
        },
      );

      expect(signals).toEqual(['SIGUSR1']);
      expect(callCount).toBe(2);
      expect(existsSync(join(out, 'inspector-endpoints.json'))).toBe(profiled);
      expect(existsSync(join(out, 'cpu.cpuprofile'))).toBe(profiled);
      expect(existsSync(join(out, 'stacks.txt'))).toBe(profiled);
    },
  );

  test('gracefully handles profiler failure — no crash, no profile artifacts', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const logs: string[] = [];

    await runDiagnose(
      { pid: process.pid, output: out },
      {
        ...makeBaseDeps(out),
        collectLsofFn: () => listener(9229),
        getEndpoints: () => [{ webSocketDebuggerUrl: 'ws://127.0.0.1:9229/abc' }],
        profiler: async () => false,
        log: (m) => logs.push(m),
      },
    );

    expect(existsSync(join(out, 'cpu.cpuprofile'))).toBe(false);
    expect(existsSync(join(out, 'stacks.txt'))).toBe(false);
    expect(logs.some((l) => l.includes('CPU profile capture failed'))).toBe(true);
  });

  test('privacy warning mentions all artifact types', async () => {
    const out = makeTmpDir();
    tmpDirs.push(out);
    const logs: string[] = [];

    await runDiagnose(
      { pid: process.pid, noInspector: true, output: out },
      {
        ...makeBaseDeps(out),
        log: (m) => logs.push(m),
      },
    );

    const allOutput = logs.join('\n');
    expect(allOutput).toContain('Before sharing');
    expect(allOutput).toContain('metadata.json');
    expect(allOutput).toContain('lsof.txt');
    expect(allOutput).toContain('cpu.cpuprofile');
    expect(allOutput).toContain('safe to share');
  });
});
