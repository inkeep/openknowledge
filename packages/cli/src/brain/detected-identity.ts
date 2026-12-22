import type { ForwardedAgentIdentity } from '@inkeep/openknowledge-server/brain-forwarding';

export type AgentEnvironment = Readonly<Record<string, string | undefined>>;

export function detectedIdentity(env: AgentEnvironment): ForwardedAgentIdentity {
  const sessionMarkers = [
    ['CODEX_THREAD_ID', 'codex'],
    ['CURSOR_CONVERSATION_ID', 'cursor'],
  ] as const;
  for (const [key, agentName] of sessionMarkers) {
    if (env[key] !== undefined) return { agentName, connectionId: env[key] };
  }
  if (env.CLAUDECODE) return { agentName: 'claude-code', connectionId: env.CLAUDE_CODE_SESSION_ID };
  for (const [key, agentName] of [
    ['COPILOT_AGENT_SESSION_ID', 'copilot'],
    ['PI_SESSION_ID', 'pi'],
    ['OPENCODE_SESSION_ID', 'opencode'],
  ] as const) {
    if (env[key] !== undefined) return { agentName, connectionId: env[key] };
  }
  if (env.GEMINI_CLI) return { agentName: 'gemini' };
  if (env.CURSOR_AGENT) return { agentName: 'cursor' };
  if (env.ANTIGRAVITY_AGENT) return { agentName: 'antigravity' };
  if (env.OPENCODE === '1') return { agentName: 'opencode' };
  if (env.OPENCLAW_SHELL === 'exec') return { agentName: 'openclaw' };
  return {
    agentName: env.AI_AGENT?.trim()
      .toLowerCase()
      .replace(/_[0-9][a-z0-9.-]*_agent$/, ''),
  };
}
