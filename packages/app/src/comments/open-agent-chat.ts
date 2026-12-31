import type { BrainKey, HomeKey } from '@inkeep/openknowledge-core/names';
import { askForChat } from '@/editor/page-taking-typing';
import { pageEvent } from '@/lib/page-event';

export type AgentChatHost = BrainKey | HomeKey;

interface OpenAgentChatRequest {
  readonly host: AgentChatHost;
  readonly chatId: string;
}

const openAgentChat = pageEvent<OpenAgentChatRequest>('openknowledge:open-agent-chat');

const subscribers = new Map<AgentChatHost, number>();
let pending: OpenAgentChatRequest | null = null;

export function requestOpenAgentChat(chatId: string, host: AgentChatHost): void {
  askForChat();
  if (!subscribers.has(host)) {
    pending = { host, chatId };
    return;
  }
  openAgentChat.emit({ host, chatId });
}

export function subscribeToOpenAgentChatRequests(
  onRequest: (chatId: string) => void,
  host: AgentChatHost,
): () => void {
  const stop = openAgentChat.subscribe((request) => {
    if (request.host === host) onRequest(request.chatId);
  });
  subscribers.set(host, (subscribers.get(host) ?? 0) + 1);
  if (pending?.host === host) {
    const { chatId } = pending;
    pending = null;
    onRequest(chatId);
  }
  return () => {
    const remaining = (subscribers.get(host) ?? 1) - 1;
    if (remaining === 0) subscribers.delete(host);
    else subscribers.set(host, remaining);
    stop();
  };
}
