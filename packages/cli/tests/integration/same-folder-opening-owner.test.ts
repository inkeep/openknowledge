import { type ChildProcess, fork, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  acquireServerAuthority,
  acquireServerLock,
  releaseServerLock,
  resolveLockDir,
  snapshotServerContentScope,
} from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import { CLI_ENTRY } from '../../src/background-host/testing/host-process.test-helper.ts';

interface StartRun {
  readonly child: ChildProcess;
  readonly output: () => { stdout: string; stderr: string };
  readonly closed: Promise<number | null>;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function makeBrain(root: string, name: string): Promise<string> {
  const brain = join(root, name);
  await mkdir(join(brain, '.openknowledge'), { recursive: true });
  await writeFile(join(brain, '.openknowledge/config.yml'), 'git:\n  enabled: false\n');
  await writeFile(join(brain, 'page.md'), '# Synthetic page\n');
  return brain;
}

function holdAuthority(folder: string): void {
  const { release } = acquireServerAuthority({
    scope: snapshotServerContentScope(folder),
    projectDir: folder,
    serverInstanceId: randomUUID(),
  });
  cleanups.push(release);
}

function startCli(cwd: string, home: string): StartRun {
  return runNode([CLI_ENTRY, 'start', '--mode', 'browser', '--no-open-browser'], cwd, {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    OK_CONSOLE_LEVEL: 'silent',
  });
}

function runNode(args: string[], cwd: string, env: NodeJS.ProcessEnv): StartRun {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const closed = once(child, 'close').then(([code]) => code as number | null);
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
  });
  return { child, output: () => ({ stdout, stderr }), closed };
}

async function scratch(): Promise<{ root: string; home: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-opening-owner-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  await mkdir(home);
  return { root, home };
}

async function publishEditor(brain: string, home: string) {
  const server: Server = createServer((_request, response) => response.end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  const lockDir = resolveLockDir(brain);
  acquireServerLock(lockDir, {
    port,
    url: `http://127.0.0.1:${port}`,
    worktreeRoot: brain,
    kind: 'interactive',
    capabilities: ['http', 'ws', 'ui'],
  });
  cleanups.push(() => releaseServerLock(lockDir));
  return { port, url: `http://127.0.0.1:${port}` };
}

test.runIf(process.platform === 'linux')(
  'interactive start opens the running editor and reports a failed launch before exiting',
  async () => {
    const { root, home } = await scratch();
    const brain = await makeBrain(root, 'project');
    holdAuthority(brain);
    const { port, url } = await publishEditor(brain, home);
    const preload = join(home, 'terminal.mjs');
    await writeFile(preload, 'Object.defineProperty(process.stdout, "isTTY", { value: true });');
    await writeFile(join(home, 'xdg-open'), '#!/bin/sh\necho "$1" >> "$HOME/opened"\nexit 1\n', {
      mode: 0o755,
    });
    const start = async (...args: string[]) => {
      const run = runNode(['--import', preload, CLI_ENTRY, 'start', ...args], brain, {
        ...process.env,
        HOME: home,
        PATH: `${home}:${process.env.PATH}`,
        NO_COLOR: '1',
      });
      const code = await run.closed;
      expect(code, run.output().stderr).toBe(0);
      return run.output();
    };

    const { stdout, stderr } = await start();
    expect(stdout.trim()).toBe(`Opening your brain in the browser at ${url}`);
    expect(stderr).toContain(`visit ${url} manually`);
    await start('--port', String(port));
    const conflicts = [
      ['--port', '0'],
      ['--idle-shutdown', 'off'],
      ['--react-shell-dist-dir', home],
      ['--reimport'],
    ];
    const optOuts = [['--no-open-browser'], ['--only', 'server']];
    const [answers, optedOut] = await Promise.all([
      Promise.all(conflicts.map((args) => start(...args))),
      Promise.all(optOuts.map((args) => start(...args))),
    ]);
    for (const [i, answer] of answers.entries()) {
      expect(answer.stdout).toContain(conflicts[i][0]);
      expect(answer.stdout).toContain('stop it first');
    }
    for (const answer of optedOut) expect(answer.stdout).toContain('already running on this brain');
    expect(await readFile(join(home, 'opened'), 'utf8')).toBe(`${url}\n${url}\n`);
  },
  120_000,
);

test('a start of a folder whose owner is still opening waits and reuses that owner', async () => {
  const { root, home } = await scratch();
  const brain = await makeBrain(root, 'project');
  holdAuthority(brain);

  const run = startCli(brain, home);
  await expect
    .poll(
      () =>
        run.output().stdout.includes('already opening this folder') || run.child.exitCode !== null,
      { timeout: 60_000 },
    )
    .toBe(true);
  expect(run.output().stdout, run.output().stderr).toContain('already opening this folder');

  await delay(5_000);
  expect(run.child.exitCode, run.output().stderr).toBeNull();

  await publishEditor(brain, home);

  await expect.poll(() => run.child.exitCode, { timeout: 30_000 }).not.toBeNull();
  const code = await run.closed;
  const { stdout, stderr } = run.output();
  expect(code, stderr).toBe(0);
  expect(stdout).toContain(`already running on this brain (pid ${process.pid})`);
  expect(`${stdout}${stderr}`).not.toContain('overlapping content scope');
}, 120_000);

async function holdAuthorityInChild(folder: string, home: string): Promise<ChildProcess> {
  const holder = fork(
    fileURLToPath(new URL('./_helpers/authority-holder-worker.ts', import.meta.url)),
    [folder],
    {
      execArgv: ['--conditions=development'],
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    },
  );
  const exited = once(holder, 'exit');
  cleanups.push(async () => {
    if (holder.exitCode === null && holder.signalCode === null) holder.kill('SIGKILL');
    await exited;
  });
  let held = false;
  holder.on('message', (message) => {
    if (message === 'held') held = true;
  });
  await expect.poll(() => held || holder.exitCode !== null, { timeout: 60_000 }).toBe(true);
  expect(holder.exitCode).toBeNull();
  return holder;
}

test('a start whose opening owner exits mid-wait says the owner exited, not that it timed out', async () => {
  const { root, home } = await scratch();
  const brain = await makeBrain(root, 'project');
  const holder = await holdAuthorityInChild(brain, home);

  const run = startCli(brain, home);
  await expect
    .poll(
      () =>
        run.output().stdout.includes('already opening this folder') || run.child.exitCode !== null,
      { timeout: 60_000 },
    )
    .toBe(true);
  expect(run.output().stdout, run.output().stderr).toContain(
    `already opening this folder (pid ${holder.pid})`,
  );

  const holderExited = once(holder, 'exit');
  holder.kill('SIGKILL');
  await holderExited;

  const code = await run.closed;
  const { stderr } = run.output();
  expect(code).toBe(1);
  expect(stderr).not.toContain('was not ready within');
  expect(stderr).toContain(`pid ${holder.pid}) exited before serving it`);
}, 120_000);

test('a start whose opening owner starts shutting down mid-wait says it is shutting down, not that the scope overlaps', async () => {
  const { root, home } = await scratch();
  const brain = await makeBrain(root, 'project');
  const holder = await holdAuthorityInChild(brain, home);

  const run = startCli(brain, home);
  await expect
    .poll(
      () =>
        run.output().stdout.includes('already opening this folder') || run.child.exitCode !== null,
      { timeout: 60_000 },
    )
    .toBe(true);
  expect(run.output().stdout, run.output().stderr).toContain(
    `already opening this folder (pid ${holder.pid})`,
  );

  let draining = false;
  holder.on('message', (message) => {
    if (message === 'draining') draining = true;
  });
  holder.send('drain');
  await expect.poll(() => draining || holder.exitCode !== null, { timeout: 30_000 }).toBe(true);
  expect(holder.exitCode).toBeNull();

  const code = await run.closed;
  const { stderr } = run.output();
  expect(code).toBe(1);
  expect(holder.exitCode).toBeNull();
  expect(stderr).not.toContain('overlapping content scope');
  expect(stderr).toContain(`pid ${holder.pid}) is shutting down`);
}, 120_000);

test('a start of a folder that contains an owned folder is still refused as overlapping', async () => {
  const { root, home } = await scratch();
  const parent = await makeBrain(root, 'parent');
  const owned = join(parent, 'owned');
  await mkdir(owned);
  await writeFile(join(owned, 'inner.md'), '# Synthetic inner page\n');
  holdAuthority(owned);

  const run = startCli(parent, home);
  const code = await run.closed;
  const { stdout, stderr } = run.output();
  expect(code).toBe(1);
  expect(stderr).toContain('overlapping content scope');
  expect(stdout).not.toContain('already opening this folder');
}, 120_000);
