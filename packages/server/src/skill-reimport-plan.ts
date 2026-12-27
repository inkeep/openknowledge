import type { SkillLockEntry } from '@inkeep/openknowledge-core/skills-catalog';

export type RecordedFolderUpdate =
  | { readonly kind: 'set'; readonly subpath: string }
  | { readonly kind: 'clear' };

export function withRecordedFolder(
  entry: SkillLockEntry,
  folder: RecordedFolderUpdate | undefined,
): SkillLockEntry {
  if (folder === undefined) return entry;
  const { subpath: _replaced, ...rest } = entry;
  return folder.kind === 'set' ? { ...rest, subpath: folder.subpath } : rest;
}

export type SkillContentRead =
  | { readonly kind: 'read'; readonly contentHash: string }
  | { readonly kind: 'oversized' }
  | { readonly kind: 'unreadable' };

export function contentHashOf(stored: SkillContentRead): string | undefined {
  return stored.kind === 'read' ? stored.contentHash : undefined;
}

export function withStoredHash(entry: SkillLockEntry, stored: SkillContentRead): SkillLockEntry {
  if (stored.kind === 'oversized') return entry;
  const { localHash: _replaced, ...rest } = entry;
  return stored.kind === 'read' ? { ...rest, localHash: stored.contentHash } : rest;
}

export interface SkillRenameHashes {
  readonly before: string;
  readonly after: string;
  readonly files: readonly string[];
}

const UNKNOWN_INSTALLED_HASH = 'unknown';

export function renamedSkillEntry(
  entry: SkillLockEntry,
  hashes: SkillRenameHashes | undefined,
): SkillLockEntry {
  if (hashes && entry.localHash === hashes.before)
    return { ...entry, localHash: hashes.after, files: entry.files ?? [...hashes.files] };
  return {
    ...entry,
    localHash: entry.localHash ?? UNKNOWN_INSTALLED_HASH,
    files: entry.files ?? [],
  };
}

export function differsFromImport(
  entry: Pick<SkillLockEntry, 'localHash'>,
  stored: SkillContentRead,
): boolean {
  if (entry.localHash === undefined || stored.kind === 'unreadable') return false;
  return stored.kind === 'oversized' || stored.contentHash !== entry.localHash;
}

export function priorUpstreamFiles(
  entry: Pick<SkillLockEntry, 'files' | 'localHash'>,
  local: { contentHash?: string; files: readonly string[] },
): readonly string[] | undefined {
  if (entry.files !== undefined) return entry.files;
  return entry.localHash !== undefined && local.contentHash === entry.localHash
    ? [...new Set(local.files)]
    : undefined;
}

export function planReimportDiff(input: {
  upstreamHash: string;
  upstreamFiles: readonly string[];
  entry: Pick<SkillLockEntry, 'contentHash' | 'files' | 'localHash'>;
  local: { contentHash?: string; files: readonly string[] };
}): { upToDate: boolean; removedUpstream: string[] } {
  const upstreamPaths = new Set(input.upstreamFiles);
  const localPaths = new Set(input.local.files);
  const priorUpstreamPaths = priorUpstreamFiles(input.entry, input.local) ?? [];
  const removedUpstream = priorUpstreamPaths
    .filter((path) => !upstreamPaths.has(path))
    .filter((path) => localPaths.has(path));
  return {
    upToDate: input.upstreamHash === input.entry.contentHash && removedUpstream.length === 0,
    removedUpstream,
  };
}

export function groupReimportNamesBySource(
  names: readonly string[],
  entryFor: (name: string) => SkillLockEntry | null,
): { bySource: { source: string; names: string[] }[]; unrecorded: string[] } {
  const bySource = new Map<string, string[]>();
  const unrecorded: string[] = [];
  for (const name of new Set(names)) {
    const entry = entryFor(name);
    if (!entry) {
      unrecorded.push(name);
      continue;
    }
    const bucket = bySource.get(entry.source);
    if (bucket) bucket.push(name);
    else bySource.set(entry.source, [name]);
  }
  return {
    bySource: [...bySource].map(([source, sourceNames]) => ({ source, names: sourceNames })),
    unrecorded,
  };
}
