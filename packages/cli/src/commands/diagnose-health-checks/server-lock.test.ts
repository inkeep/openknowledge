import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import http, { createServer, type RequestListener, type Server, STATUS_CODES } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  HEALTH_PROBE_PATH,
  type ProcessLockMetadata,
  resolveLockDir,
} from '@inkeep/openknowledge-server';
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { outsideTempDir } from '../../../../../test-support/temp-dir.test-helper.ts';
import type { GlobalProxySetter } from '../../environment-proxy.ts';
import {
  HOLDER_PID,
  HOLDER_PORT,
  type HolderIdentity,
  inspectHolderLock,
  unconfirmedHolderText,
} from '../lock-holder-identity.test-helper.ts';
import type { LockState } from '../lock-state.ts';
import { makeServerLockCheck } from './server-lock.ts';

const { setGlobalProxyFromEnv } = http as typeof http & GlobalProxySetter;
let restoreShellProxy: () => void;

beforeAll(() => {
  restoreShellProxy = setGlobalProxyFromEnv({
    HTTP_PROXY: 'http://proxy.example.invalid',
    NO_PROXY: '*',
  });
});

afterAll(() => restoreShellProxy());

let tmpDirs: string[] = [];

afterEach(() => {
  for (const d of tmpDirs) {
    if (existsSync(d)) rmSync(d, { recursive: true, force: true });
  }
  tmpDirs = [];
});

function makeBrain(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ok-health-lock-'));
  tmpDirs.push(dir);
  return dir;
}

function makeBrainWithLockDir(): string {
  const dir = makeBrain();
  mkdirSync(resolveLockDir(dir), { recursive: true });
  return dir;
}

function makeLockMeta(overrides: Partial<ProcessLockMetadata> = {}): ProcessLockMetadata {
  return {
    pid: 1234,
    hostname: 'this-host',
    port: 5173,
    startedAt: '2026-05-27T10:00:00.000Z',
    worktreeRoot: '/tmp/whatever',
    ...overrides,
  };
}

async function listen(server: Server): Promise<{ port: number; url: string }> {
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise((closed) => server.close(closed));
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const { port } = server.address() as AddressInfo;
  return { port, url: `http://127.0.0.1:${port}` };
}

async function listeningLock(handler: RequestListener): Promise<ProcessLockMetadata> {
  return makeLockMeta(await listen(createServer(handler)));
}

function checkLive(lock: ProcessLockMetadata) {
  return makeServerLockCheck({
    inspect: () => ({ status: 'alive', lockPath: '/x/server.lock', lock }),
  }).run({ cwd: makeBrainWithLockDir() });
}

describe('server-lock check', () => {
  test('passes when no .openknowledge/local directory exists', async () => {
    const cwd = makeBrain();
    const def = makeServerLockCheck();
    const result = await def.run({ cwd });
    expect(result.status).toBe('pass');
    expect(result.summary).toContain('no server lock');
  });

  test('passes when .openknowledge/local exists but no server.lock', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({ status: 'missing', lockPath: '' }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('pass');
    expect(result.summary).toContain('no server holding the lock');
  });

  test.each([
    { at: 'the external state root', entry: '' },
    { at: '.openknowledge', entry: '.openknowledge' },
    { at: '.openknowledge/local', entry: join('.openknowledge', 'local') },
  ])('fails when a dangling link stands at $at', async ({ entry }) => {
    const cwd = makeBrain();
    const lockDir = resolveLockDir(cwd);
    const stateRoot = dirname(dirname(lockDir));
    tmpDirs.push(stateRoot);
    const link = join(stateRoot, entry);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(`${link}-missing`, link, process.platform === 'win32' ? 'junction' : 'dir');

    const result = await makeServerLockCheck().run({ cwd });

    expect(result).toMatchObject({
      status: 'fail',
      summary: `server.lock directory obstructed at ${link}`,
    });
    expect(result.remediation).toContain(
      `move the file or link at ${link} aside, leaving any link target where it is`,
    );
  });

  test('distinguishes an obstructed lock directory from an unreadable lock file', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'read-error',
        lockPath: '/brain/.openknowledge/local/server.lock',
        code: 'ENOTDIR',
        obstruction: '/brain/.openknowledge/local',
        error: 'Expected a folder at /brain/.openknowledge/local',
      }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('fail');
    expect(result.summary).toContain('directory obstructed at /brain/.openknowledge/local');
    expect(result.remediation).toContain(
      'move the file or link at /brain/.openknowledge/local aside, leaving any link target where it is',
    );
  });

  test('passes when the health probe is answered, though every other request waits as during Import again', async () => {
    const lock = await listeningLock((request, response) => {
      if (request.url === HEALTH_PROBE_PATH) response.end('ok');
    });
    const result = await checkLive(lock);
    expect(result).toEqual({
      name: 'server-lock',
      status: 'pass',
      summary: `server running (pid 1234, port ${lock.port})`,
      detail: `lockPath: /x/server.lock; port: ${lock.port}; started: ${lock.startedAt}`,
    });
  });

  test.each([
    { phase: 'starting', lock: { port: 0 } },
    { phase: 'shutting down', lock: { draining: true } },
  ])('warns while the server is $phase', async ({ phase, lock }) => {
    const result = await checkLive(makeLockMeta(lock));
    expect(result.status).toBe('warn');
    expect(result.summary).toBe(`server (pid 1234) is still ${phase}`);
    expect(result.remediation).toMatch(/^Wait a moment and check again\./);
  });

  const notAllowed = {
    status: 'warn',
    summary: "server (pid 1234) couldn't be asked from here",
    remediation:
      "Something between this command and the server refused the call, such as an agent's sandbox. Run this check outside it.",
  };

  test('warns without stop advice when the call is answered with a refusal', async () => {
    const lock = await listeningLock((_, response) => response.writeHead(403).end());
    expect(await checkLive(lock)).toMatchObject({
      ...notAllowed,
      detail: expect.stringMatching(/; reason: HTTP 403$/),
    });
  });

  test.each([
    { proxy: "a sandbox's proxy forbids the call", code: 403 },
    { proxy: 'a proxy wants a sign-in first', code: 407 },
  ])('warns without stop advice when $proxy', async ({ code }) => {
    const proxy = createServer().on('connect', (_, socket) =>
      socket.end(`HTTP/1.1 ${code} ${STATUS_CODES[code]}\r\n\r\n`),
    );
    const { url } = await listen(proxy);
    onTestFinished(setGlobalProxyFromEnv({ HTTP_PROXY: url, NO_PROXY: '' }));
    const lock = await listeningLock((_, response) => response.end('ok'));
    expect(await checkLive(lock)).toMatchObject({
      ...notAllowed,
      detail: expect.stringContaining(`; reason: AbortError: Proxy response (${code})`),
    });
  });

  test.each(['EPERM', 'EACCES'])(
    'warns without stop advice when the system answers the call with %s',
    async (code) => {
      vi.stubGlobal('fetch', () =>
        Promise.reject(
          new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) }),
        ),
      );
      onTestFinished(() => {
        vi.unstubAllGlobals();
      });
      expect(await checkLive(makeLockMeta())).toMatchObject({
        ...notAllowed,
        detail: expect.stringContaining(`; reason: ${code}`),
      });
    },
  );

  test('fails and names the reason when the connection ends without an answer', async () => {
    const lock = await listeningLock((request) => request.socket.destroy());
    expect(await checkLive(lock)).toMatchObject({
      status: 'fail',
      summary: `server (pid 1234) does not answer on port ${lock.port}`,
      detail: expect.stringMatching(/; reason: [A-Z_]+$/),
    });
  });

  test('warns on foreign-host', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'foreign-host',
        lockPath: '/x/server.lock',
        lock: makeLockMeta({ hostname: 'other-host' }),
      }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('warn');
    expect(result.summary).toContain('other-host');
    expect(result.remediation).toContain('owning machine');
  });

  test('a lock with another machine ID from this host is not called a foreign host and names the account and home folder remedies', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'foreign-host',
        lockPath: '/x/server.lock',
        lock: makeLockMeta({
          hostname: hostname(),
          machineId: '6f1c2d4e-0000-4000-8000-000000000000',
        }),
      }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('warn');
    expect(outsideTempDir(result.summary)).not.toContain('foreign host');
    expect(result.summary).toContain('records a machine ID different from the one in');
    expect(result.remediation).not.toMatch(/^Cannot verify shutdown/);
    expect(result.remediation).toContain(
      'If the server was started on this machine from another account, stop it as that account while it is running (`openknowledge stop <brain>` for a brain the app runs, Ctrl+C where `openknowledge start` runs, or, for a server an AI tool started, ending its process (left alone, it stops 30 minutes after its last client disconnects)); once it has exited, the next server started from that account replaces the lock.',
    );
    expect(result.remediation).toMatch(/with `(HOME|USERPROFILE)` set to that folder/);
  });

  test('warns on dead-pid', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'dead-pid',
        lockPath: '/x/server.lock',
        lock: makeLockMeta({ pid: 999999 }),
        text: '',
      }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('warn');
    expect(result.summary).toContain('999999');
    expect(result.remediation).toContain('replaces a stale lock when it next starts');
  });

  test('warns on a lock whose pid now belongs to another process', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'reused-pid',
        lockPath: '/x/server.lock',
        lock: makeLockMeta({ pid: 4242 }),
        text: '',
      }),
    });
    const result = await def.run({ cwd });
    expect(result).toEqual({
      name: 'server-lock',
      status: 'warn',
      summary: 'stale lock; recorded pid 4242 now belongs to another process',
      remediation: "Nothing to do: the brain's server replaces a stale lock when it next starts.",
      detail: 'lockPath: /x/server.lock',
    });
  });

  test('warns on corrupt lockfile', async () => {
    const cwd = makeBrainWithLockDir();
    const def = makeServerLockCheck({
      inspect: (): LockState => ({
        status: 'corrupt',
        lockPath: '/x/server.lock',
        text: '{',
      }),
    });
    const result = await def.run({ cwd });
    expect(result.status).toBe('warn');
    expect(result.summary).toContain('corrupt');
    expect(result.remediation).toContain('Delete');
  });
});

test('reports a read failure with access guidance rather than suggesting deletion', async () => {
  const cwd = makeBrainWithLockDir();
  const result = await makeServerLockCheck({
    inspect: () => ({ status: 'read-error', lockPath: '/x/server.lock', error: 'EACCES' }),
  }).run({ cwd });
  expect(result.status).toBe('fail');
  expect(result.remediation).toContain('Restore file and parent-directory access');
  expect(result.detail).toContain('EACCES');
});

describe('server-lock remediation names the running channel CLI', () => {
  afterEach(() => vi.unstubAllEnvs());

  test.each([
    ['stable', ''],
    [
      'beta',
      ' In the terminal where you run the npm CLI, set OPENKNOWLEDGE_CHANNEL to beta first.',
    ],
  ])(
    '%s: a server that does not answer gets the npm stop command and a fallback, and a stale lock needs nothing',
    async (channel, selection) => {
      vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
      const remediationFor = async (state: LockState) =>
        (
          await makeServerLockCheck({ inspect: () => state }).run({
            cwd: makeBrainWithLockDir(),
          })
        ).remediation;
      const limit = new AbortController();
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
      onTestFinished(() => timeout.mockRestore());
      const lock = await listeningLock(() =>
        limit.abort(new DOMException('No answer in time', 'TimeoutError')),
      );
      expect(await checkLive(lock)).toMatchObject({
        status: 'fail',
        summary: `server (pid 1234) does not answer on port ${lock.port}`,
        remediation: `If \`openknowledge ps\` lists this server, run \`openknowledge stop <brain>\` with its name from \`openknowledge brains\`, such as \`this-device/notes\`. Otherwise, confirm that process 1234 is an OpenKnowledge server before ending it in your system's process manager.${selection}`,
        detail: expect.stringContaining('; reason: TimeoutError: No answer in time'),
      });
      expect(
        await remediationFor({
          status: 'dead-pid',
          lockPath: '/x/server.lock',
          lock: makeLockMeta({ pid: 999999 }),
          text: '',
        }),
      ).toBe("Nothing to do: the brain's server replaces a stale lock when it next starts.");
      expect(
        await remediationFor({
          status: 'reused-pid',
          lockPath: '/x/server.lock',
          lock: makeLockMeta({ pid: 999999 }),
          text: '',
        }),
      ).toBe("Nothing to do: the brain's server replaces a stale lock when it next starts.");
    },
  );
});

describe('server-lock check over a live holder whose identity cannot be confirmed', () => {
  async function checkFor(identity: Exclude<HolderIdentity, 'confirmed'>) {
    const cwd = makeBrainWithLockDir();
    const lockPath = join(resolveLockDir(cwd), 'server.lock');
    const result = await makeServerLockCheck({
      inspect: (lockDir) => inspectHolderLock(lockDir, identity),
    }).run({ cwd });
    return { lockPath, result };
  }

  test.each([
    ['unreadable', 'process-start-unreadable'],
    ['mismatch', 'process-start-mismatch'],
  ] as const)(
    'a %s holder names %s and how to confirm the process',
    async (identity, identityCause) => {
      const { lockPath, result } = await checkFor(identity);
      expect(result).toEqual({
        name: 'server-lock',
        status: 'fail',
        summary: `server lock held by pid ${HOLDER_PID} on this host, whose identity is unconfirmed`,
        remediation:
          `${unconfirmedHolderText(identity, lockPath)} ` +
          `Once you have confirmed no OpenKnowledge server is running for this brain, remove ${lockPath}.`,
        detail: `lockPath: ${lockPath}; port: ${HOLDER_PORT}; started: 2026-04-16T00:00:00Z; identityCause: ${identityCause}`,
      });
    },
  );
});
