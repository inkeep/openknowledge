import { followedAgentId, threadAgentSessionId } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { describe, expect, test } from 'vitest';
import { resolveActor } from '../identity/resolve-actor.ts';
import { MCP_SESSION_ID_HEADER } from '../mcp/agent-identity.ts';
import { brainCaller } from '../mcp/brain/shared/caller.ts';
import { callerWriteFlash } from '../mcp/brain/shared/presence.ts';

const THREAD = '5f0c9a8e-3b1d-4c55-9a6e-2d7b8c1f4e01';
const OTHER_THREAD = 'b2e4d6f8-1a3c-4e5f-8a9b-0c1d2e3f4a5b';
const CHAT_RUNNER = 'principal-local';
const OTHER_MEMBER = 'principal-member';

function brainMcpWrite(principalId: string, connection: string, type = 'desktop_acp_mcp') {
  const headers = { [MCP_SESSION_ID_HEADER]: connection, [CONNECTION_TYPE_HEADER]: type };
  const resolved = resolveActor({ principalId, client: undefined, headers });
  if (resolved.kind !== 'actor') throw new Error(resolved.detail);
  return callerWriteFlash({ ...brainCaller(principalId, headers), writer: resolved.actor });
}

describe('writes through the brain MCP door name the chat only for the person who runs it', () => {
  test('the connection header identifies the thread for its owner', () => {
    expect(followedAgentId(brainMcpWrite(CHAT_RUNNER, THREAD), CHAT_RUNNER)).toBe(
      threadAgentSessionId(THREAD),
    );
    expect(followedAgentId(brainMcpWrite(CHAT_RUNNER, THREAD), CHAT_RUNNER)).not.toBe(
      threadAgentSessionId(OTHER_THREAD),
    );
    expect(followedAgentId(brainMcpWrite(OTHER_MEMBER, THREAD), CHAT_RUNNER)).not.toBe(
      threadAgentSessionId(THREAD),
    );
  });

  test('a write that is not a Desktop chat names no chat, even under its thread', () => {
    expect(followedAgentId(brainMcpWrite(CHAT_RUNNER, THREAD, 'local_mcp'), CHAT_RUNNER)).not.toBe(
      threadAgentSessionId(THREAD),
    );
  });
});
