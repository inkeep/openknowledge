import { useSyncExternalStore } from 'react';
import { localItem } from '@/lib/browser-storage/web-storage';

const unreadOnlyItem = localItem('ok-inbox-unread-only-v1', {
  per: 'app',
  because:
    'a personal display preference that holds no notification data and follows the user into every workspace',
});

const listeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: a personal display preference that follows the user into every project.
let savedUnreadOnly: boolean | null = null;

function take(unreadOnly: boolean): void {
  savedUnreadOnly = unreadOnly;
  for (const listener of listeners) listener();
}

if (typeof globalThis.addEventListener === 'function')
  unreadOnlyItem.watch(() => take(unreadOnlyItem.read() === 'true'));

function snapshot(): boolean {
  savedUnreadOnly ??= unreadOnlyItem.read() === 'true';
  return savedUnreadOnly;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setInboxUnreadOnly(unreadOnly: boolean): void {
  unreadOnlyItem.write(unreadOnly ? 'true' : 'false');
  take(unreadOnly);
}

export function useInboxUnreadOnly(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
