import type { Dispatcher } from 'undici';
import { recordOf } from '../cloud-token-protocol.ts';

export { agentConnectionType, CONNECTION_TYPE_HEADER } from '../client-version.ts';
export { chatGatewayBearer } from '../cloud-token-client.ts';
export { compareAppVersions } from '../constants/cloud.ts';
export { OK_AGENT_NAME_ENV, OK_CONNECTION_ID_ENV } from '../constants/mcp.ts';
export { DESKTOP_PRODUCTS, resolveDesktopProductName } from '../constants/product.ts';
export { readMachineId } from '../machine-id-file.ts';
export {
  assessProcessIdentity,
  readSystemProcessStart,
  verdictHoldsLock,
} from '../process-identity.ts';
export {
  firstPartyHeaders,
  folderHeaderValue,
  isHeaderRepresentable,
  normalizeAgentDisplayName,
  validateAgentConnectionId,
} from '../public-api/agent-headers.ts';
export { inspectLiveGateway } from './control/control.ts';
export {
  type BackgroundHostPaths,
  backgroundHostPaths,
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
} from './paths.ts';

export function gatewayToolFetch(tool: unknown, args: unknown): typeof fetch {
  if (tool !== 'brains' || !recordOf(args) || !recordOf(args.op)) return fetch;
  const { kind } = args.op;
  if (kind !== 'create_from_folder' && kind !== 'bind_folder' && kind !== 'sync_folder')
    return fetch;
  return async (input, init) => {
    const request = new Request(input, init);
    const upstream: Dispatcher = Reflect.get(globalThis, Symbol.for('undici.globalDispatcher.1'));
    const options: RequestInit & { dispatcher: Dispatcher } = {
      signal: init?.signal ?? (input instanceof Request ? input.signal : null),
      dispatcher: upstream.compose(
        (dispatch) => (options, handler) => dispatch({ ...options, headersTimeout: 0 }, handler),
      ),
    };
    return fetch(request, options);
  };
}
