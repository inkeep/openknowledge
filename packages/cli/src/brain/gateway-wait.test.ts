import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createGatewayRoute } from './gateway-route.ts';

async function pendingSyncs(
  ...kinds: readonly ('create_from_folder' | 'bind_folder' | 'sync_folder')[]
) {
  const replies: ServerResponse[] = [];
  const received = Promise.withResolvers<void>();
  const server = createServer((incoming, reply) => {
    incoming.on('end', () => {
      replies.push(reply);
      if (replies.length === kinds.length) received.resolve();
    });
    incoming.resume();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    vi.useRealTimers();
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing gateway port');
  const gateway = {
    url: `http://127.0.0.1:${address.port}`,
    token: 'test',
    host: 'cli',
    version: undefined,
  } as const;
  const route = createGatewayRoute({
    client: { live: async () => gateway, start: async () => ({ kind: 'live', gateway }) },
    startupCwd: process.cwd(),
    clientCwdHeader: 'x-cwd',
    brainHeader: 'x-brain',
    callerHeaders: {},
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const controller = new AbortController();
  const answers = kinds.map((kind) =>
    route.send(
      gateway,
      {
        tool: 'brains',
        readOnly: false,
        arguments: { op: { kind, folder: process.cwd(), waitSeconds: 240 } },
        signal: controller.signal,
        client: undefined,
      },
      undefined,
    ),
  );
  await received.promise;
  return { controller, replies, answers };
}

test('a folder sync can take over five minutes before the gateway replies', async () => {
  const { replies, answers } = await pendingSyncs(
    'create_from_folder',
    'bind_folder',
    'sync_folder',
  );
  vi.advanceTimersByTime(310_000);
  for (const reply of replies) {
    reply.writeHead(200, { 'content-type': 'application/json' });
    reply.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [], structuredContent: { result: 'synced' } },
      }),
    );
  }
  for (const answer of await Promise.all(answers))
    expect(answer).toMatchObject({
      kind: 'answered',
      result: { structuredContent: { result: 'synced' } },
    });
});

test('a caller can cancel a pending folder sync request', async () => {
  const { controller, answers } = await pendingSyncs('create_from_folder');
  controller.abort();
  await expect(answers[0]).rejects.toMatchObject({ name: 'AbortError' });
});

const CANCEL_AFTER_COLLECTION = `
  import { once } from 'node:events';
  import { createServer } from 'node:http';
  import { setImmediate } from 'node:timers/promises';
  import { gatewayToolFetch } from '@inkeep/openknowledge-core/background-host/relay-client';
  import { createGatewayRoute } from './gateway-route.ts';

  const server = createServer((incoming) => incoming.resume());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const args = { op: { kind: 'bind_folder', folder: '/' } };
  const route = createGatewayRoute({ startupCwd: '/', callerHeaders: {} });
  const senders = {
    relay: (signal) => gatewayToolFetch('brains', args)(new URL(url), { method: 'POST', signal }),
    command: (signal) =>
      route.send({ url, token: 'test' }, { tool: 'brains', arguments: args, signal }),
  };
  const outcomes = {};
  for (const [name, send] of Object.entries(senders)) {
    const controller = new AbortController();
    const arrived = once(server, 'request');
    outcomes[name] = 'still pending';
    send(controller.signal).then(
      () => { outcomes[name] = 'answered'; },
      (error) => { outcomes[name] = error.name; },
    );
    await arrived;
    const unreferenced = new WeakRef({});
    for (let pass = 0; pass < 10 && unreferenced.deref(); pass += 1) {
      await setImmediate();
      gc();
    }
    if (unreferenced.deref()) throw new Error('Nothing was collected');
    controller.abort();
    await setImmediate();
  }
  process.stdout.write(JSON.stringify(outcomes), () => process.exit());
`;

test('cancelling a pending folder call still works after a garbage collection', async ({
  signal,
}) => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--conditions=development',
      '--expose-gc',
      '--input-type=module',
      '--eval',
      CANCEL_AFTER_COLLECTION,
    ],
    {
      cwd: fileURLToPath(new URL('.', import.meta.url)),
      env: { ...process.env, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' },
      signal,
    },
  );
  expect(JSON.parse(stdout)).toEqual({ relay: 'AbortError', command: 'AbortError' });
});

test('losing the gateway during folder sync leaves the outcome unknown', async () => {
  const { replies, answers } = await pendingSyncs('create_from_folder');
  replies[0]?.destroy();
  expect(await answers[0]).toMatchObject({
    kind: 'answered',
    result: { structuredContent: { error: { code: 'local-request-interrupted' } } },
  });
});
