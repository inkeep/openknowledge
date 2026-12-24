import type { ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { createServer as createNeighbour } from 'node:net';
import { createServer } from 'vite';
import { expect, onTestFinished, test } from 'vitest';
import {
  beginViteStartup,
  createViteStartupRequest,
  waitForBoundViteEndpoint,
} from '../../tests/stress/_helpers/server-process.ts';
import { withTempDir } from '../../tests/temp-dir.test-helper.ts';
import {
  TEST_SERVER_CANDIDATE_PORTS,
  TEST_SERVER_STARTUP_ENV,
} from './test-server-startup-contract.ts';
import {
  parseTestServerStartupRequest,
  testServerStartupPlugin,
} from './test-server-startup-plugin.ts';

async function takeFirstFreeCandidatePort(): Promise<number> {
  for (
    let port: number = TEST_SERVER_CANDIDATE_PORTS.start;
    port < TEST_SERVER_CANDIDATE_PORTS.end;
    port++
  ) {
    const neighbour = createNeighbour((socket) => socket.destroy());
    neighbour.listen(port, '127.0.0.1');
    try {
      await once(neighbour, 'listening');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') continue;
      throw error;
    }
    onTestFinished(() => {
      neighbour.close();
    });
    return port;
  }
  throw new Error('every candidate port is taken');
}

test('a test server whose first port is taken is reached on the port it bound instead', async () => {
  await withTempDir('ok-taken-port-', async (root) => {
    const request = createViteStartupRequest('127.0.0.1', await takeFirstFreeCandidatePort());
    onTestFinished(() => request.dispose());
    const startup = parseTestServerStartupRequest(request.environment[TEST_SERVER_STARTUP_ENV]);
    if (startup === undefined) throw new Error('the request carries no startup environment');
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      plugins: [testServerStartupPlugin(startup)],
      server: { host: '127.0.0.1', port: request.candidatePort, strictPort: false, hmr: false },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    onTestFinished(() => server.close());
    const command = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    const pending = beginViteStartup(request, command as unknown as ChildProcess);

    await server.listen();
    const { port } = await waitForBoundViteEndpoint(pending, 10_000);

    expect(port).not.toBe(request.candidatePort);
    expect(server.httpServer?.address()).toMatchObject({ address: '127.0.0.1', port });
  });
});
