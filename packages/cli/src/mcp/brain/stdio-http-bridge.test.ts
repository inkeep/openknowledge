import { PassThrough } from 'node:stream';
import { setImmediate as nextLoopTurn } from 'node:timers/promises';
import { MAX_MCP_REQUEST_BYTES } from '@inkeep/openknowledge-server/brain-mcp-request-body';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { type JSONRPCMessage, JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { bridgeStdioToHttpMcp } from './stdio-http-bridge.ts';

function makeFakeTransport(send: Transport['send']): Transport {
  return { start: async () => undefined, close: async () => undefined, send };
}

function captureStderr() {
  const stderr = new PassThrough();
  let output = '';
  stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  return { stderr, diagnostics: () => output };
}

async function startHttpBridge(
  respond: (message: JSONRPCMessage, request: Request) => Response | Promise<Response>,
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const { stderr, diagnostics } = captureStderr();
  const posts: JSONRPCMessage[] = [];
  const replies: unknown[] = [];
  const onclose = vi.fn();
  stdout.on('data', (line: Buffer) => {
    replies.push(JSON.parse(line.toString()));
  });
  const bridge = await bridgeStdioToHttpMcp('https://example.invalid/mcp', {
    stdin,
    stdout,
    stderr,
    onclose,
    createHttpTransport: (url) =>
      new StreamableHTTPClientTransport(url, {
        async fetch(input, init) {
          if (init?.method === 'GET') return new Response(null, { status: 405 });
          const request = new Request(input, init);
          const message = JSONRPCMessageSchema.parse(await request.json());
          posts.push(message);
          return respond(message, request);
        },
      }),
  });
  onTestFinished(() => bridge.close());
  function send(message: JSONRPCMessage) {
    stdin.write(`${JSON.stringify(message)}\n`);
    return message;
  }
  return { send, posts, replies, diagnostics, stdin, onclose };
}

describe('bridgeStdioToHttpMcp cancellation', () => {
  async function holdFirstCall() {
    const release = Promise.withResolvers<void>();
    onTestFinished(() => release.resolve());
    const protocolVersion = '2025-06-18';
    let initializedVersion: string | null = null;
    const { send, posts, replies } = await startHttpBridge(async (message, request) => {
      if ('method' in message && message.method === 'notifications/initialized') {
        initializedVersion = request.headers.get('mcp-protocol-version');
      }
      if (!('id' in message)) return new Response(null, { status: 202 });
      if (message.id === 1) await release.promise;
      const result = message.id === 0 ? { protocolVersion } : {};
      return Response.json({ jsonrpc: '2.0', id: message.id, result });
    });
    const initialize = send({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    const ready = { jsonrpc: '2.0', id: 0, result: { protocolVersion } };
    await vi.waitFor(() => expect(replies).toEqual([ready]));
    const initialized = send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const call = (id: string | number) =>
      send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'write', arguments: {} } });
    const first = call(1);
    const setup = [initialize, initialized, first];
    await vi.waitFor(() => expect(posts).toEqual(setup));
    expect(initializedVersion).toBe(protocolVersion);
    return { send, posts, replies, call, ready, setup, release: release.resolve };
  }

  test.each([
    [2, '2'],
    ['2', 2],
  ])('drops queued %j and its cancellation while forwarding %j', async (cancelled, kept) => {
    const { send, posts, replies, call, ready, setup, release } = await holdFirstCall();
    const numeric = call(2);
    const text = call('2');
    const control = kept === 2 ? numeric : text;
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelled } });
    const ping = send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    release();

    const pong = { jsonrpc: '2.0', id: 3, result: {} };
    await vi.waitFor(() => expect(replies).toContainEqual(pong));
    expect(posts).toEqual([...setup, control, ping]);
    expect(replies).toEqual([
      ready,
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: kept, result: {} },
      pong,
    ]);
  });

  test('a malformed cancellation leaves the queued request to run', async () => {
    const { send, replies, call, release } = await holdFirstCall();
    call(2);
    send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 2, reason: false },
    });
    release();
    await vi.waitFor(() => expect(replies).toContainEqual({ jsonrpc: '2.0', id: 2, result: {} }));
  });

  test('forwards cancellation of a dispatched request past its held headers and a queued call', async () => {
    const { send, posts, replies, call, setup, release } = await holdFirstCall();
    const queued = call(2);
    const cancel = send({
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 1, reason: 'client stopped' },
    });
    await vi.waitFor(() => expect(posts).toEqual([...setup, cancel]));
    release();
    const ping = send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    await vi.waitFor(() => expect(replies).toContainEqual({ jsonrpc: '2.0', id: 3, result: {} }));
    expect(posts).toEqual([...setup, cancel, queued, ping]);
  });
});

test('closing stdin aborts the request in flight, drops queued work and reports no failure', async () => {
  const aborted = Promise.withResolvers<void>();
  const { send, posts, replies, diagnostics, stdin, onclose } = await startHttpBridge(
    (_message, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          reject(signal.reason);
          aborted.resolve();
        });
      }),
  );
  const inFlight = send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await vi.waitFor(() => expect(posts).toEqual([inFlight]));

  stdin.end();
  await aborted.promise;
  await nextLoopTurn();

  expect(onclose).toHaveBeenCalledTimes(1);
  expect(posts).toEqual([inFlight]);
  expect(replies).toEqual([]);
  expect(diagnostics()).toBe('');
});

describe('bridgeStdioToHttpMcp error paths', () => {
  test('notification-forward failure logs to stderr and leaves bridge alive', async () => {
    const { send, posts, replies, diagnostics } = await startHttpBridge((message) =>
      'id' in message
        ? Response.json({ jsonrpc: '2.0', id: message.id, result: { tools: [] } })
        : new Response('connection refused', { status: 503 }),
    );
    const notification = send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await vi.waitFor(() =>
      expect(diagnostics()).toMatch(/failed to forward stdio notification: .*connection refused/),
    );

    const list = send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    await vi.waitFor(() =>
      expect(replies).toEqual([{ jsonrpc: '2.0', id: 2, result: { tools: [] } }]),
    );
    expect(posts).toEqual([notification, list]);
  });

  test('double-fault: http.send throws and stdio error-response send also throws — logs both', async () => {
    const { stderr, diagnostics } = captureStderr();
    const fakeHttp = makeFakeTransport(async () => {
      throw new Error('http send failed');
    });
    const fakeStdio = makeFakeTransport(async () => {
      throw new Error('stdio send failed');
    });

    const bridge = await bridgeStdioToHttpMcp('http://localhost:9999/mcp', {
      stderr,
      createStdioTransport: () => fakeStdio,
      createHttpTransport: () => fakeHttp,
    });

    fakeStdio.onmessage?.({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/list',
      params: {},
    });

    await vi.waitFor(
      () => {
        const out = diagnostics();
        expect(out).toContain('failed to write stdio error response');
        expect(out).toContain('stdio send failed');
      },
      { timeout: 5_000, interval: 5 },
    );

    await bridge.close();
  });
});

describe('bridgeStdioToHttpMcp oversize stdin messages', () => {
  function sized(prefix: string, suffix: string, totalBytes: number): Buffer {
    return Buffer.from(prefix + 'x'.repeat(totalBytes - prefix.length - suffix.length) + suffix);
  }

  function oversizeToolCall(id: number, totalBytes: number): Buffer {
    return sized(
      '{"method":"tools/call","params":{"name":"write","arguments":{"pad":"',
      `"}},"jsonrpc":"2.0","id":${id}}\n`,
      totalBytes,
    );
  }

  async function startBridge() {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stdoutLines: string[] = [];
    let stdoutRest = '';
    stdout.on('data', (chunk: Buffer) => {
      const parts = (stdoutRest + chunk.toString('utf8')).split('\n');
      stdoutRest = parts.pop() ?? '';
      stdoutLines.push(...parts);
    });
    const forwarded: JSONRPCMessage[] = [];
    const state = { closed: false };
    const fakeHttp = makeFakeTransport(async (msg) => {
      forwarded.push(msg);
    });
    const bridge = await bridgeStdioToHttpMcp('http://localhost:9999/mcp', {
      stderr: new PassThrough(),
      stdin,
      stdout,
      onclose: () => {
        state.closed = true;
      },
      createHttpTransport: () => fakeHttp,
    });
    onTestFinished(() => bridge.close());
    const writeInChunks = (bytes: Buffer): void => {
      for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
        stdin.write(bytes.subarray(offset, offset + 1024 * 1024));
      }
    };
    const writeFollowUp = (): void => {
      stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} })}\n`,
      );
    };
    return { bridge, stdin, stdoutLines, forwarded, state, writeInChunks, writeFollowUp };
  }

  test('closing the bridge stops reading stdin and leaves it no listeners', async () => {
    const { bridge, stdin } = await startBridge();

    await bridge.close();

    expect(stdin.readableFlowing).toBe(false);
    expect(stdin.listenerCount('data')).toBe(0);
    expect(stdin.listenerCount('error')).toBe(0);
  });

  test.each([
    ['just over the shared MCP request limit', MAX_MCP_REQUEST_BYTES + 2],
    ['over the SDK stdio read buffer', 11 * 1024 * 1024],
  ])(
    'a stdin message %s gets a JSON-RPC error and the session keeps forwarding',
    async (_label, size) => {
      const { stdoutLines, forwarded, state, writeInChunks, writeFollowUp } = await startBridge();

      writeInChunks(oversizeToolCall(5, size));
      writeFollowUp();

      await vi.waitFor(() => {
        expect(forwarded.map((msg) => (msg as { id?: unknown }).id)).toEqual([6]);
        expect(stdoutLines).toHaveLength(1);
      });
      expect(JSON.parse(stdoutLines[0] ?? '')).toMatchObject({
        id: 5,
        error: {
          message: expect.stringContaining('request-too-large'),
          data: { code: 'request-too-large', appliedNothing: true },
        },
      });
      expect(state.closed).toBe(false);
    },
  );

  const justOver = MAX_MCP_REQUEST_BYTES + 64;
  const newlineInALaterChunk = MAX_MCP_REQUEST_BYTES + 1024 * 1024 + 64;

  test.each([
    [
      'as the first key',
      '{"id":7,"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"}}\n',
      7,
      justOver,
    ],
    [
      'as the first key, with its newline in a later chunk',
      '{"id":7,"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"}}\n',
      7,
      newlineInALaterChunk,
    ],
    [
      'between other members',
      '{"jsonrpc":"2.0","method":"tools/call","id":9,"params":{"pad":"',
      '"}}\n',
      9,
      justOver,
    ],
    [
      'first, ahead of a nested "id"',
      '{"id":10,"jsonrpc":"2.0","method":"tools/call","params":{"name":"write","arguments":{"path":"a","id":"doc-1","pad":"',
      '"}}}\n',
      10,
      justOver,
    ],
    [
      'as a leading fraction',
      '{"id":1.5,"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"}}\n',
      undefined,
      justOver,
    ],
    [
      'as a leading number with a leading zero',
      '{"id":01,"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"}}\n',
      undefined,
      justOver,
    ],
    [
      'after "jsonrpc"',
      '{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"pad":"',
      '"}}\n',
      8,
      justOver,
    ],
    [
      'as a trailing string',
      '{"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"},"id":"req-9"}\n',
      'req-9',
      justOver,
    ],
    [
      'nowhere',
      '{"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"}}\n',
      undefined,
      justOver,
    ],
    [
      'as a malformed number',
      '{"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"},"id":01}\n',
      undefined,
      justOver,
    ],
    [
      'as a malformed string',
      '{"jsonrpc":"2.0","method":"tools/call","params":{"pad":"',
      '"},"id":"\\q"}\n',
      undefined,
      justOver,
    ],
  ])('the refusal carries the request id written %s', async (_label, prefix, suffix, id, size) => {
    const { stdoutLines, forwarded, writeInChunks, writeFollowUp } = await startBridge();

    writeInChunks(sized(prefix, suffix, size));
    writeFollowUp();

    await vi.waitFor(() => {
      expect(forwarded.map((msg) => (msg as { id?: unknown }).id)).toEqual([6]);
      expect(stdoutLines).toHaveLength(1);
    });
    const refusal = JSON.parse(stdoutLines[0] ?? '') as {
      id?: unknown;
      error?: { message?: string };
    };
    expect(refusal.error?.message).toContain('request-too-large');
    if (id === undefined) expect(refusal).not.toHaveProperty('id');
    else expect(refusal.id).toBe(id);
  });

  test('a message at the request limit split across chunks is forwarded intact', async () => {
    const { stdoutLines, forwarded, writeInChunks, writeFollowUp } = await startBridge();
    const line = sized(
      '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"write","arguments":{"pad":"',
      '"}}}\n',
      MAX_MCP_REQUEST_BYTES + 1,
    );

    writeInChunks(line);
    writeFollowUp();

    await vi.waitFor(() => {
      expect(forwarded.map((msg) => (msg as { id?: unknown }).id)).toEqual([5, 6]);
    });
    expect(`${JSON.stringify(forwarded[0])}\n`).toBe(line.toString('utf8'));
    expect(stdoutLines).toEqual([]);
  });
});
