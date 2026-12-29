import {
  agentConnectionType,
  CONNECTION_TYPE_HEADER,
} from '@inkeep/openknowledge-core/client-version';
import {
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
} from '@inkeep/openknowledge-core/cloud-constants';
import { folderHeaderValue } from '@inkeep/openknowledge-core/public-api';

export const gatewayHeaderNames = {
  clientCwdHeader: GATEWAY_CLIENT_CWD_HEADER,
  brainHeader: GATEWAY_BRAIN_HEADER,
  brainIdHeader: GATEWAY_BRAIN_ID_HEADER,
};

export interface GatewayScope {
  readonly startupCwd: string;
  readonly clientCwdHeader: string;
  readonly brainHeader: string;
  readonly brainIdHeader?: string;
  readonly callerHeaders: Readonly<Record<string, string>>;
}

export function gatewayScopeHeaders(options: GatewayScope, brain?: string, brainId?: string) {
  return {
    [options.clientCwdHeader]: folderHeaderValue(options.startupCwd),
    ...options.callerHeaders,
    ...(brain ? { [options.brainHeader]: encodeURIComponent(brain) } : {}),
    ...(brainId && options.brainIdHeader
      ? { [options.brainIdHeader]: encodeURIComponent(brainId) }
      : {}),
  };
}

export function gatewayCallerHeaders(
  env: Readonly<Record<string, string | undefined>>,
  door: 'cli' | 'mcp',
): Record<string, string> {
  return { [CONNECTION_TYPE_HEADER]: agentConnectionType(env, door) };
}

export function cliScope(startupCwd: string, env: NodeJS.ProcessEnv) {
  return { startupCwd, ...gatewayHeaderNames, callerHeaders: gatewayCallerHeaders(env, 'cli') };
}
