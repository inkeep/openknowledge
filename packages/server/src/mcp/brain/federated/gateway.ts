import { timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import {
  asChat,
  type ChatGatewayClaim,
  readChatGatewayToken,
} from '@inkeep/openknowledge-core/chat-gateway-token';
import {
  AGENT_CONNECTION_TYPES,
  CONNECTION_TYPE_HEADER,
  isAgentConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import {
  GATEWAY_BRAIN_HEADER,
  GATEWAY_BRAIN_ID_HEADER,
  GATEWAY_CLIENT_CWD_HEADER,
} from '@inkeep/openknowledge-core/cloud-constants';
import { normalizeAgentDisplayName } from '@inkeep/openknowledge-core/public-api';
import { MCP_SESSION_ID_HEADER, MCP_SESSION_NAME_HEADER } from '../../agent-identity.ts';
import { sentBrainConnectionId } from '../shared/caller.ts';
import { cancelableCalls } from '../shared/cancelable-calls.ts';
import { isToolCall, parseMcpJson, readCappedMcpBody } from '../shared/request-body.ts';
import { jsonRpcIdOf, mcpRequestTooLarge, mcpTransportError } from '../shared/transport-error.ts';
import { HOST_ENDING_CODE } from './forward.ts';
import { createFederatedMcpFetch } from './http.ts';
import { RememberedVersions } from './remembered-versions.ts';
import type { FederatedBrains, FederatedServeOptions } from './types.ts';

const EARLIER_GATEWAY_SCOPE_HEADERS = [
  'x-ok-project-id',
  'x-ok-pinned-brain-id',
  'x-ok-brain',
  'x-ok-client-cwd',
];

export interface GatewayRequestScope {
  readonly cwd?: string;
  readonly pinned?: string;
  readonly pinnedId?: string;
  readonly connectionId?: string;
}

export interface GatewayFetchOptions {
  readonly version: string;
  readonly tokenPath: string;
  readonly tokenRecovery?: string;
  readonly token: () => string | null;
  readonly projectsFor: (scope: GatewayRequestScope) => FederatedBrains;
  readonly projectIndex?: FederatedServeOptions['projectIndex'];
  readonly instructions?: () => string | undefined;
  readonly heartbeat?: {
    readonly path: string;
    readonly record: (request: Request, body: unknown) => Response;
  };
  readonly openInApp?: {
    readonly path: string;
    readonly open: (
      body: unknown,
      signal: AbortSignal,
      scope: GatewayRequestScope,
      projects: () => FederatedBrains,
    ) => Promise<boolean | Response>;
  };
  readonly ownerProof?: {
    readonly path: string;
    readonly answer: (requestUrl: string) => string | null;
  };
  readonly deviceSettings?: FederatedServeOptions['deviceSettings'];
  readonly admitCall?: () => GatewayCallRefusal | undefined;
}

export interface GatewayCallRefusal {
  readonly ending: string;
}

export type GatewayFetch = (request: Request) => Promise<Response>;

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

function bearer(request: Request): string | null {
  const header = request.headers.get('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() ?? null;
}

function sameToken(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function loopbackHost(request: Request): boolean {
  const host = request.headers.get('host');
  if (!host) return false;
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

function percentDecoded(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function pinnedBrain(headers: Headers): string | undefined | null {
  const header = headers.get(GATEWAY_BRAIN_HEADER);
  if (header === null) return undefined;
  const selector = header.trim();
  return selector ? percentDecoded(selector) : null;
}

function clientFolder(headers: Headers): string | undefined {
  const sent = headers.get(GATEWAY_CLIENT_CWD_HEADER)?.trim();
  if (!sent) return undefined;
  const folder = isAbsolute(sent) ? sent : percentDecoded(sent);
  return folder !== null && isAbsolute(folder) ? folder : undefined;
}

const EARLIER_CLIENT_MESSAGE =
  'This agent connection comes from an earlier OpenKnowledge than the background process, so nothing ran. Update the OpenKnowledge command the agent runs, then restart the agent session.';

async function readBody(request: Request): Promise<unknown | Response> {
  const bytes = await readCappedMcpBody(request);
  if (bytes === null) return mcpRequestTooLarge();
  try {
    return parseMcpJson(bytes);
  } catch {
    return mcpTransportError(400, 'parse-error', 'Parse error.');
  }
}

export function createGatewayFetch(options: GatewayFetchOptions): GatewayFetch {
  const federated = createFederatedMcpFetch(options.version);
  const cancelable = cancelableCalls();
  const rememberedVersions = new RememberedVersions();
  return async (request) => {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/.well-known/'))
      return mcpTransportError(404, 'not-found', 'Not found.');
    if (request.headers.has('origin'))
      return mcpTransportError(
        403,
        'origin-refused',
        'The OpenKnowledge gateway does not accept requests from web pages.',
      );
    if (!loopbackHost(request))
      return mcpTransportError(403, 'host-refused', 'The gateway answers only on 127.0.0.1.');
    if (options.ownerProof && url.pathname === options.ownerProof.path) {
      if (request.method !== 'GET')
        return mcpTransportError(405, 'method-not-allowed', 'Method not allowed.', {
          headers: { Allow: 'GET' },
        });
      const answer = options.ownerProof.answer(request.url);
      if (answer === null)
        return mcpTransportError(400, 'invalid-nonce', 'Send a 64-character hex nonce.');
      return new Response(answer, { headers: { 'content-type': 'application/json' } });
    }
    const expected = options.token();
    const presented = bearer(request);
    const chat: ChatGatewayClaim | null =
      expected === null || presented === null || sameToken(presented, expected)
        ? null
        : readChatGatewayToken(presented, expected);
    if (
      expected === null ||
      presented === null ||
      (chat === null && !sameToken(presented, expected))
    )
      return mcpTransportError(
        401,
        'token-invalid',
        options.tokenRecovery ??
          `Send the token from ${options.tokenPath} as an Authorization: Bearer header.`,
      );
    if (options.heartbeat && url.pathname === options.heartbeat.path) {
      if (request.method !== 'POST')
        return mcpTransportError(405, 'method-not-allowed', 'Method not allowed.', {
          headers: { Allow: 'POST' },
        });
      const beat = await readBody(request);
      return beat instanceof Response ? beat : options.heartbeat.record(request, beat);
    }
    const pinned = pinnedBrain(request.headers);
    const cwd = clientFolder(request.headers);
    const connectionId = request.headers.get(MCP_SESSION_ID_HEADER)?.trim();
    const acceptedConnectionId =
      sentBrainConnectionId(connectionId) === undefined ? undefined : connectionId;
    const sessionName = normalizeAgentDisplayName(request.headers.get(MCP_SESSION_NAME_HEADER));
    const sentId = request.headers.get(GATEWAY_BRAIN_ID_HEADER) ?? '';
    const pinnedId = (percentDecoded(sentId) ?? sentId).trim();
    const scope: GatewayRequestScope = {
      ...(cwd === undefined ? {} : { cwd }),
      ...(pinned != null ? { pinned } : {}),
      ...(pinnedId ? { pinnedId } : {}),
      ...(acceptedConnectionId ? { connectionId: acceptedConnectionId } : {}),
    };
    const open = options.openInApp;
    if (open && url.pathname === open.path) {
      if (request.method !== 'POST')
        return new Response(null, { status: 405, headers: { Allow: 'POST' } });
      const body = await readBody(request);
      if (body instanceof Response) return body;
      if (options.admitCall?.()) return new Response(null, { status: 503 });
      if (pinned === null) return new Response(null, { status: 400 });
      const launch = () => open.open(body, request.signal, scope, () => options.projectsFor(scope));
      const opened = await (chat === null
        ? launch()
        : asChat(chat.accountId, launch, chat.accountEmail));
      if (opened instanceof Response) return opened;
      return new Response(null, { status: opened ? 204 : 403 });
    }
    if (url.pathname !== '/mcp')
      return /^\/[^/]+\/mcp$/.test(url.pathname)
        ? mcpTransportError(409, 'client-outdated', EARLIER_CLIENT_MESSAGE)
        : mcpTransportError(404, 'not-found', 'Not found.');
    if (pinned === null)
      return mcpTransportError(
        400,
        'invalid-brain',
        `Send ${GATEWAY_BRAIN_HEADER} as a percent-encoded brain name, or leave it out.`,
      );
    if (request.method !== 'POST')
      return mcpTransportError(405, 'method-not-allowed', 'Method not allowed.', {
        headers: { Allow: 'POST' },
      });
    if (
      EARLIER_GATEWAY_SCOPE_HEADERS.some((name) => request.headers.has(name)) &&
      !request.headers.has(GATEWAY_BRAIN_ID_HEADER) &&
      !request.headers.has(GATEWAY_BRAIN_HEADER) &&
      !request.headers.has(GATEWAY_CLIENT_CWD_HEADER)
    )
      return mcpTransportError(409, 'client-outdated', EARLIER_CLIENT_MESSAGE);
    const connectionType = request.headers.get(CONNECTION_TYPE_HEADER) ?? undefined;
    if (connectionType !== undefined && !isAgentConnectionType(connectionType))
      return mcpTransportError(
        400,
        'invalid-request',
        `${CONNECTION_TYPE_HEADER} has a value that is not allowed here. Send one of ${AGENT_CONNECTION_TYPES.join(', ')}.`,
      );
    const body = await readBody(request);
    if (body instanceof Response) return body;
    if (Array.isArray(body) ? body.some(isToolCall) : isToolCall(body)) {
      const refused = options.admitCall?.();
      if (refused !== undefined)
        return mcpTransportError(503, HOST_ENDING_CODE, refused.ending, {
          retryable: true,
          id: jsonRpcIdOf(body),
        });
    }
    const instructions = options.instructions?.();
    const answer = (served: Request) =>
      federated(served, body, options.projectsFor(scope), {
        listChanged: true,
        route: 'local-mcp',
        rememberedVersions,
        identity: {
          ...(acceptedConnectionId ? { connectionId: acceptedConnectionId } : {}),
          ...(sessionName === null ? {} : { agentName: sessionName }),
          ...(connectionType === undefined ? {} : { connectionType }),
        },
        ...(connectionType === 'desktop_acp_mcp' ? { skillsHints: false } : {}),
        ...(options.projectIndex ? { projectIndex: options.projectIndex } : {}),
        ...(instructions ? { instructions } : {}),
        ...(options.deviceSettings ? { deviceSettings: options.deviceSettings } : {}),
      });
    const serve = () => cancelable(request, body, answer);
    return chat === null ? serve() : asChat(chat.accountId, serve, chat.accountEmail);
  };
}
