import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SERVER_STOP_GRACE_MS } from '@inkeep/openknowledge-core/server';
import type { ImportedLocalBrain } from '@inkeep/openknowledge-local-brain';
import {
  getMachineId,
  isProcessAlive,
  PROTOCOL_VERSION,
  RUNTIME_VERSION,
} from '@inkeep/openknowledge-server';
import { afterAll, test as baseTest, beforeAll, type TestContext, vi } from 'vitest';
import { gitOperationInProgress } from '../../brain-checks/git-operation.ts';
import { createLocalFolderBrain } from '../testing/local-folder-brain.test-helper.ts';
import { createHolderStop } from './brain-server-operation.ts';
import { createBrainSupervisor } from './supervisor.ts';

interface StopRig {
  readonly root: string;
  readonly pids: number[];
  readonly children: ChildProcess[];
}

const test = baseTest.extend('rig', ({ onTestFinished }): StopRig => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-stop-timing-')));
  const children: ChildProcess[] = [];
  onTestFinished(async () => {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        await exited;
      }),
    );
    rmSync(root, { recursive: true, force: true });
  });
  return { root, pids: [], children };
});

const CLI_ENTRY = resolve(import.meta.dirname, '../../../dist/cli.mjs');

let cliHome: string;
let cliBrain: ImportedLocalBrain;

beforeAll(async () => {
  cliHome = realpathSync(mkdtempSync(join(tmpdir(), 'ok-stop-timing-cli-')));
  const stateRoot = join(cliHome, '.openknowledge');
  mkdirSync(stateRoot);
  writeFileSync(join(stateRoot, 'machine-id'), getMachineId());
  cliBrain = await createLocalFolderBrain('notes', {
    stateRoot,
    channel: 'stable',
    home: cliHome,
    folder: join(cliHome, 'notes'),
  });
});

afterAll(() => rmSync(cliHome, { recursive: true, force: true }));

const EXIT_WITH_WORKER = `
if (!process.connected) process.exit(0);
process.once('disconnect', process.exit.bind(process, 0));
`;

const STUBBORN_SERVER = `
${EXIT_WITH_WORKER}
const { createServer } = require('node:http');
const { createHash } = require('node:crypto');
const { readFileSync, renameSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const [lockDir, marker, mode, brainId, machineId] = process.argv.slice(1);
process.on('SIGTERM', () => {
  writeFileSync(marker, '');
  if (mode === 'exit-on-term') process.exit(0);
  if (mode === 'busy') {
    const lockPath = join(lockDir, 'server.lock');
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    writeFileSync(lockPath + '.next', JSON.stringify({ ...lock, draining: true }));
    renameSync(lockPath + '.next', lockPath);
  }
});
if (['hang', 'busy', 'drain', 'linger'].includes(mode)) writeFileSync(join(lockDir, 'retire.secret'), 'secret');
const server = createServer((request, response) => {
  if (request.method === 'POST') writeFileSync(marker + '.requested', '');
  if ((mode === 'drain' || mode === 'linger') && request.method === 'POST') {
    response.setHeader('content-type', 'application/json');
    response.end('{"accepted":true}');
    if (mode === 'drain') setTimeout(() => {
      writeFileSync(join(lockDir, 'shutdown-receipt.json'), '{"clean":true,"phaseErrors":[]}');
      unlinkSync(join(lockDir, 'server.lock'));
      process.exit(0);
    }, 8000);
    return;
  }
  if (mode === 'busy' && request.method === 'POST') return;
  if (mode !== 'hang') response.end('{}');
});
server.on('upgrade', (request, socket) => {
  if (mode === 'hang') return;
  const accept = createHash('sha1')
    .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
});
server.listen(0, '127.0.0.1', () => {
  if (mode === 'never-ready') {
    writeFileSync(marker + '.listening', '');
    return;
  }
  writeFileSync(join(lockDir, 'server.lock'), JSON.stringify({
    pid: process.pid,
    hostname: require('node:os').hostname(),
    machineId,
    channel: 'cloud',
    brainId,
    port: server.address().port,
    startedAt: new Date().toISOString(),
    worktreeRoot: lockDir,
  }));
});
`;

function folderBrain({
  root,
}: StopRig): ImportedLocalBrain & { lockDir: string; projectRoot: string } {
  const brainRoot = join(root, 'notes');
  const lockDir = join(brainRoot, '.openknowledge', 'local');
  mkdirSync(lockDir, { recursive: true });
  return {
    kind: 'imported',
    scope: 'this-device',
    alias: 'notes',
    projectId: '0b86a54d-de9b-4e8e-b63c-7b9ed05a94db',
    directory: brainRoot,
    databasePath: join(lockDir, 'project.db'),
    contentRoot: brainRoot,
    projectRoot: brainRoot,
    lockDir,
  };
}

function isolated({ root }: StopRig) {
  return {
    home: root,
    authorityRegistryPath: join(root, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
    gitOperationInProgress: async (folder: string) => gitOperationInProgress(folder),
  };
}

function stubbornSupervisor(
  rig: StopRig,
  brain: { lockDir: string; projectId: string },
  marker: string,
  mode = 'answer',
  log?: (message: string) => void,
) {
  return createBrainSupervisor({
    ...(log ? { log } : {}),
    ...isolated(rig),
    cliEntry: 'unused',
    channel: 'cloud',
    runtimeVersion: RUNTIME_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    readyTimeoutMs: mode === 'never-ready' ? undefined : 15_000,
    spawn: (file, _args, options) => {
      const child = spawn(
        file,
        ['-e', STUBBORN_SERVER, brain.lockDir, marker, mode, brain.projectId, getMachineId()],
        { ...options, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
      );
      rig.children.push(child);
      if (child.pid) rig.pids.push(child.pid);
      return child;
    },
  });
}

test.concurrent('stopping the server that holds a brain ends one that hangs and opens the brain', async ({
  rig,
  expect,
}) => {
  const { result, holder, marker } = await openOverHolder(rig, 'hang');
  expect(existsSync(marker)).toBe(true);
  expect(result).toMatchObject({ kind: 'ready', outcome: 'started' });
  expect(isProcessAlive(holder)).toBe(false);
}, 60_000);

test.concurrent.for([
  { mode: 'linger', when: 'accepted the stop request', signalled: false },
  { mode: 'busy', when: 'did not answer but shuts down once signalled', signalled: true },
] as const)(
  'stopping the server that holds a brain never kills one that $when, however long it takes',
  { timeout: 60_000 },
  async ({ mode, signalled }, { rig, expect }) => {
    const { result, holder, marker } = await openOverHolder(rig, mode);
    expect(result).toMatchObject({
      kind: 'failed',
      failure: {
        kind: 'holder-stop-refused',
        failure: 'still-stopping',
        message: `The server holding notes (pid ${holder}) was told to stop and is still running. Wait a moment, then open the brain again.`,
      },
    });
    expect(existsSync(marker)).toBe(signalled);
    expect(isProcessAlive(holder)).toBe(true);
  },
);

test.concurrent('a brain server that refuses retire and ignores SIGTERM is killed 10 s after SIGTERM, and stop waits for it', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  const marker = join(rig.root, 'sigterm');
  const logged: string[] = [];
  const supervisor = stubbornSupervisor(rig, brain, marker, 'answer', (message) =>
    logged.push(message),
  );
  await supervisor.startFolder(brain);
  const [pid] = rig.pids;
  const started = Date.now();
  const outcome = await supervisor.stop(brain.projectId);
  const elapsed = Date.now() - started;
  expect(outcome).toMatchObject({ kind: 'refused', reason: 'not-asked', signalled: true });
  expect(rig.children[0]?.signalCode).toBe('SIGKILL');
  expect(existsSync(marker)).toBe(true);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
  expect(elapsed).toBeGreaterThanOrEqual(10_000);
  expect(elapsed).toBeLessThan(13_000);
  expect(logged.filter((line) => line.startsWith('sent '))).toEqual([
    `sent SIGTERM to notes's server (pid ${pid}) because the stop request ended refused (not-asked)`,
    `sent SIGKILL to notes's server (pid ${pid}) because the stop request ended refused (not-asked) and it had not exited ${SERVER_STOP_GRACE_MS} ms after SIGTERM`,
  ]);
  expect(supervisor.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
}, 60_000);

async function expectStopHeldUntilGitOperationEnds(
  { expect }: Pick<TestContext, 'expect'>,
  rig: StopRig,
  brain: ReturnType<typeof folderBrain>,
  inProgress: string,
) {
  const marker = join(rig.root, 'sigterm');
  const supervisor = stubbornSupervisor(rig, brain, marker, 'exit-on-term');
  await supervisor.startFolder(brain);
  const [pid] = rig.pids;
  expect(await supervisor.stop(brain.projectId)).toMatchObject({
    kind: 'refused',
    message: expect.stringContaining('git operation'),
  });
  expect(existsSync(marker)).toBe(false);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(true);
  rmSync(inProgress, { recursive: true });
  await supervisor.stop(brain.projectId);
  expect(existsSync(marker)).toBe(true);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
}

test.concurrent('a brain server is never stopped while its repository is mid rebase, and stops once it ends', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  const rebase = join(brain.projectRoot, '.git', 'rebase-merge');
  mkdirSync(rebase, { recursive: true });
  writeFileSync(join(brain.projectRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await expectStopHeldUntilGitOperationEnds({ expect }, rig, brain, rebase);
}, 60_000);

test.concurrent('a brain server is never stopped during a branch switch, and stops once it ends', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  mkdirSync(join(brain.projectRoot, '.git'), { recursive: true });
  writeFileSync(join(brain.projectRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const indexLock = join(brain.projectRoot, '.git', 'index.lock');
  writeFileSync(indexLock, '');
  await expectStopHeldUntilGitOperationEnds({ expect }, rig, brain, indexLock);
}, 60_000);

test.concurrent('a brain in a linked worktree is never stopped while that worktree is mid rebase', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  const worktreeGitDir = join(rig.root, 'main-repo', '.git', 'worktrees', 'notes');
  mkdirSync(worktreeGitDir, { recursive: true });
  writeFileSync(join(worktreeGitDir, 'HEAD'), 'ref: refs/heads/notes\n');
  writeFileSync(join(worktreeGitDir, 'commondir'), '../..\n');
  writeFileSync(join(brain.projectRoot, '.git'), `gitdir: ${worktreeGitDir}\n`);
  const rebase = join(worktreeGitDir, 'rebase-merge');
  mkdirSync(rebase);
  await expectStopHeldUntilGitOperationEnds({ expect }, rig, brain, rebase);
}, 60_000);

test.concurrent('stopping everything logs a brain server it left running and why', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  mkdirSync(join(brain.projectRoot, '.git', 'rebase-merge'), { recursive: true });
  writeFileSync(join(brain.projectRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const logged: string[] = [];
  const supervisor = stubbornSupervisor(
    rig,
    brain,
    join(rig.root, 'sigterm'),
    'answer',
    (message) => logged.push(message),
  );
  await supervisor.startFolder(brain);
  await supervisor.stopAll();
  expect(logged).toContainEqual(expect.stringMatching(/^did not stop notes: .*git operation/));
}, 60_000);

test.concurrent('a forced stop logs each signal it sends, with the pid and why', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  const logged: string[] = [];
  const supervisor = stubbornSupervisor(
    rig,
    brain,
    join(rig.root, 'sigterm'),
    'exit-on-term',
    (message) => logged.push(message),
  );
  await supervisor.startFolder(brain);
  const [pid] = rig.pids;
  await supervisor.stop(brain.lockDir);
  expect(rig.children[0]?.exitCode).toBe(0);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
  expect(logged.filter((line) => line.startsWith('sent '))).toEqual([
    `sent SIGTERM to notes's server (pid ${pid}) because the stop request ended refused (not-asked)`,
  ]);
}, 60_000);

test.concurrent('a start that times out logs the signal it sends to end the server, with the pid', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  const logged: string[] = [];
  const supervisor = createBrainSupervisor({
    ...isolated(rig),
    log: (message) => logged.push(message),
    cliEntry: 'unused',
    channel: 'cloud',
    runtimeVersion: RUNTIME_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    readyTimeoutMs: 200,
    spawn: (file, _args, options) => {
      const child = spawn(file, ['-e', EXIT_WITH_WORKER], {
        ...options,
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      rig.children.push(child);
      if (child.pid) rig.pids.push(child.pid);
      return child;
    },
  });
  await expect(supervisor.startFolder(brain)).rejects.toThrow(/did not become ready/);
  const [pid] = rig.pids;
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
  expect(logged.filter((line) => line.startsWith('sent '))).toEqual([
    expect.stringMatching(
      new RegExp(
        `^sent SIGTERM to notes's server \\(pid ${pid}\\) because it did not become ready within \\d+ ms$`,
      ),
    ),
  ]);
}, 30_000);

test.concurrent('a brain server that accepts the stop request but never answers is still stopped inside the exit budget', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  const marker = join(rig.root, 'sigterm');
  const supervisor = stubbornSupervisor(rig, brain, marker, 'hang');
  await supervisor.startFolder(brain);
  const [pid] = rig.pids;
  const started = Date.now();
  const outcome = await supervisor.stop(brain.projectId);
  expect(Date.now() - started).toBeLessThan(18_000);
  expect(existsSync(`${marker}.requested`)).toBe(true);
  expect(outcome).toMatchObject({ kind: 'refused', reason: 'no-answer', signalled: true });
  expect(rig.children[0]?.signalCode).toBe('SIGKILL');
  expect(existsSync(marker)).toBe(true);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
}, 40_000);

test.concurrent('a brain server still draining its head batch after accepting the stop is not signalled', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  const marker = join(rig.root, 'sigterm');
  const supervisor = stubbornSupervisor(rig, brain, marker, 'drain');
  await supervisor.startFolder(brain);
  const [pid] = rig.pids;
  const outcome = await supervisor.stop(brain.projectId);
  expect(existsSync(`${marker}.requested`)).toBe(true);
  expect(outcome).toMatchObject({ kind: 'retired', clean: true, targetPid: pid });
  expect(outcome).not.toHaveProperty('signalled');
  expect(rig.children[0]?.exitCode).toBe(0);
  expect(existsSync(marker)).toBe(false);
  expect(pid !== undefined && isProcessAlive(pid)).toBe(false);
}, 40_000);

async function openOverHolder(rig: StopRig, mode: 'hang' | 'linger' | 'busy') {
  const brain = folderBrain(rig);
  const marker = join(rig.root, 'sigterm');
  await stubbornSupervisor(rig, brain, marker, mode).startFolder(brain);
  const holder = rig.pids[0] ?? 0;
  const result = await stubbornSupervisor(rig, brain, `${marker}-next`).startBrain({
    target: {
      kind: 'folder',
      brainRoot: brain.projectRoot,
      lockDir: brain.lockDir,
      alias: brain.alias,
      brainId: brain.projectId,
    },
    stopHolder: { pid: holder, channel: 'cloud' },
  });
  return { result, holder, marker };
}

test.concurrent('stopping everything also stops a brain server that is still starting', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  const marker = join(rig.root, 'sigterm');
  const supervisor = stubbornSupervisor(rig, brain, marker, 'never-ready');
  let startError: unknown;
  const starting = supervisor.startFolder(brain).catch((error: unknown) => {
    startError = error;
  });
  let pid: number;
  try {
    pid = await vi.waitUntil(
      () => {
        if (startError !== undefined) throw startError;
        return existsSync(`${marker}.listening`) && rig.pids[0];
      },
      { timeout: 10_000 },
    );
  } finally {
    await supervisor.stopAll();
  }
  expect(isProcessAlive(pid)).toBe(false);
  await starting;
  expect(startError).toMatchObject({ message: expect.stringContaining('it is stopping') });
}, 40_000);

test.concurrent('adopting an older server that accepts retire but never exits waits only the stop budget, then refuses to adopt it', async ({
  rig,
  expect,
}) => {
  const brain = folderBrain(rig);
  const marker = join(rig.root, 'sigterm');
  const older = stubbornSupervisor(rig, brain, marker, 'linger');
  const url = await older.startFolder(brain);
  const logged: string[] = [];
  const newer = createBrainSupervisor({
    ...isolated(rig),
    cliEntry: 'unused',
    channel: 'cloud',
    runtimeVersion: RUNTIME_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    log: (message) => logged.push(message),
    spawn: () => {
      throw new Error('the newer supervisor must not spawn');
    },
  });
  expect(url).toMatch(/^http/);
  const started = Date.now();
  await expect(newer.startFolder(brain)).rejects.toThrow('an older server is still shutting down');
  expect(Date.now() - started).toBeLessThan(20_000);
  expect(newer.status()[0]).toMatchObject({ serving: 'stopped' });
  expect(logged).toEqual(
    expect.arrayContaining([expect.stringContaining('is still shutting down')]),
  );
}, 40_000);

test.concurrent('a retired owned child that never exits is still ended within the stop grace', async ({
  expect,
}) => {
  let child: ChildProcess | undefined;
  const host = createBrainSupervisor({
    cliEntry: CLI_ENTRY,
    channel: 'stable',
    runtimeVersion: RUNTIME_VERSION,
    protocolVersion: PROTOCOL_VERSION,
    execPath: process.execPath,
    env: {
      ...process.env,
      HOME: cliHome,
      USERPROFILE: cliHome,
      OPENKNOWLEDGE_CHANNEL: 'stable',
      ...(process.platform === 'win32' ? {} : { SHELL: '/bin/sh' }),
    },
    readyTimeoutMs: 30_000,
    home: cliHome,
    authorityRegistryPath: join(cliHome, 'server-authority.sqlite'),
    stopHolder: createHolderStop(() => undefined),
    gitOperationInProgress: async (folder) => gitOperationInProgress(folder),
    spawn: (file, args, options) => {
      const script = `
        ${EXIT_WITH_WORKER}
        let exited = false;
        process.exit = (code = 0) => {
          if (!exited) {
            exited = true;
            process.emit('exit', code);
          }
        };
        setInterval(() => {}, 1000);
        process.argv = ${JSON.stringify([process.execPath, ...args.slice(1)])};
        await import(${JSON.stringify(pathToFileURL(CLI_ENTRY).href)});
      `;
      child = spawn(file, ['--input-type=module', '-e', script], {
        ...options,
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      return child;
    },
  });
  try {
    await host.startFolder(cliBrain);
    const outcome = await host.stop(cliBrain.projectId);
    expect(outcome).toMatchObject({ kind: 'retired', signalled: true });
    expect(child !== undefined && (child.exitCode !== null || child.signalCode !== null)).toBe(
      true,
    );
    expect(host.status()[0]).toMatchObject({ serving: 'stopped', owner: null });
  } finally {
    if (child?.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }
}, 60_000);
