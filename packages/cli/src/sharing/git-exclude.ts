import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  currentDesktopProduct,
  EDITOR_PROJECT_SKILL_ROOT,
  type EditorId,
  INSTALLED_SKILLS_REL,
  OPENKNOWLEDGE_DIR,
  parseInstalledSkills,
  RENAMED_BUILTIN_SKILLS,
  RESERVED_PROJECT_SKILL_NAME,
  RETIRED_HYPHENATED_CONFIG_DIR,
  retiredPiExtensionProjectPaths,
} from '@inkeep/openknowledge-core';
import { discoverGitRepository } from '@inkeep/openknowledge-core/git-repository';
import { ALL_EDITOR_IDS, EDITOR_TARGETS } from '../commands/editors.ts';
import { verifiedGitCommonDir } from './git-cleanup.ts';

const CLAUDE_LAUNCH_JSON = '.claude/launch.json';

interface ExcludeUnavailable {
  kind: 'no-exclude';
  reason:
    | 'no-git'
    | 'no-info-dir'
    | 'malformed-pointer'
    | 'network-pointer'
    | 'inaccessible'
    | 'unverified';
}

export type ExcludeRemovalResult =
  | { kind: 'updated'; addedExceptions: string[]; removed: string[] }
  | ExcludeUnavailable;

export function getOkArtifactPaths(brainRoot: string): readonly string[] {
  const paths: string[] = [`${OPENKNOWLEDGE_DIR}/`];
  for (const id of ALL_EDITOR_IDS) {
    const target = EDITOR_TARGETS[id];
    if (target.projectConfigPath) {
      paths.push(toBrainRelative(target.projectConfigPath(brainRoot), brainRoot));
    }
  }
  paths.push(...retiredPiExtensionProjectPaths(currentDesktopProduct()));
  paths.push(CLAUDE_LAUNCH_JSON);
  return Array.from(new Set(paths));
}

export function getInstalledSkillProjectionPaths(brainRoot: string): readonly string[] {
  const markerPath = join(brainRoot, ...INSTALLED_SKILLS_REL);
  if (!existsSync(markerPath)) return [];
  try {
    const marker = parseInstalledSkills(readFileSync(markerPath, 'utf-8'));
    if (!marker) return [];
    const paths: string[] = [];
    for (const [name, entry] of Object.entries(marker.skills)) {
      if (name === RESERVED_PROJECT_SKILL_NAME || RENAMED_BUILTIN_SKILLS[name] !== undefined)
        continue;
      for (const host of entry.hosts) {
        const root = EDITOR_PROJECT_SKILL_ROOT[host as EditorId];
        if (root) paths.push(`${root}/${name}/`);
      }
    }
    return Array.from(new Set(paths));
  } catch {
    return [];
  }
}

export function removeOkPathsFromGitExclude(
  brainRoot: string,
  paths: readonly string[],
): ExcludeRemovalResult {
  const resolved = resolveExcludePath(brainRoot);
  if (resolved.kind === 'no-exclude') return resolved;
  if (!resolved.file) {
    return { kind: 'updated', addedExceptions: [], removed: [] };
  }

  const pathsToShare = [...paths];
  const retiredPaths = paths.includes(`${OPENKNOWLEDGE_DIR}/`)
    ? [`${RETIRED_HYPHENATED_CONFIG_DIR}/`]
    : [];
  const variantsByPath = [...pathsToShare, ...retiredPaths].map((path) =>
    buildVariants(scopeExcludePattern(path, resolved.brainSubPath)),
  );
  const allVariants = new Set<string>();
  for (const set of variantsByPath) {
    for (const v of set) allVariants.add(v);
  }
  for (const path of getInstalledSkillProjectionPaths(brainRoot)) {
    pathsToShare.push(path);
    allVariants.add(scopeExcludePattern(path, resolved.brainSubPath));
  }
  let before: string;
  try {
    before = readFileSync(resolved.path, 'utf-8');
  } catch {
    return { kind: 'no-exclude', reason: 'inaccessible' };
  }
  const lines = before.split('\n');
  const removedLines = new Set<string>();
  const kept: string[] = [];
  for (const line of lines) {
    const pattern = toGitPattern(line);
    if (allVariants.has(pattern)) {
      removedLines.add(pattern);
      continue;
    }
    kept.push(line);
  }

  const removed = [...removedLines];
  const remaining = collectPresentVariants(kept.join('\n'));
  const addedExceptions =
    resolved.brainSubPath === ''
      ? []
      : pathsToShare
          .filter((path) => isPathExcluded(remaining, path, resolved.brainSubPath))
          .map((path) => `!${scopeExcludePattern(path, resolved.brainSubPath)}`);

  if (removedLines.size === 0 && addedExceptions.length === 0) {
    return { kind: 'updated', addedExceptions: [], removed: [] };
  }

  const retained = kept.join('\n');
  const separator = retained.length === 0 || retained.endsWith('\n') ? '' : '\n';
  const after =
    addedExceptions.length === 0
      ? retained
      : `${retained}${separator}${addedExceptions.join('\n')}\n`;
  if (after !== before) {
    try {
      writeFileSync(resolved.path, after, 'utf-8');
    } catch {
      return { kind: 'no-exclude', reason: 'inaccessible' };
    }
  }
  return { kind: 'updated', addedExceptions, removed };
}

type ResolveExcludePathResult =
  | { kind: 'ok'; path: string; brainSubPath: string; file: boolean }
  | ExcludeUnavailable;

function resolveExcludePath(brainRoot: string): ResolveExcludePathResult {
  const inspected = discoverGitRepository(brainRoot);
  switch (inspected.kind) {
    case 'repository': {
      try {
        if (inspected.repository.readCommonDir().kind === 'network-pointer')
          return { kind: 'no-exclude', reason: 'network-pointer' };
        const commonDir = verifiedGitCommonDir(inspected.repository);
        if (!commonDir) return { kind: 'no-exclude', reason: 'unverified' };
        const info = join(commonDir, 'info');
        const directory = lstatSync(info, { throwIfNoEntry: false });
        if (!directory) return { kind: 'no-exclude', reason: 'no-info-dir' };
        if (!directory.isDirectory()) return { kind: 'no-exclude', reason: 'unverified' };
        const path = join(info, 'exclude');
        const file = lstatSync(path, { throwIfNoEntry: false });
        if (file && (!file.isFile() || file.nlink !== 1)) {
          return { kind: 'no-exclude', reason: 'unverified' };
        }
        return {
          kind: 'ok',
          path,
          brainSubPath: inspected.repository.projectSubPath,
          file: !!file,
        };
      } catch {
        return { kind: 'no-exclude', reason: 'inaccessible' };
      }
    }
    case 'absent':
      return { kind: 'no-exclude', reason: 'no-git' };
    case 'malformed-pointer':
    case 'network-pointer':
    case 'inaccessible':
      return { kind: 'no-exclude', reason: inspected.kind };
  }
}

function buildVariants(path: string): Set<string> {
  const unanchored = path.replace(/^\//, '');
  const noTrail = unanchored.replace(/\/$/, '');
  return new Set([unanchored, noTrail, `/${unanchored}`, `/${noTrail}`]);
}

function escapeIgnoreLiteral(path: string): string {
  return path.replace(/[\\*?[\] ]/g, '\\$&');
}

function scopeExcludePattern(path: string, brainSubPath: string): string {
  if (brainSubPath === '') return path;
  const unanchored = path.replace(/^\//, '');
  const basenameOnly = !path.startsWith('/') && !unanchored.replace(/\/$/, '').includes('/');
  return `/${escapeIgnoreLiteral(toPosix(brainSubPath))}/${basenameOnly ? '**/' : ''}${escapeIgnoreLiteral(unanchored)}`;
}

function isPathExcluded(patterns: readonly string[], path: string, brainSubPath: string): boolean {
  const variants = buildVariants(scopeExcludePattern(path, brainSubPath));
  const basename = path.replace(/\/$/, '');
  if (brainSubPath !== '' && !basename.includes('/')) {
    variants.add(basename);
    variants.add(path);
  }
  let excluded = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith('!');
    if (variants.has(negated ? pattern.slice(1) : pattern)) excluded = !negated;
  }
  return excluded;
}

function collectPresentVariants(excludeFileContent: string): string[] {
  const present: string[] = [];
  for (const raw of excludeFileContent.split('\n')) {
    const trimmed = toGitPattern(raw);
    if (trimmed.length === 0) continue;
    present.push(trimmed);
  }
  return present;
}

function toGitPattern(line: string): string {
  const pattern = line.replace(/\r$/, '');
  let trailingSpaces = -1;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === ' ') {
      if (trailingSpaces === -1) trailingSpaces = i;
      continue;
    }
    if (char === '\\') {
      i++;
      if (i === pattern.length) return pattern;
    }
    trailingSpaces = -1;
  }
  return trailingSpaces === -1 ? pattern : pattern.slice(0, trailingSpaces);
}

function toBrainRelative(absPath: string, brainRoot: string): string {
  return toPosix(relative(brainRoot, absPath));
}

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}
