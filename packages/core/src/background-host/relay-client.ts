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
