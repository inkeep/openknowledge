import { basename, dirname, resolve } from 'node:path';
import { gatewayToolFetch } from '@inkeep/openknowledge-core/background-host/relay-client';
import {
  agentConnectionType,
  CONNECTION_TYPE_HEADER,
} from '@inkeep/openknowledge-core/client-version';
import { chatGatewayBearer } from '@inkeep/openknowledge-core/cloud-token-client';
import { folderHeaderValue } from '@inkeep/openknowledge-core/public-api';
import {
  brainFailure,
  type CallToolResult,
  type ForwardedToolCall,
  forwardToolCall,
  toolError,
  wasNotSent,
} from '@inkeep/openknowledge-server/brain-forwarding';
import type { FederatedDeviceSettings } from '@inkeep/openknowledge-server/brain-mcp';
import type {
  GatewayClient,
  GatewayStart,
  LiveGateway,
} from '../background-host/host/gateway-client.ts';
import {
  envForGatewayExpectation,
  hostKindFor,
  ossBuildFor,
  ossHostOrigin,
} from './cli-install-kind.ts';
import { blockedConnection, blockedConnectionError } from './connection-errors.ts';
import { deviceRequestInterrupted } from './device-settings-route.ts';
import { brainCliProductName } from './running-product.ts';

export type GatewaySent =
  | { readonly kind: 'answered'; readonly result: CallToolResult }
  | { readonly kind: 'not-sent' };

export interface BrainGatewayRoute {
  live(signal?: AbortSignal): Promise<LiveGateway | null>;
  start(signal?: AbortSignal): Promise<GatewayStart>;
  send(
    gateway: LiveGateway,
    call: ForwardedToolCall,
    brain: string | undefined,
    brainId?: string,
  ): Promise<GatewaySent>;
}

function mainCliEntry(brainEntry: string): string {
  return basename(brainEntry) === 'cli.mjs' && basename(dirname(brainEntry)) === 'dist'
    ? brainEntry
    : resolve(dirname(brainEntry), '..', 'dist', 'cli.mjs');
}

export function createGatewayRoute(options: {
  readonly client: Pick<BrainGatewayRoute, 'live' | 'start'>;
  readonly startupCwd: string;
  readonly clientCwdHeader: string;
  readonly brainHeader: string;
  readonly brainIdHeader?: string;
  readonly callerHeaders: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly deviceSettings?: FederatedDeviceSettings;
  readonly env?: NodeJS.ProcessEnv;
}): BrainGatewayRoute {
  const interrupted = (call: ForwardedToolCall) =>
    call.tool === 'settings' && options.deviceSettings?.handles(call.arguments)
      ? deviceRequestInterrupted(call.readOnly)
      : brainFailure(
          { tool: call.tool, readOnly: call.readOnly === true },
          'local-request-interrupted',
          'The connection to the background process was interrupted.',
          false,
          true,
        );
  const forwardTo = (
    gateway: LiveGateway,
    call: ForwardedToolCall,
    brain: string | undefined,
    brainId: string | undefined,
  ) =>
    forwardToolCall(
      options.fetch ?? gatewayToolFetch(call.tool, call.arguments),
      new URL('/mcp', gateway.url).toString(),
      {
        authorization: `Bearer ${chatGatewayBearer(gateway.token, options.env)}`,
        [options.clientCwdHeader]: folderHeaderValue(options.startupCwd),
        ...options.callerHeaders,
        ...(brain ? { [options.brainHeader]: encodeURIComponent(brain) } : {}),
        ...(brainId && options.brainIdHeader
          ? { [options.brainIdHeader]: encodeURIComponent(brainId) }
          : {}),
      },
      call,
      () =>
        toolError('gateway-unavailable', 'The background process did not find that route.', true),
      () =>
        toolError(
          'gateway-unavailable',
          'The background process refused the access token, so nothing ran. Try again.',
          true,
        ),
      { boundedErrors: true },
    );
  return {
    live: (signal) => options.client.live(signal),
    start: (signal) => options.client.start(signal),
    async send(gateway, call, brain, brainId) {
      try {
        return { kind: 'answered', result: await forwardTo(gateway, call, brain, brainId) };
      } catch (error) {
        if (call.signal.aborted) throw error;
        if (blockedConnection(error)) return { kind: 'answered', result: blockedConnectionError() };
        if (wasNotSent(error)) return { kind: 'not-sent' };
        return { kind: 'answered', result: interrupted(call) };
      }
    },
  };
}

export async function cliInstallKind(brainEntry: string): Promise<'app' | 'cli'> {
  return hostKindFor(mainCliEntry(brainEntry));
}

export async function loadGatewayClient(options: {
  readonly home: string;
  readonly version: string;
  readonly brainEntry: string;
  readonly cliEntry?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly onStillStarting?: () => void;
}): Promise<{
  readonly client: GatewayClient;
  readonly clientCwdHeader: string;
  readonly brainHeader: string;
  readonly brainIdHeader: string;
}> {
  const [products, { createGatewayClient }, { launchBackgroundHost }, server] = await Promise.all([
    import('@inkeep/openknowledge-core/constants/product'),
    import('../background-host/host/gateway-client.ts'),
    import('../background-host/host/launch.ts'),
    import('@inkeep/openknowledge-core/server'),
  ]);
  const env = options.env ?? process.env;
  const productName = brainCliProductName(process.execPath, env);
  const product = products.DESKTOP_PRODUCTS[productName];
  const paths = server.backgroundHostPaths(product, options.home);
  const cliEntry = mainCliEntry(options.cliEntry ?? options.brainEntry);
  const expectation =
    productName === 'oss'
      ? server.desktopGatewayExpectation(ossBuildFor(cliEntry), ossHostOrigin(env))
      : undefined;
  const client = createGatewayClient({
    paths,
    productName: product.productName,
    version: options.version,
    client: 'cli',
    expectation,
    onStillStarting: options.onStillStarting,
    launch: (pinned) =>
      launchBackgroundHost({
        cliEntry,
        trigger: 'cli',
        env: envForGatewayExpectation(
          { ...env, [products.OK_CHANNEL_ENV]: productName },
          pinned ?? expectation,
        ),
      }),
  });
  return {
    client,
    clientCwdHeader: server.GATEWAY_CLIENT_CWD_HEADER,
    brainHeader: server.GATEWAY_BRAIN_HEADER,
    brainIdHeader: server.GATEWAY_BRAIN_ID_HEADER,
  };
}

export function gatewayCallerHeaders(
  env: Readonly<Record<string, string | undefined>>,
  door: 'cli' | 'mcp',
): Record<string, string> {
  return { [CONNECTION_TYPE_HEADER]: agentConnectionType(env, door) };
}

export async function loadGatewayRoute(options: {
  readonly startupCwd: string;
  readonly home: string;
  readonly version: string;
  readonly brainEntry: string;
  readonly cliEntry?: string;
  readonly deviceSettings?: FederatedDeviceSettings;
  readonly env?: NodeJS.ProcessEnv;
  readonly onStillStarting?: () => void;
}): Promise<BrainGatewayRoute> {
  const { client, clientCwdHeader, brainHeader, brainIdHeader } = await loadGatewayClient(options);
  return createGatewayRoute({
    client,
    startupCwd: options.startupCwd,
    clientCwdHeader,
    brainHeader,
    brainIdHeader,
    callerHeaders: gatewayCallerHeaders(options.env ?? process.env, 'cli'),
    ...(options.env ? { env: options.env } : {}),
    ...(options.deviceSettings ? { deviceSettings: options.deviceSettings } : {}),
  });
}
