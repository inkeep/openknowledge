import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { finished, pipeline } from 'node:stream/promises';
import { context, ROOT_CONTEXT, SpanStatusCode, trace } from '@opentelemetry/api';
import { ATTR_ERROR_TYPE } from '@opentelemetry/semantic-conventions';
import {
  ASSET_PRESENTATION_HEADERS,
  type AssetServeFilter,
  type SirvLikeMiddleware,
} from './asset-serve-middleware.ts';
import {
  type AssetServeHeaders,
  decideRangeRequest,
  planAssetServe,
  type RangeDecision,
} from './asset-serve-plan.ts';
import { normalizeFsPath } from './fs-traced.ts';
import { errorResponse } from './http/error-response.ts';
import { errnoCode } from './http/handler-utils.ts';
import { getLogger, type PinoLogger } from './logger.ts';
import type {
  AssetByteRange,
  AssetGetRefusal,
  AssetGetResult,
  AssetStore,
} from './storage/providers.ts';
import { getTracer } from './telemetry.ts';
import { fromWebReadable } from './web-stream.ts';

export type AssetByteSource = Pick<AssetStore, 'head' | 'get'>;

export interface AssetServeRequest {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly source: AssetByteSource;
  readonly path: string;
  readonly contentFilter?: AssetServeFilter;
  readonly headers?: Readonly<Record<string, string>>;
  readonly handler?: string;
  readonly log?: PinoLogger;
}

export type AssetServeOutcome =
  | { readonly ok: true; readonly status: 200 | 206 | 416 }
  | { readonly ok: false; readonly reason: AssetGetRefusal };

async function cancelQuietly(stream: ReadableStream<Uint8Array>, log: PinoLogger): Promise<void> {
  try {
    await stream.cancel();
  } catch (err) {
    log.warn(
      { event: 'asset.serve.stream-cancel-failed', err },
      '[asset-serve] releasing an unused asset stream failed',
    );
  }
}

function classifyTransferFailure(err: unknown): 'connection_closed' | 'stream_failure' {
  const code = errnoCode(err);
  return code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET' || code === 'EPIPE'
    ? 'connection_closed'
    : 'stream_failure';
}

function describeTransferFailure(responseOver: boolean) {
  return responseOver
    ? {
        event: 'api.asset.pipeline-failed',
        status: 'Asset transfer incomplete',
        message: '[asset] pipeline failed mid-stream',
      }
    : {
        event: 'api.asset.read-failed',
        status: 'Asset could not be read',
        message: '[asset] reading failed before the response started',
      };
}

interface RawRangeHeaders {
  readonly rangeHeader: string;
  readonly ifRangeHeader: string | undefined;
}

function rawRangeHeaders(req: IncomingMessage): RawRangeHeaders | null {
  const rangeHeader = req.headers.range;
  if (rangeHeader === undefined) return null;
  const ifRange = req.headers['if-range'];
  return {
    rangeHeader,
    ifRangeHeader: Array.isArray(ifRange) ? ifRange.join(', ') : ifRange,
  };
}

function rangedStreamAnswers(
  method: string | undefined,
  openedRange: AssetByteRange,
  decision: RangeDecision,
): boolean {
  if (method === 'HEAD' || decision.kind === 'unsatisfiable') return true;
  return (
    decision.kind === 'satisfiable' &&
    openedRange.start === decision.range.start &&
    openedRange.end === decision.range.end
  );
}

function sliceStream(
  stream: ReadableStream<Uint8Array>,
  range: AssetByteRange,
): ReadableStream<Uint8Array> {
  let position = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const from = Math.max(0, range.start - position);
        const until = range.end + 1 - position;
        position += chunk.byteLength;
        if (from < chunk.byteLength) controller.enqueue(chunk.subarray(from, until));
        if (position > range.end) controller.terminate();
      },
    }),
  );
}

type AdmittedAsset =
  | { readonly ok: true; readonly asset: Extract<AssetGetResult, { ok: true }> }
  | { readonly ok: false; readonly reason: AssetGetRefusal };

async function getAdmittedAsset(
  source: AssetByteSource,
  path: string,
  range: AssetByteRange | undefined,
  contentFilter: AssetServeFilter | undefined,
  log: PinoLogger,
): Promise<AdmittedAsset> {
  const got = await source.get(path, range === undefined ? undefined : { range });
  if (!got.ok) return { ok: false, reason: got.reason };
  if (contentFilter?.isPathIgnored(got.path) === true) {
    await cancelQuietly(got.stream, log);
    return { ok: false, reason: 'not-found' };
  }
  return { ok: true, asset: got };
}

function headersAlreadyOnResponse(res: ServerResponse): Record<string, string> {
  const present: Record<string, string> = {};
  for (const [name, value] of Object.entries(res.getHeaders())) {
    if (typeof value === 'string' || typeof value === 'number') present[name] = String(value);
  }
  return present;
}

function writePlannedHeaders(res: ServerResponse, headers: AssetServeHeaders): void {
  for (const [name, value] of Object.entries(headers)) {
    if (res.getHeader(name) !== value) res.setHeader(name, value);
  }
}

export async function serveAssetBytes(request: AssetServeRequest): Promise<AssetServeOutcome> {
  const { req, res, source, path, contentFilter } = request;
  const log = request.log ?? getLogger('asset-serve');

  const rangeInput = rawRangeHeaders(req);
  const headMeta = rangeInput === null ? null : await source.head(path);
  let requested: RangeDecision =
    rangeInput === null || headMeta === null
      ? { kind: 'ignore' }
      : decideRangeRequest({ ...rangeInput, byteLength: headMeta.byteLength });
  let openedRange = requested.kind === 'satisfiable' ? requested.range : undefined;

  const first = await getAdmittedAsset(source, path, openedRange, contentFilter, log);
  if (!first.ok) return first;
  let got = first.asset;

  if (rangeInput !== null && got.byteLength !== headMeta?.byteLength) {
    requested = decideRangeRequest({ ...rangeInput, byteLength: got.byteLength });
    if (openedRange !== undefined && !rangedStreamAnswers(req.method, openedRange, requested)) {
      await cancelQuietly(got.stream, log);
      const whole = await getAdmittedAsset(source, path, undefined, contentFilter, log);
      if (!whole.ok) return whole;
      got = whole.asset;
      openedRange = undefined;
      requested = decideRangeRequest({ ...rangeInput, byteLength: got.byteLength });
    }
  }

  const plan = planAssetServe({
    method: req.method,
    requested,
    byteLength: got.byteLength,
    mtimeMs: got.mtimeMs,
    path,
    callerHeaders: { ...headersAlreadyOnResponse(res), ...request.headers },
  });
  const answer = (status: number) => {
    writePlannedHeaders(res, plan.headers);
    res.writeHead(status);
  };

  if (plan.kind === 'unsatisfiable') {
    await cancelQuietly(got.stream, log);
    answer(416);
    res.end();
    return { ok: true, status: 416 };
  }

  const status = plan.status;

  if (!plan.sendBody) {
    await cancelQuietly(got.stream, log);
    answer(status);
    res.end();
    return { ok: true, status };
  }

  const body = fromWebReadable(
    plan.kind === 'partial' && openedRange === undefined
      ? sliceStream(got.stream, plan.range)
      : got.stream,
  );
  try {
    await Promise.race([once(body, 'readable'), finished(res)]);
    answer(status);
    await pipeline(body, res);
  } catch (transferError) {
    const responseOver = res.headersSent || res.destroyed;
    const failure = describeTransferFailure(responseOver);
    const active = trace.getActiveSpan();
    const useActive = active?.isRecording() === true;
    const span = useActive
      ? active
      : getTracer().startSpan('asset.transfer', undefined, ROOT_CONTEXT);
    try {
      context.with(trace.setSpan(context.active(), span), () => {
        span.setAttribute(ATTR_ERROR_TYPE, classifyTransferFailure(transferError));
        span.recordException(
          transferError instanceof Error ? transferError : String(transferError),
        );
        span.setStatus({ code: SpanStatusCode.ERROR, message: failure.status });
        log.error(
          {
            event: failure.event,
            handler: request.handler ?? 'asset',
            assetPath: normalizeFsPath(path),
            err: transferError,
          },
          failure.message,
        );
      });
    } finally {
      if (!useActive) span.end();
    }
    body.destroy();
    if (!responseOver) return { ok: false, reason: 'storage-error' };
    if (!res.destroyed) {
      res.destroy(transferError instanceof Error ? transferError : undefined);
    }
  }
  return { ok: true, status };
}

export interface StoreServeMiddlewareOptions {
  readonly contentFilter: AssetServeFilter;
  readonly handler?: string;
  readonly log?: PinoLogger;
}

function requestedRelativePath(req: IncomingMessage): string | null {
  const raw = req.url?.split('?')[0] ?? '';
  try {
    return decodeURIComponent(raw.replace(/^\/+/, ''));
  } catch {
    return null;
  }
}

export function createStoreServeMiddleware(
  source: AssetByteSource,
  options: StoreServeMiddlewareOptions,
): SirvLikeMiddleware & Required<Pick<SirvLikeMiddleware, 'lookupPath'>> {
  const log = options.log ?? getLogger('asset-serve');
  const handler = options.handler ?? 'asset-serve';
  const answerStorageFailure = (res: ServerResponse) => {
    for (const name of ASSET_PRESENTATION_HEADERS) res.removeHeader(name);
    errorResponse(res, 500, 'urn:openknowledge:error:internal', 'Internal server error.', {
      handler,
    });
  };
  const serve: SirvLikeMiddleware = (req, res, fallback) => {
    const path = requestedRelativePath(req);
    if (path === null || path === '') {
      fallback();
      return;
    }
    serveAssetBytes({ req, res, source, path, contentFilter: options.contentFilter, handler, log })
      .then((outcome) => {
        if (outcome.ok) return;
        if (outcome.reason === 'storage-error') answerStorageFailure(res);
        else fallback();
      })
      .catch((err: unknown) => {
        log.error(
          { event: 'asset.serve.unexpected-failure', handler, err },
          '[asset-serve] store serve threw',
        );
        if (res.headersSent) {
          if (!res.destroyed) res.destroy();
          return;
        }
        answerStorageFailure(res);
      });
  };
  return Object.assign(serve, { lookupPath: requestedRelativePath });
}
