import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync, type Stats, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { renameSyncWithRetries } from '@inkeep/openknowledge-core/util/atomic-yaml-write';
import { errnoCodeOf } from './fs-errno.ts';
import {
  tracedChmodSync,
  tracedCpSync,
  tracedMkdirSync,
  tracedRenameSync,
  tracedRmSync,
  tracedSymlinkSync,
} from './fs-traced.ts';
import { escapesRoot } from './path-utils.ts';
import {
  holdsNothingNew,
  inspectSkillFolder,
  isToolStateEntry,
  leadsIntoToolState,
  type SkillFolderOwnership,
} from './skill-folder-ownership.ts';

export function makeManagedSkillCopyWritable(path: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry === undefined || !entry.isDirectory()) return;
  const mode = entry.mode & 0o777;
  const writableMode = mode | 0o700;
  if (mode !== writableMode) tracedChmodSync(path, writableMode);
  for (const name of readdirSync(path)) makeManagedSkillCopyWritable(join(path, name));
}

function holds(folder: string, path: string): boolean {
  return !escapesRoot(relative(folder, path));
}

function statUnlessDangling(path: string): Stats | undefined {
  try {
    return statSync(path, { throwIfNoEntry: false });
  } catch (err) {
    if (errnoCodeOf(err) === 'ELOOP') return undefined;
    throw err;
  }
}

function fillSkillCopy(
  source: string,
  target: string,
  skillDir: string,
  copyDir: string,
  underway: readonly string[],
): void {
  tracedMkdirSync(target, { recursive: true });
  tracedChmodSync(target, (statSync(source).mode & 0o777) | 0o700);
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (isToolStateEntry(entry.name, entry)) continue;
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    const held = statUnlessDangling(from);
    if (held === undefined) continue;
    const real = realpathSync.native(from);
    if (entry.isSymbolicLink()) {
      const inSkill = holds(skillDir, real);
      if (inSkill && leadsIntoToolState(relative(skillDir, real))) continue;
      const linked = inSkill ? join(copyDir, relative(skillDir, real)) : real;
      try {
        tracedSymlinkSync(relative(target, linked) || '.', to, held.isDirectory() ? 'dir' : 'file');
        continue;
      } catch (err) {
        if (!isSymlinkNotPermitted(err)) throw err;
      }
      if (!inSkill && leadsIntoToolState(real)) continue;
      if (underway.some((folder) => holds(real, folder))) continue;
    }
    if (held.isDirectory()) fillSkillCopy(real, to, skillDir, copyDir, [...underway, real]);
    else if (held.isFile()) tracedCpSync(real, to);
  }
}

export function copyManagedSkillDir(opts: { source: string; destination: string }): void {
  const skillDir = realpathSync.native(opts.source);
  const copyDir = join(realpathSync.native(dirname(opts.destination)), basename(opts.destination));
  if (holds(skillDir, copyDir))
    throw new Error(`Cannot copy ${skillDir} into itself at ${copyDir}`);
  fillSkillCopy(skillDir, copyDir, skillDir, copyDir, [skillDir, copyDir]);
}

export function manifestOnceMoved(from: string, to: string): string {
  const manifest = realpathSync(join(from, 'SKILL.md'));
  const inside = relative(realpathSync(from), manifest);
  return escapesRoot(inside) ? manifest : join(to, inside);
}

export function contentHashOnceMoved(dir: string, manifest?: string): string | undefined {
  const entry = lstatSync(join(dir, 'SKILL.md'), { throwIfNoEntry: false });
  return parseSkillDir(dir, entry?.isSymbolicLink() ? manifest : undefined)?.contentHash;
}

export function setAsideSkillCopy(
  copy: string,
  mayGo: (held: SkillFolderOwnership) => boolean,
  contentHash?: string,
): string | undefined {
  const held = inspectSkillFolder(copy);
  if (!mayGo(held)) return undefined;
  const aside = join(dirname(copy), `.ok-skill-delete-${randomUUID()}`);
  const manifest = contentHash === undefined ? undefined : manifestOnceMoved(copy, aside);
  renameSyncWithRetries(copy, aside, tracedRenameSync);
  let unchanged = false;
  try {
    unchanged =
      holdsNothingNew(aside, held) &&
      (contentHash === undefined || contentHashOnceMoved(aside, manifest) === contentHash);
  } finally {
    if (!unchanged) renameSyncWithRetries(aside, copy, tracedRenameSync);
  }
  return unchanged ? aside : undefined;
}

export function removeManagedSkillCopy(path: string): void {
  makeManagedSkillCopyWritable(path);
  tracedRmSync(path, { recursive: true, force: true });
}

export function isSymlinkNotPermitted(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP';
}
