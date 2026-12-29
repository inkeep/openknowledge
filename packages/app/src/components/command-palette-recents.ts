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
