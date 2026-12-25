import { useSyncExternalStore } from 'react';
import { localItem } from '@/lib/browser-storage/web-storage';

const sidebarOpenItem = localItem('ok-shell-sidebar-open-v1', {
  per: 'app',
  because:
    "a personal layout preference, like the file sidebar's side, that follows the user into every workspace",
});

const listeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: a personal layout preference that follows the user into every project.
let savedOpen: boolean | null = null;

function snapshot(): boolean {
  savedOpen ??= sidebarOpenItem.read() !== 'false';
  return savedOpen;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setShellSidebarSavedOpen(open: boolean): void {
  savedOpen = open;
  sidebarOpenItem.write(open ? 'true' : 'false');
  for (const listener of listeners) listener();
}

export function useShellSidebarSavedOpen(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => true);
}
