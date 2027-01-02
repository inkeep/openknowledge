import { lstatSync, realpathSync } from 'node:fs';
import { parseSkillDir } from '@inkeep/openknowledge-core/skills-catalog';
import { errnoCodeOf } from './fs-errno.ts';
import { canSurrenderSkillCopyAt } from './skill-folder-ownership.ts';

export type SkillPathEntry =
  | { kind: 'absent' }
  | {
      kind: 'symlink';
      resolution: 'target' | 'elsewhere' | 'dangling';
    }
  | {
      kind: 'dir';
      identity: 'is-target' | 'same-content' | 'different';
    }
  | { kind: 'other' };

function isAbsent(error: unknown): boolean {
  return ['ENOENT', 'ENOTDIR'].includes(errnoCodeOf(error) ?? '');
}

export function inspectSkillPathEntry(
  path: string,
  referenceDir: string,
  referenceHash: string,
  disposed: 'path' | 'reference' = 'path',
): SkillPathEntry {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(path);
  } catch (error) {
    return { kind: isAbsent(error) ? 'absent' : 'other' };
  }

  if (st.isSymbolicLink()) {
    try {
      return realpathSync(path) === realpathSync(referenceDir)
        ? { kind: 'symlink', resolution: 'target' }
        : { kind: 'symlink', resolution: 'elsewhere' };
    } catch (error) {
      return isAbsent(error) || errnoCodeOf(error) === 'ELOOP'
        ? { kind: 'symlink', resolution: 'dangling' }
        : { kind: 'other' };
    }
  }

  if (!st.isDirectory()) return { kind: 'other' };

  try {
    if (realpathSync(path) === realpathSync(referenceDir)) {
      return { kind: 'dir', identity: 'is-target' };
    }
  } catch {
    return { kind: 'dir', identity: 'different' };
  }
  const [kept, given] = disposed === 'path' ? [referenceDir, path] : [path, referenceDir];
  return parseSkillDir(path)?.contentHash === referenceHash && canSurrenderSkillCopyAt(kept, given)
    ? { kind: 'dir', identity: 'same-content' }
    : { kind: 'dir', identity: 'different' };
}
