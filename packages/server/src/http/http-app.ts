import type { IncomingMessage, ServerResponse } from 'node:http';
import { tripsForwardedHeaderTripwire, warnForwardedHeaderRefusalOnce } from '../ingress-policy.ts';
import type { PinoLogger } from '../logger.ts';
import { respondForbidden } from './api-boundary.ts';
import { errorResponse } from './error-response.ts';

export const HEALTH_PROBE_PATH = '/healthz';

export type SurfaceAdmissionCaller = 'mcp-mount' | 'native-api-surface' | 'native-mcp-surface';

export function admitRequestSurface(
  req: IncomingMessage,
  res: ServerResponse,
  handler: SurfaceAdmissionCaller,
  log?: PinoLogger,
): boolean {
  if (tripsForwardedHeaderTripwire(req)) {
    if (log !== undefined) {
      warnForwardedHeaderRefusalOnce(log, handler);
    }
    respondForbidden(
      req,
      res,
      'host-not-allowed',
      'Proxied request refused: a local server serves only this machine and refuses requests that carry a forwarding header such as X-Forwarded-For. To reach a brain from another machine, use OpenKnowledge Cloud.',
      { handler },
    );
    return false;
  }
  return true;
}

export function writeHealthResponse(req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    errorResponse(res, 405, 'urn:openknowledge:error:method-not-allowed', 'Method not allowed.', {
      handler: 'health',
      extraHeaders: { Allow: 'GET, HEAD' },
    });
    return;
  }
  res.writeHead(200, {
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': 'text/plain; charset=utf-8',
  });
  res.end('ok');
}
