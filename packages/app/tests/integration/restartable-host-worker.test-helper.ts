import { enableCompileCache } from 'node:module';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import type { RestartWorkerMessage } from './restartable-server.test-helper.ts';

type LocalFolderHost = Awaited<
  ReturnType<
    typeof import('@inkeep/openknowledge-node-sqlite-host/local-folder').startLocalFolderHost
  >
>;

let booting: Promise<LocalFolderHost> | undefined;
let stopping: Promise<void> | undefined;

function stop(code: number): Promise<void> {
  stopping ??= (async () => {
    const started = performance.now();
    let phase: 'boot' | 'host.close' | 'exit' = 'boot';
    const report = (): void => {
      const resources: Record<string, number> = {};
      for (const kind of process.getActiveResourcesInfo()) {
        resources[kind] = (resources[kind] ?? 0) + 1;
      }
      console.error(
        JSON.stringify({
          pid: process.pid,
          phase,
          elapsedMs: Math.round(performance.now() - started),
          resources,
        }),
      );
    };
    setInterval(report, 1_000).unref();
    try {
      report();
      const host = await booting;
      phase = 'host.close';
      report();
      await host?.close();
    } catch (error) {
      code = 1;
      if (process.connected) process.send?.({ status: 'error', message: String(error) });
      else process.stderr.write(`${String(error)}\n`);
    } finally {
      phase = 'exit';
      process.exitCode = code;
      if (process.connected) process.disconnect();
    }
  })();
  return stopping;
}

process.once('disconnect', () => {
  void stop(1);
});

enableCompileCache(join(userInfo().homedir, 'node-compile-cache'));

const {
  startLocalFolderHost,
}: typeof import('@inkeep/openknowledge-node-sqlite-host/local-folder') = await import(
  process.env.OK_TEST_RESTART_HOST_MODULE ?? '@inkeep/openknowledge-node-sqlite-host/local-folder'
);

process.once('message', async ({ waitForFirstOpen, ...options }: RestartWorkerMessage) => {
  try {
    booting = startLocalFolderHost(options);
    const host = await booting;
    if (waitForFirstOpen) await host.opening;
    if (!process.connected) {
      await stop(1);
      return;
    }
    process.on('message', async (command) => {
      if (command !== 'shutdown') return;
      await stop(0);
    });
    process.send?.({
      status: 'ready',
      port: host.port,
      pid: process.pid,
      serverInstanceId: host.serverInstanceId,
      lockDir: host.lockDir,
      url: host.url,
    });
  } catch (error) {
    if (process.connected) process.send?.({ status: 'error', message: String(error) });
    await stop(1);
  }
});
