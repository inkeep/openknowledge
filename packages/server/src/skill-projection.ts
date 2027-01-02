import { isUtf8 } from 'node:buffer';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  currentDesktopProduct,
  EDITOR_PROJECT_SKILL_ROOT,
  EDITOR_USER_SKILL_ROOT,
  type EditorId,
  editorProjectConfigPath,
  PROJECT_SKILL_EDITOR_IDS,
  USER_SKILL_EDITOR_IDS,
} from '@inkeep/openknowledge-core';
import type { SkillHostId } from '@inkeep/openknowledge-core/skills-catalog';
import {
  isAlwaysSkipFile,
  isSkillBundleFolderWithheld,
  isSkillBundlePathWithheld,
  isSystemSkipFile,
} from './content-filter.ts';
import { tracedMkdirSync, tracedRmSync, tracedSymlinkSync } from './fs-traced.ts';
import {
  copyManagedSkillDir,
  isSymlinkNotPermitted,
  removeManagedSkillCopy,
  setAsideSkillCopy,
} from './managed-skill-copy.ts';
import { isInternalBundleSkillName } from './skill-bundles.ts';
import { ownsNothing, type SkillFolderOwnership, surrenderedTo } from './skill-folder-ownership.ts';
import { inspectSkillPathEntry } from './skill-path-entry.ts';

function detectBrainConfiguredTargets(cwd: string): EditorId[] {
  const product = currentDesktopProduct();
  return PROJECT_SKILL_EDITOR_IDS.filter((id) => {
    const rel = editorProjectConfigPath(id, product);
    return rel !== null && existsSync(resolve(cwd, rel));
  });
}

export function resolveSkillTargets(cwd: string, explicit?: readonly string[]): EditorId[] {
  if (explicit && explicit.length > 0) {
    const valid = new Set<string>(PROJECT_SKILL_EDITOR_IDS);
    return explicit.filter((id): id is EditorId => valid.has(id));
  }
  return detectBrainConfiguredTargets(cwd);
}

export type SkillProjectionRoots = Record<EditorId, string | null>;
export function skillProjectionRoots(scope: 'project' | 'global'): SkillProjectionRoots {
  return scope === 'global' ? EDITOR_USER_SKILL_ROOT : EDITOR_PROJECT_SKILL_ROOT;
}

export function skillProjectionEditorIds(scope: 'project' | 'global'): readonly EditorId[] {
  return scope === 'global' ? USER_SKILL_EDITOR_IDS : PROJECT_SKILL_EDITOR_IDS;
}

export function skillHostDir(
  cwd: string,
  editor: EditorId,
  name: string,
  roots: SkillProjectionRoots = EDITOR_PROJECT_SKILL_ROOT,
): string | null {
  const root = roots[editor];
  return root === null ? null : resolve(cwd, root, name);
}

function skillTargetDir(
  cwd: string,
  target: SkillHostId,
  name: string,
  roots: SkillProjectionRoots = EDITOR_PROJECT_SKILL_ROOT,
): string | null {
  if (target === 'agents') return resolve(cwd, AGENTS_SKILLS_ROOT, name);
  return skillHostDir(cwd, target, name, roots);
}

function deepestPresentPath(path: string): string {
  let current = path;
  for (;;) {
    try {
      lstatSync(current);
      return current;
    } catch {
      const parent = dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

export function hostSkillsRootEscapes(cwd: string, hostRoot: string): boolean {
  try {
    const rel = relative(realpathSync(cwd), realpathSync(deepestPresentPath(hostRoot)));
    return rel.startsWith('..') || isAbsolute(rel);
  } catch {
    return true;
  }
}

function copySkillDirCleanly(source: string, dest: string): void {
  try {
    copyManagedSkillDir({ source, destination: dest });
  } catch (err) {
    removeManagedSkillCopy(dest);
    throw err;
  }
}

function linkOrCopySkillDir(linkTarget: string, dest: string, source: string): 'link' | 'copy' {
  try {
    tracedSymlinkSync(linkTarget, dest, 'dir');
    return 'link';
  } catch (err) {
    if (!isSymlinkNotPermitted(err)) throw err;
    tracedRmSync(dest, { recursive: true, force: true });
    copySkillDirCleanly(source, dest);
    return 'copy';
  }
}

function skillLinkTarget(cwd: string, hostRoot: string, skillDir: string): string {
  const absSkill = resolve(skillDir);
  const fromCwd = relative(resolve(cwd), absSkill);
  const insideBrain = fromCwd !== '' && !fromCwd.startsWith('..') && !isAbsolute(fromCwd);
  return insideBrain ? relative(hostRoot, absSkill) : absSkill;
}

function isStaleBundleProjection(dest: string, name: string): boolean {
  if (!isInternalBundleSkillName(name)) return false;
  try {
    if (lstatSync(dest).isSymbolicLink()) return false;
    return existsSync(join(dest, 'SKILL.md'));
  } catch {
    return false;
  }
}

function removeIfSurrendered(
  dest: string,
  mayGo: (held: SkillFolderOwnership) => boolean,
  contentHash?: string,
): boolean {
  const aside = setAsideSkillCopy(dest, mayGo, contentHash);
  if (aside === undefined) return false;
  removeManagedSkillCopy(aside);
  return true;
}

export function classifyInPlaceDest(
  dest: string,
  canonicalAbs: string,
  canonicalHash: string,
): 'absent' | 'canonical-dir' | 'link-to-canonical' | 'link' | 'same-copy' | 'different' {
  const entry = inspectSkillPathEntry(dest, canonicalAbs, canonicalHash);
  switch (entry.kind) {
    case 'absent':
      return 'absent';
    case 'other':
      return 'different';
    case 'symlink':
      return entry.resolution === 'target' ? 'link-to-canonical' : 'link';
    case 'dir':
      if (entry.identity === 'is-target') return 'canonical-dir';
      return entry.identity === 'same-content' ? 'same-copy' : 'different';
  }
}

export function projectInPlaceSkill(opts: {
  canonicalAbs: string;
  canonicalHash: string;
  canonicalRootRel: string;
  name: string;
  cwd: string;
  targets: readonly SkillHostId[];
  mode?: 'copy' | 'link';
  convertLinks?: boolean;
  convertCopies?: boolean;
  roots?: SkillProjectionRoots;
}): { hosts: SkillHostId[]; conflicted: SkillHostId[]; linkFallbacks: SkillHostId[] } {
  const { canonicalAbs, canonicalHash, canonicalRootRel, name, cwd, targets } = opts;
  const roots = opts.roots ?? EDITOR_PROJECT_SKILL_ROOT;
  const mode = opts.mode ?? 'copy';
  const hosts: SkillHostId[] = [];
  const conflicted: SkillHostId[] = [];
  const linkFallbacks: SkillHostId[] = [];
  const materialize = (dest: string, hostRoot: string, editor: SkillHostId): void => {
    removeManagedSkillCopy(dest);
    tracedMkdirSync(hostRoot, { recursive: true });
    if (mode === 'link') {
      if (
        linkOrCopySkillDir(skillLinkTarget(cwd, hostRoot, canonicalAbs), dest, canonicalAbs) ===
        'copy'
      ) {
        linkFallbacks.push(editor);
      }
    } else {
      copySkillDirCleanly(canonicalAbs, dest);
    }
  };
  for (const editor of targets) {
    if (
      editor === 'agents'
        ? canonicalRootRel === AGENTS_SKILLS_ROOT
        : roots[editor] === canonicalRootRel
    ) {
      const own = skillTargetDir(cwd, editor, name, roots);
      if (own !== null && !hostSkillsRootEscapes(cwd, dirname(own))) {
        const cls = classifyInPlaceDest(own, canonicalAbs, canonicalHash);
        if (
          (mode === 'link' &&
            opts.convertCopies === true &&
            cls === 'same-copy' &&
            removeIfSurrendered(own, surrenderedTo(canonicalAbs), canonicalHash)) ||
          (mode === 'copy' && opts.convertLinks === true && cls === 'link-to-canonical')
        ) {
          materialize(own, dirname(own), editor);
        }
      }
      hosts.push(editor);
      continue;
    }
    const dest = skillTargetDir(cwd, editor, name, roots);
    if (dest === null) continue;
    const hostRoot = dirname(dest);
    if (hostSkillsRootEscapes(cwd, hostRoot)) continue;
    try {
      const rootReal = realpathSync(hostRoot);
      if (rootReal !== join(realpathSync(cwd), relative(cwd, hostRoot))) continue;
    } catch {}
    switch (classifyInPlaceDest(dest, canonicalAbs, canonicalHash)) {
      case 'canonical-dir':
        hosts.push(editor);
        break;
      case 'link-to-canonical':
        if (mode === 'copy' && opts.convertLinks === true) materialize(dest, hostRoot, editor);
        hosts.push(editor);
        break;
      case 'same-copy':
        if (mode === 'link' && opts.convertCopies === true) {
          if (!removeIfSurrendered(dest, surrenderedTo(canonicalAbs), canonicalHash)) {
            conflicted.push(editor);
            break;
          }
          materialize(dest, hostRoot, editor);
        }
        hosts.push(editor);
        break;
      case 'different':
        if (isStaleBundleProjection(dest, name) && removeIfSurrendered(dest, ownsNothing)) {
          materialize(dest, hostRoot, editor);
          hosts.push(editor);
          break;
        }
        conflicted.push(editor);
        break;
      case 'link':
      case 'absent':
        materialize(dest, hostRoot, editor);
        hosts.push(editor);
        break;
    }
  }
  return { hosts, conflicted, linkFallbacks };
}

function targetHostsFor(roots: SkillProjectionRoots): readonly SkillHostId[] {
  const scope = roots === EDITOR_USER_SKILL_ROOT ? 'global' : 'project';
  return ['agents', ...(skillProjectionEditorIds(scope) as readonly SkillHostId[])];
}

export function hostSlotPaths(cwd: string, name: string, roots: SkillProjectionRoots): string[] {
  return targetHostsFor(roots)
    .map((host) => skillTargetDir(cwd, host, name, roots))
    .filter((p): p is string => p !== null);
}

function repointSiblingLinks(opts: {
  name: string;
  cwd: string;
  roots: SkillProjectionRoots;
  target: string;
}): void {
  const { name, cwd, roots, target } = opts;
  for (const sib of hostSlotPaths(cwd, name, roots)) {
    try {
      if (!lstatSync(sib).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    try {
      realpathSync(sib);
      continue;
    } catch {}
    tracedRmSync(sib, { recursive: true, force: true });
    tracedSymlinkSync(skillLinkTarget(cwd, dirname(sib), target), sib, 'dir');
  }
}

export function removeInPlaceSkillCopies(opts: {
  canonicalAbs: string;
  canonicalHash: string;
  name: string;
  cwd: string;
  targets: readonly SkillHostId[];
  roots?: SkillProjectionRoots;
}): SkillHostId[] {
  const { canonicalHash, name, cwd, targets } = opts;
  const roots = opts.roots ?? EDITOR_PROJECT_SKILL_ROOT;
  const canonicalSlot = resolve(opts.canonicalAbs);
  let canonicalAbs: string;
  try {
    canonicalAbs = realpathSync(opts.canonicalAbs);
  } catch {
    return [];
  }
  const removed: SkillHostId[] = [];
  for (const editor of targets) {
    const dest = skillTargetDir(cwd, editor, name, roots);
    if (dest === null || resolve(dest) === canonicalSlot) continue;
    if (hostSkillsRootEscapes(cwd, dirname(dest))) continue;
    switch (classifyInPlaceDest(dest, canonicalAbs, canonicalHash)) {
      case 'same-copy':
        if (removeIfSurrendered(dest, surrenderedTo(canonicalAbs), canonicalHash))
          removed.push(editor);
        break;
      case 'link':
      case 'link-to-canonical':
        removeManagedSkillCopy(dest);
        removed.push(editor);
        break;
      case 'different':
        if (isStaleBundleProjection(dest, name) && removeIfSurrendered(dest, ownsNothing))
          removed.push(editor);
        break;
      default:
        break;
    }
  }
  if (removed.length > 0) {
    repointSiblingLinks({ name, cwd, roots, target: canonicalAbs });
  }
  return removed;
}

const MAX_BUNDLED_FILE_BYTES = 256 * 1024;

export function listSkillBundledFilePaths(skillDir: string, { forRemoval = false } = {}): string[] {
  try {
    return listSkillFiles(skillDir).filter((rel) => rel !== 'SKILL.md');
  } catch (error) {
    if (forRemoval) throw error;
    return [];
  }
}

export function listSkillFilesLeftOutByName(skillDir: string): string[] {
  return listSkillFiles(skillDir, (rel) => isAlwaysSkipFile(rel) && !isSystemSkipFile(rel));
}

function listSkillFiles(
  dir: string,
  keep: (rel: string) => boolean = (rel) => !isSkillBundlePathWithheld(rel),
  prefix = '',
): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!isSkillBundleFolderWithheld(rel))
        out.push(...listSkillFiles(join(dir, entry.name), keep, rel));
    } else if (entry.isFile() && keep(rel)) out.push(rel);
  }
  return out.sort();
}

export function readSkillBundledFiles(
  skillDir: string,
): Array<{ path: string; text: string | null }> {
  if (!existsSync(skillDir)) return [];
  const out: Array<{ path: string; text: string | null }> = [];
  for (const rel of listSkillFiles(skillDir)) {
    if (rel === 'SKILL.md') continue;
    let text: string | null = null;
    try {
      const buf = readFileSync(join(skillDir, rel));
      if (buf.length <= MAX_BUNDLED_FILE_BYTES && !buf.includes(0) && isUtf8(buf)) {
        text = buf.toString('utf-8');
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
      text = null;
    }
    out.push({ path: rel, text });
  }
  return out;
}
