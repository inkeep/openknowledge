import { useSyncExternalStore } from 'react';
import { localItem, type WebStorageItem } from '@/lib/browser-storage/web-storage';

export const CHAT_SCOPES = ['brain', 'workspace', 'all'] as const;
export type ChatScope = (typeof CHAT_SCOPES)[number];

export const CHAT_ACTIVITIES = ['active', 'all'] as const;
export type ChatActivity = (typeof CHAT_ACTIVITIES)[number];

export const DEFAULT_CHAT_SCOPE: ChatScope = 'workspace';
export const DEFAULT_CHAT_ACTIVITY: ChatActivity = 'all';

interface SavedChoice<Value extends string> {
  readonly choose: (value: Value) => void;
  readonly current: () => Value;
  readonly subscribe: (listener: () => void) => () => void;
}

function savedChoice<Value extends string>(
  item: WebStorageItem,
  values: readonly Value[],
  fallback: Value,
): SavedChoice<Value> {
  const listeners = new Set<() => void>();
  const parse = (saved: string | null): Value =>
    values.find((value) => value === saved) ?? fallback;
  let chosen: Value | null = null;
  const take = (value: Value): void => {
    chosen = value;
    for (const listener of listeners) listener();
  };
  if (typeof globalThis.addEventListener === 'function') item.watch((saved) => take(parse(saved)));
  return {
    choose: (value) => {
      item.write(value);
      take(value);
    },
    current: () => {
      chosen ??= parse(item.read());
      return chosen;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// precedent #project-scope-as-one-unit app-wide: mirrors the one Chat history filter this computer keeps in local storage.
const scopeChoice = savedChoice(
  localItem('ok-chat-history-scope-v1', {
    per: 'app',
    because:
      'how far Chat history looks is a personal preference for this computer, like chat width',
  }),
  CHAT_SCOPES,
  DEFAULT_CHAT_SCOPE,
);

// precedent #project-scope-as-one-unit app-wide: mirrors the one Chat history filter this computer keeps in local storage.
const activityChoice = savedChoice(
  localItem('ok-chat-history-activity-v1', {
    per: 'app',
    because:
      'which chats Chat history shows is a personal preference for this computer, like chat width',
  }),
  CHAT_ACTIVITIES,
  DEFAULT_CHAT_ACTIVITY,
);

export const chooseChatScope = scopeChoice.choose;
export const chooseChatActivity = activityChoice.choose;

export function useChosenChatScope(): ChatScope {
  return useSyncExternalStore(scopeChoice.subscribe, scopeChoice.current, scopeChoice.current);
}

export function useChatActivity(): ChatActivity {
  return useSyncExternalStore(
    activityChoice.subscribe,
    activityChoice.current,
    activityChoice.current,
  );
}
