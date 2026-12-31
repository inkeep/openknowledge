import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { text } from 'node:stream/consumers';
import { context, metrics, type Span, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  type AssetByteSource,
  type AssetServeOutcome,
  createStoreServeMiddleware,
  serveAssetBytes,
} from './asset-serve-layer.ts';
import { sourceReturning, withTimeout } from './asset-serve-rig.test-helper.ts';
import { getLogger } from './logger.ts';
import { listenOnLoopback } from './loopback-rig-test-helpers.ts';
import { LocalAssetStore } from './storage/local-asset-store.ts';

const TEN_K = 10_000;

function httpDateOf(mtimeMs: number): string {
  return new Date(Math.floor(mtimeMs / 1000) * 1000).toUTCString();
}

function bodyBytes(size: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = i % 251;
  return bytes;
}

describe('asset serve layer over store.get', () => {
  let contentDir: string;
  let server: Server;
  let baseUrl: string;
  let payload: Buffer;

  beforeEach(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-asset-serve-'));
    payload = bodyBytes(TEN_K);
    writeFileSync(resolve(contentDir, 'photo.png'), payload);
    writeFileSync(resolve(contentDir, 'empty.png'), Buffer.alloc(0));
    writeFileSync(resolve(contentDir, 'bundle.gz'), Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
    writeFileSync(resolve(contentDir, 'page.html'), '<p>hi</p>');

    const store = new LocalAssetStore({
      contentDir,
      uploadStagingDir: join(contentDir, '.staging'),
    });
    const middleware = createStoreServeMiddleware(store, {
      contentFilter: { isPathIgnored: () => false },
    });
    server = createServer((req, res) => {
      if (req.headers['x-preset-content-type'] !== undefined) {
        res.setHeader('Content-Type', 'application/x-preset');
        res.setHeader('Content-Disposition', 'attachment');
      }
      middleware(req, res, () => {
        if (res.headersSent) return;
        res.statusCode = 404;
        res.end();
      });
    });
    ({ baseUrl } = await listenOnLoopback(server));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(contentDir, { recursive: true, force: true });
  });

  test('serves the whole file with content headers and Accept-Ranges', async () => {
    const response = await fetch(`${baseUrl}/photo.png`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('last-modified')).toBe(
      httpDateOf(statSync(resolve(contentDir, 'photo.png')).mtimeMs),
    );
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(payload)).toBe(true);
  });

  test('a missing file falls through to the caller-supplied fallback', async () => {
    const response = await fetch(`${baseUrl}/absent.png`);
    expect(response.status).toBe(404);
  });

  async function ranged(range: string, path = '/photo.png'): Promise<Response> {
    return fetch(`${baseUrl}${path}`, { headers: { Range: range } });
  }

  test('a single range answers 206 with exactly that slice', async () => {
    const response = await ranged('bytes=0-99');
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 0-99/${TEN_K}`);
    expect(response.headers.get('content-length')).toBe('100');
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(payload.subarray(0, 100))).toBe(true);
  });

  test('an open-ended range runs to the last byte', async () => {
    const response = await ranged('bytes=500-');
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 500-${TEN_K - 1}/${TEN_K}`);
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(payload.subarray(500))).toBe(true);
  });

  test('a suffix range returns the LAST N bytes', async () => {
    const response = await ranged('bytes=-100');
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(
      `bytes ${TEN_K - 100}-${TEN_K - 1}/${TEN_K}`,
    );
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(payload.subarray(TEN_K - 100))).toBe(true);
  });

  test('a suffix range longer than the asset serves the whole representation', async () => {
    const response = await ranged(`bytes=-${TEN_K * 2}`);
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 0-${TEN_K - 1}/${TEN_K}`);
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(payload)).toBe(true);
  });

  test('a zero-length suffix range stays unsatisfiable', async () => {
    const response = await ranged('bytes=-0');
    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe(`bytes */${TEN_K}`);
  });

  test('bytes=0-0 returns exactly one byte', async () => {
    const response = await ranged('bytes=0-0');
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 0-0/${TEN_K}`);
    expect(response.headers.get('content-length')).toBe('1');
    const received = Buffer.from(await response.arrayBuffer());
    expect(received).toHaveLength(1);
    expect(received[0]).toBe(payload[0]);
  });

  test('a start beyond the file answers 416 with an unsatisfied Content-Range', async () => {
    const response = await ranged('bytes=20000-');
    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe(`bytes */${TEN_K}`);
    expect((await response.arrayBuffer()).byteLength).toBe(0);
  });

  test('a multi-range request is answered with the full 200', async () => {
    const response = await ranged('bytes=0-9,20-29');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-range')).toBeNull();
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
  });

  test('a malformed Range is answered with the full 200', async () => {
    const response = await ranged('bananas');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
  });

  test('a non-bytes range unit is answered with the full 200', async () => {
    const response = await ranged('items=0-5');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
  });

  test('the bytes unit is matched case-insensitively', async () => {
    for (const header of ['Bytes=0-99', 'BYTES=0-99']) {
      const response = await ranged(header);
      expect(response.status, header).toBe(206);
      expect(response.headers.get('content-range'), header).toBe(`bytes 0-99/${TEN_K}`);
    }
    const suffix = await ranged(`Bytes=-${TEN_K * 2}`);
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get('content-range')).toBe(`bytes 0-${TEN_K - 1}/${TEN_K}`);
  });

  test('an out-of-bounds span in an unknown range unit is ignored, not refused', async () => {
    for (const header of ['items=200000-300000', 'items=-20000']) {
      const response = await ranged(header);
      expect(response.status, header).toBe(200);
      expect(response.headers.get('content-range'), header).toBeNull();
      expect(response.headers.get('content-length'), header).toBe(String(TEN_K));
    }
  });

  test('If-Range is ignored and the full 200 is served', async () => {
    const response = await fetch(`${baseUrl}/photo.png`, {
      headers: { Range: 'bytes=0-99', 'If-Range': 'W/"whatever"' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
    expect(response.headers.get('content-range')).toBeNull();
  });

  test('any range on a zero-byte file answers 416, suffix-ranges included', async () => {
    for (const header of ['bytes=0-', 'bytes=-5']) {
      const response = await ranged(header, '/empty.png');
      expect(response.status, header).toBe(416);
      expect(response.headers.get('content-range'), header).toBe('bytes */0');
    }
  });

  test('a zero-byte file without a Range is served as an empty 200', async () => {
    const response = await fetch(`${baseUrl}/empty.png`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('0');
  });

  test('a .gz asset is served raw with no Content-Encoding', async () => {
    const response = await fetch(`${baseUrl}/bundle.gz`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/gzip');
    expect(response.headers.get('content-encoding')).toBeNull();
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(Buffer.from([0x1f, 0x8b, 0x08, 0x00]))).toBe(true);
  });

  test('html carries the charset sirv emitted', async () => {
    const response = await fetch(`${baseUrl}/page.html`);
    expect(response.headers.get('content-type')).toBe('text/html;charset=utf-8');
  });

  test('HEAD answers the same headers with no body', async () => {
    const full = await fetch(`${baseUrl}/photo.png`);
    await full.arrayBuffer();
    const head = await fetch(`${baseUrl}/photo.png`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe(full.headers.get('content-type'));
    expect(head.headers.get('content-length')).toBe(String(TEN_K));
    expect(head.headers.get('accept-ranges')).toBe('bytes');
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  test('HEAD with a range answers 206 headers with no body', async () => {
    const head = await fetch(`${baseUrl}/photo.png`, {
      method: 'HEAD',
      headers: { Range: 'bytes=0-99' },
    });
    expect(head.status).toBe(206);
    expect(head.headers.get('content-range')).toBe(`bytes 0-99/${TEN_K}`);
    expect(head.headers.get('content-length')).toBe('100');
    expect((await head.arrayBuffer()).byteLength).toBe(0);
  });

  test('headers the caller already set survive the layer', async () => {
    const response = await fetch(`${baseUrl}/photo.png`, {
      headers: { 'x-preset-content-type': '1' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/x-preset');
    expect(response.headers.get('content-disposition')).toBe('attachment');
    expect(response.headers.get('content-length')).toBe(String(TEN_K));
  });
});

// WARN: this suite registers and tears down a global tracer provider per test, so a span it starts can be exported into a following describe's exporter; a suite in this file must therefore select spans by an exact name no other suite here emits, and one that cannot gets its own file as asset-serve-layer.static-span.test.ts does
describe('asset serve layer transfer failures', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let server: Server;
  let baseUrl: string;
  let source: AssetByteSource;
  let handled: Promise<void>;
  let outcome: AssetServeOutcome | undefined;

  beforeEach(async () => {
    outcome = undefined;
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    source = sourceReturning(0, new ReadableStream<Uint8Array>({ start: (c) => c.close() }));

    const { promise, resolve: markHandled } = Promise.withResolvers<void>();
    handled = promise;
    const tracer = trace.getTracer('asset-serve-layer-test');
    server = createServer((req, res) => {
      void tracer.startActiveSpan('asset.serve', async (span) => {
        try {
          outcome = await serveAssetBytes({ req, res, source, path: 'movie.bin' });
        } finally {
          span.end();
          markHandled();
        }
      });
    });
    ({ baseUrl } = await listenOnLoopback(server));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await provider.shutdown();
    trace.disable();
    metrics.disable();
    context.disable();
  });

  const serveSpanAttribute = (key: string): unknown =>
    exporter.getFinishedSpans().find((span) => span.name === 'asset.serve')?.attributes[key];

  test('a source that errors after the headers are sent classifies as stream_failure', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let chunks = 0;
    source = sourceReturning(
      32 * 1024,
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          chunks += 1;
          if (chunks === 1) {
            controller.enqueue(new Uint8Array(16 * 1024).fill(3));
            return;
          }
          await gate;
          controller.error(new Error('source exploded'));
        },
      }),
    );

    const response = await fetch(`${baseUrl}/movie.bin`);
    expect(response.status).toBe(200);
    const reader = response.body?.getReader();
    assert(reader);
    await withTimeout(reader.read(), 5_000, 'no bytes arrived before the source error');
    release();
    await withTimeout(handled, 5_000, 'the serve layer never settled');

    expect(serveSpanAttribute('error.type')).toBe('stream_failure');
    await expect(reader?.read() ?? Promise.resolve()).rejects.toThrow();
  });

  test('a read that fails before the response starts is not recorded as a transfer cut in the middle', async () => {
    const logged = vi.spyOn(getLogger('asset-serve'), 'error');
    onTestFinished(() => logged.mockRestore());
    source = sourceReturning(
      8,
      new ReadableStream<Uint8Array>({
        pull: (controller) => controller.error(new Error('EACCES')),
      }),
    );

    const response = fetch(`${baseUrl}/movie.bin`);
    await withTimeout(handled, 5_000, 'the serve layer never settled');
    server.closeAllConnections();
    await expect(response).rejects.toThrow();

    expect(logged).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ event: 'api.asset.read-failed' }),
      '[asset] reading failed before the response started',
    );
    const span = exporter.getFinishedSpans().find(({ name }) => name === 'asset.serve');
    expect(span?.status.message).toBe('Asset could not be read');
  });

  test('a client that aborts mid-stream classifies as connection_closed', async () => {
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    source = sourceReturning(
      chunk.byteLength * 256,
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 256) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(chunk.slice());
        },
      }),
    );

    const aborter = new AbortController();
    const response = await fetch(`${baseUrl}/movie.bin`, { signal: aborter.signal });
    const reader = response.body?.getReader();
    assert(reader);
    await withTimeout(reader.read(), 5_000, 'no bytes arrived before the abort');
    aborter.abort();
    await withTimeout(handled, 5_000, 'the serve layer never settled after the client abort');

    expect(serveSpanAttribute('error.type')).toBe('connection_closed');
    expect(exporter.getFinishedSpans().map((span) => span.name)).not.toContain('asset.transfer');
  });

  test('a client that is gone before the first bytes are sent leaves no source open', async () => {
    const { promise: asked, resolve: markAsked } = Promise.withResolvers<void>();
    const { promise: gone, resolve: markGone } = Promise.withResolvers<void>();
    const { promise: released, resolve: markReleased } = Promise.withResolvers<void>();
    const opened = sourceReturning(
      64 * 1024,
      new ReadableStream<Uint8Array>({
        pull: (controller) => controller.enqueue(new Uint8Array(1024)),
        cancel: () => markReleased(),
      }),
    );
    source = {
      ...opened,
      get: async (path) => {
        markAsked();
        await gone;
        return opened.get(path);
      },
    };
    server.prependListener('request', (_req, res) => res.once('close', () => markGone()));

    const aborter = new AbortController();
    const response = fetch(`${baseUrl}/movie.bin`, { signal: aborter.signal });
    await asked;
    aborter.abort();
    await expect(response).rejects.toThrow();
    await withTimeout(handled, 5_000, 'the serve layer never settled after the client left');

    await withTimeout(released, 5_000, 'the source was left open');
  });

  test.each([
    { moment: 'while the file is being opened', leavesDuringOpen: true },
    { moment: 'while the bytes before its piece are skipped', leavesDuringOpen: false },
  ])('a client that leaves $moment releases a stalled source', async ({ leavesDuringOpen }) => {
    const { promise: waiting, resolve: markWaiting } = Promise.withResolvers<void>();
    const { promise: gone, resolve: markGone } = Promise.withResolvers<void>();
    const { promise: released, resolve: markReleased } = Promise.withResolvers<void>();
    const { promise: stalled } = Promise.withResolvers<void>();
    let pulls = 0;
    const opened = sourceReturning(
      64 * 1024,
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls === 1) {
            controller.enqueue(new Uint8Array(1024));
            return;
          }
          if (!leavesDuringOpen) markWaiting();
          return stalled;
        },
        cancel: () => markReleased(),
      }),
    );
    source = {
      head: async () => null,
      get: async (path) => {
        if (leavesDuringOpen) {
          markWaiting();
          await gone;
        }
        return opened.get(path);
      },
    };
    server.prependListener('request', (_req, res) => res.once('close', () => markGone()));

    const aborter = new AbortController();
    const response = fetch(`${baseUrl}/movie.bin`, {
      headers: { Range: 'bytes=-4' },
      signal: aborter.signal,
    });
    await withTimeout(waiting, 5_000, 'the source was never read');
    aborter.abort();
    await expect(response).rejects.toThrow();

    await withTimeout(handled, 5_000, 'the serve layer never settled after the client left');
    await withTimeout(released, 5_000, 'the source was left open');
    expect(serveSpanAttribute('error.type')).toBe('connection_closed');
    expect(outcome).toMatchObject({ ok: true });
  });

  test('HEAD does not pull any bytes out of the source', async () => {
    let pulls = 0;
    source = sourceReturning(
      8,
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls += 1;
            controller.enqueue(new Uint8Array(8));
            controller.close();
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      ),
    );

    const response = await fetch(`${baseUrl}/movie.bin`, { method: 'HEAD' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('8');
    await withTimeout(handled, 5_000, 'the serve layer never settled');
    expect(pulls).toBe(0);
  });

  test('bytes reach the client before the source stream has finished producing', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let chunks = 0;
    source = sourceReturning(
      32 * 1024,
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          chunks += 1;
          if (chunks === 1) {
            controller.enqueue(new Uint8Array(16 * 1024).fill(7));
            return;
          }
          await gate;
          controller.enqueue(new Uint8Array(16 * 1024).fill(9));
          controller.close();
        },
      }),
    );

    const response = await fetch(`${baseUrl}/movie.bin`);
    const reader = response.body?.getReader();
    assert(reader);
    const first = await withTimeout(
      reader.read(),
      5_000,
      'the layer buffered: no bytes arrived while the source was still open',
    );
    expect(first.done).toBe(false);

    release();
    await withTimeout(handled, 5_000, 'the serve layer never settled');
  });
});

describe('asset serve layer transfer failures under an ended active span', () => {
  let exporter: InMemorySpanExporter;
  let provider: BasicTracerProvider;
  let server: Server;
  let baseUrl: string;
  let source: AssetByteSource;
  let handled: Promise<void>;
  let staleBootSpan: Span;

  beforeEach(async () => {
    exporter = new InMemorySpanExporter();
    provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    source = sourceReturning(0, new ReadableStream<Uint8Array>({ start: (c) => c.close() }));

    const { promise, resolve: markHandled } = Promise.withResolvers<void>();
    handled = promise;
    staleBootSpan = trace.getTracer('asset-serve-layer-test').startSpan('ok.boot');
    staleBootSpan.end();
    server = createServer((req, res) => {
      void context.with(trace.setSpan(context.active(), staleBootSpan), async () => {
        try {
          await serveAssetBytes({ req, res, source, path: 'movie.bin' });
        } finally {
          markHandled();
        }
      });
    });
    ({ baseUrl } = await listenOnLoopback(server));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await provider.shutdown();
    trace.disable();
    metrics.disable();
    context.disable();
  });

  test('a client abort under a stale ok.boot span is exported on a fresh root asset.transfer span', async () => {
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    source = sourceReturning(
      chunk.byteLength * 256,
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 256) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(chunk.slice());
        },
      }),
    );

    const aborter = new AbortController();
    const response = await fetch(`${baseUrl}/movie.bin`, { signal: aborter.signal });
    const reader = response.body?.getReader();
    assert(reader);
    await withTimeout(reader.read(), 5_000, 'no bytes arrived before the abort');
    aborter.abort();
    await withTimeout(handled, 5_000, 'the serve layer never settled after the client abort');

    const transfer = exporter.getFinishedSpans().find((span) => span.name === 'asset.transfer');
    expect(transfer).toBeDefined();
    expect(transfer?.attributes['error.type']).toBe('connection_closed');
    expect(transfer?.status.code).toBe(SpanStatusCode.ERROR);
    expect(transfer?.parentSpanContext).toBeUndefined();
    expect(transfer?.spanContext().traceId).not.toBe(staleBootSpan.spanContext().traceId);
  });
});

describe('a storage fault is not an absent asset', () => {
  let server: Server;
  let baseUrl: string;
  let fallbacks: number;
  let get: AssetByteSource['get'];

  beforeEach(async () => {
    fallbacks = 0;
    const faulting: AssetByteSource = {
      head: async () => null,
      get: (path) => get(path),
    };
    const middleware = createStoreServeMiddleware(faulting, {
      contentFilter: { isPathIgnored: () => false },
    });
    server = createServer((req, res) => {
      middleware(req, res, () => {
        fallbacks += 1;
        if (res.headersSent) return;
        res.statusCode = 404;
        res.end();
      });
    });
    ({ baseUrl } = await listenOnLoopback(server));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });

  test.each<[string, AssetByteSource['get']]>([
    ['a storage-error refusal', async () => ({ ok: false, reason: 'storage-error' })],
    [
      'a store that throws',
      async () => {
        throw new Error('backend unreachable');
      },
    ],
    [
      'a file that is found but whose bytes cannot be read',
      sourceReturning(
        8,
        new ReadableStream<Uint8Array>({
          pull: (controller) => controller.error(new Error('EACCES')),
        }),
      ).get,
    ],
  ])('%s answers 500 instead of falling through to the miss path', async (_, answer) => {
    get = answer;
    const response = await fetch(`${baseUrl}/photo.png`);
    expect(response.status).toBe(500);
    expect(response.headers.get('content-type')).toContain('application/problem+json');
    expect(await response.json()).toMatchObject({
      type: 'urn:openknowledge:error:internal',
    });
    expect(fallbacks).toBe(0);
  });
});

describe('a response is described by one observation of the asset', () => {
  let server: Server;
  let baseUrl: string;
  let deliveredBytes: number;

  function shrinkingSource(headBytes: number, actualBytes: number): AssetByteSource {
    deliveredBytes = actualBytes;
    return {
      head: async () => ({ byteLength: headBytes }),
      get: async (_path, options) => {
        const start = options?.range?.start ?? 0;
        const end = Math.min(options?.range?.end ?? actualBytes - 1, actualBytes - 1);
        const slice = new Uint8Array(Math.max(0, end - start + 1)).fill(1);
        return {
          ok: true,
          stream: new ReadableStream<Uint8Array>({
            start(controller) {
              if (slice.byteLength > 0) controller.enqueue(slice);
              controller.close();
            },
          }),
          byteLength: actualBytes,
          path: 'shrunk.bin',
          mtimeMs: 0,
        };
      },
    };
  }

  interface Opening {
    readonly byteLength: number;
    readonly path?: string;
  }

  function reopenedSource(
    content: string,
    headBytes: number | null,
    openings: readonly Opening[],
  ): { source: AssetByteSource; released: number[] } {
    const released: number[] = [];
    let opens = 0;
    return {
      released,
      source: {
        head: async () => (headBytes === null ? null : { byteLength: headBytes }),
        get: async (_path, options) => {
          const index = opens;
          opens += 1;
          const opening = openings[index];
          assert(opening !== undefined, `unexpected open number ${index + 1}`);
          const start = options?.range?.start ?? 0;
          const end = options?.range?.end ?? opening.byteLength - 1;
          const bytes = new TextEncoder().encode(content.slice(start, end + 1));
          return {
            ok: true,
            stream: new ReadableStream<Uint8Array>({
              start(controller) {
                for (let at = 0; at < bytes.byteLength; at += 3) {
                  controller.enqueue(bytes.slice(at, at + 3));
                }
                controller.close();
              },
              cancel() {
                released.push(index);
              },
            }),
            byteLength: opening.byteLength,
            path: opening.path ?? 'media.bin',
            mtimeMs: 0,
          };
        },
      },
    };
  }

  async function responseOnTheWire(range: string): Promise<{ head: string; body: string }> {
    const { hostname, port } = new URL(baseUrl);
    const socket = connect(Number(port), hostname);
    onTestFinished(() => {
      socket.destroy();
    });
    socket.write(
      `GET /media.bin HTTP/1.1\r\nHost: ${hostname}\r\nRange: ${range}\r\nConnection: close\r\n\r\n`,
    );
    const raw = await text(socket);
    const headEnd = raw.indexOf('\r\n\r\n');
    return {
      head: raw.slice(0, headEnd).toLowerCase().replaceAll('\r\n', '\n'),
      body: raw.slice(headEnd + 4),
    };
  }

  async function mount(
    source: AssetByteSource,
    isPathIgnored: (path: string) => boolean = () => false,
  ): Promise<void> {
    const middleware = createStoreServeMiddleware(source, { contentFilter: { isPathIgnored } });
    server = createServer((req, res) => {
      middleware(req, res, () => {
        if (res.headersSent) return;
        res.statusCode = 404;
        res.end();
      });
    });
    ({ baseUrl } = await listenOnLoopback(server));
  }

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });

  test('a range clamped against a stale size still declares the bytes it delivers', async () => {
    await mount(shrinkingSource(10_000, 4_000));

    const response = await fetch(`${baseUrl}/shrunk.bin`, { headers: { Range: 'bytes=0-9999' } });

    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe(`bytes 0-${deliveredBytes - 1}/4000`);
    expect(response.headers.get('content-length')).toBe(String(deliveredBytes));
    expect((await response.arrayBuffer()).byteLength).toBe(deliveredBytes);
  });

  test('a range that the delivered asset cannot satisfy answers 416, not a short 206', async () => {
    await mount(shrinkingSource(10_000, 100));

    const response = await fetch(`${baseUrl}/shrunk.bin`, {
      headers: { Range: 'bytes=5000-5999' },
    });

    expect(response.status).toBe(416);
    expect(response.headers.get('content-range')).toBe('bytes */100');
  });

  test.each([
    {
      name: 'suffix range when asset grows between head and get',
      before: 'abcdefghij',
      after: 'abcdefghijklmnop',
      range: 'bytes=-4',
      status: 206,
      contentRange: 'bytes 12-15/16',
      body: 'mnop',
    },
    {
      name: 'suffix range when asset shrinks between head and get',
      before: 'abcdefghijklmnop',
      after: 'abcdefghij',
      range: 'bytes=-4',
      status: 206,
      contentRange: 'bytes 6-9/10',
      body: 'ghij',
    },
    {
      name: 'open-ended range when asset grows between head and get',
      before: 'abcdefghij',
      after: 'abcdefghijklmnop',
      range: 'bytes=6-',
      status: 206,
      contentRange: 'bytes 6-15/16',
      body: 'ghijklmnop',
    },
    {
      name: 'range beyond initial size that becomes valid when asset grows',
      before: 'abcdefghij',
      after: 'abcdefghijklmnop',
      range: 'bytes=12-15',
      status: 206,
      contentRange: 'bytes 12-15/16',
      body: 'mnop',
    },
    {
      name: 'multi-range whose second span becomes valid when asset grows answers full 200',
      before: 'abcdefghij',
      after: 'abcdefghijklmnop',
      range: 'bytes=0-1,12-15',
      status: 200,
      contentRange: null,
      body: 'abcdefghijklmnop',
    },
  ])('$name', async ({ before, after, range, status, contentRange, body }) => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-asset-serve-race-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = resolve(dir, 'media.bin');
    writeFileSync(file, before);
    const store = new LocalAssetStore({ contentDir: dir, uploadStagingDir: join(dir, '.staging') });
    let mutated = false;
    const racing: AssetByteSource = {
      head: async (p) => {
        const meta = await store.head(p);
        if (!mutated) {
          mutated = true;
          writeFileSync(file, after);
        }
        return meta;
      },
      get: (p, options) => store.get(p, options),
    };
    await mount(racing);

    const response = await fetch(`${baseUrl}/media.bin`, { headers: { Range: range } });

    expect(response.status).toBe(status);
    expect(response.headers.get('content-range')).toBe(contentRange);
    expect(response.headers.get('content-length')).toBe(String(body.length));
    expect(await response.text()).toBe(body);
  });

  test('HEAD on an asset that grows between head and get reconciles headers without retrying get', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-asset-serve-race-head-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = resolve(dir, 'media.bin');
    writeFileSync(file, 'abcdefghij');
    const store = new LocalAssetStore({ contentDir: dir, uploadStagingDir: join(dir, '.staging') });
    let gets = 0;
    const racing: AssetByteSource = {
      head: async (p) => {
        const meta = await store.head(p);
        writeFileSync(file, 'abcdefghijklmnop');
        return meta;
      },
      get: (p, options) => {
        gets += 1;
        return store.get(p, options);
      },
    };
    await mount(racing);

    const response = await fetch(`${baseUrl}/media.bin`, {
      method: 'HEAD',
      headers: { Range: 'bytes=-4' },
    });

    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 12-15/16');
    expect(response.headers.get('content-length')).toBe('4');
    expect((await response.arrayBuffer()).byteLength).toBe(0);
    expect(gets).toBe(1);
  });

  test('an asset that changes size again before it is reopened answers the range at its latest size', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok-asset-serve-race-repeat-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = resolve(dir, 'media.bin');
    writeFileSync(file, 'abcdefghij');
    const store = new LocalAssetStore({ contentDir: dir, uploadStagingDir: join(dir, '.staging') });
    const stages = ['abcdefghijklmnop', 'abcdefghijklmnopqrstuvwx'];
    let getCount = 0;
    const racing: AssetByteSource = {
      head: async (p) => {
        const meta = await store.head(p);
        writeFileSync(file, stages[0] as string);
        return meta;
      },
      get: async (p, options) => {
        getCount += 1;
        if (getCount === 2) writeFileSync(file, stages[1] as string);
        return store.get(p, options);
      },
    };
    await mount(racing);

    const response = await fetch(`${baseUrl}/media.bin`, { headers: { Range: 'bytes=-4' } });

    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 20-23/24');
    expect(response.headers.get('content-length')).toBe('4');
    expect(await response.text()).toBe('uvwx');
    expect(getCount).toBe(2);
  });

  test.each([
    {
      name: 'shrinks and grows back around the first open',
      content: 'abcdefghijklmnop',
      headBytes: 16,
      openings: [{ byteLength: 10 }, { byteLength: 16 }],
      range: 'bytes=4-15',
      status: 206,
      contentRange: 'bytes 4-15/16',
      body: 'efghijklmnop',
    },
    {
      name: 'grows, then shrinks and grows back',
      content: 'abcdefghijklmnopqrst',
      headBytes: 10,
      openings: [{ byteLength: 20 }, { byteLength: 16 }],
      range: 'bytes=12-',
      status: 206,
      contentRange: 'bytes 12-19/20',
      body: 'mnopqrst',
    },
    {
      name: 'reports its size only once it is open',
      content: 'abcdefghijklmnop',
      headBytes: null,
      openings: [{ byteLength: 16 }],
      range: 'bytes=4-7',
      status: 206,
      contentRange: 'bytes 4-7/16',
      body: 'efgh',
    },
    {
      name: 'grows until a second requested span exists on the reopen',
      content: 'abcdefghijklmnopqrstuvwx',
      headBytes: 10,
      openings: [{ byteLength: 16 }, { byteLength: 24 }],
      range: 'bytes=4-15,20-23',
      status: 200,
      contentRange: undefined,
      body: 'abcdefghijklmnopqrstuvwx',
    },
  ])('an asset that $name sends exactly the bytes it declares', async (scenario) => {
    const { source } = reopenedSource(scenario.content, scenario.headBytes, scenario.openings);
    await mount(source);

    const { head, body } = await responseOnTheWire(scenario.range);

    expect(head).toContain(`http/1.1 ${scenario.status} `);
    expect(/^content-length: (\d+)$/m.exec(head)?.[1]).toBe(String(body.length));
    expect(/^content-range: (.+)$/m.exec(head)?.[1]).toBe(scenario.contentRange);
    expect(body).toBe(scenario.body);
  });

  test('a reopened asset at an ignored path is withheld and both opens are released', async () => {
    const { source, released } = reopenedSource('abcdefghijklmnop', 16, [
      { byteLength: 10 },
      { byteLength: 16, path: 'secret/media.bin' },
    ]);
    await mount(source, (path) => path.startsWith('secret/'));

    const response = await fetch(`${baseUrl}/media.bin`, { headers: { Range: 'bytes=-4' } });

    expect(response.status).toBe(404);
    expect(response.headers.get('content-range')).toBeNull();
    expect(await response.text()).toBe('');
    expect(released).toEqual([0, 1]);
  });
});

describe('canonical-path admission', () => {
  let contentDir: string;
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-asset-serve-admit-'));
    mkdirSync(resolve(contentDir, 'secret'), { recursive: true });
    writeFileSync(resolve(contentDir, 'secret', 'token.png'), 'sensitive-bytes');
    symlinkSync(resolve(contentDir, 'secret', 'token.png'), resolve(contentDir, 'alias.png'));
    writeFileSync(resolve(contentDir, 'public.png'), 'public-bytes');

    const middleware = createStoreServeMiddleware(
      new LocalAssetStore({ contentDir, uploadStagingDir: join(contentDir, '.staging') }),
      {
        contentFilter: { isPathIgnored: (rel) => rel.startsWith('secret/') },
      },
    );
    server = createServer((req, res) => {
      middleware(req, res, () => {
        if (res.headersSent) return;
        res.statusCode = 404;
        res.end();
      });
    });
    ({ baseUrl } = await listenOnLoopback(server));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(contentDir, { recursive: true, force: true });
  });

  test('a request whose canonical path is ignored falls through without streaming bytes', async () => {
    const response = await fetch(`${baseUrl}/alias.png`);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain('sensitive-bytes');
  });

  test('an unsatisfiable range on an ignored canonical path leaks no size through 416', async () => {
    const response = await fetch(`${baseUrl}/alias.png`, { headers: { Range: 'bytes=9999-' } });
    expect(response.status).toBe(404);
    expect(response.headers.get('content-range')).toBeNull();
  });

  test('an admitted canonical path still serves', async () => {
    const response = await fetch(`${baseUrl}/public.png`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('public-bytes');
  });
});
