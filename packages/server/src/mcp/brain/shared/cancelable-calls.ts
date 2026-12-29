import { isJsonContentType } from '../../../http/json-media-type.ts';
import { handshakeClientOf, LEGACY_SESSION_HEADER } from './handshake-session.ts';
import { isToolCall } from './request-body.ts';
import { type JsonRpcId, jsonRpcIdOf } from './transport-error.ts';

type Serve = (request: Request) => Promise<Response>;

function canceledIdOf(body: unknown): JsonRpcId {
  if (typeof body !== 'object' || body === null) return null;
  const { method, params } = body as { method?: unknown; params?: unknown };
  if (method !== 'notifications/cancelled' || typeof params !== 'object' || params === null)
    return null;
  return jsonRpcIdOf({ id: (params as { requestId?: unknown }).requestId });
}

function untilAnswered(response: Response, ended: () => void): Response {
  if (
    response.body === null ||
    isJsonContentType(response.headers.get('content-type') ?? undefined)
  ) {
    ended();
    return response;
  }
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  void response.body.pipeTo(writable).then(ended, ended);
  return new Response(readable, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export function cancelableCalls(clear?: (request: Request) => void) {
  const running = new Map<string, AbortController>();

  function track(request: Request, body: unknown) {
    const session = request.headers.get(LEGACY_SESSION_HEADER);
    if (handshakeClientOf(session) === undefined) return;
    const canceledId = canceledIdOf(body);
    if (canceledId !== null) running.get(JSON.stringify([session, canceledId]))?.abort();
    const id = isToolCall(body) ? jsonRpcIdOf(body) : null;
    if (id === null) return;
    const key = JSON.stringify([session, id]);
    const call = new AbortController();
    running.set(key, call);
    return {
      request: new Request(request.url, {
        method: request.method,
        headers: request.headers,
        signal: AbortSignal.any([request.signal, call.signal]),
      }),
      end: () => {
        if (running.get(key) === call) running.delete(key);
      },
    };
  }

  return async (request: Request, body: unknown, serve: Serve): Promise<Response> => {
    const call = track(request, body);
    if (!call && !clear) return serve(request);
    const served = call?.request ?? request;
    const ended = () => {
      call?.end();
      clear?.(served);
    };
    try {
      return untilAnswered(await serve(served), ended);
    } catch (error) {
      ended();
      throw error;
    }
  };
}
