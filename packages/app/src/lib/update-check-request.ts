import { useSyncExternalStore } from 'react';

// precedent #project-scope-as-one-unit app-wide: an update check is asked of the app, not of the open project.
let requested = false;
const listeners = new Set<() => void>();

function setRequested(next: boolean): void {
  if (requested === next) return;
  requested = next;
  for (const listener of listeners) listener();
}

export function requestUpdateCheck(): void {
  setRequested(true);
}

export function takeUpdateCheckRequest(): boolean {
  const taken = requested;
  setRequested(false);
  return taken;
}

export function useUpdateCheckRequested(): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => requested,
    () => requested,
  );
}
