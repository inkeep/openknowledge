import { type ChildProcess, fork } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createFolderWorkerPool } from './folder-worker-pool.ts';

const workerWait = { timeout: 10_000 };

function fixture() {
  const folder = mkdtempSync(join(tmpdir(), 'ok-pool-'));
  const script = join(folder, 'worker.mjs');
  writeFileSync(
    script,
    `
    process.stdin.resume();
    process.stdin.on('end', () => process.exit(0));
    process.on('message', ({ channel, type }) => {
      if (type === 'shutdown') process.send({ channel, type: 'folder-exit', code: 0 });
      else process.send({ channel, type: 'shutdown-pending' });
    });
  `,
  );
  const children: ChildProcess[] = [];
  const releases: (() => void)[] = [];
  let closing = false;
  const forkWorker = vi.fn(() => {
    if (closing) throw new Error('pool closing');
    const child = fork(script, [], { execArgv: [], stdio: ['pipe', 'ignore', 'ignore', 'ipc'] });
    children.push(child);
    return child;
  });
  const forkHost = createFolderWorkerPool(forkWorker, vi.fn(), () => {
    const release = vi.fn();
    releases.push(release);
    return release;
  });
  onTestFinished(async () => {
    closing = true;
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
        child.kill('SIGKILL');
        await exited;
      }),
    );
    rmSync(folder, { recursive: true, force: true });
  });
  let key = 0;
  return { open: () => forkHost(script, String(++key)), children, releases, forkWorker };
}

const command = { type: 'command', id: '1', command: { kind: 'history' } } as const;

test('a worker crash releases only its own edit holds and a slow stop cannot kill a sibling', async () => {
  const { open, children, releases } = fixture();
  const a = open();
  const b = open();
  const c = open();
  const stopped = vi.fn();
  a.on('exit', stopped);
  c.on('exit', stopped);
  a.postMessage(command);
  c.postMessage(command);
  await vi.waitFor(() => expect(releases).toHaveLength(2), workerWait);
  b.postMessage(command);
  await vi.waitFor(() => expect(releases).toHaveLength(3), workerWait);
  expect(a.kill()).toBe(false);
  expect(children[0]?.killed).toBe(false);
  children[0]?.kill('SIGKILL');
  await vi.waitFor(() => expect(stopped).toHaveBeenCalledTimes(2), workerWait);
  expect(releases[0]).toHaveBeenCalledOnce();
  expect(releases[1]).toHaveBeenCalledOnce();
  expect(releases[2]).not.toHaveBeenCalled();
});

test('replacement folders wait for a process to exit and can cancel while both retire', async () => {
  const { open, children, releases } = fixture();
  const first = open();
  const second = open();
  first.postMessage({ type: 'shutdown' });
  second.postMessage({ type: 'shutdown' });
  await vi.waitFor(
    () => expect(children.every((child) => !child.connected)).toBe(true),
    workerWait,
  );
  const next = open();
  const cancelled = open();
  const exited = vi.fn();
  cancelled.on('exit', exited);
  next.postMessage(command);
  cancelled.postMessage(command);
  cancelled.postMessage({ type: 'shutdown' });
  expect(exited).toHaveBeenCalledExactlyOnceWith(0);
  expect(children).toHaveLength(2);
  children[0]?.stdin?.end();
  await vi.waitFor(() => expect(releases).toHaveLength(1), workerWait);
  expect(children).toHaveLength(3);
});

test('a process is killed only after every folder has timed out', async () => {
  const { open, children } = fixture();
  const first = open();
  open();
  const third = open();
  expect(first.kill()).toBe(false);
  expect(children[0]?.killed).toBe(false);
  expect(third.kill()).toBe(true);
  await vi.waitFor(() => expect(children[0]?.signalCode).toBe('SIGKILL'), workerWait);
  expect(children[1]?.killed).toBe(false);
});

test('a worker that is already gone at the stop deadline counts as stopped', async () => {
  const { open, children } = fixture();
  const folder = open();
  folder.postMessage({ type: 'shutdown' });
  await vi.waitFor(() => expect(children[0]?.connected).toBe(false), workerWait);
  const windowsKillOfExitedProcess = vi.spyOn(children[0] as ChildProcess, 'kill');
  windowsKillOfExitedProcess.mockReturnValueOnce(false);
  expect(folder.kill()).toBe(true);
  expect(windowsKillOfExitedProcess).toHaveBeenCalledExactlyOnceWith('SIGKILL');
});

test('a folder that could not be killed gets another chance when its sibling exits', async () => {
  const { open, children } = fixture();
  const stuck = open();
  open();
  const sibling = open();
  expect(stuck.kill()).toBe(false);
  sibling.postMessage({ type: 'shutdown' });
  await vi.waitFor(() => expect(children[0]?.signalCode).toBe('SIGKILL'), workerWait);
  expect(children[1]?.killed).toBe(false);
});

test('a deferred fork reports a startup failure before exiting', async () => {
  const { open, children, forkWorker } = fixture();
  open().postMessage({ type: 'shutdown' });
  open().postMessage({ type: 'shutdown' });
  await vi.waitFor(
    () => expect(children.every((child) => !child.connected)).toBe(true),
    workerWait,
  );
  const next = open();
  const events: unknown[] = [];
  next.on('message', (message) => events.push(message));
  next.on('exit', (code) => events.push(code));
  forkWorker.mockImplementationOnce(() => {
    throw new Error('cannot fork');
  });
  children[0]?.stdin?.end();
  await vi.waitFor(
    () => expect(events).toEqual([{ type: 'error', kind: 'startup', message: 'cannot fork' }, 1]),
    workerWait,
  );
});
