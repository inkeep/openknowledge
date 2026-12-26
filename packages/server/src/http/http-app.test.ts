import { createServer } from 'node:http';
import { metrics, SpanStatusCode, trace } from '@opentelemetry/api';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { Hono } from 'hono';
import {
  afterAll,
  assert,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { closeTestHttpServer } from '../http-server.test-helper.ts';
import {
  HOST_NOT_ADMITTED_REMEDIATION,
  OPAQUE_ORIGIN_REFUSAL_DETAIL,
  PAGE_NOT_ADMITTED_REMEDIATION,
} from '../ingress-policy.ts';
import { createTestLogger } from '../logger.ts';
import { listenOnLoopback } from '../loopback-rig-test-helpers.ts';
import { localBrainAuthorizer } from '../public-api/brain-authorization.ts';
import { honoRouteLabel, UNMATCHED_PUBLIC_API_ROUTE } from '../public-api/host.ts';
import { createBrainNamespacePublicApi } from '../public-api/namespace.ts';
import * as runtimeLogger from '../runtime-logger.ts';
import { type RawResponse, rawRequest } from '../synthetic-http.test-helper.ts';
import { _resetApiErrorCounterForTest } from './api-problem.ts';
import { createPublicApiNodeHandler } from './public-api-node.ts';

const filesOperations = createBrainNamespacePublicApi({
  projectId: 'local',
  acceptLocalAlias: true,
  files: { namespace: {} as never, items: {} as never },
  authorize: localBrainAuthorizer('local'),
});

async function serveBrainApi(opts: { peer?: string; respond?: () => Promise<Response> } = {}) {
  const settingsApi = new Hono().get('/v1/brains/:brainId/settings', (c) =>
    c.json({ revision: 'r1' }),
  );
  const calls: string[] = [];
  const forwardedRequestIds: Array<string | null> = [];
  const access: Array<{ requestId: unknown; status: unknown }> = [];
  const log = createTestLogger();
  log.info = (fields: { event?: string; requestId?: unknown; status?: unknown }) => {
    if (fields?.event === 'api.access') {
      access.push({ requestId: fields.requestId, status: fields.status });
    }
  };
  assert(filesOperations);
  const handle = createPublicApiNodeHandler(
    { app: settingsApi, routeLabel: honoRouteLabel(settingsApi) },
    {
      log,
      projectPublicApi: Object.assign(
        async (request: Request) => {
          const path = new URL(request.url).pathname;
          if (path.endsWith('/settings')) return null;
          calls.push(`${request.method} ${path}`);
          forwardedRequestIds.push(request.headers.get('x-request-id'));
          return opts.respond === undefined ? Response.json({ items: [] }) : opts.respond();
        },
        {
          routeLabel: async (method: string, path: string) =>
            path.endsWith('/settings')
              ? undefined
              : ((await filesOperations.routeLabel(method, path)) ?? UNMATCHED_PUBLIC_API_ROUTE),
        },
      ),
    },
  );
  const server = createServer((req, res) => {
    if (opts.peer !== undefined) {
      Object.defineProperty(req.socket, 'remoteAddress', { value: opts.peer });
    }
    void handle(req, res);
  });
  onTestFinished(() => closeTestHttpServer(server));
  const { port, baseUrl } = await listenOnLoopback(server);
  return { port, baseUrl, calls, forwardedRequestIds, access };
}

const filesPath = '/v1/brains/local/files';
const commentsPath = '/v1/brains/local/comments';
const settingsPath = '/v1/brains/local/settings';
const HOST_REFUSAL = `Host header not allowed. ${HOST_NOT_ADMITTED_REMEDIATION}`;
const ORIGIN_REFUSAL = `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`;
const PEER_REFUSAL = 'Loopback required.';

function refusal(res: RawResponse) {
  return {
    status: res.status,
    contentType: res.headers['content-type'],
    body: JSON.parse(res.body),
  };
}

const GUARD_CODES: Readonly<Record<string, string>> = {
  'urn:openknowledge:error:invalid-origin': 'INVALID_ORIGIN',
  'urn:openknowledge:error:host-not-allowed': 'HOST_NOT_ALLOWED',
  'urn:openknowledge:error:loopback-required': 'LOOPBACK_REQUIRED',
};

function refusalBody(message: string, type: string) {
  const code = GUARD_CODES[type];
  return code === undefined ? { code: 'FORBIDDEN', message, data: { type } } : { code, message };
}

function forbidden(message: string, type: string) {
  return {
    status: 403,
    contentType: 'application/json',
    body: refusalBody(message, type),
  };
}

test('mounting and serving leaves globalThis.Request/Response untouched', async () => {
  const RequestBefore = globalThis.Request;
  const ResponseBefore = globalThis.Response;
  const rig = await serveBrainApi({ respond: async () => new Response(null, { status: 204 }) });
  const res = await fetch(`${rig.baseUrl}${filesPath}`);
  expect(res.status).toBe(204);
  expect(globalThis.Request).toBe(RequestBefore);
  expect(globalThis.Response).toBe(ResponseBefore);
});

describe('createPublicApiNodeHandler /v1/brains/* admission', () => {
  test('refuses a non-loopback Host on a document read and a comment write', async () => {
    const rig = await serveBrainApi();
    const read = await rawRequest(rig.port, filesPath, {
      headers: { host: 'rebind.example:4000' },
    });
    expect(refusal(read)).toEqual(
      forbidden(HOST_REFUSAL, 'urn:openknowledge:error:host-not-allowed'),
    );
    const write = await rawRequest(rig.port, commentsPath, {
      method: 'POST',
      headers: { host: 'rebind.example:4000', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(refusal(write)).toEqual(
      forbidden(HOST_REFUSAL, 'urn:openknowledge:error:host-not-allowed'),
    );
    expect(rig.calls).toEqual([]);
  });

  test('refuses a foreign Origin even when the Host is loopback', async () => {
    const rig = await serveBrainApi();
    const res = await rawRequest(rig.port, commentsPath, {
      method: 'POST',
      headers: { origin: 'http://rebind.example:4000', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(refusal(res)).toEqual(
      forbidden(ORIGIN_REFUSAL, 'urn:openknowledge:error:invalid-origin'),
    );
    expect(rig.calls).toEqual([]);
  });

  test('refuses a non-loopback peer', async () => {
    const rig = await serveBrainApi({ peer: '203.0.113.9' });
    const res = await rawRequest(rig.port, filesPath);
    expect(refusal(res)).toEqual(
      forbidden(PEER_REFUSAL, 'urn:openknowledge:error:loopback-required'),
    );
    expect(rig.calls).toEqual([]);
  });

  test('refuses a page on another loopback port', async () => {
    const rig = await serveBrainApi();
    const res = await rawRequest(rig.port, filesPath, {
      headers: { host: 'localhost:4000', origin: 'http://localhost:5173' },
    });
    expect(refusal(res)).toEqual(
      forbidden(ORIGIN_REFUSAL, 'urn:openknowledge:error:invalid-origin'),
    );
    expect(rig.calls).toEqual([]);
  });

  test('admits loopback callers with no Origin, its own page, or the app', async () => {
    const rig = await serveBrainApi();
    for (const headers of [
      {},
      { host: 'localhost:4000', origin: 'http://localhost:4000' },
      { host: 'localhost:4000', origin: 'ok-app://localhost' },
    ]) {
      const res = await rawRequest(rig.port, filesPath, { headers });
      expect(res.status).toBe(200);
    }
    expect(rig.calls).toHaveLength(3);
  });

  test.each(['null', 'file://'])('refuses a %s Origin like every other surface', async (origin) => {
    const rig = await serveBrainApi();
    const res = await rawRequest(rig.port, filesPath, { headers: { origin } });
    expect(refusal(res)).toEqual(
      forbidden(
        `Origin not allowed. ${OPAQUE_ORIGIN_REFUSAL_DETAIL}`,
        'urn:openknowledge:error:invalid-origin',
      ),
    );
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(rig.calls).toHaveLength(0);
  });
});

describe('createPublicApiNodeHandler /v1/brains/* request stamping', () => {
  let spanExporter: InMemorySpanExporter;
  let tracerProvider: BasicTracerProvider;

  beforeEach(() => {
    spanExporter = new InMemorySpanExporter();
    tracerProvider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(spanExporter)],
    });
    trace.setGlobalTracerProvider(tracerProvider);
    onTestFinished(async () => {
      await tracerProvider.shutdown();
      trace.disable();
    });
  });

  function finishedSpans() {
    return spanExporter.getFinishedSpans().map((span) => ({
      name: span.name,
      requestId: span.attributes['ok.request.id'],
      status: span.attributes['http.response.status_code'],
    }));
  }

  test('an admitted brain API read carries the echoed request ID downstream under one span', async () => {
    const rig = await serveBrainApi();
    const res = await rawRequest(rig.port, filesPath);
    expect(res.status).toBe(200);
    const echoed = res.headers['x-request-id'];
    expect(echoed).toMatch(/^[0-9a-f-]{36}$/);
    expect(rig.forwardedRequestIds).toEqual([echoed]);
    await vi.waitFor(() => expect(rig.access).not.toHaveLength(0));
    expect(rig.access).toEqual([{ requestId: echoed, status: 200 }]);
    expect(finishedSpans()).toEqual([
      { name: 'HTTP GET /v1/brains/{brainId}/files', requestId: echoed, status: 200 },
    ]);
  });

  test.each([
    {
      outcome: 'a handled 404',
      respond: async () => new Response(null, { status: 404 }),
      status: 404,
      error: false,
    },
    {
      outcome: 'a handled 503',
      respond: async () => new Response(null, { status: 503 }),
      status: 503,
      error: true,
    },
    {
      outcome: 'a rejected handler',
      respond: async (): Promise<Response> => {
        throw new Error('project handler failed');
      },
      status: 500,
      error: true,
    },
  ])(
    '$outcome is recorded at its status on the brain API span',
    async ({ respond, status, error }) => {
      const rig = await serveBrainApi({ respond });
      const res = await rawRequest(rig.port, filesPath);
      expect(res.status).toBe(status);
      expect(
        spanExporter.getFinishedSpans().map((span) => ({
          status: span.attributes['http.response.status_code'],
          error: span.status.code === SpanStatusCode.ERROR,
        })),
      ).toEqual([{ status, error }]);
    },
  );

  test('an ingress refusal echoes the request ID, logs one access line and grants no cross-origin read', async () => {
    const rig = await serveBrainApi();
    const res = await rawRequest(rig.port, settingsPath, {
      headers: { host: 'rebind.example:4000', 'x-request-id': 'refused-1' },
    });
    expect(refusal(res)).toEqual(
      forbidden(HOST_REFUSAL, 'urn:openknowledge:error:host-not-allowed'),
    );
    expect(res.headers['x-request-id']).toBe('refused-1');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    await vi.waitFor(() => expect(rig.access).not.toHaveLength(0));
    expect(rig.access).toEqual([{ requestId: 'refused-1', status: 403 }]);
  });

  test('a brain settings read beside the brain handler logs one access line and one span', async () => {
    const rig = await serveBrainApi();
    const res = await rawRequest(rig.port, settingsPath, {
      headers: { 'x-request-id': 'settings-1' },
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ revision: 'r1' });
    expect(res.headers['x-request-id']).toBe('settings-1');
    await vi.waitFor(() => expect(rig.access).not.toHaveLength(0));
    expect(rig.access).toEqual([{ requestId: 'settings-1', status: 200 }]);
    expect(finishedSpans()).toEqual([
      { name: 'HTTP GET /v1/brains/{brainId}/settings', requestId: 'settings-1', status: 200 },
    ]);
  });
});

class CollectingReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {}
  protected async onShutdown(): Promise<void> {}
}

describe('createPublicApiNodeHandler /v1/brains/* refusal accounting', () => {
  const reader = new CollectingReader();
  const provider = new MeterProvider({ readers: [reader] });
  const problems: Array<Record<string, unknown>> = [];
  const record = (fields: unknown) => {
    const entry = fields as Record<string, unknown>;
    if (entry?.event === 'api.error') problems.push(entry);
  };

  beforeAll(() => {
    metrics.disable();
    metrics.setGlobalMeterProvider(provider);
    _resetApiErrorCounterForTest();
    vi.spyOn(runtimeLogger, 'getLogger').mockReturnValue({
      error: record,
      warn: record,
      info: record,
      debug: record,
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await provider.shutdown();
    metrics.disable();
    _resetApiErrorCounterForTest();
  });

  async function refusalCount(): Promise<number> {
    const { resourceMetrics } = await reader.collect();
    let total = 0;
    for (const scope of resourceMetrics.scopeMetrics) {
      for (const metric of scope.metrics) {
        if (metric.descriptor.name !== 'ok.api.error.count') continue;
        for (const point of metric.dataPoints) total += Number(point.value);
      }
    }
    return total;
  }

  test.each([
    {
      cause: 'an unadmitted Host',
      peer: undefined,
      headers: { host: 'rebind.example:4000' },
      message: HOST_REFUSAL,
      type: 'urn:openknowledge:error:host-not-allowed',
      handler: 'api-read-gate',
    },
    {
      cause: 'a foreign Origin',
      peer: undefined,
      headers: { origin: 'http://rebind.example:4000' },
      message: ORIGIN_REFUSAL,
      type: 'urn:openknowledge:error:invalid-origin',
      handler: 'api-origin-gate',
    },
    {
      cause: 'a non-loopback peer',
      peer: '203.0.113.9',
      headers: {},
      message: PEER_REFUSAL,
      type: 'urn:openknowledge:error:loopback-required',
      handler: 'api-read-gate',
    },
  ])(
    '$cause is refused once, with one access line and one refusal count',
    async ({ peer, headers, message, type, handler }) => {
      const rig = await serveBrainApi({ peer });
      problems.length = 0;
      const countBefore = await refusalCount();
      const res = await rawRequest(rig.port, filesPath, { headers });
      expect(refusal(res)).toEqual(forbidden(message, type));
      const requestId = res.headers['x-request-id'];
      await vi.waitFor(() => expect(rig.access).not.toHaveLength(0));
      expect(rig.access).toEqual([{ requestId, status: 403 }]);
      expect(problems).toEqual([
        expect.objectContaining({ requestId, type, handler, status: 403 }),
      ]);
      expect((await refusalCount()) - countBefore).toBe(1);
      expect(rig.calls).toEqual([]);
    },
  );
});
