import { useSyncExternalStore } from 'react';

// precedent #project-scope-as-one-unit app-wide: which brain headings this window has collapsed in Chat history, whatever brain it shows.
let collapsed: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

export function setChatBrainCollapsed(brainKey: string, next: boolean): void {
  const changed = new Set(collapsed);
  if (next) changed.add(brainKey);
  else changed.delete(brainKey);
  collapsed = changed;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function currentCollapsed(): ReadonlySet<string> {
  return collapsed;
}

export function useCollapsedChatBrains(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, currentCollapsed, currentCollapsed);
}
