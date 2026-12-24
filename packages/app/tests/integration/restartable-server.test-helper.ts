import { type SpawnOptions, spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { withHiddenWindowsConsole } from '../../../server/src/child-process-windows-hide.ts';
import { getFreePort } from '../free-port.test-helper.ts';
import {
  assertServesV1BrainFamilies,
  type CreateTestServerOptions,
  HARNESS_BOOT_TIMEOUT_MS,
  prepareStoreBackedSandbox,
  type StoreBackedHostOptions,
  waitForPortFree,
} from './test-harness.ts';

export interface RestartableServer {
  port: number;
  contentDir: string;
  pid: number;
  serverInstanceId: string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  killNetwork(): void;
  disconnectOwner(): void;
  shutdown(): Promise<void>;
  killAndRestartOnSamePort(opts: RestartOnSamePortOptions): Promise<RestartableServer>;
  shutdownAndRestartOnSamePort(opts: RestartOnSamePortOptions): Promise<RestartableServer>;
  killAndRestartOnAnotherPort(opts: RestartOnSamePortOptions): Promise<RestartableServer>;
}

export interface RestartOnSamePortOptions {
  downtimeMs: number;
}

export interface CreateRestartableServerOptions extends CreateTestServerOptions {
  port?: number;
}

export const RESTART_SHUTDOWN_TIMEOUT_MS = 15_000;
const UNTIMED_STEPS_MS = 30_000;

export interface RestartWorkerMessage extends StoreBackedHostOptions {
  waitForFirstOpen: boolean;
}

export function testTimeoutForPhases(...phaseLimitsMs: readonly number[]): number {
  return phaseLimitsMs.reduce((total, limitMs) => total + limitMs, UNTIMED_STEPS_MS);
}

const receiptSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    port: z.number().int().positive(),
    pid: z.number().int().positive(),
    serverInstanceId: z.string().min(1),
    lockDir: z.string().min(1).optional(),
    url: z.string().min(1).optional(),
  }),
  z.object({ status: z.literal('error'), message: z.string() }),
]);

type ReadyReceipt = Extract<z.infer<typeof receiptSchema>, { status: 'ready' }>;

const RESTART_WORKER = './restartable-host-worker.test-helper.ts';

interface RestartWorkerLaunch {
  message: RestartWorkerMessage;
  contentDir: string;
  port: number;
  verify(receipt: ReadyReceipt, deadlineAt: number, signal: AbortSignal): Promise<void>;
  abandon(): void;
  release(kept: boolean): void | Promise<void>;
  discard(): void | Promise<void>;
}

export async function createRestartableServer(
  options: CreateRestartableServerOptions = {},
): Promise<RestartableServer> {
  return startRestartWorker(options, await storeBackedLaunch(options));
}

async function storeBackedLaunch(
  options: CreateRestartableServerOptions,
): Promise<RestartWorkerLaunch> {
  const bootStartedAt = performance.now();
  const port = options.port ?? (await getFreePort());
  const sandbox = prepareStoreBackedSandbox(
    options,
    port,
    'createRestartableServer',
    bootStartedAt,
  );
  try {
    if (options.port !== undefined) await waitForPortFree(port, 2500);
  } catch (error) {
    sandbox.abandon();
    throw error;
  }
  return {
    message: { ...sandbox.hostOptions, waitForFirstOpen: options.contentDir === undefined },
    contentDir: sandbox.contentDir,
    port,
    verify: async (receipt, deadlineAt, signal) => {
      if (receipt.lockDir === undefined || receipt.url === undefined)
        throw new Error('The store-backed restart worker did not report its lock dir and url');
      assertServesV1BrainFamilies(receipt.lockDir, receipt.url);
      await sandbox.seedDefaultDocument(receipt.port, { deadlineAt, signal });
    },
    abandon: () => sandbox.abandon(),
    release: (kept) => (kept || options.keepContentDir ? sandbox.keep() : sandbox.remove()),
    discard: () => sandbox.remove(),
  };
}

async function startRestartWorker(
  options: CreateRestartableServerOptions,
  launch: RestartWorkerLaunch,
): Promise<RestartableServer> {
  const { contentDir, port } = launch;
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL(RESTART_WORKER, import.meta.url))],
    withHiddenWindowsConsole({
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: process.env,
    } satisfies SpawnOptions),
  );
  let diagnostics = '';
  const capture = (chunk: Buffer): void => {
    diagnostics = (diagnostics + chunk.toString()).slice(-16_384);
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);
  const ready = Promise.withResolvers<z.infer<typeof receiptSchema>>();
  let readyReported = false;
  let shutdownError = '';
  child.on('message', (message) => {
    const parsed = receiptSchema.safeParse(message);
    if (readyReported) {
      if (parsed.success && parsed.data.status === 'error')
        shutdownError = `: ${parsed.data.message}`;
      return;
    }
    readyReported = true;
    if (parsed.success) ready.resolve(parsed.data);
    else ready.reject(parsed.error);
  });
  child.on('error', ready.reject);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code, signal });
    });
  });
  let crashedOnPurpose = false;
  const crash = (): void => {
    crashedOnPurpose = child.kill('SIGKILL') || crashedOnPurpose;
  };
  const startup = new AbortController();
  let startupTimer: ReturnType<typeof setTimeout> | undefined;
  let receipt: ReadyReceipt;
  try {
    child.send(launch.message);
    const startupDeadline = performance.now() + HARNESS_BOOT_TIMEOUT_MS;
    receipt = await Promise.race([
      ready.promise.then(async (result) => {
        if (result.status === 'error') throw new Error(`${result.message}\n${diagnostics}`);
        if (result.pid !== child.pid || result.port !== port)
          throw new Error('Restart server receipt does not match its owned child and port');
        clearTimeout(startupTimer);
        await launch.verify(result, startupDeadline, startup.signal);
        return result;
      }),
      exited.then(({ code, signal }) => {
        throw new Error(`Restart server exited before ready (${code}, ${signal})\n${diagnostics}`);
      }),
      new Promise<never>((_, reject) => {
        startupTimer = setTimeout(
          () =>
            reject(
              new Error(
                `Restart server startup timed out after ${HARNESS_BOOT_TIMEOUT_MS} ms\n${diagnostics}`,
              ),
            ),
          Math.ceil(startupDeadline - performance.now()),
        );
      }),
    ]);
  } catch (error) {
    startup.abort(error);
    child.kill('SIGKILL');
    await exited;
    launch.abandon();
    throw error;
  } finally {
    if (startupTimer !== undefined) clearTimeout(startupTimer);
  }
  let restarted = false;
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    shutdownPromise ??= (async () => {
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (child.exitCode === null && child.signalCode === null) child.send('shutdown');
        timer = setTimeout(() => {
          timedOut = child.kill('SIGKILL');
        }, RESTART_SHUTDOWN_TIMEOUT_MS);
        const { code, signal } = await exited;
        if (code === 0 || (crashedOnPurpose && signal === 'SIGKILL')) return;
        throw new Error(
          `${
            timedOut
              ? `Restart server shutdown timed out after ${RESTART_SHUTDOWN_TIMEOUT_MS} ms (pid=${receipt.pid})`
              : `Restart server shutdown failed (${code}, ${signal})`
          }${shutdownError}\n${diagnostics}`,
        );
      } finally {
        clearTimeout(timer);
        child.kill('SIGKILL');
        await exited;
        await launch.release(restarted);
      }
    })();
    return shutdownPromise;
  };
  const restart = async (
    mode: 'crash' | 'graceful',
    { downtimeMs }: RestartOnSamePortOptions,
    nextPort: 'same' | 'another' = 'same',
  ): Promise<RestartableServer> => {
    restarted = true;
    try {
      if (mode === 'crash') {
        crash();
        await exited;
      }
      await shutdown();
      await wait(downtimeMs);
      return await createRestartableServer({
        ...options,
        contentDir,
        port: nextPort === 'same' ? port : await getFreePort(),
      });
    } catch (error) {
      try {
        await shutdown();
      } finally {
        if (!options.keepContentDir) await launch.discard();
      }
      throw error;
    }
  };
  return {
    port,
    contentDir,
    pid: receipt.pid,
    serverInstanceId: receipt.serverInstanceId,
    exited,
    killNetwork: crash,
    disconnectOwner: () => child.disconnect(),
    shutdown,
    killAndRestartOnSamePort(restartOptions) {
      return restart('crash', restartOptions);
    },
    shutdownAndRestartOnSamePort(restartOptions) {
      return restart('graceful', restartOptions);
    },
    killAndRestartOnAnotherPort(restartOptions) {
      return restart('crash', restartOptions, 'another');
    },
  };
}
