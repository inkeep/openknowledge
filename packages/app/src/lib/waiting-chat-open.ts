import type { OkUpdateWaitingChat } from '@inkeep/openknowledge-core/desktop-bridge';
import { homeKey, parseBrainKey } from '@inkeep/openknowledge-core/names';
import type { AgentChatHost } from '@/comments/open-agent-chat';

export function waitingChatHost(
  brain: OkUpdateWaitingChat['brain'],
  shown: AgentChatHost | null,
): AgentChatHost | null {
  if (shown === null) return null;
  if (brain.kind === 'home') return homeKey(brain.place) === shown ? shown : null;
  const identity = parseBrainKey(shown);
  if (brain.kind === 'folder')
    return identity?.host === 'device' && identity.brainId === brain.projectId ? shown : null;
  return identity?.host === 'cloud' && identity.brainId === brain.brainId ? shown : null;
}
