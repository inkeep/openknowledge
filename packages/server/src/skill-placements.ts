import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  isReservedConfigSegment,
  LEGACY_SKILL_STORE_ROOT,
  RESERVED_CONFIG_SEGMENTS,
} from '@inkeep/openknowledge-core';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { renameSyncWithRetries } from '@inkeep/openknowledge-core/util/atomic-yaml-write';
import { canonicalContentPathIsRefused } from './fs-safety.ts';
import {
  tracedChmodSync,
  tracedCpSync,
  tracedMkdirSync,
  tracedMkdtemp,
  tracedRenameSync,
  tracedSymlinkSync,
} from './fs-traced.ts';
import {
  type InPlaceSkill,
  leavesFolder,
  manifestLinksOut,
  scanInPlaceSkills,
} from './in-place-skills.ts';
import { getLogger } from './logger.ts';
import {
  contentHashOnceMoved,
  isSymlinkNotPermitted,
  makeManagedSkillCopyWritable,
  manifestOnceMoved,
  removeManagedSkillCopy,
} from './managed-skill-copy.ts';
import { escapesRoot } from './path-utils.ts';
import {
  canSurrenderSkillCopy,
  holdsNothingNew,
  inspectSkillFolder,
  isToolStateEntry,
  leadsIntoToolState,
  type SkillFolderOwnership,
} from './skill-folder-ownership.ts';
import type { SkillScope } from './skill-locations.ts';
import {
  mutateSkillPlacementsStore,
  readSkillPlacementsStore,
  resolveSkillPlacementPath,
  type SkillPlacement,
} from './skill-placements-store.ts';

export type { SkillPlacement } from './skill-placements-store.ts';

const log = getLogger('skill-placements');

const RESERVED_SHORT_NAME_PREFIXES = RESERVED_CONFIG_SEGMENTS.map((name) =>
  name.slice(1, 7).toLowerCase(),
);

function withoutTrailingDotsAndSpaces(segment: string): string {
  let end = segment.length;
  while (end > 0 && (segment[end - 1] === '.' || segment[end - 1] === ' ')) end--;
  return segment.slice(0, end);
}

function isReservedShortName(segment: string): boolean {
  const lower = segment.toLowerCase();
  return RESERVED_SHORT_NAME_PREFIXES.some((prefix) =>
    ['1', '2', '3', '4'].some((n) => lower === `${prefix}~${n}`),
  );
}

export function isRefusedOpenKnowledgePlacementRoot(rootRel: string): boolean {
  const slashed = rootRel.replace(/\\/g, '/');
  if (/^([A-Za-z]:|[/~])/.test(slashed)) return true;
  const normalized = posix.normalize(slashed);
  if (normalized === '..' || normalized.startsWith('../')) return true;
  const firstSegment = withoutTrailingDotsAndSpaces(
    (normalized.split('/')[0] ?? '').split(':')[0] ?? '',
  );
  const underConfigDir = isReservedConfigSegment(firstSegment) || isReservedShortName(firstSegment);
  return underConfigDir && normalized !== LEGACY_SKILL_STORE_ROOT;
}

export function readSkillPlacements(brainDir: string): Record<string, SkillPlacement[]> {
  const out: Record<string, SkillPlacement[]> = {};
  const stored = Object.entries(readSkillPlacementsStore(brainDir).skills);
  if (stored.length === 0) return out;
  const realBase = realpathSync(brainDir);
  for (const [name, list] of stored) {
    const live = list.filter((placement) => {
      const abs = resolveSkillPlacementPath(brainDir, placement.path);
      return (
        abs !== null &&
        existsSync(join(abs, 'SKILL.md')) &&
        realpathSync(abs) === join(realBase, placement.path)
      );
    });
    if (live.length > 0) out[name] = live;
  }
  return out;
}

export async function removeSkillPlacement(
  brainDir: string,
  name: string,
  path: string,
): Promise<void> {
  await mutateSkillPlacementsStore(brainDir, (file) => {
    const kept = (file.skills[name] ?? []).filter((p) => p.path !== path);
    file.skills = { ...file.skills };
    if (kept.length > 0) file.skills[name] = kept;
    else delete file.skills[name];
  });
}

export async function forgetSkillCopyPlacements(
  brainDir: string,
  name: string,
  paths?: readonly string[],
): Promise<void> {
  const forgotten = paths === undefined ? undefined : new Set(paths);
  await mutateSkillPlacementsStore(brainDir, (file) => {
    const list = file.skills[name] ?? [];
    const kept = list.filter(
      (placement) =>
        placement.mode !== 'copy' || (forgotten !== undefined && !forgotten.has(placement.path)),
    );
    if (kept.length === list.length) return;
    file.skills = { ...file.skills };
    if (kept.length > 0) file.skills[name] = kept;
    else delete file.skills[name];
  });
}

export function recordedSkillCopies(
  brainDir: string,
  contentDir: string,
): { readonly skillName: string; readonly copyPath: string }[] {
  return Object.entries(readSkillPlacementsStore(brainDir).skills).flatMap(([skillName, list]) =>
    list.flatMap((placement) => {
      if (placement.mode !== 'copy') return [];
      const copyPath = relative(contentDir, resolve(brainDir, placement.path)).split(sep).join('/');
      return copyPath === '' ||
        copyPath === '..' ||
        copyPath.startsWith('../') ||
        isAbsolute(copyPath)
        ? []
        : [{ skillName, copyPath }];
    }),
  );
}

export async function forgetAllSkillCopyPlacements(brainDir: string): Promise<void> {
  await mutateSkillPlacementsStore(brainDir, (file) => {
    if (!Object.values(file.skills).some((list) => list.some((p) => p.mode === 'copy'))) return;
    file.skills = Object.fromEntries(
      Object.entries(file.skills).flatMap(([name, list]) => {
        const kept = list.filter((placement) => placement.mode !== 'copy');
        return kept.length > 0 ? [[name, kept] as const] : [];
      }),
    );
  });
}

export async function clearSkillPlacements(brainDir: string, name: string): Promise<void> {
  await mutateSkillPlacementsStore(brainDir, (file) => {
    if (file.skills[name] === undefined) return;
    file.skills = { ...file.skills };
    delete file.skills[name];
  });
}

export async function recordSkillPlacement(
  brainDir: string,
  name: string,
  placement: SkillPlacement,
): Promise<void> {
  await mutateSkillPlacementsStore(brainDir, (file) => {
    file.skills = { ...file.skills };
    const list = (file.skills[name] ?? []).filter((p) => p.path !== placement.path);
    list.push(placement);
    file.skills[name] = list;
  });
}

export function skillPlacementPath(brainDir: string, contentDir: string, dir: string): string {
  return relative(brainDir, resolve(contentDir, dir)).split(sep).join('/');
}

function linksIn(dir: string, seen: Set<string>): string[] {
  const real = realpathSync(dir);
  if (seen.has(real)) return [];
  seen.add(real);
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const entry = lstatSync(path);
    const link = entry.isSymbolicLink() ? [path] : [];
    return !isToolStateEntry(name, entry) && existsSync(path) && statSync(path).isDirectory()
      ? [...link, ...linksIn(path, seen)]
      : link;
  });
}

export function linkInto(folder: string, skillDir: string): string | undefined {
  return linksIn(skillDir, new Set([realpathSync(folder)])).find(
    (link) => existsSync(link) && !leavesFolder(folder, link),
  );
}

function brokenLinkTheCopyFills(
  skillDir: string,
  copyDir: string,
  seen: Set<string> = new Set(),
): string | undefined {
  const pair = JSON.stringify([realpathSync(skillDir), realpathSync(copyDir)]);
  if (seen.has(pair)) return undefined;
  seen.add(pair);
  for (const name of readdirSync(copyDir)) {
    const inSkill = join(skillDir, name);
    const inCopy = join(copyDir, name);
    const held =
      lstatSync(inSkill, { throwIfNoEntry: false }) && statSync(inCopy, { throwIfNoEntry: false });
    if (held === undefined) continue;
    if (!existsSync(inSkill)) return inSkill;
    if (!statSync(inSkill).isDirectory() || !held.isDirectory()) continue;
    const nested = brokenLinkTheCopyFills(inSkill, inCopy, seen);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function linkOnlyTheCopyFills(skillDir: string, copyDir: string): string | null {
  return linkInto(copyDir, skillDir) ?? brokenLinkTheCopyFills(skillDir, copyDir) ?? null;
}

function fillSkillCopy(
  source: string,
  target: string,
  skillDir: string,
  copyDir: string,
  ancestors: ReadonlySet<string> = new Set([realpathSync(source)]),
): void {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (isToolStateEntry(entry.name, entry)) continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    const held = statSync(from, { throwIfNoEntry: false });
    if (held === undefined) continue;
    const real = realpathSync(from);
    if (entry.isSymbolicLink()) {
      const inSkill = relative(realpathSync(skillDir), real);
      const outside = escapesRoot(inSkill);
      if (!outside && leadsIntoToolState(inSkill)) continue;
      const at = join(copyDir, relative(skillDir, source));
      const link = relative(at, outside ? real : join(copyDir, inSkill)) || '.';
      try {
        tracedSymlinkSync(link, to, held.isDirectory() ? 'dir' : 'file');
        continue;
      } catch (err) {
        if (!isSymlinkNotPermitted(err)) throw err;
      }
      if (outside && leadsIntoToolState(real)) continue;
      const holds = (path: string) => !escapesRoot(relative(real, path));
      if (ancestors.has(real) || holds(realpathSync(source)) || holds(copyDir)) continue;
    }
    if (held.isDirectory()) {
      tracedMkdirSync(to);
      tracedChmodSync(to, (held.mode & 0o777) | 0o700);
      fillSkillCopy(from, to, skillDir, copyDir, new Set([...ancestors, real]));
    } else tracedCpSync(real, to);
  }
}

type SkillCopyRefresh =
  | { readonly kind: 'replaced'; readonly hash: string }
  | { readonly kind: 'kept' }
  | { readonly kind: 'refused' };

async function replaceSkillCopy(
  source: string,
  copy: string,
  expected: string,
  held: SkillFolderOwnership,
): Promise<SkillCopyRefresh> {
  const installed = join(realpathSync(dirname(copy)), basename(copy));
  const temp = await tracedMkdtemp(join(dirname(copy), '.ok-skill-refresh-'));
  const next = join(temp, 'new');
  const previous = join(temp, 'previous');
  let placed = false;
  try {
    tracedMkdirSync(next);
    fillSkillCopy(source, next, source, installed);
    const hash = parseSkillDir(next, manifestOnceMoved(source, next))?.contentHash;
    if (hash === undefined) throw new Error(`No readable SKILL.md to copy from ${source}`);
    if (hash === expected) return { kind: 'kept' };
    const { links } = inspectSkillFolder(next);
    if (![...held.links.keys()].every((link) => links.has(link))) return { kind: 'refused' };
    makeManagedSkillCopyWritable(copy);
    tracedChmodSync(next, statSync(copy).mode & 0o7777);
    const manifest = manifestOnceMoved(copy, previous);
    renameSyncWithRetries(copy, previous, tracedRenameSync);
    try {
      const untouched = holdsNothingNew(previous, held);
      if (!untouched || contentHashOnceMoved(previous, manifest) !== expected) {
        renameSyncWithRetries(previous, copy, tracedRenameSync);
        return { kind: untouched ? 'kept' : 'refused' };
      }
      renameSyncWithRetries(next, copy, tracedRenameSync);
      placed = true;
      return { kind: 'replaced', hash };
    } catch (err) {
      if (existsSync(previous) && !existsSync(copy))
        renameSyncWithRetries(previous, copy, tracedRenameSync);
      throw err;
    }
  } finally {
    if (placed || !existsSync(previous)) {
      try {
        removeManagedSkillCopy(temp);
      } catch (err) {
        log.warn({ err, temp }, 'Could not remove temporary directory after skill copy refresh');
      }
    }
  }
}

function firstEntryLeavingFolder(
  path: string,
  contentDir: string,
  seen: Set<string> = new Set(),
  linked = false,
): string | null {
  const real = realpathSync(path);
  if (canonicalContentPathIsRefused(path, real, contentDir)) return relative(contentDir, path);
  if (seen.has(real) || !statSync(path).isDirectory()) return null;
  seen.add(real);
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!linked && isToolStateEntry(entry.name, entry)) continue;
    const refused = firstEntryLeavingFolder(
      join(path, entry.name),
      contentDir,
      seen,
      linked || entry.isSymbolicLink(),
    );
    if (refused !== null) return refused;
  }
  return null;
}

// WARN: keep these names the same as DISPOSABLE_NAMES in packages/daemon/src/link-projection.ts.
const CLEARED_BEFORE_A_LINK = new Set(['.DS_Store', 'Icon\r', 'Thumbs.db', 'desktop.ini']);

export function canConvertRecordedSkillCopy(
  contentDir: string,
  copy: { readonly path: string; readonly files: Iterable<string> },
  sourcePath: string,
  isStoredLink: (path: string) => boolean,
): boolean {
  const held = inspectSkillFolder(resolve(contentDir, copy.path));
  const stored = new Set([...copy.files].map((file) => file.normalize('NFC')));
  const asStored = (path: string) => path.split(sep).join('/').normalize('NFC');
  return (
    canSurrenderSkillCopy(inspectSkillFolder(resolve(contentDir, sourcePath)), held) &&
    held.files.every(
      (file) => stored.has(asStored(file)) || CLEARED_BEFORE_A_LINK.has(basename(file)),
    ) &&
    [...held.links.keys()].every((link) => isStoredLink(`${copy.path}/${asStored(link)}`))
  );
}

export async function resyncRecordedSkillCopies(
  brainDir: string,
  contentDir: string,
  skillsOverride?: InPlaceSkill[],
  scope: SkillScope = 'project',
): Promise<{ refreshed: number; refused: number }> {
  const placements = readSkillPlacements(brainDir);
  const chosen = new Map<string, InPlaceSkill>();
  for (const skill of skillsOverride ?? scanInPlaceSkills(contentDir))
    if (!chosen.has(skill.name)) chosen.set(skill.name, skill);
  for (const skill of chosen.values()) {
    const recorded = new Set((placements[skill.name] ?? []).map((p) => p.path));
    for (const dir of skill.copyDirs) {
      const path = skillPlacementPath(brainDir, contentDir, dir);
      if (recorded.has(path)) continue;
      if (resolveSkillPlacementPath(brainDir, path) === null) continue;
      const placement: SkillPlacement = { path, mode: 'copy', hash: skill.contentHash };
      await recordSkillPlacement(brainDir, skill.name, placement);
      placements[skill.name] = [...(placements[skill.name] ?? []), placement];
    }
  }
  if (Object.keys(placements).length === 0) return { refreshed: 0, refused: 0 };
  let refreshed = 0;
  let refused = 0;
  for (const skill of chosen.values()) {
    const list = placements[skill.name];
    if (!list) continue;
    const canonicalAbs = resolveSkillPlacementPath(contentDir, skill.dir);
    if (canonicalAbs === null && scope === 'global') continue;
    for (const p of list) {
      if (p.mode !== 'copy' || p.hash === undefined) continue;
      const keepOwned = () =>
        log.warn(
          { skill: skill.name, path: p.path },
          'Recorded skill copy not refreshed: it holds a Git repository, installed packages or a link that the skill does not, or it could not be read in full',
        );
      let hash: string | null = null;
      let replaced = false;
      try {
        let copyAbs = resolveSkillPlacementPath(brainDir, p.path);
        if (copyAbs === null) continue;
        if (copyAbs === canonicalAbs) continue;
        if (scope === 'global' && manifestLinksOut(copyAbs)) continue;
        const current = parseSkillDir(copyAbs)?.contentHash;
        if (current === undefined) continue;
        if (current !== skill.contentHash && current !== p.hash) continue;
        const held = inspectSkillFolder(copyAbs);
        if (
          canonicalAbs !== null &&
          !canSurrenderSkillCopy(inspectSkillFolder(canonicalAbs), held)
        ) {
          keepOwned();
          if (current !== skill.contentHash) refused += 1;
          continue;
        }
        if (current === skill.contentHash) hash = current;
        else {
          copyAbs = resolveSkillPlacementPath(brainDir, p.path);
          if (copyAbs === null) continue;
          const refusedEntry =
            canonicalAbs === null
              ? skill.dir
              : (linkOnlyTheCopyFills(canonicalAbs, copyAbs) ??
                (scope === 'project' ? firstEntryLeavingFolder(canonicalAbs, contentDir) : null));
          if (canonicalAbs === null || refusedEntry !== null) {
            log.warn(
              { skill: skill.name, path: p.path, entry: refusedEntry },
              'Recorded skill copy not refreshed: an entry in the skill resolves outside the brain folder or into its private state, or is a link to a file that only the copy holds',
            );
            refused += 1;
            continue;
          }
          const refresh = await replaceSkillCopy(canonicalAbs, copyAbs, current, held);
          if (refresh.kind === 'refused') {
            keepOwned();
            refused += 1;
            continue;
          }
          replaced = refresh.kind === 'replaced';
          if (refresh.kind === 'replaced') hash = refresh.hash;
        }
      } catch (err) {
        log.warn({ err, skill: skill.name, path: p.path }, 'Recorded skill copy not refreshed');
        refused += 1;
        continue;
      }
      if (hash !== null && hash !== p.hash)
        await recordSkillPlacement(brainDir, skill.name, { ...p, hash });
      if (replaced) refreshed += 1;
    }
  }
  return { refreshed, refused };
}
