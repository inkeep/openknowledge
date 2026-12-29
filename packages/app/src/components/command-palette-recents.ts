import {
  assetTabId,
  docTabId,
  folderTabId,
  parseEditorTabId,
  type TabItems,
} from '@/editor/editor-tabs';
import { localItem } from '@/lib/browser-storage/web-storage';
import { brainStorageScope } from '@/lib/storage-scope';

export interface OmnibarRecentEntry {
  kind: 'file' | 'folder';
  path: string;
  lastOpenedAt: string;
}

export const OMNIBAR_RECENTS_BASE = 'omnibar-recents-v1';
const OMNIBAR_RECENTS_LIMIT = 10;

function isRecentEntry(value: unknown): value is OmnibarRecentEntry {
  return (
    typeof value === 'object' &&
    value !== null &&
    ((value as { kind?: unknown }).kind === 'file' ||
      (value as { kind?: unknown }).kind === 'folder') &&
    typeof (value as { path?: unknown }).path === 'string' &&
    typeof (value as { lastOpenedAt?: unknown }).lastOpenedAt === 'string'
  );
}

function shownRecents() {
  const scope = brainStorageScope();
  return scope === undefined ? undefined : localItem(OMNIBAR_RECENTS_BASE, scope);
}

export function makeOmnibarRecentKey(kind: 'file' | 'folder', path: string): string {
  return `${kind}:${path}`;
}

export function loadOmnibarRecents(): OmnibarRecentEntry[] {
  return readRecents() ?? [];
}

function readRecents(): OmnibarRecentEntry[] | undefined {
  try {
    const raw = shownRecents()?.readOrThrow();
    if (raw == null) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    return parsed.filter(isRecentEntry).slice(0, OMNIBAR_RECENTS_LIMIT);
  } catch {
    return undefined;
  }
}

type RecentListener = (entries: OmnibarRecentEntry[]) => void;
const listingListeners = new Set<RecentListener>();

export function subscribeListedRecents(listener: RecentListener): () => void {
  listingListeners.add(listener);
  return () => {
    listingListeners.delete(listener);
  };
}

export function followRecentMoves(previous: TabItems, current: TabItems): void {
  const entries = readRecents();
  if (!entries) return;
  const updated = entries.map((entry) => {
    const key =
      entry.kind === 'folder'
        ? previous.byAddress.get(folderTabId(entry.path))
        : (previous.byAddress.get(docTabId(entry.path)) ??
          previous.byAddress.get(assetTabId(entry.path)));
    const address = key && current.byKey.get(key);
    if (!address) return entry;
    const tab = parseEditorTabId(address);
    const path =
      tab.kind === 'folder'
        ? tab.folderPath
        : tab.kind === 'asset'
          ? tab.assetPath
          : tab.kind === 'doc'
            ? tab.documentPath
            : entry.path;
    return path === entry.path ? entry : { ...entry, path };
  });
  const recents = updated.filter(
    ({ kind, path }, index) =>
      updated.findIndex((entry) => entry.kind === kind && entry.path === path) === index,
  );
  if (updated.some((entry, index) => entry !== entries[index])) saveOmnibarRecents(recents);
  for (const listener of listingListeners) listener(recents);
}

export function rememberNavigation(entry: Pick<OmnibarRecentEntry, 'kind' | 'path'>): void {
  const { kind, path } = entry;
  const entries = readRecents();
  if (!entries || (entries[0]?.path === path && entries[0].kind === kind)) return;
  saveOmnibarRecents(
    rememberOmnibarRecent(entries, { kind, path, lastOpenedAt: new Date().toISOString() }),
  );
}

export function saveOmnibarRecents(entries: readonly OmnibarRecentEntry[]): void {
  const recents = shownRecents();
  if (recents === undefined) return;
  if (!recents.write(JSON.stringify(entries.slice(0, OMNIBAR_RECENTS_LIMIT)))) {
    console.warn('[omnibar] Failed to save recent entries');
  }
}

export function rememberOmnibarRecent(
  entries: readonly OmnibarRecentEntry[],
  next: OmnibarRecentEntry,
): OmnibarRecentEntry[] {
  const deduped = entries.filter((entry) => entry.kind !== next.kind || entry.path !== next.path);
  return [next, ...deduped].slice(0, OMNIBAR_RECENTS_LIMIT);
}

export function filterOmnibarRecents(
  entries: readonly OmnibarRecentEntry[],
  validKeys: ReadonlySet<string>,
): OmnibarRecentEntry[] {
  return entries.filter((entry) => validKeys.has(makeOmnibarRecentKey(entry.kind, entry.path)));
}
