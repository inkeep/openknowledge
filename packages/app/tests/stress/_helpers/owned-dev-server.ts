import {
  seedRequiredFixtureFiles,
  spawnWorkerDevServer,
  WORKER_SERVER_BUDGET_RESERVES,
  waitForServerReady,
} from './fixtures.ts';
import {
  beginViteStartup,
  closeServerLog,
  createViteStartupRequest,
  openServerLog,
  prepareViteCacheDir,
  tailServerLog,
} from './server-process.ts';
import { removeAllDuringTeardown, runTeardownPhases } from './teardown-fs.ts';
import { createWorkerSandbox, type WorkerSandbox } from './worker-sandbox.ts';
import {
  completeWorkerServerRelease,
  crashWorkerServer,
  disownWorkerSandbox,
  stopWorkerServer,
  type WorkerServerProcess,
} from './worker-server-lifetime.ts';

export interface OwnedWorkerServer {
  readonly baseURL: string;
  readonly contentDir: string;
  readonly sandbox: WorkerSandbox;
  crash(): Promise<void>;
  handOverSandbox(): void;
  release(): Promise<void>;
}

export async function launchOwnedWorkerServer({
  label,
  restartIn,
}: {
  readonly label: string;
  readonly restartIn?: OwnedWorkerServer;
}): Promise<OwnedWorkerServer> {
  const teardown: Array<() => void | Promise<void>> = [];
  let ownedProc: WorkerServerProcess | undefined;
  const releaseAll = () =>
    runTeardownPhases(
      () => runTeardownPhases(...[...teardown].reverse()),
      () => (ownedProc === undefined ? undefined : completeWorkerServerRelease(ownedProc)),
    );
  const serverLog = openServerLog(label);
  teardown.push(() => removeAllDuringTeardown(serverLog.path));
  teardown.push(() => closeServerLog(serverLog));
  try {
    const request = createViteStartupRequest('127.0.0.1');
    teardown.push(() => request.dispose());
    const sandbox = restartIn?.sandbox ?? createWorkerSandbox(`ok-${label}-`);
    let ownsSandbox = restartIn === undefined;
    teardown.push(() => (ownsSandbox ? removeAllDuringTeardown(sandbox.root) : undefined));
    const viteCacheDir = prepareViteCacheDir(label);
    teardown.push(() => removeAllDuringTeardown(viteCacheDir));
    if (restartIn === undefined) seedRequiredFixtureFiles(sandbox.contentDir);
    const proc = spawnWorkerDevServer(request, {}, sandbox, viteCacheDir, serverLog, {
      kind: 'dev-server',
    });
    ownedProc = proc;
    restartIn?.handOverSandbox();
    ownsSandbox = true;
    const lifetimeLost = new Promise<never>((_, reject) => {
      proc.on('error', reject);
    });
    teardown.push(() => stopWorkerServer(proc, WORKER_SERVER_BUDGET_RESERVES.devServerReap));
    const { baseURL } = await Promise.race([
      waitForServerReady({
        pending: beginViteStartup(request, proc),
        sandbox,
        viteCacheDir,
        serverLog,
        proc,
        serving: { kind: 'dev-server' },
      }),
      lifetimeLost,
    ]);
    return {
      baseURL,
      contentDir: sandbox.contentDir,
      sandbox,
      crash: () => crashWorkerServer(proc, WORKER_SERVER_BUDGET_RESERVES.devServerReap),
      handOverSandbox: () => {
        ownsSandbox = false;
        disownWorkerSandbox(proc);
      },
      release: releaseAll,
    };
  } catch (error) {
    const tail = `--- dev server log tail ---\n${tailServerLog(serverLog)}`;
    let cleanupFailure: string | undefined;
    try {
      await releaseAll();
    } catch (cleanupError) {
      cleanupFailure = `--- cleanup after this failure did not complete: ${describe(cleanupError)} ---`;
    }
    throw new Error(
      [describe(error), tail, cleanupFailure].filter((part) => part !== undefined).join('\n'),
    );
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
