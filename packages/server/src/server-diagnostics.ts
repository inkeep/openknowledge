import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  INSTANCE_SECRET_HEADER,
  localServerContract,
  SERVER_DIAGNOSTICS_PATH,
} from '@inkeep/openknowledge-core/local-api';
import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import { implement } from '@orpc/server';
import { Hono } from 'hono';
import { respondInstanceSecretRefused } from './http/api-boundary.ts';
import { createPublicApiNodeHandler } from './http/public-api-node.ts';
import { admitLocalRetireRequest, retireSecretMatches } from './local-retire.ts';
import { getLogger } from './logger.ts';
import { createPublicApiPolicyHandler, publicApiRouteNotFound } from './public-api/handler.ts';

export function createInstanceEndpoint(
  secret: string,
  path: string,
  handler: ReturnType<typeof createPublicApiPolicyHandler>,
  { name, refusal }: { readonly name: string; readonly refusal: string },
) {
  const app = new Hono();
  app.put(
    path,
    async (context) => (await handler.handle(context.req.raw, {})) ?? publicApiRouteNotFound(),
  );
  const serve = createPublicApiNodeHandler(
    { app, routeLabel: handler.routeLabel },
    { log: getLogger(name) },
  );
  return async (request: IncomingMessage, response: ServerResponse) => {
    if (!admitLocalRetireRequest(request, response)) return;
    if (!retireSecretMatches(secret, request.headers[INSTANCE_SECRET_HEADER])) {
      respondInstanceSecretRefused(request, response, refusal, { handler: name });
      return;
    }
    await serve(request, response);
  };
}

export function createServerDiagnosticsEndpoint(
  secret: string,
  apply: (value: DeviceSettingValue<'diagnostics.record'>) => void,
) {
  const update = implement(localServerContract.server.diagnostics.replace).handler(({ input }) => {
    apply(input.record);
    return input;
  });
  const handler = createPublicApiPolicyHandler({ update });
  return createInstanceEndpoint(secret, SERVER_DIAGNOSTICS_PATH, handler, {
    name: 'server-diagnostics',
    refusal: 'Recording request refused.',
  });
}
