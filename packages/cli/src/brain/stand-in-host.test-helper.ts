import { rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import {
  ensureGatewayToken,
  GATEWAY_DISCOVERY_VERSION,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import { onTestFinished, vi } from 'vitest';
import { listenOnLoopback } from '../../../server/src/loopback-rig-test-helpers.ts';
import { createHostHome } from '../background-host/testing/host-process.test-helper.ts';

export async function standInHost(
  answer: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
) {
  const hostHome = createHostHome();
  onTestFinished(() => {
    vi.unstubAllEnvs();
    hostHome.remove();
  });
  vi.stubEnv('HOME', hostHome.home);
  vi.stubEnv('USERPROFILE', hostHome.home);
  const server = createServer(answer);
  const { baseUrl } = await listenOnLoopback(server);
  const stopAnswering = async () => {
    if (server.listening) await server[Symbol.asyncDispose]();
  };
  onTestFinished(stopAnswering);
  const { paths } = hostHome;
  ensureGatewayToken(paths);
  const port = Number(new URL(baseUrl).port);
  const identity = { pid: process.pid, port, host: 'cli' } as const;
  const control = await serveControlSocket(paths, {
    hello: () => ({ ...identity, version: 'test' }),
    handlers: {},
  });
  onTestFinished(() => control.close());
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      ...identity,
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      url: baseUrl,
      startedAt: new Date().toISOString(),
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
    }),
    { mode: 0o600 },
  );
  return {
    home: hostHome.home,
    stopAnswering,
    leave: async () => {
      rmSync(paths.discoveryPath);
      await control.close();
    },
  };
}
