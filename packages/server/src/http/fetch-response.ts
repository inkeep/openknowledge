import { type ProblemDetails, ProblemDetailsSchema } from '@inkeep/openknowledge-core/config-api';
import { isValidRequestId, REQUEST_ID_HEADER } from './fetch-request-id.ts';

export interface ProblemResponseOptions extends Omit<ResponseInit, 'headers' | 'status'> {
  detail?: string;
  headers?: HeadersInit;
  requestId?: string;
  onProblem?: (problem: ProblemDetails, requestId: string) => void;
}

function responseHeaders(contentType: string, headers?: HeadersInit): Headers {
  const result = new Headers(headers);
  result.set('Content-Type', contentType);
  result.set('X-Content-Type-Options', 'nosniff');
  return result;
}

export function jsonResponseHeaders(headers?: HeadersInit): Headers {
  return responseHeaders('application/json', headers);
}

export function problemResponse(
  status: ProblemDetails['status'],
  type: ProblemDetails['type'],
  title: string,
  options: ProblemResponseOptions = {},
): Response {
  const { detail, headers, onProblem, requestId, ...init } = options;
  const answered = responseHeaders('application/problem+json', headers);
  const carried = answered.get(REQUEST_ID_HEADER);
  const id =
    carried !== null && isValidRequestId(carried) ? carried : (requestId ?? crypto.randomUUID());
  answered.set(REQUEST_ID_HEADER, id);
  const body = ProblemDetailsSchema.parse({ type, title, status, detail });
  onProblem?.(body, id);
  return new Response(JSON.stringify(body), { ...init, status, headers: answered });
}
