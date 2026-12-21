import { storageName } from '@inkeep/openknowledge-core/names';
import { useSyncExternalStore } from 'react';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { pageBrain, shownBrainStorageScope, subscribePageBrain } from '@/lib/storage-scope';

export const DISMISSED_INCIDENTS_BASE = 'cloud-folder-dismissed-incidents-v1';

export const DISMISSED_INCIDENTS_KEPT = 200;

const NONE: ReadonlySet<string> = new Set();

interface CachedIncidents {
  readonly raw: string | null;
  readonly incidents: ReadonlySet<string>;
}

const cache = new Map<string, CachedIncidents>();
const listeners = new Set<() => void>();

function shownCloudBrainDismissals():
  | { readonly name: string; readonly item: StoredItem }
  | undefined {
  const shown = pageBrain();
  if (shown?.kind !== 'cloud') return undefined;
  const scope = shownBrainStorageScope(shown);
  const name = storageName(DISMISSED_INCIDENTS_BASE, scope);
  const item = localItem(DISMISSED_INCIDENTS_BASE, scope);
  return name === undefined || item === undefined ? undefined : { name, item };
}

function storedIncidents(raw: string | null): readonly string[] {
  if (raw === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return value.filter((incident): incident is string => typeof incident === 'string');
}

export function dismissedCloudFolderIncidents(brainUrl: string | null): ReadonlySet<string> {
  if (brainUrl === null) return NONE;
  const dismissals = shownCloudBrainDismissals();
  if (dismissals === undefined) return NONE;
  const raw = dismissals.item.read();
  const cached = cache.get(dismissals.name);
  if (cached !== undefined && cached.raw === raw) return cached.incidents;
  const incidents = new Set(storedIncidents(raw));
  cache.set(dismissals.name, { raw, incidents });
  return incidents;
}

function rewriteWithout(incidentId: string, added: readonly string[]): void {
  const dismissals = shownCloudBrainDismissals();
  if (dismissals === undefined) return;
  const kept = storedIncidents(dismissals.item.read())
    .filter((incident) => incident !== incidentId)
    .concat(added);
  if (!dismissals.item.write(JSON.stringify(kept.slice(-DISMISSED_INCIDENTS_KEPT)))) return;
  for (const listener of listeners) listener();
}

export function dismissCloudFolderIncident(_brainUrl: string, incidentId: string): void {
  rewriteWithout(incidentId, [incidentId]);
}

export function restoreCloudFolderIncident(_brainUrl: string, incidentId: string): void {
  rewriteWithout(incidentId, []);
}

function watchShownDismissals(listener: () => void): () => void {
  return shownCloudBrainDismissals()?.item.watch(listener) ?? (() => {});
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  let stopWatching = watchShownDismissals(listener);
  const unsubscribeBrain = subscribePageBrain(() => {
    stopWatching();
    stopWatching = watchShownDismissals(listener);
    listener();
  });
  return () => {
    listeners.delete(listener);
    unsubscribeBrain();
    stopWatching();
  };
}

export function useDismissedCloudFolderIncidents(brainUrl: string | null): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => dismissedCloudFolderIncidents(brainUrl),
    () => NONE,
  );
}
