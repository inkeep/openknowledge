import type { OkHeldChat } from '@inkeep/openknowledge-core/desktop-bridge';
import type { HeldChatHolder } from './agent-panel-held-places';
import type { AppLink } from './url-scheme.ts';

export interface HeldChatRouting {
  holdersOf(threadId: string): readonly HeldChatHolder[];
  holds(windowId: number, host: string): boolean;
  shownHost(windowId: number): string | null;
  bringToFront(windowId: number): void;
  openChat(windowId: number, chat: OkHeldChat): void;
}

export function openHeldChat(
  routing: HeldChatRouting,
  windowId: number,
  chat: OkHeldChat,
): boolean {
  if (routing.shownHost(windowId) === chat.host || !routing.holds(windowId, chat.host))
    return false;
  routing.bringToFront(windowId);
  routing.openChat(windowId, chat);
  return true;
}

export function openChatLinkWhereHeld(routing: HeldChatRouting, threadId: string): boolean {
  return routing
    .holdersOf(threadId)
    .some(({ windowId, host }) => openHeldChat(routing, windowId, { host, threadId }));
}

export function chatOfLink(link: AppLink): string | null {
  if (link.kind !== 'home' && link.kind !== 'cloud-brain' && link.kind !== 'folder') return null;
  return link.destination?.kind === 'agent-session' ? link.destination.agentSession : null;
}
