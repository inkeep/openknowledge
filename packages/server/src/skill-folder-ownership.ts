import { readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { BUNDLE_WALK_IGNORE } from '@inkeep/openknowledge-core/skills-catalog';
import { escapesRoot } from './path-utils.ts';

const GIT_ENTRY = '.git';

interface SkillLink {
  readonly raw: string;
  readonly real?: string;
  readonly inside?: string;
}

export interface SkillFolderOwnership {
  readonly unreadable: boolean;
  readonly hasToolState: boolean;
  readonly files: readonly string[];
  readonly gitFiles: readonly string[];
  readonly links: ReadonlyMap<string, SkillLink>;
}

export function isToolStateEntry(name: string, entry: { isFile(): boolean }): boolean {
  return BUNDLE_WALK_IGNORE.has(name) && (name === GIT_ENTRY || !entry.isFile());
}

export function leadsIntoToolState(path: string): boolean {
  return path.split(sep).some((segment) => BUNDLE_WALK_IGNORE.has(segment));
}

function readLink(path: string, skillDir: string): SkillLink {
  const raw = readlinkSync(path);
  try {
    const real = realpathSync.native(path);
    const inside = relative(skillDir, real);
    return escapesRoot(inside) ? { raw, real } : { raw, real, inside };
  } catch {
    return { raw };
  }
}

export function inspectSkillFolder(dir: string): SkillFolderOwnership {
  const files: string[] = [];
  const gitFiles: string[] = [];
  const links = new Map<string, SkillLink>();
  let hasToolState = false;
  try {
    const skillDir = realpathSync.native(dir);
    const walk = (folder: string): void => {
      for (const entry of readdirSync(join(skillDir, folder), { withFileTypes: true })) {
        const rel = folder === '' ? entry.name : `${folder}${sep}${entry.name}`;
        if (isToolStateEntry(entry.name, entry)) {
          hasToolState = true;
          if (entry.isFile()) gitFiles.push(rel);
        } else if (entry.isSymbolicLink()) links.set(rel, readLink(join(skillDir, rel), skillDir));
        else if (entry.isDirectory()) walk(rel);
        else files.push(rel);
      }
    };
    walk('');
    return { unreadable: false, hasToolState, files, gitFiles, links };
  } catch {
    return { unreadable: true, hasToolState, files, gitFiles, links };
  }
}

function leadsToTheSame(link: SkillLink, other: SkillLink | undefined): boolean {
  if (other === undefined || link.real === undefined) return false;
  return link.real === other.real || (link.inside !== undefined && link.inside === other.inside);
}

export function canSurrenderSkillCopy(
  source: SkillFolderOwnership,
  copy: SkillFolderOwnership,
): boolean {
  return (
    !source.unreadable &&
    !copy.unreadable &&
    !copy.hasToolState &&
    [...copy.links].every(([rel, link]) => leadsToTheSame(link, source.links.get(rel)))
  );
}

export function canSurrenderSkillCopyAt(source: string, copy: string): boolean {
  return canSurrenderSkillCopy(inspectSkillFolder(source), inspectSkillFolder(copy));
}

export function surrenderedTo(source: string): (held: SkillFolderOwnership) => boolean {
  return (held) => canSurrenderSkillCopy(inspectSkillFolder(source), held);
}

export function ownsNothing(held: SkillFolderOwnership): boolean {
  return !held.unreadable && !held.hasToolState && held.links.size === 0;
}

export function isCheckoutOfRepositoryElsewhere(dir: string): boolean {
  const skillDir = realpathSync.native(dir);
  return inspectSkillFolder(skillDir).gitFiles.some((file) => {
    const path = join(skillDir, file);
    const repository = /^gitdir: (.+)$/m.exec(readFileSync(path, 'utf8'))?.[1];
    return (
      repository !== undefined &&
      (isAbsolute(repository) ||
        escapesRoot(relative(skillDir, resolve(dirname(path), repository))))
    );
  });
}

export function holdsNothingNew(dir: string, before: SkillFolderOwnership): boolean {
  const now = inspectSkillFolder(dir);
  return (
    !now.unreadable &&
    !now.hasToolState &&
    [...now.links].every(([rel, { raw }]) => before.links.get(rel)?.raw === raw)
  );
}
