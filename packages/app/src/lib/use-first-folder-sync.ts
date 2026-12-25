import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { getCloudBrain } from '@/lib/brain-capabilities';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import { cloudFolderBridgeAvailable, useCloudFolderState } from '@/lib/cloud-folder-state';
import {
  type FolderArrival,
  firstFolderSyncSettlesAt,
  firstFolderSyncShown,
  firstSyncOver,
  folderArrival,
  nextFirstFolderSync,
  parseFirstFolderSyncRecord,
} from '@/lib/first-folder-sync';
import { type FirstFolderSync, type FolderLinkStatus, folderStatusLabel } from '@/lib/folder-link';
import { pageBrain, shownBrainStorageScope, subscribePageBrain } from '@/lib/storage-scope';

export const FIRST_SYNC_BASE = 'cloud-folder-first-sync-v1';

const listeners = new Set<() => void>();

function shownCloudBrainItem(): StoredItem | undefined {
  const shown = pageBrain();
  if (shown?.kind !== 'cloud') return undefined;
  return localItem(FIRST_SYNC_BASE, shownBrainStorageScope(shown));
}

function storedRecord(): string | null {
  return shownCloudBrainItem()?.read() ?? null;
}

function store(serialized: string): void {
  if (!shownCloudBrainItem()?.write(serialized)) return;
  for (const listener of listeners) listener();
}

function watchShownItem(listener: () => void): () => void {
  return shownCloudBrainItem()?.watch(listener) ?? (() => {});
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  let stopWatching = watchShownItem(listener);
  const unsubscribeBrain = subscribePageBrain(() => {
    stopWatching();
    stopWatching = watchShownItem(listener);
    listener();
  });
  return () => {
    listeners.delete(listener);
    unsubscribeBrain();
    stopWatching();
  };
}

export function useFirstFolderSyncRecorder(
  state: CloudFolderState | null | undefined,
  status: FolderLinkStatus | null,
): void {
  const raw = useSyncExternalStore(subscribe, storedRecord, () => null);
  const [wokeAt, setWokeAt] = useState(0);
  useEffect(() => {
    if (state == null || status === null) return;
    const now = Math.max(Date.now(), wokeAt);
    const next = nextFirstFolderSync(parseFirstFolderSyncRecord(raw), state, status, now);
    const serialized = JSON.stringify(next);
    if (serialized !== raw) store(serialized);
    const settlesAt = firstFolderSyncSettlesAt(next);
    if (settlesAt === null) return;
    const timer = setTimeout(() => setWokeAt(settlesAt), Math.max(0, settlesAt - now));
    return () => clearTimeout(timer);
  }, [raw, state, status, wokeAt]);
}

export function useFirstFolderSync(
  state: CloudFolderState | null | undefined,
  status: FolderLinkStatus | null,
): FirstFolderSync | null {
  const raw = useSyncExternalStore(subscribe, storedRecord, () => null);
  if (state == null || status === null) return null;
  return firstFolderSyncShown(parseFirstFolderSyncRecord(raw), state, status);
}

export function useFirstFolderSyncNews(
  state: CloudFolderState | null | undefined,
  status: FolderLinkStatus | null,
): string | null {
  const raw = useSyncExternalStore(subscribe, storedRecord, () => null);
  const [stage, setStage] = useState<'none' | 'running' | 'finished'>('none');
  const linked = state == null || status === null ? null : { state, status };
  const record = parseFirstFolderSyncRecord(raw);
  const sync = linked && firstFolderSyncShown(record, linked.state, linked.status);
  let next = stage;
  if (linked === null) next = 'none';
  else if (sync !== null) next = 'running';
  else if (stage === 'running' && firstSyncOver(record, linked.state)) next = 'finished';
  else if (stage === 'finished' && linked.status.kind !== 'in-sync') next = 'none';
  if (next !== stage) setStage(next);
  if (sync?.kind === 'checking') return sync.label;
  return next === 'finished' && linked !== null ? folderStatusLabel(linked.status) : null;
}

export function useFolderArrival(): FolderArrival {
  const brainUrl = cloudFolderBridgeAvailable() ? (getCloudBrain()?.projectUrl ?? null) : null;
  const state = useCloudFolderState(brainUrl);
  const raw = useSyncExternalStore(subscribe, storedRecord, () => null);
  return folderArrival(parseFirstFolderSyncRecord(raw), state);
}
