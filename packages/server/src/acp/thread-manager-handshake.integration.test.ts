import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as realDelay } from 'node:timers/promises';
import type {
  ThreadEvent,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test, vi } from 'vitest';
import type { AgentSessionManager } from '../agent-sessions.ts';
import { AcpRegistry } from './registry.ts';
import {
  cleanUpAfterEachTest,
  fakeSessionManager,
  internals,
  log,
  makeManager,
  realNow,
  testDeadline,
  tmp,
  waitUntil,
} from './thread-manager.test-helper.ts';

cleanUpAfterEachTest();

async function withRetryClock<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const remaining = testDeadline - realNow();
  if (remaining <= 0) throw new Error('the test deadline was spent before retry started');
  const stop = new AbortController();
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    return await Promise.race([
      run(stop.signal),
      realDelay(remaining, undefined, { signal: stop.signal }).then(() => {
        throw new Error('the test deadline was spent while driving the retry clock');
      }),
    ]);
  } finally {
    stop.abort();
    vi.useRealTimers();
  }
}

async function waitForRetryMarker(path: string, signal: AbortSignal): Promise<void> {
  while (!existsSync(path)) await realDelay(25, undefined, { signal });
}

describe('AcpThreadManager handshake time limits', () => {
  type StatusEvent = Extract<ThreadEvent, { kind: 'status' }>;

  function collectStatuses(into: StatusEvent[]): (frame: ThreadServerFrame) => void {
    return (frame) => {
      if (frame.op === 'events') {
        for (const event of frame.events) {
          if (event.kind === 'status') into.push(event);
        }
      } else if (frame.op === 'event' && frame.event.kind === 'status') {
        into.push(frame.event);
      }
    };
  }

  function withStatus(
    statuses: readonly StatusEvent[],
    status: StatusEvent['status'],
  ): StatusEvent | undefined {
    return statuses.find((event) => event.status === status);
  }

  function writeHandshakeAgentScript(
    dir: string,
    name: string,
    opts: {
      pidFile: string;
      hangOn?: 'initialize' | 'session/new' | 'session/resume';
      holdMethods?: readonly ('initialize' | 'session/new' | 'session/resume')[];
      holdWhenFile?: string;
      unblockFile?: string;
      unblockPrefix?: string;
      receivedFile?: string;
      receivedPrefix?: string;
      sigtermReceivedFile?: string;
      releaseExitFile?: string;
    },
  ): string {
    const scriptPath = join(dir, `${name}.mjs`);
    const holdMethods = opts.holdMethods ?? (opts.hangOn === undefined ? [] : [opts.hangOn]);
    writeFileSync(
      scriptPath,
      `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(opts.pidFile)}, String(process.pid) + '\\n');
const sigtermReceivedFile = ${JSON.stringify(opts.sigtermReceivedFile ?? null)};
const releaseExitFile = ${JSON.stringify(opts.releaseExitFile ?? null)};
if (releaseExitFile !== null) {
  process.on('SIGTERM', () => {
    if (sigtermReceivedFile !== null) writeFileSync(sigtermReceivedFile, 'sigterm');
    const poll = setInterval(() => {
      if (!existsSync(releaseExitFile)) return;
      clearInterval(poll);
      process.exit(0);
    }, 15);
  });
}
const write = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const holdMethods = new Set(${JSON.stringify(holdMethods)});
const holdWhenFile = ${JSON.stringify(opts.holdWhenFile ?? null)};
const unblockFile = ${JSON.stringify(opts.unblockFile ?? null)};
const unblockPrefix = ${JSON.stringify(opts.unblockPrefix ?? null)};
const receivedFile = ${JSON.stringify(opts.receivedFile ?? null)};
const receivedPrefix = ${JSON.stringify(opts.receivedPrefix ?? null)};
const methodSlug = (method) => method.replace(/\\//g, '-');
const isUnblocked = (method) => {
  if (unblockPrefix !== null) return existsSync(unblockPrefix + methodSlug(method));
  if (unblockFile !== null) return existsSync(unblockFile);
  return false;
};
let buffer = '';
const answer = (msg) => {
  const reply = (result) => write({ jsonrpc: '2.0', id: msg.id, result });
  if (msg.method === 'initialize') {
    reply({
      protocolVersion: 1,
      agentCapabilities: { sessionCapabilities: { resume: {} } },
    });
  } else if (msg.method === 'session/new') {
    reply({ sessionId: 'sess-handshake' });
  } else if (msg.method === 'session/resume') {
    reply({});
  } else if (msg.method === 'session/prompt') {
    reply({ stopReason: 'end_turn' });
  } else if (msg.id !== undefined) {
    reply({});
  }
};
const held = [];
if (unblockFile !== null || unblockPrefix !== null) {
  const poll = setInterval(() => {
    for (let i = held.length - 1; i >= 0; i -= 1) {
      const msg = held[i];
      if (!isUnblocked(msg.method)) continue;
      held.splice(i, 1);
      answer(msg);
    }
  }, 15);
  poll.unref();
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf('\\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\\n');
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    const shouldHold =
      holdMethods.has(msg.method) &&
      (holdWhenFile === null || existsSync(holdWhenFile)) &&
      !isUnblocked(msg.method);
    if (shouldHold) {
      if (receivedPrefix !== null) writeFileSync(receivedPrefix + methodSlug(msg.method), msg.method);
      else if (receivedFile !== null) writeFileSync(receivedFile, msg.method);
      held.push(msg);
      continue;
    }
    answer(msg);
  }
});
`,
    );
    return scriptPath;
  }

  function readPids(pidFile: string): number[] {
    if (!existsSync(pidFile)) return [];
    return readFileSync(pidFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => Number(line));
  }

  function processAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  test('times out a new chat whose agent never answers initialize, stops the process, and lets Try again succeed', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const pidFile = join(localDir, 'pids.txt');
    const unblockFile = join(localDir, 'unblock');
    const receivedFile = join(localDir, 'received');
    const scriptPath = writeHandshakeAgentScript(localDir, 'hang-init', {
      pidFile,
      hangOn: 'initialize',
      unblockFile,
      receivedFile,
    });
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        {
          id: 'hang-init',
          name: 'Hang Init',
          command: process.execPath,
          args: [scriptPath],
        },
      ]),
    );
    const manager = makeManager(contentDir, localDir, { handshakeTimeoutMs: 1_500 });
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'hang-init' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));

    await waitUntil(() => existsSync(receivedFile), 10_000, 'agent received initialize');
    await waitUntil(() => withStatus(statuses, 'error') !== undefined, 15_000, 'init timeout');
    const failed = withStatus(statuses, 'error');
    expect(failed?.failure?.reason).toBe('connect');
    expect(failed?.failure?.agentMessage).toMatch(
      /initialize failed: the agent didn't answer within/,
    );

    const firstPid = readPids(pidFile)[0];
    if (firstPid === undefined) throw new Error('expected spawned agent pid');
    await waitUntil(() => !processAlive(firstPid), 10_000, 'timed-out process stopped');

    writeFileSync(unblockFile, 'go');
    const retried = await manager.retryThread(info.threadId);
    expect(retried.status).toBe('ready');

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('times out a new chat whose agent never answers session/new, stops the process, and lets Try again succeed', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const pidFile = join(localDir, 'pids.txt');
    const unblockFile = join(localDir, 'unblock');
    const receivedFile = join(localDir, 'received');
    const scriptPath = writeHandshakeAgentScript(localDir, 'hang-session', {
      pidFile,
      hangOn: 'session/new',
      unblockFile,
      receivedFile,
    });
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        {
          id: 'hang-session',
          name: 'Hang Session',
          command: process.execPath,
          args: [scriptPath],
        },
      ]),
    );
    const manager = makeManager(contentDir, localDir, { handshakeTimeoutMs: 1_500 });
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'hang-session' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));

    await waitUntil(() => existsSync(receivedFile), 10_000, 'agent received session/new');
    await waitUntil(
      () => withStatus(statuses, 'error') !== undefined,
      15_000,
      'session/new timeout',
    );
    const failed = withStatus(statuses, 'error');
    expect(failed?.failure?.reason).toBe('session-setup');
    expect(failed?.failure?.agentMessage).toMatch(/the agent didn't answer within/);

    const firstPid = readPids(pidFile)[0];
    if (firstPid === undefined) throw new Error('expected spawned agent pid');
    await waitUntil(() => !processAlive(firstPid), 10_000, 'timed-out process stopped');

    writeFileSync(unblockFile, 'go');
    const retried = await manager.retryThread(info.threadId);
    expect(retried.status).toBe('ready');

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('Try again bounds initialize and session/new together within retryReplyWithinMs and returns spawn-failed', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const pidFile = join(localDir, 'pids.txt');
    const receivedPrefix = join(localDir, 'received-');
    const initializeRelease = join(localDir, 'release-initialize');
    const receivedInitialize = `${receivedPrefix}initialize`;
    const receivedSessionNew = `${receivedPrefix}session-new`;
    const scriptPath = writeHandshakeAgentScript(localDir, 'retry-window', {
      pidFile,
      holdMethods: ['initialize', 'session/new'],
      receivedPrefix,
      unblockPrefix: join(localDir, 'release-'),
    });
    writeFileSync(initializeRelease, 'go');
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        {
          id: 'retry-window',
          name: 'Retry Window',
          command: process.execPath,
          args: [scriptPath],
        },
      ]),
    );
    const replyWithinMs = 2_000;
    const manager = makeManager(contentDir, localDir, {
      handshakeTimeoutMs: 5_000,
      retryReplyWithinMs: replyWithinMs,
    });
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'custom', id: 'retry-window' } });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));

    await waitUntil(() => withStatus(statuses, 'error') !== undefined, 15_000, 'initial timeout');
    const firstPid = readPids(pidFile)[0];
    if (firstPid === undefined) throw new Error('expected first spawned agent pid');
    await waitUntil(() => !processAlive(firstPid), 10_000, 'first process stopped');

    rmSync(receivedSessionNew, { force: true });
    rmSync(initializeRelease);
    const retryErr = await withRetryClock(async (signal) => {
      const retry = manager.retryThread(info.threadId).then(
        () => null,
        (err: unknown) => err,
      );
      await waitForRetryMarker(receivedInitialize, signal);
      const initializeTime = 900;
      await vi.advanceTimersByTimeAsync(initializeTime);
      writeFileSync(initializeRelease, 'go');
      await waitForRetryMarker(receivedSessionNew, signal);
      await vi.advanceTimersByTimeAsync(replyWithinMs - initializeTime - 1);
      expect(manager.getInfo(info.threadId)?.status).not.toBe('error');
      await vi.advanceTimersByTimeAsync(1);
      return retry;
    });
    expect(retryErr).toMatchObject({
      code: 'spawn-failed',
      message: expect.stringMatching(/ran out of time/),
    });
    expect(manager.getInfo(info.threadId)?.status).toBe('error');
    const secondPid = readPids(pidFile)[1];
    if (secondPid === undefined) throw new Error('expected retried agent pid');
    await waitUntil(() => !processAlive(secondPid), 10_000, 'retried process stopped');

    await manager.closeThread(info.threadId);
  }, 30_000);

  test('closeThread called immediately on timeout waits for the timed-out agent to finish stopping', async (ctx) => {
    ctx.skip(process.platform === 'win32', 'POSIX SIGTERM trap');
    const contentDir = tmp();
    const localDir = tmp();
    const pidFile = join(localDir, 'pids.txt');
    const sigtermReceivedFile = join(localDir, 'sigterm-received');
    const releaseExitFile = join(localDir, 'release-exit');
    const scriptPath = writeHandshakeAgentScript(localDir, 'hang-close', {
      pidFile,
      hangOn: 'initialize',
      sigtermReceivedFile,
      releaseExitFile,
    });
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        {
          id: 'hang-close',
          name: 'Hang Close',
          command: process.execPath,
          args: [scriptPath],
        },
      ]),
    );
    const closeAllForAgent = vi.fn(async () => {});
    const manager = makeManager(contentDir, localDir, {
      handshakeTimeoutMs: 1_000,
      sessionManager: {
        ...fakeSessionManager,
        closeAllForAgent,
      } as unknown as AgentSessionManager,
    });
    const info = await manager.createThread({ agent: { source: 'custom', id: 'hang-close' } });
    let closed: Promise<void> | null = null;
    let closeSettled = false;
    await manager.subscribe(info.threadId, 0, (frame) => {
      const incoming =
        frame.op === 'events' ? frame.events : frame.op === 'event' ? [frame.event] : [];
      if (incoming.some((event) => event.kind === 'status' && event.status === 'error')) {
        closed ??= manager.closeThread(info.threadId).then(() => {
          closeSettled = true;
        });
      }
    });

    await waitUntil(() => existsSync(sigtermReceivedFile), 15_000, 'child received SIGTERM');
    await waitUntil(() => closed !== null, 15_000, 'closeThread started');
    await new Promise((resolve) => setTimeout(resolve, 150));

    const pid = readPids(pidFile)[0];
    if (pid === undefined) throw new Error('expected spawned agent pid');
    expect(closeAllForAgent).not.toHaveBeenCalled();
    expect(manager.getInfo(info.threadId)?.archived).not.toBe(true);
    expect(closeSettled).toBe(false);
    expect(processAlive(pid)).toBe(true);

    writeFileSync(releaseExitFile, 'exit');
    await closed;
    expect(closeAllForAgent).toHaveBeenCalledTimes(1);
    expect(closeSettled).toBe(true);
    expect(processAlive(pid)).toBe(false);
  }, 30_000);

  test.for(['uvx', 'npx'] as const)(
    'exempts an installing %s agent from the initialize limit while still bounding session/new',
    { timeout: 30_000 },
    async (kind, ctx) => {
      ctx.skip(process.platform === 'win32', 'POSIX shim scripts');
      const contentDir = tmp();
      const localDir = tmp();
      const binDir = tmp();
      const pidFile = join(localDir, 'pids.txt');
      const unblockFile = join(localDir, 'unblock');
      const receivedFile = join(localDir, 'received');

      const writeShim = (scriptPath: string): void => {
        writeFileSync(
          join(binDir, kind),
          `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}"\n`,
          { mode: 0o755 },
        );
        if (kind === 'npx') {
          writeFileSync(
            join(binDir, 'node'),
            `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v${process.versions.node}; exit 0; fi\nexec "${process.execPath}" "$@"\n`,
            { mode: 0o755 },
          );
        }
      };

      const distribution =
        kind === 'uvx'
          ? { uvx: { package: 'fake-uvx-agent', env: { PATH: binDir } } }
          : { npx: { package: '@fake/unpinned-agent', env: { PATH: binDir } } };
      const registry = new AcpRegistry({
        localDir,
        log,
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              agents: [
                {
                  id: `install-${kind}`,
                  name: `Install ${kind}`,
                  version: '1.0.0',
                  distribution,
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )) as typeof fetch,
      });

      const initScript = writeHandshakeAgentScript(localDir, `${kind}-slow-init`, {
        pidFile,
        hangOn: 'initialize',
        unblockFile,
        receivedFile,
      });
      writeShim(initScript);

      const manager = makeManager(contentDir, localDir, {
        registry,
        handshakeTimeoutMs: 1_000,
        retryReplyWithinMs: 2_000,
      });
      const info = await manager.createThread({
        agent: { source: 'registry', id: `install-${kind}` },
      });
      await waitUntil(() => existsSync(receivedFile), 10_000, `${kind} received initialize`);
      await new Promise((resolve) => setTimeout(resolve, 1_250));
      expect(manager.getInfo(info.threadId)?.status).not.toBe('error');

      writeFileSync(unblockFile, 'go');
      await waitUntil(
        () => manager.getInfo(info.threadId)?.status === 'ready',
        15_000,
        `${kind} ready after slow initialize`,
      );
      await manager.closeThread(info.threadId);

      const sessionReceivedFile = join(localDir, 'received-session');
      const sessionScript = writeHandshakeAgentScript(localDir, `${kind}-hang-session`, {
        pidFile,
        hangOn: 'session/new',
        receivedFile: sessionReceivedFile,
      });
      writeShim(sessionScript);

      const statuses: StatusEvent[] = [];
      const second = await manager.createThread({
        agent: { source: 'registry', id: `install-${kind}` },
      });
      await manager.subscribe(second.threadId, 0, collectStatuses(statuses));
      await waitUntil(
        () => existsSync(sessionReceivedFile),
        10_000,
        `${kind} received session/new`,
      );
      await waitUntil(
        () => withStatus(statuses, 'error') !== undefined,
        15_000,
        `${kind} session/new timeout`,
      );
      expect(withStatus(statuses, 'error')?.failure?.reason).toBe('session-setup');

      const retryReceivedFile = join(localDir, 'retry-received');
      const retryUnblockFile = join(localDir, 'retry-unblock');
      const retryScript = writeHandshakeAgentScript(localDir, `${kind}-retry-slow-init`, {
        pidFile,
        hangOn: 'initialize',
        receivedFile: retryReceivedFile,
        unblockFile: retryUnblockFile,
      });
      writeShim(retryScript);

      const retried = manager.retryThread(second.threadId).then(
        (res) => ({ ok: true as const, info: res }),
        (err: unknown) => ({ ok: false as const, err }),
      );
      await waitUntil(
        () => existsSync(retryReceivedFile),
        10_000,
        `${kind} retry received initialize`,
      );
      await new Promise((resolve) => setTimeout(resolve, 2_250));
      writeFileSync(retryUnblockFile, 'go');
      const retryResult = await retried;
      expect(retryResult.ok).toBe(true);
      if (retryResult.ok) expect(retryResult.info.status).toBe('ready');

      const fastRetryManager = makeManager(tmp(), localDir, {
        registry,
        handshakeTimeoutMs: 5_000,
        retryReplyWithinMs: 1_500,
      });
      writeShim(sessionScript);
      const fastStatuses: StatusEvent[] = [];
      const fastThread = await fastRetryManager.createThread({
        agent: { source: 'registry', id: `install-${kind}` },
      });
      await fastRetryManager.subscribe(fastThread.threadId, 0, collectStatuses(fastStatuses));
      await waitUntil(
        () => withStatus(fastStatuses, 'error') !== undefined,
        15_000,
        `${kind} initial fast session timeout`,
      );
      await expect(fastRetryManager.retryThread(fastThread.threadId)).rejects.toMatchObject({
        code: 'spawn-failed',
        message: expect.stringMatching(/ran out of time/),
      });
      await fastRetryManager.closeThread(fastThread.threadId);
      await manager.closeThread(second.threadId);
    },
  );

  test('still bounds initialize for an already-pinned npx registry agent', async (ctx) => {
    ctx.skip(process.platform === 'win32', 'POSIX shim scripts');
    const contentDir = tmp();
    const localDir = tmp();
    const binDir = tmp();
    const pidFile = join(localDir, 'pids.txt');
    const scriptPath = writeHandshakeAgentScript(localDir, 'pinned-hang-init', {
      pidFile,
      hangOn: 'initialize',
    });
    writeFileSync(
      join(binDir, 'npx'),
      `#!/bin/sh\ncase "$*" in *--package=*) exit 0;; esac\nexec "${process.execPath}" "${scriptPath}"\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(binDir, 'node'),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo v${process.versions.node}; exit 0; fi\nexec "${process.execPath}" "$@"\n`,
      { mode: 0o755 },
    );
    const registry = new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            agents: [
              {
                id: 'pinned-hang-agent',
                name: 'Pinned Hang Agent',
                version: '1.0.0',
                distribution: {
                  npx: { package: '@fake/pinned-hang@1.0.0', env: { PATH: binDir } },
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });
    const manager = makeManager(contentDir, localDir, { registry, handshakeTimeoutMs: 1_000 });
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({
      agent: { source: 'registry', id: 'pinned-hang-agent' },
    });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));

    await waitUntil(
      () => withStatus(statuses, 'error') !== undefined,
      15_000,
      'pinned init timeout',
    );
    expect(withStatus(statuses, 'error')?.failure?.reason).toBe('connect');
    expect(withStatus(statuses, 'error')?.failure?.agentMessage).toMatch(
      /initialize failed: the agent didn't answer within/,
    );
    await manager.closeThread(info.threadId);
  }, 30_000);

  test('a reopen whose initialize and session/resume are slow but each inside the handshake limit still reaches ready', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const pidFile = join(localDir, 'pids.txt');
    const holdWhenFile = join(localDir, 'hold-on-reopen');
    const receivedPrefix = join(localDir, 'received-');
    const unblockPrefix = join(localDir, 'unblock-');
    const scriptPath = writeHandshakeAgentScript(localDir, 'slow-resume', {
      pidFile,
      holdMethods: ['initialize', 'session/resume'],
      holdWhenFile,
      receivedPrefix,
      unblockPrefix,
    });
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        {
          id: 'slow-resume',
          name: 'Slow Resume',
          command: process.execPath,
          args: [scriptPath],
        },
      ]),
    );
    const manager = makeManager(contentDir, localDir, { handshakeTimeoutMs: 1_500 });
    await manager.init();
    const info = await manager.createThread({ agent: { source: 'custom', id: 'slow-resume' } });
    await waitUntil(() => manager.getInfo(info.threadId)?.status === 'ready', 15_000, 'ready');
    manager.sendPrompt(info.threadId, 'save me');
    await waitUntil(
      () =>
        !internals(manager).turnActive(info.threadId) &&
        manager.getInfo(info.threadId)?.status === 'ready',
      15_000,
      'turn finished',
    );
    await internals(manager).persisted(info.threadId);
    await manager.destroy();

    writeFileSync(holdWhenFile, 'hold');
    const next = makeManager(contentDir, localDir, { handshakeTimeoutMs: 5_000 });
    await next.init();
    expect(next.getInfo(info.threadId)?.archived).toBe(true);

    const resuming = next.resumeThread(info.threadId).then(
      (resumed) => resumed,
      (err: unknown) => err,
    );
    await waitUntil(
      () => existsSync(`${receivedPrefix}initialize`),
      10_000,
      'resume received initialize',
    );
    await new Promise((resolve) => setTimeout(resolve, 1_250));
    writeFileSync(`${unblockPrefix}initialize`, 'go');

    await waitUntil(
      () => existsSync(`${receivedPrefix}session-resume`),
      10_000,
      'resume received session/resume',
    );
    await new Promise((resolve) => setTimeout(resolve, 1_250));
    writeFileSync(`${unblockPrefix}session-resume`, 'go');

    expect(await resuming).toMatchObject({ status: 'ready' });
    await next.closeThread(info.threadId);
  }, 30_000);

  test('Try again timing out during pre-launch revokes abandoned acquisition authority and allows another retry', async (ctx) => {
    ctx.skip(process.platform === 'win32', 'POSIX shim scripts');
    const contentDir = tmp();
    const localDir = tmp();
    const binDir = tmp();
    const pidFile = join(localDir, 'pids.txt');
    const holdProbeFile = join(localDir, 'hold-probe');
    const probeStartedFile = join(localDir, 'probe-started');
    const hangScript = writeHandshakeAgentScript(localDir, 'prelaunch-hang', {
      pidFile,
      hangOn: 'initialize',
    });
    const okScript = writeHandshakeAgentScript(localDir, 'prelaunch-ok', { pidFile });
    const npxGateScript = join(localDir, 'npx-gate.mjs');
    writeFileSync(
      npxGateScript,
      `
import { existsSync, writeFileSync } from 'node:fs';
const hold = ${JSON.stringify(holdProbeFile)};
const started = ${JSON.stringify(probeStartedFile)};
if (existsSync(hold)) writeFileSync(started, 'started');
const answerOnceReleased = () => {
  if (existsSync(hold)) {
    setTimeout(answerOnceReleased, 20);
    return;
  }
  process.stdout.write('10.0.0\\n');
  process.exit(0);
};
answerOnceReleased();
`,
    );
    const writeNpxShim = (scriptPath: string): void => {
      writeFileSync(
        join(binDir, 'npx'),
        `#!/bin/sh
if [ "$1" = "--version" ]; then exec "${process.execPath}" "${npxGateScript}"; fi
case "$*" in *--package=*) exit 0;; esac
exec "${process.execPath}" "${scriptPath}"
`,
        { mode: 0o755 },
      );
    };
    writeNpxShim(hangScript);
    writeFileSync(
      join(binDir, 'node'),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo v${process.versions.node}; exit 0; fi
exec "${process.execPath}" "$@"
`,
      { mode: 0o755 },
    );
    const registry = new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            agents: [
              {
                id: 'pinned-prelaunch-agent',
                name: 'Pinned Prelaunch Agent',
                version: '1.0.0',
                distribution: {
                  npx: { package: '@fake/pinned-prelaunch@1.0.0', env: { PATH: binDir } },
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });
    const replyWithinMs = 600;
    const manager = makeManager(contentDir, localDir, {
      registry,
      handshakeTimeoutMs: 1_000,
      retryReplyWithinMs: replyWithinMs,
    });
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({
      agent: { source: 'registry', id: 'pinned-prelaunch-agent' },
    });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(() => withStatus(statuses, 'error') !== undefined, 15_000, 'initial timeout');

    writeFileSync(holdProbeFile, 'hold');
    statuses.length = 0;
    const retryErr = await withRetryClock(async (signal) => {
      const retry = manager.retryThread(info.threadId).then(
        () => null,
        (err: unknown) => err,
      );
      await waitForRetryMarker(probeStartedFile, signal);
      await vi.advanceTimersByTimeAsync(replyWithinMs);
      const outcome = await retry;
      await vi.waitFor(() => expect(withStatus(statuses, 'error')).toBeDefined());
      return outcome;
    });
    expect(retryErr).toMatchObject({
      code: 'spawn-failed',
      message: expect.stringMatching(/ran out of time before the agent started/),
    });
    expect(manager.getInfo(info.threadId)?.status).toBe('error');

    const statusCountAfterFailure = statuses.length;
    rmSync(holdProbeFile);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(manager.getInfo(info.threadId)?.status).toBe('error');
    expect(
      statuses.slice(statusCountAfterFailure).some((event) => event.status === 'installing'),
    ).toBe(false);

    writeNpxShim(okScript);
    const recovered = await withRetryClock(() => manager.retryThread(info.threadId));
    expect(recovered.status).toBe('ready');
    await manager.closeThread(info.threadId);
  }, 30_000);

  test('Try again timing out during MCP preparation reports prep wording and revokes late consent prompts', async (ctx) => {
    ctx.skip(process.platform === 'win32', 'POSIX shim scripts');
    const contentDir = tmp();
    const localDir = tmp();
    const binDir = tmp();
    const pidFile = join(localDir, 'pids.txt');
    const hangScript = writeHandshakeAgentScript(localDir, 'pi-hang', {
      pidFile,
      hangOn: 'session/new',
    });
    const okScript = writeHandshakeAgentScript(localDir, 'pi-ok', { pidFile });
    const writeShim = (scriptPath: string): void => {
      writeFileSync(
        join(binDir, 'npx'),
        `#!/bin/sh
case "$*" in *--package=*) exit 0;; esac
exec "${process.execPath}" "${scriptPath}"
`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(binDir, 'node'),
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo v${process.versions.node}; exit 0; fi
exec "${process.execPath}" "$@"
`,
        { mode: 0o755 },
      );
    };
    writeShim(hangScript);
    const registry = new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            agents: [
              {
                id: 'pi-acp',
                name: 'Pi ACP',
                version: '1.0.0',
                distribution: {
                  npx: { package: '@fake/pi-acp@1.0.0', env: { PATH: binDir } },
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as typeof fetch,
    });
    let holdProbe = false;
    const probeGate = Promise.withResolvers<void>();
    const probeStarted = Promise.withResolvers<void>();
    const ensurePiAcpBridge = vi.fn(async () => ({
      ok: true as const,
      bridge: 'written' as const,
      trust: 'already-trusted' as const,
      bridgePath: join(contentDir, '.pi', 'extensions', 'ok.ts'),
    }));
    const replyWithinMs = 800;
    const manager = makeManager(contentDir, localDir, {
      registry,
      handshakeTimeoutMs: 1_000,
      retryReplyWithinMs: replyWithinMs,
      probePiAcpBridge: async (cwd) => {
        if (holdProbe) {
          probeStarted.resolve();
          await probeGate.promise;
        }
        return {
          project: 'ready',
          cwd,
          canonicalCwd: cwd,
          bridgePath: join(cwd, '.pi', 'extensions', 'ok.ts'),
          trustPath: join(cwd, '.pi', 'trust.json'),
          trust: holdProbe ? 'untrusted' : 'trusted',
          bridgeLoadable: !holdProbe,
          bridge: holdProbe ? 'absent' : 'own-current',
          otherExtensions: [],
        };
      },
      ensurePiAcpBridge,
    });
    const events: ThreadEvent[] = [];
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({ agent: { source: 'registry', id: 'pi-acp' } });
    await manager.subscribe(info.threadId, 0, (frame) => {
      collectStatuses(statuses)(frame);
      if (frame.op === 'event') events.push(frame.event);
      if (frame.op === 'events') events.push(...frame.events);
    });
    await waitUntil(() => withStatus(statuses, 'error') !== undefined, 15_000, 'initial timeout');

    writeShim(okScript);
    holdProbe = true;
    statuses.length = 0;
    const retryErr = await withRetryClock(async () => {
      const retry = manager.retryThread(info.threadId).then(
        () => null,
        (err: unknown) => err,
      );
      await probeStarted.promise;
      await vi.advanceTimersByTimeAsync(replyWithinMs);
      const outcome = await retry;
      await vi.waitFor(() => expect(withStatus(statuses, 'error')).toBeDefined());
      return outcome;
    });
    expect(retryErr).toMatchObject({
      code: 'spawn-failed',
      message: expect.stringMatching(/ran out of time while preparing the session/),
    });
    expect(retryErr).not.toMatchObject({
      message: expect.stringMatching(/agent didn't answer/),
    });
    expect(manager.getInfo(info.threadId)?.status).toBe('error');

    probeGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(events.some((event) => event.kind === 'pi_bridge_consent_request')).toBe(false);
    expect(ensurePiAcpBridge).not.toHaveBeenCalled();
    expect(manager.getInfo(info.threadId)?.status).toBe('error');
    await manager.closeThread(info.threadId);
  }, 30_000);

  test('post-sign-in relaunch does not inherit the Try again retryReplyWithinMs window', async () => {
    const contentDir = tmp();
    const localDir = tmp();
    const markerPath = join(localDir, 'authed-marker');
    const agentPath = join(localDir, 'slow-auth-relaunch.mjs');
    writeFileSync(
      agentPath,
      `
import { existsSync, writeFileSync } from 'node:fs';
const MARKER = ${JSON.stringify(markerPath)};
const AUTHED_AT_START = existsSync(MARKER);
const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
const AUTH_METHODS = [{ id: 'test_login', name: 'Test Login' }];
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx = buffer.indexOf('\\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\\n');
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      const reply = () =>
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: {}, authMethods: AUTH_METHODS },
        });
      if (AUTHED_AT_START) setTimeout(reply, 900);
      else reply();
    } else if (msg.method === 'authenticate') {
      writeFileSync(MARKER, 'ok');
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    } else if (msg.method === 'session/new') {
      if (AUTHED_AT_START) {
        write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'authed-session' } });
      } else {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: 'Authentication required' },
        });
      }
    } else if (msg.id !== undefined) {
      write({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }
});
`,
    );
    writeFileSync(
      join(localDir, 'acp-agents.json'),
      JSON.stringify([
        {
          id: 'slow-auth-relaunch',
          name: 'Slow Auth Relaunch',
          command: process.execPath,
          args: [agentPath],
        },
      ]),
    );
    const manager = makeManager(contentDir, localDir, {
      handshakeTimeoutMs: 4_000,
      retryReplyWithinMs: 300,
    });
    const statuses: StatusEvent[] = [];
    const info = await manager.createThread({
      agent: { source: 'custom', id: 'slow-auth-relaunch' },
    });
    await manager.subscribe(info.threadId, 0, collectStatuses(statuses));
    await waitUntil(() => withStatus(statuses, 'auth_required') !== undefined, 15_000, 'auth');

    const signedIn = await manager.authenticateThread(info.threadId, 'test_login');
    expect(signedIn.status).toBe('ready');
    await manager.closeThread(info.threadId);
  }, 30_000);
});
