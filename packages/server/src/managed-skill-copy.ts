import { lstatSync, readdirSync, realpathSync, type Stats, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { errnoCodeOf } from './fs-errno.ts';
import {
  tracedChmodSync,
  tracedCpSync,
  tracedMkdirSync,
  tracedRmSync,
  tracedSymlinkSync,
} from './fs-traced.ts';
import { escapesRoot } from './path-utils.ts';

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
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    const held = statUnlessDangling(from);
    if (held === undefined) continue;
    const real = realpathSync.native(from);
    if (entry.isSymbolicLink()) {
      const linked = holds(skillDir, real) ? join(copyDir, relative(skillDir, real)) : real;
      try {
        tracedSymlinkSync(relative(target, linked) || '.', to, held.isDirectory() ? 'dir' : 'file');
        continue;
      } catch (err) {
        if (!isSymlinkNotPermitted(err)) throw err;
      }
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

export function removeManagedSkillCopy(path: string): void {
  makeManagedSkillCopyWritable(path);
  tracedRmSync(path, { recursive: true, force: true });
}

export function isSymlinkNotPermitted(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP';
}
