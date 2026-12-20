import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { hostname } from 'node:os';
import { onTestFinished } from 'vitest';

export interface OwnedProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly spawnRequestedAtMs: number;
  readonly readyAtMs: number;
}

const OWNED_PROCESS_SOURCE = [
  'if (!process.connected) process.exit(0);',
  "process.on('disconnect', () => process.exit(0));",
  'setInterval(() => {}, 1000);',
  "process.send('ready');",
].join('\n');

const LOCK_WRITTEN_BEFORE_RESTART_MS = 36 * 60 * 60 * 1000;

function withoutStartupImports(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(([name]) => name.toUpperCase() !== 'NODE_OPTIONS'),
  );
}

const reportedErrors = new WeakMap<ChildProcess, Error>();

function launchOwnedProcess(cancel?: AbortSignal) {
  cancel?.throwIfAborted();
  const spawnRequestedAtMs = Date.now();
  const child = spawn(process.execPath, ['-e', OWNED_PROCESS_SOURCE], {
    env: withoutStartupImports(process.env),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const end = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  cancel?.addEventListener('abort', end, { once: true });
  child.once('exit', () => cancel?.removeEventListener('abort', end));
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const ready = new Promise<OwnedProcess>((resolveReady, rejectReady) => {
    const onClose = (code: number | null, signal: NodeJS.Signals | null) => {
      const canceled = cancel?.aborted === true ? ' after its start was canceled' : '';
      rejectReady(
        new Error(
          `owned process exited before it was ready (${code ?? signal})${canceled}${stderr ? `: ${stderr.trim()}` : ''}`,
        ),
      );
    };
    child.once('close', onClose);
    child.on('error', (error) => {
      if (!reportedErrors.has(child)) reportedErrors.set(child, error);
      rejectReady(error);
    });
    child.once('message', () => {
      if (cancel?.aborted === true) return;
      child.off('close', onClose);
      const pid = child.pid;
      if (pid === undefined) rejectReady(new Error('owned process has no pid'));
      else resolveReady({ child, pid, spawnRequestedAtMs, readyAtMs: Date.now() });
    });
  });
  return { child, ready };
}

async function endOwnedChild(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  const reported = reportedErrors.get(child);
  if (reported !== undefined)
    throw new Error(`owned process ${child.pid} reported an error: ${reported.message}`, {
      cause: reported,
    });
}

export async function startOwnedProcess(cancel?: AbortSignal): Promise<OwnedProcess> {
  return launchOwnedProcess(cancel).ready;
}

export async function startOwnedProcessForTest(cancel?: AbortSignal): Promise<OwnedProcess> {
  const { child, ready } = launchOwnedProcess(cancel);
  onTestFinished(() => endOwnedChild(child));
  return ready;
}

export function stopOwnedProcess(owned: OwnedProcess): Promise<void> {
  return endOwnedChild(owned.child);
}

export function ownedProcessHasExited(owned: OwnedProcess): boolean {
  return owned.child.exitCode !== null || owned.child.signalCode !== null;
}

export function lockWrittenBeforeProcessStarted(owned: OwnedProcess): string {
  return new Date(owned.spawnRequestedAtMs - LOCK_WRITTEN_BEFORE_RESTART_MS).toISOString();
}

export function lockWrittenByRunningProcess(owned: OwnedProcess): string {
  return new Date(owned.readyAtMs).toISOString();
}

export function legacyServerLock(args: {
  pid: number;
  startedAt: string;
  machineId: string;
  worktreeRoot: string;
  port?: number;
}): Record<string, unknown> {
  const port = args.port ?? 47_931;
  return {
    pid: args.pid,
    hostname: hostname(),
    port,
    url: `http://127.0.0.1:${port}`,
    startedAt: args.startedAt,
    worktreeRoot: args.worktreeRoot,
    machineId: args.machineId,
    kind: 'interactive',
    capabilities: ['http', 'ws', 'ui'],
    protocolVersion: 2,
    runtimeVersion: '0.79.13',
  };
}
