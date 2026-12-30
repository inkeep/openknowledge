import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeLocalEndpointCertificate } from '@inkeep/openknowledge-core/server';
import { expect, test, vi } from 'vitest';
import type { AgentHostOutgoing } from '../../shared/agent-host.ts';

const utility = `
  import net from 'node:net';
  import tls from 'node:tls';
  process.once('disconnect', () => process.exit());
  const read = tls.getCACertificates;
  tls.getCACertificates = (kind) => {
    if (kind === 'system') process.exit(2);
    return read(kind);
  };
  const send = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set('ms-per-address', net.getDefaultAutoSelectFamilyAttemptTimeout());
    return send(process.env.REGISTRY, { ...init, headers });
  };
  process.parentPort = {
    postMessage: message => process.send(message),
    once: (event, receive) => process.once(event, data => receive({ data })),
    on: (event, receive) => process.on(event, data => receive({ data })),
  };
`;

test('the first catalog request trusts the roots sent by main without reopening the store, and has time for a slow line', async ({
  signal,
}) => {
  using home = mkdtempDisposableSync(join(tmpdir(), 'agent-host-'));
  const { certificatePem, keyPem } = makeLocalEndpointCertificate();
  let msPerAddress: string | string[] | undefined;
  await using registry = createServer(
    { cert: certificatePem, key: keyPem },
    (request, response) => {
      msPerAddress = request.headers['ms-per-address'];
      response.end(
        JSON.stringify({
          agents: [
            {
              id: 'sample',
              name: 'Sample',
              version: '1.0.0',
              distribution: { npx: { package: 'sample@1.0.0' } },
            },
          ],
        }),
      );
    },
  );
  registry.listen(0, '127.0.0.1');
  await once(registry, 'listening');
  const address = registry.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP');
  const { PATH, SystemRoot, TEMP, TMPDIR } = process.env;
  const child = fork(new URL('./entry.ts', import.meta.url), {
    signal,
    execArgv: [
      '--conditions=development',
      `--import=data:text/javascript,${encodeURIComponent(utility)}`,
    ],
    env: {
      PATH,
      SystemRoot,
      TEMP,
      TMPDIR,
      HOME: home.path,
      USERPROFILE: home.path,
      REGISTRY: `https://127.0.0.1:${address.port}`,
    },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  try {
    const ready = new Promise<Extract<AgentHostOutgoing, { type: 'ready' }>>((resolve, reject) => {
      child.on('message', (message: AgentHostOutgoing) => {
        if (message.type === 'ready') resolve(message);
      });
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Host exited with ${code}`)));
    });
    child.send([certificatePem]);
    const { url, token } = await ready;
    vi.stubEnv('no_proxy', '127.0.0.1');
    const result = await fetch(`${url}/v1/local/agents/catalog`, {
      signal,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ agents: [{ id: 'sample' }] });
    expect(msPerAddress).toBe('1000');
  } finally {
    vi.unstubAllEnvs();
    if (child.exitCode === null && child.signalCode === null) {
      const ended = once(child, 'exit');
      child.kill();
      await ended;
    }
  }
});
