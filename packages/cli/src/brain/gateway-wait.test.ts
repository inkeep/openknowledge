import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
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

test('losing the gateway during folder sync leaves the outcome unknown', async () => {
  const { replies, answers } = await pendingSyncs('create_from_folder');
  replies[0]?.destroy();
  expect(await answers[0]).toMatchObject({
    kind: 'answered',
    result: { structuredContent: { error: { code: 'local-request-interrupted' } } },
  });
});
