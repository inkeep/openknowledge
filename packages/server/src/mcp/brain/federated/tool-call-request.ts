import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { cloudCheckedReleaseVersion } from '@inkeep/openknowledge-core/constants/product';
import {
  BRAIN_NAMES_META_KEY,
  CLIENT_INFO_META_KEY,
  FORWARDED_CALL_META_KEY,
  MODERN_PROTOCOL_VERSION,
  SHOWN_VERSIONS_META_KEY,
  SKILLS_HINT_META_KEY,
} from '../shared/protocol.ts';
import { agentIdentityHeaders } from './identity-headers.ts';
import type { ForwardedToolCall } from './types.ts';

export function serializeToolCall(call: ForwardedToolCall): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: call.tool,
      arguments: call.arguments,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
        ...(call.client?.name === undefined
          ? {}
          : {
              [CLIENT_INFO_META_KEY]: {
                name: call.client.name,
                version: call.client.version ?? '0.0.0',
              },
            }),
        'io.modelcontextprotocol/clientCapabilities': {},
        ...(call.skillsHint && { [SKILLS_HINT_META_KEY]: call.skillsHint }),
        ...(call.shownVersions && { [SHOWN_VERSIONS_META_KEY]: call.shownVersions }),
        [BRAIN_NAMES_META_KEY]: true,
        [FORWARDED_CALL_META_KEY]: true,
      },
    },
  });
}

function releaseVersionHeader(): Record<string, string> {
  const version = cloudCheckedReleaseVersion();
  return version === undefined ? {} : { [CLOUD_REQUEST_HEADER.appVersion]: version };
}

export function toolCallRequest(
  url: string,
  headers: Record<string, string>,
  call: ForwardedToolCall,
  body: Pick<RequestInit, 'body' | 'credentials'> = { body: serializeToolCall(call) },
): Request {
  return new Request(url, {
    method: 'POST',
    signal: call.signal,
    headers: {
      ...agentIdentityHeaders(call.identity),
      ...headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
      'mcp-method': 'tools/call',
      'mcp-name': call.tool,
      ...releaseVersionHeader(),
    },
    ...body,
  });
}
