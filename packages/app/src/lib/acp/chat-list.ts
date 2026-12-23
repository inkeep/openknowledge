import type { OkAgentChat } from '@inkeep/openknowledge-core/desktop-bridge';
import { useSyncExternalStore } from 'react';

type ChatList = readonly OkAgentChat[] | null;

// precedent #project-scope-as-one-unit app-wide: the chats of every brain on this computer, which a brain switch leaves as they are.
let chats: ChatList = null;
// precedent #project-scope-as-one-unit app-wide: this window follows that one list from its first reader on, whatever brain it shows.
let following = false;
const listeners = new Set<() => void>();

function take(next: ChatList): void {
  chats = next;
  for (const listener of listeners) listener();
}

function follow(): void {
  const source = globalThis.window?.okDesktop?.agents?.chatList;
  if (following || source === undefined) return;
  following = true;
  let changed = false;
  source.onChange((next) => {
    changed = true;
    take(next);
  });
  source.read().then(
    (read) => {
      if (!changed) take(read);
    },
    (error: unknown) => console.warn('[agent-host] chat list read failed', error),
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  follow();
  return () => {
    listeners.delete(listener);
  };
}

function currentChats(): ChatList {
  return chats;
}

export function useChatList(): ChatList {
  return useSyncExternalStore(subscribe, currentChats, currentChats);
}
