import { useSyncExternalStore } from 'react';
import { localItem } from '@/lib/browser-storage/web-storage';

const collapsedItem = localItem('ok-properties-collapsed-v1', {
  per: 'app',
  because: 'a personal layout preference that follows the user into every project',
});

const listeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: a personal layout preference that follows the user into every project.
let savedCollapsed: boolean | null = null;

export function arePropertiesCollapsed(): boolean {
  savedCollapsed ??= collapsedItem.read() === 'true';
  return savedCollapsed;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setPropertiesCollapsed(collapsed: boolean): void {
  if (arePropertiesCollapsed() === collapsed) return;
  savedCollapsed = collapsed;
  collapsedItem.write(collapsed ? 'true' : 'false');
  for (const listener of listeners) listener();
}

export function usePropertiesCollapsed(): readonly [boolean, (collapsed: boolean) => void] {
  return [
    useSyncExternalStore(subscribe, arePropertiesCollapsed, () => false),
    setPropertiesCollapsed,
  ] as const;
}

export function __resetPropertiesCollapsedForTests(): void {
  savedCollapsed = null;
}
