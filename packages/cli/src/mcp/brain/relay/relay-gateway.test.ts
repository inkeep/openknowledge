import { once } from 'node:events';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { readChatGatewayToken } from '@inkeep/openknowledge-core/cloud-token-client';
import {
  answerGatewayOwnerProof,
  CONTROL_PROTOCOL_VERSION,
  ensureGatewayToken,
  GATEWAY_DISCOVERY_VERSION,
  GATEWAY_OWNER_PROOF_PATH,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { createCliBundleLayout } from '../../../../tests/support/cli-bundle-layout.test-helper.ts';
import {
  createHostHome,
  type HostHome,
} from '../../../background-host/testing/host-process.test-helper.ts';
import { childrenOf, MODERN, openSession } from './relay-session.test-helper.ts';

const CLI_VERSION = (
  JSON.parse(readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;

let hostHome: HostHome;

beforeEach(() => {
  hostHome = createHostHome();
});

afterEach(() => hostHome.remove());

type Received = {
  readonly id?: string | number;
  readonly method: string;
  readonly params?: { readonly name?: string };
};

async function startStandInApp(answer: (message: Received, response: ServerResponse) => void) {
  const received: Received[] = [];
  const heartbeats: unknown[] = [];
  const bearers = new Map<string | undefined, string | undefined>();
  const server = createServer(async (request, response) => {
    if (request.url?.startsWith(`${GATEWAY_OWNER_PROOF_PATH}?`)) {
      const proof = answerGatewayOwnerProof(request.url, {
        ...identity,
        token,
        protocol: CONTROL_PROTOCOL_VERSION,
      });
      response
        .writeHead(proof === null ? 400 : 200, { 'content-type': 'application/json' })
        .end(proof);
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || 'null');
    bearers.set(request.url, request.headers.authorization?.replace(/^Bearer /, ''));
    if (request.url === '/_ok/agent') {
      heartbeats.push(body.pipePid);
      response.writeHead(204).end();
    } else if (request.url === '/mcp') {
      received.push(body);
      answer(body, response);
    } else response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  const { paths } = hostHome;
  const token = ensureGatewayToken(paths);
  const identity = { pid: process.pid, port: address.port, host: 'cli' as const };
  const control = await serveControlSocket(paths, {
    hello: () => ({ ...identity, version: CLI_VERSION }),
    handlers: {},
  });
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      ...identity,
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      url: `http://127.0.0.1:${address.port}`,
      startedAt: new Date().toISOString(),
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
    }),
    { mode: 0o600 },
  );
  onTestFinished(async () => {
    server.closeAllConnections();
    server.close();
    await control.close();
  });
  return { received, heartbeats, bearers, token };
}

function answerWith(response: ServerResponse, status: number, body: object) {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

function call(id: string, name = 'exec') {
  return { id, method: 'tools/call', params: { name, arguments: {}, _meta: MODERN } };
}

const TOOLS = [
  { name: 'exec', inputSchema: { type: 'object' } },
  { name: 'search', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
];

test('an open relay forwards its first folder calls after the CLI bundle is replaced', async () => {
  const app = await startStandInApp((message, response) =>
    answerWith(response, 200, { jsonrpc: '2.0', id: message.id, result: {} }),
  );
  const { launcher } = createCliBundleLayout(hostHome.home, 'missing');
  const session = openSession({ ...hostHome, entry: launcher });
  await session.request('tools/list', { _meta: MODERN });
  expect(app.received.map((message) => message.method)).toEqual(['tools/list']);
  renameSync(dirname(launcher), join(hostHome.home, 'retired'));

  for (const kind of ['sync_folder', 'bind_folder', 'create_from_folder']) {
    const params = {
      name: 'brains',
      arguments: { op: { kind, folder: hostHome.home } },
      _meta: MODERN,
    };
    const answer = await session.request('tools/call', params);
    expect.soft(app.received).toContainEqual(expect.objectContaining({ id: answer.id, params }));
  }
}, 60_000);

test('a held call blocks no other, and cancelling reaches the app or stops the call being sent', async () => {
  const held = new Map<unknown, ServerResponse>();
  const app = await startStandInApp((message, response) => {
    if (message.id === 'held') held.set(message.id, response);
    else answerWith(response, 200, { jsonrpc: '2.0', id: message.id, result: {} });
  });
  const session = openSession(hostHome);
  session.send(call('held'));
  await session.waitFor(
    () => app.received.find((message) => message.id === 'held'),
    'the app to receive the held tool call',
    30_000,
  );
  session.send(call('unsent'));
  session.cancel('unsent');
  await session.request('tools/list', { _meta: MODERN });
  expect(app.received.map((message) => message.id)).not.toContain('unsent');
  const dropped = once(held.get('held') as ServerResponse, 'close');
  session.cancel('held');
  await dropped;
  await session.request('tools/list', { _meta: MODERN });
  expect(session.received.map((answer) => answer.id)).not.toContain('held');
}, 60_000);

test('a call cut off by the app is not sent again and says whether it may have run', async () => {
  const app = await startStandInApp((message, response) => {
    if (message.method === 'tools/call') response.destroy();
    else answerWith(response, 200, { jsonrpc: '2.0', id: message.id, result: { tools: TOOLS } });
  });
  const session = openSession(hostHome);
  await session.request('tools/list', { _meta: MODERN });
  session.send(call('write'));
  session.send(call('read', 'search'));
  const answerTo = (id: string) =>
    session.waitFor(
      () => session.received.find((answer) => answer.id === id),
      `the relay to answer the ${id} tool call`,
      30_000,
    );
  expect((await answerTo('write')).result).toMatchObject({
    isError: true,
    structuredContent: {
      error: {
        code: 'brain-unavailable',
        message: expect.stringContaining(
          'The tool may already have run, so if the command changes files, read the current state',
        ),
        retryable: false,
        data: { appliedNothing: false },
      },
    },
  });
  expect((await answerTo('read')).result).toMatchObject({
    isError: true,
    structuredContent: { error: { code: 'brain-unavailable', retryable: true } },
  });
  expect(app.received.filter((message) => message.method === 'tools/call')).toHaveLength(2);
  if (process.platform !== 'win32') expect(childrenOf(session.pid)).toEqual([]);
}, 60_000);

test('messages the session cannot use are refused before the app sees them', async () => {
  const app = await startStandInApp((message, response) =>
    answerWith(response, 200, { jsonrpc: '2.0', id: message.id, result: {} }),
  );
  const session = openSession(hostHome);
  session.stdin.write('null\nnot json\n');
  session.send({
    method: 'tools/call',
    id: 'job:1',
    params: { name: 'exec', arguments: { command: 'é'.repeat(5 * 1024 * 1024) } },
  });
  await session.request('tools/list', { _meta: MODERN });
  expect(app.received.map((message) => message.method)).toEqual(['tools/list']);
  expect(session.received.slice(0, 2).map((answer) => [answer.id, answer.error?.code])).toEqual([
    [undefined, -32600],
    [undefined, -32700],
  ]);
  expect(session.received.find((answer) => answer.id === 'job:1')?.error?.data).toMatchObject({
    code: 'request-too-large',
    appliedNothing: true,
  });
}, 60_000);

test('when the app refuses a request unrun, the full server answers and both register as the one session', async () => {
  const app = await startStandInApp((message, response) =>
    answerWith(response, 503, {
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32000, message: 'ending', data: { code: 'host-ending' } },
    }),
  );
  const session = openSession(hostHome);
  await session.initialize();
  const heartbeats = await session.waitFor(
    () => (app.heartbeats.length >= 2 ? app.heartbeats : undefined),
    'the relay and full server to register their heartbeats',
    30_000,
  );
  expect(new Set(heartbeats)).toEqual(new Set([session.pid]));
  const listed = await session.request('tools/list');
  expect(listed.result?.tools?.map((tool) => tool.name)).toContain('exec');
}, 60_000);

test.skipIf(process.platform === 'win32')(
  "an app chat's session reaches the app with a token naming the chat's account",
  async () => {
    const app = await startStandInApp((message, response) =>
      answerWith(response, 200, { jsonrpc: '2.0', id: message.id, result: {} }),
    );
    const signInFile = join(hostHome.home, 'chat-sign-in.json');
    writeFileSync(
      signInFile,
      JSON.stringify({ resource: 'https://x.test/mcp', token: 't', expiresAt: 1, accountId: 'a' }),
      { mode: 0o600 },
    );
    Object.assign(hostHome.env, {
      OK_CLOUD_SIGN_IN_FILE: signInFile,
      OK_CONNECTION_ID: 'thread-1',
    });
    const session = openSession(hostHome);
    await session.request('tools/list', { _meta: MODERN });
    await session.waitFor(
      () => (app.heartbeats.length > 0 ? app.heartbeats : undefined),
      'the chat session to register its heartbeat',
      30_000,
    );
    for (const path of ['/mcp', '/_ok/agent'])
      expect(readChatGatewayToken(app.bearers.get(path) ?? '', app.token)).toEqual({
        threadId: 'thread-1',
        accountId: 'a',
      });
  },
  60_000,
);
