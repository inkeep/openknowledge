import { execFile as execFileCb, spawnSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { devNull, homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { attachmentFolderSegmentMatcher } from '@inkeep/openknowledge-core/asset-naming';
import { canonicalizeForCompare } from '@inkeep/openknowledge-core/brain-discovery';
import { LEGACY_SKILL_STORE_ROOT } from '@inkeep/openknowledge-core/constants/cc1';
import {
  foldName,
  foldNameAsResolved,
  isGitDirName,
  isReservedBrainStatePath,
  isReservedConfigSegment,
  OPENKNOWLEDGE_DIR,
  RESERVED_CONFIG_SEGMENTS,
  RETIRED_CONFIG_DIR,
  RETIRED_SHADOW_STORE_DIR,
  shortNamePattern,
} from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import {
  isTextDocumentName,
  LINKABLE_ASSET_EXTENSIONS,
  SYSTEM_FILE_NAMES,
} from '@inkeep/openknowledge-core/constants/upload';
import {
  describeGitReadRefusal,
  type FolderGitRead,
  followLocalGitPath,
  type GitFolderInspection,
  type GitReadRefusal,
  haveGitPathsChanged,
  isWindowsNetworkPath,
} from '@inkeep/openknowledge-core/git-repository';
import {
  isSecretPath,
  isSecretPathOrAlias,
  pathHasSecretBearingDirSegment,
  type ReadFileHead,
  SECRET_FILE_HEAD_BYTES,
  secretPathPrefix,
} from '@inkeep/openknowledge-core/secret-paths';
import { boundedErrnoCode, isAppleDoubleSidecarPath } from '@inkeep/openknowledge-core/server';
import { DEFAULT_ATTACHMENT_FOLDER_PATH } from '@inkeep/openknowledge-core/settings';
import {
  SERVED_SKILL_ROOTS,
  skillCompanionDocumentPaths,
} from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import { isInsideFolder } from './brain-content-scope.ts';
import { isReservedForUserTree } from './cc1-broadcast.ts';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';
import { isSupportedDocFile } from './doc-extensions.ts';
import {
  inspectProbedFolder,
  prepareFolderGitProbe,
  prepareGitConfigProbe,
  prepareUserGitConfigProbe,
} from './folder-git-probe.ts';
import { isProjectRoot } from './fs/find-brain-root.ts';
import { isRelativePathOutsideRoot } from './fs/path-containment.ts';
import { gitExecutable } from './git-preflight.ts';
import { createGitignoreMatcher } from './gitignore-matcher.ts';
import { getLogger } from './logger.ts';
import { incrementInPlaceSkillRescanFailures } from './metrics.ts';
import { escapesRoot, isWithinDir, toContentSeparators } from './path-utils.ts';
import { statSignature } from './stat-signature.ts';
import { withSpan } from './telemetry.ts';

const log = getLogger('content-filter');

const execFileAsync = promisify(execFileCb);

const EDITOR_HOST_DIRS = ['.claude', '.cursor', '.codex', '.agents', '.opencode', '.pi'] as const;

const DEPENDENCY_AND_BUILD_DIRS = [
  'node_modules',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  'vendor',
  'dist',
  'build',
  'out',
  'output',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.astro',
  '.turbo',
  '.cache',
  '.parcel-cache',
  '.tox',
  '.nox',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.hypothesis',
  '.docusaurus',
  '.nyc_output',
  '.pnpm-store',
  '.gradle',
  'coverage',
] as const;

const BUILTIN_SKIP_DIRS = new Set([
  ...DEPENDENCY_AND_BUILD_DIRS,
  '.worktrees',
  '.git',
  ...RESERVED_CONFIG_SEGMENTS,
  RETIRED_SHADOW_STORE_DIR,
  ...EDITOR_HOST_DIRS,
  'Library',
  'Applications',
  '.Trash',
]);

export function pathHasBuiltinSkipSegment(relativePath: string): boolean {
  return relativePath.split('/').some((segment) => BUILTIN_SKIP_DIRS.has(segment));
}

export const VCS_AND_DEPENDENCY_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules']);

const FOLDED_VCS_AND_DEPENDENCY_DIRS = new Set([...VCS_AND_DEPENDENCY_DIRS].map(foldName));

const ALWAYS_SKIP_DIRS = new Set<string>([
  ...VCS_AND_DEPENDENCY_DIRS,
  ...RESERVED_CONFIG_SEGMENTS,
  RETIRED_SHADOW_STORE_DIR,
  '.worktrees',
  ...EDITOR_HOST_DIRS,
]);

const OK_ALWAYS_SKIP_CHILDREN = new Set(['worktrees', 'local']);

function isBuiltinSkipDirName(name: string): boolean {
  return BUILTIN_SKIP_DIRS.has(name) || ALWAYS_SKIP_DIRS.has(name.toLowerCase());
}

const LEADING_DOTS_ONLY_SEGMENT = /^\.+(?:\/|$)/;

function hasDotsOnlyLeadingSegment(brainRelPath: string): boolean {
  return LEADING_DOTS_ONLY_SEGMENT.test(brainRelPath);
}

function isOutsideIgnoreScope(brainRelPath: string): boolean {
  return escapesRoot(brainRelPath) || hasDotsOnlyLeadingSegment(brainRelPath);
}

const DEFAULT_ATTACHMENT_FOLDER_SEGMENTS: readonly ((candidate: string) => boolean)[] =
  DEFAULT_ATTACHMENT_FOLDER_PATH.replace(/^\.\//, '')
    .split('/')
    .map(attachmentFolderSegmentMatcher);

function defaultAttachmentFolderMatchesAt(dirSegments: readonly string[], start: number): boolean {
  return DEFAULT_ATTACHMENT_FOLDER_SEGMENTS.every((matches, offset) =>
    matches(dirSegments[start + offset] ?? ''),
  );
}

function isDefaultAttachmentFolderAsset(
  relativePath: string,
  hasDocumentInDir: (dir: string) => boolean,
): boolean {
  const ext = extname(relativePath).slice(1).toLowerCase();
  if (!LINKABLE_ASSET_EXTENSIONS.has(ext)) return false;

  const lastSlash = relativePath.lastIndexOf('/');
  const fileDir = lastSlash === -1 ? '' : relativePath.slice(0, lastSlash);
  const dirSegments = fileDir === '' ? [] : fileDir.split('/');
  for (
    let start = 0;
    start <= dirSegments.length - DEFAULT_ATTACHMENT_FOLDER_SEGMENTS.length;
    start++
  ) {
    if (!defaultAttachmentFolderMatchesAt(dirSegments, start)) continue;
    if (hasDocumentInDir(dirSegments.slice(0, start).join('/'))) return true;
  }
  return false;
}

function pathHasAlwaysSkipSegment(relativePath: string, showOk?: boolean): boolean {
  const segments = relativePath.split('/');
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const canonicalSegment = segment.toLowerCase();
    if (!ALWAYS_SKIP_DIRS.has(canonicalSegment)) continue;
    if (
      showOk &&
      canonicalSegment === OPENKNOWLEDGE_DIR &&
      !OK_ALWAYS_SKIP_CHILDREN.has((segments[i + 1] ?? '').toLowerCase())
    ) {
      continue;
    }
    return true;
  }
  return false;
}

export function isSkillBundleFolderWithheld(below: string): boolean {
  return pathHasAlwaysSkipSegment(below);
}

export function isSkillBundlePathWithheld(below: string): boolean {
  return isSkillBundleFolderWithheld(below) || isAlwaysSkipFile(below);
}

function skillDescendantIsSkipped(relativePath: string, root: string): boolean {
  return isSkillBundlePathWithheld(relativePath.slice(root.length + 1));
}

function skillDescendantFolderIsSkipped(relativePath: string, root: string): boolean {
  return isSkillBundleFolderWithheld(relativePath.slice(root.length + 1));
}

function isSkillContentFile(relativePath: string): boolean {
  return (
    relativePath.startsWith(`${LEGACY_SKILL_STORE_ROOT}/`) &&
    !skillDescendantIsSkipped(relativePath, LEGACY_SKILL_STORE_ROOT)
  );
}

function isSkillContentAncestorDir(relativePath: string): boolean {
  return (
    relativePath === OPENKNOWLEDGE_DIR ||
    relativePath === LEGACY_SKILL_STORE_ROOT ||
    (relativePath.startsWith(`${LEGACY_SKILL_STORE_ROOT}/`) &&
      !skillDescendantFolderIsSkipped(relativePath, LEGACY_SKILL_STORE_ROOT))
  );
}

const WATCHER_CARVE_OUT_CAPABLE_DIRS = new Set<string>([OPENKNOWLEDGE_DIR, ...EDITOR_HOST_DIRS]);
const WATCHER_SAFE_BUILTIN_SKIP_DIRS = new Set(
  [...BUILTIN_SKIP_DIRS].filter((dir) => !WATCHER_CARVE_OUT_CAPABLE_DIRS.has(dir)),
);

export const WATCHER_STRUCTURAL_IGNORE_DIRS = [
  '.git',
  'node_modules',
  `${OPENKNOWLEDGE_DIR}/local`,
  `${OPENKNOWLEDGE_DIR}/worktrees`,
  RETIRED_CONFIG_DIR,
] as const;

export function isStructurallyUnwatched(relativePath: string): boolean {
  const bounded = `/${relativePath}/`;
  return WATCHER_STRUCTURAL_IGNORE_DIRS.some((dir) => bounded.includes(`/${dir}/`));
}

const WATCHER_STRUCTURAL_IGNORE_GLOBS = WATCHER_STRUCTURAL_IGNORE_DIRS.flatMap((dir) => [
  dir,
  `${dir}/**`,
  `**/${dir}`,
  `**/${dir}/**`,
]);

function watcherPatternIsConfinedToAlwaysSkippedTree(pattern: string): boolean {
  const segments = pattern.replace(/^\/+/, '').replace(/\/+$/, '').split('/');
  if (segments.includes('..')) return false;

  if (segments.some((segment) => WATCHER_SAFE_BUILTIN_SKIP_DIRS.has(segment))) {
    return true;
  }

  return segments.some(
    (segment, index) =>
      isReservedConfigSegment(segment) &&
      OK_ALWAYS_SKIP_CHILDREN.has((segments[index + 1] ?? '').toLowerCase()),
  );
}

const WATCHER_MANAGED_CONTENT_PROBES = [
  '.gitignore',
  OPENKNOWLEDGE_DIR,
  `${OPENKNOWLEDGE_DIR}/config.yml`,
  `${OPENKNOWLEDGE_DIR}/.gitignore`,
  `${OPENKNOWLEDGE_DIR}/schemas/frontmatter.json`,
  `${OPENKNOWLEDGE_DIR}/skills/example/SKILL.md`,
  ...EDITOR_HOST_DIRS.flatMap((dir) => [dir, `${dir}/skills/example/SKILL.md`]),
] as const;

function patternIsUnsafeForWatcherIgnore(candidate: string): boolean {
  if (!candidate || candidate.startsWith('!') || candidate.startsWith('#')) return false;
  const segments = candidate.replace(/^\/+/, '').replace(/\/+$/, '').split('/');
  if (segments.includes('..')) return true;
  if (watcherPatternIsConfinedToAlwaysSkippedTree(candidate)) return false;
  if (segments.some((segment) => WATCHER_CARVE_OUT_CAPABLE_DIRS.has(segment))) return true;

  const matcher = createGitignoreMatcher();
  matcher.add([candidate]);
  return WATCHER_MANAGED_CONTENT_PROBES.some((path) => matcher.ignores(path));
}

function buildWatcherIgnoreGlobs(patterns: readonly string[]): string[] {
  const retained = patterns.filter(
    (pattern) =>
      pattern.length > 0 &&
      !pattern.startsWith('!') &&
      !pattern.startsWith('#') &&
      !patternIsUnsafeForWatcherIgnore(pattern),
  );
  return [...new Set([...retained, ...WATCHER_STRUCTURAL_IGNORE_GLOBS])];
}

export function isShareableOpenKnowledgeArtifact(relativePath: string): boolean {
  const segments = relativePath.split('/');
  const n = segments.length;
  if (segments[0] === OPENKNOWLEDGE_DIR) {
    if (n === 2 && (segments[1] === 'config.yml' || segments[1] === '.gitignore')) return true;
    if (n === 3 && segments[1] === 'schemas' && segments[2].toLowerCase().endsWith('.json')) {
      return true;
    }
  }
  return false;
}

export function isOpenKnowledgeSidecarPath(relativePath: string): boolean {
  return relativePath.split('/').some((segment) => isReservedConfigSegment(segment));
}

function isUnderAnySkillRoot(relativePath: string, roots: ReadonlySet<string>): boolean {
  for (const root of roots) {
    if (relativePath === root || relativePath.startsWith(`${root}/`)) return true;
  }
  return false;
}

function hasExactSkillManifest(contentDir: string, document: string): boolean {
  const path = join(contentDir, document);
  try {
    return (
      lstatSync(path, { throwIfNoEntry: false })?.isFile() === true &&
      readdirSync(dirname(path)).includes('SKILL.md')
    );
  } catch (err) {
    log.warn({ path, err }, 'Failed to inspect skill companion manifest');
    return false;
  }
}

async function probeSkillManifest(contentDir: string, document: string): Promise<boolean> {
  const path = join(contentDir, document);
  try {
    const stat = await lstat(path).catch((err: unknown) => {
      if (boundedErrnoCode(err) === 'ENOENT') return undefined;
      throw err;
    });
    return stat?.isFile() === true && (await readdir(dirname(path))).includes('SKILL.md');
  } catch (err) {
    log.warn({ path, err }, 'Failed to inspect skill companion manifest');
    return false;
  }
}

function isInPlaceSkillFile(relativePath: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.size === 0) return false;
  for (const d of dirs) {
    if (relativePath.startsWith(`${d}/`) && !skillDescendantIsSkipped(relativePath, d)) {
      return true;
    }
  }
  return false;
}

function isInPlaceSkillAncestorDir(relativePath: string, dirs: ReadonlySet<string>): boolean {
  if (dirs.size === 0) return false;
  for (const d of dirs) {
    if (
      d === relativePath ||
      d.startsWith(`${relativePath}/`) ||
      (relativePath.startsWith(`${d}/`) && !skillDescendantFolderIsSkipped(relativePath, d))
    ) {
      return true;
    }
  }
  return false;
}

const BUILTIN_SKIP_FILE_PREFIXES = ['~$', '.#'] as const;
const BUILTIN_SKIP_FILE_SUFFIXES = ['.tmp', '~', '.crdownload'] as const;
const BUILTIN_SKIP_FILE_PAIRS = [
  ['.', '.swp'],
  ['.', '.swo'],
  ['#', '#'],
  ['.~lock.', '#'],
] as const;

function fileNameOf(relativePath: string): string {
  return relativePath.slice(relativePath.lastIndexOf('/') + 1).toLowerCase();
}

export function isSystemSkipFile(relativePath: string): boolean {
  const name = fileNameOf(relativePath);
  return SYSTEM_FILE_NAMES.has(name) || isAppleDoubleSidecarPath(name);
}

export function isAlwaysSkipFile(relativePath: string): boolean {
  const name = fileNameOf(relativePath);
  return (
    isSystemSkipFile(name) ||
    BUILTIN_SKIP_FILE_PREFIXES.some((prefix) => name.startsWith(prefix)) ||
    BUILTIN_SKIP_FILE_SUFFIXES.some((suffix) => name.endsWith(suffix)) ||
    BUILTIN_SKIP_FILE_PAIRS.some(
      ([prefix, suffix]) =>
        name.length >= prefix.length + suffix.length &&
        name.startsWith(prefix) &&
        name.endsWith(suffix),
    )
  );
}

type FloorVerdict =
  | { readonly decided: true; readonly withheld: boolean }
  | { readonly decided: false };

const WITHHELD = { decided: true, withheld: true } as const satisfies FloorVerdict;
const ADMITTED = { decided: true, withheld: false } as const satisfies FloorVerdict;
const UNDECIDED = { decided: false } as const satisfies FloorVerdict;

function decideFolderStructurallyWithheld(
  relativePath: string,
  admitsSkill: (relativePath: string) => boolean,
): FloorVerdict {
  if (isReservedForUserTree(relativePath)) return WITHHELD;
  if (isSkillContentFile(relativePath) || admitsSkill(relativePath)) return ADMITTED;
  if (pathHasAlwaysSkipSegment(relativePath)) return WITHHELD;
  return UNDECIDED;
}

function decideStructurallyWithheld(
  relativePath: string,
  admitsSkill: (relativePath: string) => boolean,
): FloorVerdict {
  const verdict = decideFolderStructurallyWithheld(relativePath, admitsSkill);
  if (verdict.decided || !isAlwaysSkipFile(relativePath)) return verdict;
  return WITHHELD;
}

function decideAlwaysWithheld(
  relativePath: string,
  admitsInPlaceSkill: (relativePath: string) => boolean,
  readHead?: ReadFileHead,
  prefix = '',
): FloorVerdict {
  if (isSecretPath(prefix + relativePath, readHead)) return WITHHELD;
  return decideStructurallyWithheld(relativePath, admitsInPlaceSkill);
}

export function isPathAlwaysWithheld(relativePath: string, readHead?: ReadFileHead): boolean {
  const verdict = decideAlwaysWithheld(relativePath, () => false, readHead);
  return verdict.decided && verdict.withheld;
}

function isInSkillBundleByName(relativePath: string, withheld: (below: string) => boolean) {
  return SERVED_SKILL_ROOTS.some(({ root }) => {
    if (!relativePath.startsWith(`${root}/`)) return false;
    const bundle = relativePath.slice(root.length + 1);
    const nameEnd = bundle.indexOf('/');
    return nameEnd > 0 && !withheld(bundle.slice(nameEnd + 1));
  });
}

function isSkillBundleFileByName(relativePath: string): boolean {
  return isInSkillBundleByName(relativePath, isSkillBundlePathWithheld);
}

function isSkillBundleFolderByName(relativePath: string): boolean {
  return isInSkillBundleByName(relativePath, isSkillBundleFolderWithheld);
}

const ALWAYS_SKIP_SHORT_NAME = shortNamePattern(ALWAYS_SKIP_DIRS);

function isStructurallyWithheldInbound(relativePath: string): boolean {
  const verdict = decideStructurallyWithheld(relativePath, isSkillBundleFileByName);
  return verdict.decided && verdict.withheld;
}

function isFolderStructurallyWithheldInbound(relativePath: string): boolean {
  const verdict = decideFolderStructurallyWithheld(relativePath, isSkillBundleFolderByName);
  return verdict.decided && verdict.withheld;
}

function isNeverSyncedInbound(
  relativePath: string,
  structurallyWithheld: (relativePath: string) => boolean,
): boolean {
  const resolved = relativePath.split('/').map(foldNameAsResolved);
  return (
    resolved.some((segment) => ALWAYS_SKIP_SHORT_NAME.test(segment)) ||
    structurallyWithheld(relativePath) ||
    structurallyWithheld(resolved.join('/'))
  );
}

export function isNeverSyncedInboundPath(relativePath: string): boolean {
  return isNeverSyncedInbound(relativePath, isStructurallyWithheldInbound);
}

export function isNeverSyncedInboundFolder(relativePath: string): boolean {
  return isNeverSyncedInbound(relativePath, isFolderStructurallyWithheldInbound);
}

const LOCAL_VIEW_HIDDEN_DIRS: ReadonlySet<string> = new Set(DEPENDENCY_AND_BUILD_DIRS);

export function isLocalOnlyViewPath(relativePath: string, kind: 'file' | 'folder'): boolean {
  const segments = relativePath.split('/');
  if (!segments.some((segment) => segment.startsWith('.'))) return false;
  if (segments.some((segment) => LOCAL_VIEW_HIDDEN_DIRS.has(segment))) return false;
  if (kind === 'file' && isAlwaysSkipFile(relativePath)) return false;
  return (
    (kind === 'folder'
      ? isNeverSyncedInboundFolder(relativePath)
      : isNeverSyncedInboundPath(relativePath)) ||
    isReservedBrainStatePath(relativePath) ||
    isSecretPath(relativePath)
  );
}

const VCS_AND_DEPENDENCY_SHORT_NAME = shortNamePattern(VCS_AND_DEPENDENCY_DIRS);

function pathHasVcsOrDependencyDirSegment(relativePath: string): boolean {
  return relativePath.split('/').some((segment) => {
    const resolved = foldNameAsResolved(segment);
    return (
      FOLDED_VCS_AND_DEPENDENCY_DIRS.has(resolved) ||
      isGitDirName(resolved) ||
      VCS_AND_DEPENDENCY_SHORT_NAME.test(resolved)
    );
  });
}

export function isPathWithheldFromReads(relativePath: string, readHead?: ReadFileHead): boolean {
  return (
    isSecretPathOrAlias(relativePath, readHead) || pathHasVcsOrDependencyDirSegment(relativePath)
  );
}

function readFileHead(path: string): Uint8Array | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    if (!fstatSync(fd).isFile()) return undefined;
    const head = new Uint8Array(SECRET_FILE_HEAD_BYTES);
    return head.subarray(0, readSync(fd, head, 0, head.length, 0));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function secretFileHeadAt(contentDir: string, relativePath: string): ReadFileHead {
  return () => readFileHead(join(contentDir, relativePath));
}

function isSingleDocAncestorDir(relativeDir: string, singleDocRelPath: string): boolean {
  return singleDocRelPath === relativeDir || singleDocRelPath.startsWith(`${relativeDir}/`);
}

/**
 * Consulted by both `isExcluded` and `isDirExcluded` so a walker pruning directories and a caller
 * classifying a single path agree (precedent #content-filter-decides-scope).
 */
function createDescendantBrainGate(
  contentDir: string,
  singleDocRelPath: string | undefined,
  excludedRoots?: ReadonlySet<string>,
): {
  isInside: (relativePath: string, regularFile: boolean) => boolean;
  reset: () => void;
} {
  const enabled = singleDocRelPath === undefined;
  const cache = new Map<string, boolean>();
  const roots = [...(excludedRoots ?? [])];

  function isRoot(absoluteDir: string): boolean {
    const cached = cache.get(absoluteDir);
    if (cached !== undefined) return cached;
    let hit: boolean;
    try {
      hit = isProjectRoot(absoluteDir) || roots.some((root) => isInsideFolder(root, absoluteDir));
    } catch {
      return false;
    }
    cache.set(absoluteDir, hit);
    return hit;
  }

  return {
    isInside(relativePath: string, regularFile: boolean): boolean {
      if (!enabled || relativePath === '') return false;
      const segments = relativePath.split('/');
      if (regularFile) segments.pop();
      let prefix = contentDir;
      for (const segment of segments) {
        prefix = join(prefix, segment);
        if (excludedRoots?.has(prefix) || isRoot(prefix)) return true;
      }
      return false;
    },
    reset(): void {
      cache.clear();
    },
  };
}

const IGNORE_FILE = '.gitignore';

/**
 * Mirroring these into `ContentFilter` keeps the sync walker and `git add` agreed on scope
 * (precedent #content-filter-decides-scope).
 */
function loadGitExcludeSources(brainDir: string, bytesAcc: { value: number }): string[] {
  const patterns: string[] = [];
  const { rules } = locateGitRules(brainDir, inspectProbedFolder(brainDir));
  for (const path of rules?.excludeFiles ?? [])
    patterns.push(...parseAndCountPatterns(readIgnoreFile(path), bytesAcc));
  return patterns;
}

const GIT_PROBE_TIMEOUT_MS = 5_000;
const GIT_PROBE_HOLD_MS = 30_000;
const GIT_PROBE_MAX_HOLD_MS = 300_000;

export const GIT_EXCLUDE_PROBES_ALLOWANCE_MS = 2 * GIT_PROBE_TIMEOUT_MS;

interface GitWorkTree {
  readonly top: string;
  readonly excludeFile: string | null;
}

interface GitRules {
  readonly top: string;
  readonly knownGlobalExcludes?: string;
  readonly excludeFiles: readonly string[];
}

function locateGitRules(
  brainDir: string,
  inspection: GitFolderInspection,
  known?: string,
): { readonly rules: GitRules | null; readonly wasInterrupted: boolean } {
  const located =
    inspection.refusal === null
      ? askGitSync(prepareFolderGitProbe(brainDir, GIT_WORK_TREE_PROBE, inspection))
      : null;
  const workTree = gitWorkTree(brainDir, inspection, located);
  if (workTree === null) return { rules: null, wasInterrupted: false };
  const refused = refusedRepositoryIgnoreFile(inspection);
  if (refused !== null)
    return { rules: gitRules(workTree, refused, refused), wasInterrupted: false };
  let configured = askGitSync(prepareGitConfigProbe(brainDir, GIT_EXCLUDES_FILE_PROBE, inspection));
  if (needsUserConfig(configured, inspection))
    configured = askGitSync(prepareUserGitConfigProbe(GIT_EXCLUDES_FILE_PROBE, inspection));
  const answered = answeredExcludesFile(configured, workTree.top);
  const globalExcludes = answered ?? unansweredExcludesFile(configured, inspection, known);
  return {
    rules: gitRules(workTree, globalExcludes, answered ?? known),
    wasInterrupted: located?.kind === 'interrupted' || configured.kind === 'interrupted',
  };
}

function gitRules(
  workTree: GitWorkTree,
  globalExcludes: string,
  knownGlobalExcludes: string | undefined,
): GitRules {
  const excludeFiles = gitExcludePaths(workTree, globalExcludes);
  return { top: workTree.top, knownGlobalExcludes, excludeFiles };
}

function gitExcludePaths({ excludeFile }: GitWorkTree, globalExcludes: string): readonly string[] {
  return [
    ...(globalExcludes === devNull ? [] : [globalExcludes]),
    ...(excludeFile === null ? [] : [excludeFile]),
  ];
}

function createGitRulesLocator(brainDir: string): () => GitRules | null {
  const locate = (known: GitRules | null, priorInterruptions: number) => {
    const userSettings = userGitSettingsState();
    const inspection = inspectProbedFolder(brainDir);
    const { rules, wasInterrupted } = locateGitRules(
      brainDir,
      inspection,
      known?.knownGlobalExcludes,
    );
    const hold = Math.min(GIT_PROBE_HOLD_MS * 2 ** priorInterruptions, GIT_PROBE_MAX_HOLD_MS);
    return {
      rules: rules ?? known,
      userSettings,
      consulted: inspection.consulted,
      interruptions: wasInterrupted ? priorInterruptions + 1 : 0,
      askAgainAt: wasInterrupted ? performance.now() + hold : Number.POSITIVE_INFINITY,
    };
  };
  let located = locate(null, 0);
  return () => {
    const hasChanged =
      userGitSettingsState() !== located.userSettings || haveGitPathsChanged(located.consulted);
    if (hasChanged || performance.now() >= located.askAgainAt)
      located = locate(located.rules, hasChanged ? 0 : located.interruptions);
    return located.rules;
  };
}

function userGitSettingsState(): string {
  return [join(homedir(), '.gitconfig'), join(xdgGitDir(), 'config')].map(fileState).join('\0');
}

function fileState(path: string): string {
  try {
    const stats = statSync(path, { bigint: true, throwIfNoEntry: false });
    return stats === undefined ? 'missing' : statSignature(stats);
  } catch (error) {
    return boundedErrnoCode(error) ?? 'unreadable';
  }
}

async function loadGitExcludeSourcesAsync(
  brainDir: string,
  bytesAcc: { value: number },
): Promise<string[]> {
  const inspection = inspectProbedFolder(brainDir);
  const workTree = await askForGitWorkTree(brainDir, inspection);
  if (workTree === null) return [];

  let globalExcludes = refusedRepositoryIgnoreFile(inspection);
  if (globalExcludes === null) {
    let configured = await askGit(
      prepareGitConfigProbe(brainDir, GIT_EXCLUDES_FILE_PROBE, inspection),
    );
    if (needsUserConfig(configured, inspection))
      configured = await askGit(prepareUserGitConfigProbe(GIT_EXCLUDES_FILE_PROBE, inspection));
    globalExcludes =
      answeredExcludesFile(configured, workTree.top) ??
      unansweredExcludesFile(configured, inspection);
  }
  const patterns: string[] = [];
  for (const path of gitExcludePaths(workTree, globalExcludes))
    patterns.push(...parseAndCountPatterns(await readIgnoreFileAsync(path), bytesAcc));

  return patterns;
}

const GIT_WORK_TREE_PROBE = ['rev-parse', '--git-common-dir', '--show-prefix'];
const GIT_EXCLUDES_FILE_PROBE = [
  'config',
  '--show-scope',
  '--get',
  '--type=path',
  'core.excludesfile',
];
const USER_CONFIG_SCOPES: ReadonlySet<string> = new Set(['command', 'global', 'system']);
const GIT_NOT_RUNNABLE_ERRNOS: ReadonlySet<string | undefined> = new Set([
  'EACCES',
  'ENOENT',
  'ENOTDIR',
]);

type GitAnswer =
  | {
      readonly kind: 'exited';
      readonly status: number;
      readonly stdout: string;
      readonly stderr: string;
    }
  | { readonly kind: 'not-runnable' | 'interrupted' };

const GIT_PROBE_OPTIONS = { encoding: 'utf-8', timeout: GIT_PROBE_TIMEOUT_MS } as const;

function askGitSync(read: FolderGitRead | null): GitAnswer {
  if (read === null) return { kind: 'interrupted' };
  const { status, stdout, stderr, error } = spawnSync(
    gitExecutable(),
    read.args,
    withHiddenWindowsConsole({ cwd: read.cwd, env: read.env, ...GIT_PROBE_OPTIONS }),
  );
  return error !== undefined || status === null
    ? unfinishedGitAnswer(error)
    : { kind: 'exited', status, stdout, stderr };
}

async function askGit(read: FolderGitRead | null): Promise<GitAnswer> {
  if (read === null) return { kind: 'interrupted' };
  try {
    const { stdout, stderr } = await execFileAsync(
      gitExecutable(),
      read.args,
      withHiddenWindowsConsole({ cwd: read.cwd, env: read.env, ...GIT_PROBE_OPTIONS }),
    );
    return { kind: 'exited', status: 0, stdout, stderr };
  } catch (error) {
    if (
      !(error instanceof Error && 'code' in error && typeof error.code === 'number') ||
      ('killed' in error && error.killed === true)
    )
      return unfinishedGitAnswer(error);
    const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
    return { kind: 'exited', status: error.code, stdout: '', stderr };
  }
}

function unfinishedGitAnswer(error: unknown): GitAnswer {
  return {
    kind: GIT_NOT_RUNNABLE_ERRNOS.has(boundedErrnoCode(error)) ? 'not-runnable' : 'interrupted',
  };
}

async function askForGitWorkTree(
  brainDir: string,
  inspection: GitFolderInspection,
): Promise<GitWorkTree | null> {
  const located =
    inspection.refusal === null
      ? await askGit(prepareFolderGitProbe(brainDir, GIT_WORK_TREE_PROBE, inspection))
      : null;
  return gitWorkTree(brainDir, inspection, located);
}

function gitWorkTree(
  brainDir: string,
  { refusal, repository }: GitFolderInspection,
  located: GitAnswer | null,
): GitWorkTree | null {
  if (located?.kind === 'exited') {
    if (located.status === 0) return parseGitWorkTree(brainDir, located.stdout);
    if (/not a git repository/i.test(located.stderr)) return null;
  }
  if (refusal !== null)
    log.warn(
      { cause: describeGitReadRefusal(refusal), outcome: 'local-rules-only' },
      'Git was not started in a folder; the ignore rules on this computer still apply',
    );
  return repository;
}

function parseGitWorkTree(brainDir: string, answer: string): GitWorkTree {
  const [commonDir = '', ...prefix] = answer.split('\n');
  const levels = prefix.join('').split('/').length - 1;
  return {
    top: resolve(canonicalizeForCompare(brainDir), ...Array<string>(levels).fill('..')),
    excludeFile: join(resolve(brainDir, commonDir.trim()), 'info', 'exclude'),
  };
}

function foldersBetween(top: string, folder: string): readonly string[] {
  const path = toContentSeparators(relative(top, folder));
  return path === '' ? [] : path.split('/');
}

export async function locateIgnoreRuleFiles(brainDir: string): Promise<readonly string[]> {
  const files = [join(brainDir, IGNORE_FILE)];
  const workTree = await askForGitWorkTree(brainDir, inspectProbedFolder(brainDir));
  if (workTree === null) return files;
  const { top, excludeFile } = workTree;
  if (excludeFile !== null) files.push(excludeFile);
  const names = foldersBetween(top, canonicalizeForCompare(brainDir));
  const above = names.map((_, depth) => join(top, ...names.slice(0, depth)));
  const home = canonicalizeForCompare(homedir());
  for (const folder of above) if (folder !== home) files.push(join(folder, IGNORE_FILE));
  return files;
}

function isOnUnrelatedShare(path: string): boolean {
  return isWindowsNetworkPath(path) && !isWithinDir(resolve(path), resolve(homedir()));
}

function globalExcludesFile(answer: string, top: string): string {
  const [scope = '', ...value] = answer.split('\t');
  const named = value.join('\t').trim();
  if (named === '') return xdgGlobalIgnoreDefault();
  if (!USER_CONFIG_SCOPES.has(scope) && named !== devNull && isOnUnrelatedShare(named))
    return xdgGlobalIgnoreDefault();
  return isAbsolute(named) ? named : join(top, named);
}

function repositoryIgnoreFile({ ignoreFile }: GitFolderInspection): string | null {
  return ignoreFile === null || isOnUnrelatedShare(ignoreFile) ? null : ignoreFile;
}

function refusedRepositoryIgnoreFile(inspection: GitFolderInspection): string | null {
  return inspection.refusal === null ? null : repositoryIgnoreFile(inspection);
}

function needsUserConfig(answer: GitAnswer, inspection: GitFolderInspection): boolean {
  return (
    answer.kind === 'exited' &&
    answer.status > 1 &&
    inspection.refusal === null &&
    repositoryIgnoreFile(inspection) === null
  );
}

function answeredExcludesFile(answer: GitAnswer, top: string): string | undefined {
  if (answer.kind !== 'exited') return undefined;
  if (answer.status === 0) return globalExcludesFile(answer.stdout, top);
  return answer.status === 1 ? xdgGlobalIgnoreDefault() : undefined;
}

const UNANSWERED_EXCLUDES = {
  'last-known-rules': 'the last known one still does',
  'repository-fallback': 'the one its repository names does for now',
  'default-rules': 'the default one does for now',
} as const;

function unansweredExcludesFile(
  answer: GitAnswer,
  inspection: GitFolderInspection,
  known?: string,
): string {
  const named = repositoryIgnoreFile(inspection);
  const fallback = named === null ? 'default-rules' : 'repository-fallback';
  const outcome = known === undefined ? fallback : 'last-known-rules';
  if (answer.kind === 'interrupted')
    log.warn(
      { outcome },
      `Git did not say which global ignore file applies; ${UNANSWERED_EXCLUDES[outcome]}`,
    );
  return known ?? named ?? xdgGlobalIgnoreDefault();
}

function xdgGitDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), '.config');
  return join(base, 'git');
}

function xdgGlobalIgnoreDefault(): string {
  return join(xdgGitDir(), 'ignore');
}

function parseAndCountPatterns(content: string | null, bytesAcc: { value: number }): string[] {
  if (content === null) return [];
  bytesAcc.value += content.length;
  return parseIgnorePatterns(content);
}

export interface ContentFilterOptions {
  includeGitExcludes?: boolean;
  includeIgnoreRules?: boolean;
  normalizeIgnorePaths?: boolean;
  liveIgnoreFiles?: boolean;
  skipUnreadableIgnoreFiles?: boolean;
  retainedIgnoreFile?: (directory: string) => string | undefined;
  projectDir: string;
  contentDir: string;
  excludedRoots?: ReadonlySet<string>;
  singleDocRelPath?: string;
  inPlaceSkillDirs?: ReadonlySet<string>;
  skillRootPaths?: ReadonlySet<string>;
  rescanInPlaceSkillDirs?: (priorAdmission: ReadonlySet<string>) => ReadonlySet<string>;
  onAfterRebuild?: () => void;
  includeAssets?: boolean;
  textOnlyDocuments?: boolean;
}

interface IgnoreMatcher {
  add(patterns: readonly string[], directory?: string, repository?: boolean): void;
  ignores(path: string): boolean;
  ignoresCanonical(path: string): boolean;
}

function createIgnoreMatcher(
  normalizePaths = false,
  { root, chosenDepth }: { root?: string; chosenDepth?: number } = {},
): IgnoreMatcher {
  const sameDirectory =
    root === undefined
      ? undefined
      : (stored: string, requested: string) => {
          const options = { bigint: true, throwIfNoEntry: false } as const;
          const entry = lstatSync(join(root, requested), options);
          if (!entry?.isDirectory()) return false;
          const source = lstatSync(join(root, stored), options);
          return entry.dev === source?.dev && entry.ino === source.ino;
        };
  const raw = createGitignoreMatcher(sameDirectory, chosenDepth);
  if (!normalizePaths) {
    const ignores = (path: string) => raw.ignores(path);
    return {
      add: raw.add,
      ignores,
      ignoresCanonical: ignores,
    };
  }
  const canonical = createGitignoreMatcher(sameDirectory, chosenDepth);
  const ignoresCanonical = (path: string) => canonical.ignores(path.normalize('NFC'));
  return {
    add(patterns, directory, repository) {
      raw.add(patterns, directory, repository);
      canonical.add(
        patterns.map((pattern) => pattern.normalize('NFC')),
        directory?.normalize('NFC'),
        repository,
      );
    },
    ignores(path) {
      return ignoresCanonical(path) || raw.ignores(path);
    },
    ignoresCanonical,
  };
}

export type RebuildResult =
  | {
      ok: true;
      patternCount: number;
      nestedFileCount: number;
      bytes: number;
      durationMs: number;
    }
  | {
      ok: false;
      error: { message: string };
    };

interface ContentFilterCommonReadOpts {
  showOk?: boolean;
}

interface IgnoreFileReadOpts {
  includeBuiltinPaths?: boolean;
}

type ContentFilterReadOpts = ContentFilterCommonReadOpts & {
  bypassFilters?: boolean;
};

type ContentFilterDirectoryReadOpts = ContentFilterReadOpts & {
  symbolicLink?: boolean;
};

type ContentFilterFileReadOpts = ContentFilterReadOpts & {
  regularFile?: boolean;
};

type FileHeadReadOpts = { readHead?: ReadFileHead };
type ContentFilterPathReadOpts = ContentFilterReadOpts & FileHeadReadOpts;
export type ContentDiscoveryFilter = Pick<
  ContentFilter,
  'isExcluded' | 'isDirExcluded' | 'isPathIgnored' | 'isSkillFolderFile' | 'isExcludedByIgnoreFiles'
>;

export type ContentDiscoverySnapshot = ContentDiscoveryFilter &
  Pick<LiveContentFilter, 'isSkillFolderFileAsync' | 'isNestedBrainPath'> & {
    wasReadAsIgnoreFile(relativePath: string): boolean;
  };

export interface LiveContentFilter extends ContentFilter {
  createDiscoverySnapshot(): ContentDiscoverySnapshot;
  isNestedBrainPath(relativePath: string, regularFile: boolean): boolean;
  isSkillFolderFileAsync(relativePath: string): Promise<boolean>;
  isPhysicalReadExcluded(relativePath: string, directory: boolean): boolean;
  readPolicyOnce<T>(decide: () => T): T;
}

export interface ContentFilter {
  isExcluded(relativePath: string, opts?: ContentFilterFileReadOpts): boolean;
  isDirExcluded(relativePath: string, opts?: ContentFilterDirectoryReadOpts): boolean;
  isPathIgnored(relativePath: string, opts?: ContentFilterPathReadOpts): boolean;
  isSkillFolderFile(relativePath: string, opts?: FileHeadReadOpts): boolean;
  isUnderSkillRoot(relativePath: string): boolean;
  isExcludedByIgnoreFiles(relativePath: string, opts?: IgnoreFileReadOpts): boolean;
  getWatcherIgnoreGlobs(): string[];
  incrementMdDir(dir: string): void;
  decrementMdDir(dir: string): void;
  rebuildDirCount(): void;
  rebuildIgnorePatterns(): Promise<RebuildResult>;

  refreshInPlaceSkillDirs(): void;
  inPlaceSkillDirsFingerprint(): string;
  peekFreshInPlaceSkillDirsFingerprint(): string;
}

function createSkillRescanReporter(): { failed(err: unknown): void; succeeded(): void } {
  let faulted = false;
  return {
    failed(err) {
      incrementInPlaceSkillRescanFailures();
      if (faulted) return;
      faulted = true;
      log.warn(
        { err },
        'in-place skill re-scan failed; the previous allow-list stays until a re-scan succeeds, and further failures are only counted',
      );
    },
    succeeded() {
      if (!faulted) return;
      faulted = false;
      log.info({}, 'in-place skill re-scan works again');
    },
  };
}

function isPhysicalReadExcluded(filter: ContentFilter, path: string, directory: boolean): boolean {
  if (isPathWithheldFromReads(path)) return true;
  if (filter.isExcludedByIgnoreFiles(directory ? `${path}/` : path, { includeBuiltinPaths: true }))
    return true;
  if (directory) return filter.isDirExcluded(path);
  const artifact = isShareableOpenKnowledgeArtifact(path);
  if (!artifact && filter.isPathIgnored(path)) return true;
  if (!artifact && isSupportedDocFile(path) && filter.isExcluded(path)) return true;
  for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
    if (artifact && parent.split('/').includes(OPENKNOWLEDGE_DIR)) continue;
    if (filter.isDirExcluded(parent)) return true;
  }
  return false;
}

export class IgnoreFileReadError extends Error {
  readonly code?: string;
  readonly path?: string;

  constructor(message?: string, cause?: unknown) {
    super(
      message ?? (cause instanceof Error ? cause.message : 'An ignore file could not be read'),
      { cause },
    );
    this.name = 'IgnoreFileReadError';
    if (cause instanceof Error) {
      if ('code' in cause && typeof cause.code === 'string') this.code = cause.code;
      if ('path' in cause && typeof cause.path === 'string') this.path = cause.path;
    }
  }
}

export const IGNORE_POLICY_UNAVAILABLE_ERRNOS = [
  'EACCES',
  'EBUSY',
  'EPERM',
  'EMFILE',
  'ENFILE',
  'EIO',
  'ELOOP',
  'ENOSPC',
  'EDQUOT',
  'EROFS',
] as const;

export class IgnorePolicyUnavailableError extends IgnoreFileReadError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options?.cause);
    this.name = 'IgnorePolicyUnavailableError';
  }
}

export class NestedGitIgnoreError extends IgnorePolicyUnavailableError {
  readonly gitFolder: string;
  declare readonly cause: GitReadRefusal;

  constructor(folder: string, refusal: GitReadRefusal) {
    super(
      `Cannot check Git ignore rules in “${folder}”. ${describeGitReadRefusal(refusal)}. Fix its Git settings or move the repository out of the brain folder.`,
      { cause: refusal },
    );
    this.name = 'NestedGitIgnoreError';
    this.gitFolder = folder;
  }
}

export class AmbiguousIgnoreDirectoryError extends IgnorePolicyUnavailableError {
  constructor() {
    super('Ignore policy directory spelling is ambiguous');
    this.name = 'AmbiguousIgnoreDirectoryError';
  }
}

export class NonRegularIgnoreFileError extends IgnorePolicyUnavailableError {
  constructor() {
    super('An ignore file is not a regular file');
    this.name = 'NonRegularIgnoreFileError';
  }
}

function localIgnoreFile(folder: string): string {
  let path: string | null;
  try {
    path = followLocalGitPath(folder, IGNORE_FILE, folder);
  } catch (error) {
    throw new IgnoreFileReadError(undefined, error);
  }
  if (path === null)
    throw new IgnorePolicyUnavailableError(
      'An ignore file links to a network path or to one that cannot be resolved',
    );
  return path;
}

const IGNORE_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0);

function ignoreOpenFailure(error: unknown): null {
  if (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  )
    return null;
  throw new IgnoreFileReadError(undefined, error);
}

function readOpenIgnoreFile(fd: number): string {
  try {
    if (!fstatSync(fd).isFile()) throw new NonRegularIgnoreFileError();
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

async function readIgnoreFileAsync(path: string): Promise<string | null> {
  const file = await open(path, IGNORE_OPEN_FLAGS).catch(ignoreOpenFailure);
  if (file === null) return null;
  try {
    if (!(await file.stat()).isFile()) throw new NonRegularIgnoreFileError();
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}

function readIgnoreFile(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, IGNORE_OPEN_FLAGS);
  } catch (error) {
    return ignoreOpenFailure(error);
  }
  try {
    return readOpenIgnoreFile(fd);
  } catch (error) {
    if (error instanceof IgnoreFileReadError) throw error;
    throw new IgnoreFileReadError(undefined, error);
  }
}

function nestedExcludeFiles(
  folder: string,
  root: string,
  skipped?: Set<string>,
): readonly string[] {
  const inspection = inspectProbedFolder(folder);
  const { repository, ignoreRefusal } = inspection;
  if (repository?.top !== canonicalizeForCompare(folder)) return [];
  if (ignoreRefusal !== null) {
    if (skipped === undefined)
      throw new NestedGitIgnoreError(toContentSeparators(relative(root, folder)), ignoreRefusal);
    if (!skipped.has(folder)) {
      skipped.add(folder);
      log.warn(
        { cause: describeGitReadRefusal(ignoreRefusal), outcome: 'local-rules-only' },
        'Some Git ignore rules in a nested repository could not be read. Readable rules still apply.',
      );
    }
  }
  return gitExcludePaths(repository, repositoryIgnoreFile(inspection) ?? devNull);
}

export function readFolderIgnoreFile(folder: string): string | null {
  return readIgnoreFile(localIgnoreFile(folder));
}

async function readFolderIgnoreFileAsync(folder: string): Promise<string | null> {
  return readIgnoreFileAsync(localIgnoreFile(folder));
}

interface LiveIgnoreReader {
  wasReadAsIgnoreFile(relativePath: string): boolean;
  read(path: string): boolean;
  readPolicyOnce<T>(decide: () => T): T;
  folderInputs(folder: string): readonly FolderInput[];
  forkSnapshot(): LiveIgnoreReader;
}

type FolderInput = string | boolean | symbol | null;

const DIRECTORY_MISSING = Symbol('directory missing');
const DIRECTORY_GONE_ERRNOS = ['ENOENT', 'ENOTDIR', 'EBADF'] as const;
const DIRECTORY_UNREADABLE = Symbol('directory unreadable');
const GIT_EXCLUDES = Symbol('git excludes');

function createLiveIgnoreReader(opts: ContentFilterOptions) {
  if (opts.includeAssets !== false)
    throw new TypeError('Live ignore files require a document-only filter');
  const root = opts.projectDir;
  const contentRelative = relative(root, opts.contentDir);
  if (isRelativePathOutsideRoot(contentRelative, 'native'))
    throw new TypeError('Live ignore files require content within the project root');
  const home = canonicalizeForCompare(homedir());
  const rulesWithoutGit: GitRules = { top: root, excludeFiles: [] };
  const locateGit =
    opts.includeGitExcludes === false || opts.includeIgnoreRules === false
      ? () => null
      : createGitRulesLocator(opts.contentDir);
  const skippedCodes = new Set<string>();
  const skippedRepositories = opts.skipUnreadableIgnoreFiles ? new Set<string>() : undefined;
  const skipsUnreadable = (error: unknown): boolean => {
    if (opts.skipUnreadableIgnoreFiles !== true) return false;
    const code = boundedErrnoCode(error) ?? (error instanceof Error ? error.name : 'unknown');
    if (!skippedCodes.has(code)) {
      skippedCodes.add(code);
      log.warn(
        { code, outcome: 'rules-skipped' },
        'An ignore file could not be read; its rules are skipped',
      );
    }
    return true;
  };
  const readRules = (read: () => string | null): string | null => {
    try {
      return read();
    } catch (error) {
      if (error instanceof IgnoreFileReadError && skipsUnreadable(error)) return null;
      throw error;
    }
  };
  const createReader = (snapshot: boolean): LiveIgnoreReader => {
    interface Directory {
      readonly canonical: string;
      readonly spelling: string;
    }
    interface PolicyReads {
      readonly files: Map<string, { value: string | null } | { error: unknown }>;
      readonly directories: Map<string, { value: Directory } | { error: unknown }>;
      readonly resolutions: Map<string, Resolution>;
      gitRules?: GitRules;
    }
    const newReads = (): PolicyReads => ({
      files: new Map(),
      directories: new Map(),
      resolutions: new Map(),
    });
    let reads = snapshot ? newReads() : null;
    const readFile = (path: string, read = () => readIgnoreFile(path)): string | null => {
      if (reads === null) return readRules(read);
      const { files } = reads;
      const cached = files.get(path);
      if (cached !== undefined) {
        if ('error' in cached) throw cached.error;
        return cached.value;
      }
      try {
        const value = readRules(read);
        files.set(path, { value });
        return value;
      } catch (error) {
        files.set(path, { error });
        throw error;
      }
    };
    const currentGitRules = (): GitRules => {
      if (reads === null) return locateGit() ?? rulesWithoutGit;
      reads.gitRules ??= locateGit() ?? rulesWithoutGit;
      return reads.gitRules;
    };
    const recoverEquivalentDirectory = (
      path: string,
      requested: string,
      missing: unknown,
    ): Directory => {
      const parent = dirname(path);
      const entries = readdirSync(parent);
      const normalized = requested.normalize('NFC');
      const [stored, ...others] = entries.filter((name) => name.normalize('NFC') === normalized);
      if (stored === undefined) throw missing;
      if (others.length > 0) throw new AmbiguousIgnoreDirectoryError();
      return { canonical: realpathSync.native(join(parent, stored)), spelling: stored };
    };
    const resolveDirectory = (path: string): Directory => {
      const requested = basename(path);
      if (!opts.normalizeIgnorePaths || isWithinDir(root, path))
        return { canonical: realpathSync.native(path), spelling: requested };
      let canonical: string;
      try {
        canonical = realpathSync.native(path);
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
        return recoverEquivalentDirectory(path, requested, error);
      }
      const stored = basename(canonical);
      if (
        stored === requested ||
        dirname(canonical) !== dirname(path) ||
        lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true
      )
        return { canonical, spelling: requested };
      return { canonical, spelling: stored };
    };
    const canonicalPath = (path: string): Directory => {
      if (reads === null) return resolveDirectory(path);
      const { directories } = reads;
      const cached = directories.get(path);
      if (cached !== undefined) {
        if ('error' in cached) throw cached.error;
        return cached.value;
      }
      try {
        const value = resolveDirectory(path);
        directories.set(path, { value });
        return value;
      } catch (error) {
        directories.set(path, { error });
        throw error;
      }
    };
    type PathMatcher = Pick<IgnoreMatcher, 'ignores' | 'ignoresCanonical'>;
    type RuleSource = { directory: string; repository?: boolean; patterns: readonly string[] };
    const matcherFor = (sources: readonly RuleSource[], top: string): PathMatcher => {
      const chosenDepth = foldersBetween(top, opts.contentDir).length;
      const matcher = createIgnoreMatcher(opts.normalizeIgnorePaths, { chosenDepth });
      for (const source of sources)
        matcher.add(source.patterns, source.directory, source.repository);
      return matcher;
    };
    interface Layer {
      readonly parent: Layer | null;
      readonly directory: string;
      readonly canonical: string;
      readonly git: string | null;
      readonly excludes: readonly (string | null)[];
      readonly sources: readonly RuleSource[];
      readonly ig: PathMatcher;
      readonly requestedSources: readonly RuleSource[];
      readonly requestedIg: PathMatcher;
    }
    const layers = new Map<string, Layer>();
    let gitLayer:
      | (Layer & { readonly gitTop: string; readonly bytes: readonly (string | null)[] })
      | undefined;
    const gitLayerFor = (top: string, gitTop: string, bytes: readonly (string | null)[]): Layer => {
      if (gitLayer?.gitTop === gitTop && sameInputs(gitLayer.bytes, bytes)) return gitLayer;
      const patterns = bytes.flatMap((value) => (value === null ? [] : parseIgnorePatterns(value)));
      patterns.push('.git');
      const sources = [{ directory: foldersBetween(top, gitTop).join('/'), patterns }];
      const ig = matcherFor(sources, top);
      gitLayer = {
        gitTop,
        bytes,
        parent: null,
        directory: '',
        canonical: top,
        git: null,
        excludes: [],
        sources,
        ig,
        requestedSources: sources,
        requestedIg: ig,
      };
      return gitLayer;
    };
    interface Resolution {
      readonly foldersAbove: readonly string[];
      readonly layer: Layer;
      readonly requested: string;
      readonly inputs: readonly FolderInput[];
    }
    const ignoredAt = (layer: Layer, requested: string, requestedPath: string) => {
      const { ig, requestedIg } = layer;
      const storedPath = `${layer.directory}${requestedPath.slice(requested.length)}`;
      if (requestedIg !== ig)
        return requestedIg.ignoresCanonical(requestedPath) || ig.ignoresCanonical(storedPath);
      if (ig.ignores(requestedPath)) return true;
      return storedPath !== requestedPath && ig.ignoresCanonical(storedPath);
    };
    const resolve = (folder: string): Resolution => {
      const known = reads?.resolutions.get(folder);
      if (known !== undefined) return known;
      const { top: gitTop, excludeFiles } = currentGitRules();
      const top = isWithinDir(gitTop, root) ? root : gitTop;
      const gitBytes = excludeFiles.map((path) => readFile(path));
      let layer = gitLayerFor(top, gitTop, gitBytes);
      let requested = '';
      const inputs: FolderInput[] = [];
      const foldersAbove = foldersBetween(top, root);
      const segments = folder === '' ? foldersAbove : [...foldersAbove, ...folder.split('/')];
      const directories = [
        '',
        ...segments.map((_, index) => segments.slice(0, index + 1).join('/')),
      ];
      for (const [depth, directory] of directories.entries()) {
        if (directory !== '' && ignoredAt(layer, requested, `${directory}/`)) break;
        const isAbove = depth < foldersAbove.length;
        let resolved: Directory;
        let excludeFiles: readonly string[] = [];
        try {
          resolved = canonicalPath(
            directory === ''
              ? top
              : join(layer.canonical, directory.slice(directory.lastIndexOf('/') + 1)),
          );
          const { canonical } = resolved;
          inputs.push(canonical, resolved.spelling);
          if (!isAbove && isRelativePathOutsideRoot(relative(root, canonical), 'native')) break;
          if (
            opts.includeGitExcludes !== false &&
            depth > foldersAbove.length &&
            lstatSync(join(canonical, '.git'), { throwIfNoEntry: false }) !== undefined
          )
            excludeFiles = nestedExcludeFiles(canonical, root, skippedRepositories);
        } catch (error) {
          if (DIRECTORY_GONE_ERRNOS.some((code) => code === boundedErrnoCode(error))) {
            inputs.push(DIRECTORY_MISSING);
            break;
          }
          if (
            (error instanceof IgnoreFileReadError ||
              IGNORE_POLICY_UNAVAILABLE_ERRNOS.some((code) => code === boundedErrnoCode(error))) &&
            skipsUnreadable(error)
          ) {
            inputs.push(DIRECTORY_UNREADABLE);
            break;
          }
          throw error;
        }
        const { canonical } = resolved;
        const policyDirectory =
          directory === ''
            ? ''
            : layer.directory === ''
              ? resolved.spelling
              : `${layer.directory}/${resolved.spelling}`;
        const git =
          isAbove && canonical === home
            ? null
            : (readFile(join(canonical, IGNORE_FILE), () => readFolderIgnoreFile(canonical)) ??
              opts.retainedIgnoreFile?.(canonical) ??
              null);
        const excludes = excludeFiles.map((path) => {
          try {
            return readFile(path);
          } catch (error) {
            if (!(error instanceof IgnoreFileReadError)) throw error;
            throw new NestedGitIgnoreError(toContentSeparators(relative(root, canonical)), {
              reason: 'unreadable',
              file: 'an ignore file',
              code: boundedErrnoCode(error),
            });
          }
        });
        inputs.push(...excludes, git);
        const cached = layers.get(directory);
        layers.delete(directory);
        if (
          cached !== undefined &&
          cached.parent === layer &&
          cached.directory === policyDirectory &&
          cached.canonical === canonical &&
          sameInputs(cached.excludes, excludes) &&
          cached.git === git
        ) {
          layer = cached;
        } else {
          const rules = excludes.flatMap((file) => parseIgnorePatterns(file ?? ''));
          const added = git === null ? [] : parseIgnorePatterns(git);
          const extend = (base: readonly RuleSource[], ig: PathMatcher, anchor: string) => {
            if (added.length === 0 && rules.length === 0) return { sources: base, ig };
            const sources = [...base];
            if (rules.length > 0)
              sources.push({ directory: anchor, patterns: rules, repository: true });
            if (added.length > 0) sources.push({ directory: anchor, patterns: added });
            return { sources, ig: matcherFor(sources, top) };
          };
          const stored = extend(layer.sources, layer.ig, policyDirectory);
          const requestedFrame =
            directory === policyDirectory
              ? stored
              : extend(layer.requestedSources, layer.requestedIg, directory);
          layer = {
            parent: layer,
            directory: policyDirectory,
            canonical,
            git,
            excludes,
            sources: stored.sources,
            ig: stored.ig,
            requestedSources: requestedFrame.sources,
            requestedIg: requestedFrame.ig,
          };
        }
        requested = directory;
        layers.set(directory, layer);
        if (layers.size > 128) {
          const oldest = layers.keys().next();
          if (!oldest.done) layers.delete(oldest.value);
        }
      }
      inputs.push(GIT_EXCLUDES, ...gitBytes);
      const resolution = { foldersAbove, layer, requested, inputs };
      reads?.resolutions.set(folder, resolution);
      return resolution;
    };
    const read = (path: string) => {
      const slash = path.lastIndexOf('/');
      const { foldersAbove, layer, requested } = resolve(slash < 0 ? '' : path.slice(0, slash));
      return ignoredAt(layer, requested, [...foldersAbove, path].join('/'));
    };
    const policyUnavailable = (error: unknown): never => {
      if (error instanceof IgnorePolicyUnavailableError) throw error;
      if (
        error instanceof Error &&
        'code' in error &&
        typeof error.code === 'string' &&
        IGNORE_POLICY_UNAVAILABLE_ERRNOS.some((code) => code === error.code)
      )
        throw new IgnorePolicyUnavailableError('Ignore policy could not be read', {
          cause:
            error instanceof IgnoreFileReadError && error.cause instanceof Error
              ? error.cause
              : error,
        });
      throw error;
    };
    return {
      read(path) {
        try {
          return read(path);
        } catch (error) {
          return policyUnavailable(error);
        }
      },
      folderInputs(folder) {
        try {
          return resolve(folder).inputs;
        } catch (error) {
          return policyUnavailable(error);
        }
      },
      readPolicyOnce(decide) {
        if (reads !== null) return decide();
        reads = newReads();
        try {
          return decide();
        } finally {
          reads = null;
        }
      },
      wasReadAsIgnoreFile: (path) => reads?.files.has(join(opts.contentDir, path)) === true,
      forkSnapshot: () => createReader(true),
    };
  };
  return createReader(false);
}

export function createContentFilter(
  opts: ContentFilterOptions & { liveIgnoreFiles: true },
): LiveContentFilter;
export function createContentFilter(opts: ContentFilterOptions): ContentFilter;
export function createContentFilter(opts: ContentFilterOptions): ContentFilter {
  if (!opts.liveIgnoreFiles) return createContentFilterWithReader(opts, null);
  const nativeOptions = {
    ...opts,
    projectDir: realpathSync.native(opts.projectDir),
    contentDir: realpathSync.native(opts.contentDir),
  };
  return createContentFilterWithReader(nativeOptions, createLiveIgnoreReader(nativeOptions));
}

interface FolderVerdicts {
  readonly folder: string;
  readonly token: readonly FolderInput[];
  readonly excluded: Map<string, boolean>;
}

interface RegularFileVerdicts {
  readonly folders: Map<string, FolderVerdicts>;
  size: number;
}

const MAX_REMEMBERED_VERDICTS = 1 << 18;

function sameInputs(a: readonly FolderInput[], b: readonly FolderInput[]): boolean {
  return a.length === b.length && a.every((input, index) => input === b[index]);
}

function createContentFilterWithReader(
  opts: ContentFilterOptions,
  liveIgnore: LiveIgnoreReader | null,
  snapshot?: { readonly verdicts: RegularFileVerdicts | undefined },
): LiveContentFilter {
  const { projectDir: brainDir, contentDir, onAfterRebuild, singleDocRelPath } = opts;
  const secretPrefix = secretPathPrefix(contentDir);
  const includeAssets = opts.includeAssets ?? true;
  const textOnlyDocuments = opts.textOnlyDocuments === true;
  let inPlaceSkillDirs: ReadonlySet<string> = opts.inPlaceSkillDirs ?? new Set();
  const skillRescan = createSkillRescanReporter();
  const skillRootPaths: ReadonlySet<string> = opts.skillRootPaths ?? new Set();
  const descendantBrains = createDescendantBrainGate(
    contentDir,
    singleDocRelPath,
    opts.excludedRoots,
  );

  const contentRelPrefix = toContentSeparators(relative(brainDir, contentDir));
  const contentOutsideBrain = isOutsideIgnoreScope(contentRelPrefix);

  let ig: IgnoreMatcher;
  let rootIgnorePatterns: string[];
  let watcherIgnoreGlobs: string[];
  let lastPatternCount = 0;
  let lastNestedFileCount = 0;
  let lastBytes = 0;

  function buildPatternState(): {
    patternCount: number;
    nestedFileCount: number;
    bytes: number;
  } {
    const newIg = createIgnoreMatcher(opts.normalizeIgnorePaths, { root: brainDir });

    newIg.add(['.git']);

    if (liveIgnore !== null || opts.includeIgnoreRules === false) {
      ig = newIg;
      rootIgnorePatterns = [];
      watcherIgnoreGlobs = [];
      return { patternCount: 0, nestedFileCount: 0, bytes: 0 };
    }

    const bytesAcc = { value: 0 };
    const newRootPatterns =
      opts.includeGitExcludes === false ? [] : loadGitExcludeSources(brainDir, bytesAcc);
    newRootPatterns.push(...parseAndCountPatterns(readFolderIgnoreFile(brainDir), bytesAcc));
    newIg.add(newRootPatterns);
    const nestedFileCount = loadNestedIgnoreFiles(
      contentDir,
      brainDir,
      newIg,
      bytesAcc,
      opts.includeGitExcludes !== false,
      contentOutsideBrain ? '' : contentRelPrefix,
    );

    const newWatcherGlobs = buildWatcherIgnoreGlobs(newRootPatterns);

    ig = newIg;
    rootIgnorePatterns = newRootPatterns;
    watcherIgnoreGlobs = newWatcherGlobs;
    lastPatternCount = newRootPatterns.length;
    lastNestedFileCount = nestedFileCount;
    lastBytes = bytesAcc.value;

    return {
      patternCount: lastPatternCount,
      nestedFileCount: lastNestedFileCount,
      bytes: lastBytes,
    };
  }

  buildPatternState();

  const dirCount = new Map<string, number>();

  function isIgnored(relativePath: string): boolean {
    if (contentOutsideBrain) return false;
    const brainRelPath = contentRelPrefix ? `${contentRelPrefix}/${relativePath}` : relativePath;
    if (isRelativePathOutsideRoot(brainRelPath, 'posix')) return true;
    if (hasDotsOnlyLeadingSegment(brainRelPath) || opts.includeIgnoreRules === false) return false;
    return liveIgnore === null ? ig.ignores(brainRelPath) : liveIgnore.read(brainRelPath);
  }

  const refreshDirCount = (): void => {
    if (singleDocRelPath !== undefined || liveIgnore !== null) return;
    populateDirCount(contentDir, '', isIgnored, dirCount);
  };

  refreshDirCount();

  function isReservedPath(relativePath: string): boolean {
    return isReservedForUserTree(relativePath);
  }

  function isPathIgnored(relativePath: string, opts?: ContentFilterPathReadOpts): boolean {
    const floor = decideAlwaysWithheld(
      relativePath,
      (p) => isInPlaceSkillFile(p, inPlaceSkillDirs) && !isIgnored(p),
      opts?.readHead ?? secretFileHeadAt(contentDir, relativePath),
      secretPrefix,
    );
    if (floor.decided) return floor.withheld;
    if (opts?.bypassFilters) return false;
    return isRejectedByConfigurableRules(relativePath);
  }

  function isRejectedByConfigurableRules(relativePath: string): boolean {
    for (const segment of relativePath.split('/')) {
      if (isBuiltinSkipDirName(segment)) return true;
    }

    if (contentOutsideBrain) return false;
    return isIgnored(relativePath);
  }

  const companionManifests = new Map<string, boolean>();
  const companionHasManifest = (document: string): boolean => {
    const known = companionManifests.get(document);
    if (known !== undefined) return known;
    const found = !isIgnored(document) && hasExactSkillManifest(contentDir, document);
    if (snapshot) companionManifests.set(document, found);
    return found;
  };
  const companionHasManifestAsync = async (document: string): Promise<boolean> => {
    const known = companionManifests.get(document);
    if (known !== undefined) return known;
    const found = !isIgnored(document) && (await probeSkillManifest(contentDir, document));
    if (snapshot) companionManifests.set(document, found);
    return found;
  };
  const skillManifestCandidates = (relativePath: string): string[] =>
    skillCompanionDocumentPaths(relativePath).filter(
      (document) => !skillDescendantIsSkipped(relativePath, document.slice(0, -'/SKILL.md'.length)),
    );
  const mayBeSkillFolderFile = (relativePath: string, opts?: FileHeadReadOpts): boolean =>
    snapshot !== undefined || !isPathIgnored(relativePath, opts);
  const admitsSkillFolderFile = (relativePath: string, opts?: FileHeadReadOpts): boolean =>
    (snapshot === undefined || !isPathIgnored(relativePath, opts)) &&
    !isSecretPath(
      secretPrefix + relativePath,
      opts?.readHead ?? secretFileHeadAt(contentDir, relativePath),
    ) &&
    !isReservedForUserTree(relativePath) &&
    !isIgnored(relativePath) &&
    !descendantBrains.isInside(relativePath, false);

  const verdicts: RegularFileVerdicts | undefined =
    snapshot === undefined && liveIgnore !== null ? { folders: new Map(), size: 0 } : undefined;
  const checkedFolders = new Map<string, FolderVerdicts | null>();
  let skillDirsInput: string | undefined;
  const folderInputs = (reader: LiveIgnoreReader, folder: string): readonly FolderInput[] => {
    skillDirsInput ??= [...inPlaceSkillDirs].sort().join('\n');
    const brainFolder = contentRelPrefix
      ? folder === ''
        ? contentRelPrefix
        : `${contentRelPrefix}/${folder}`
      : folder;
    return [
      skillDirsInput,
      descendantBrains.isInside(folder, false),
      ...(contentOutsideBrain ? [] : reader.folderInputs(brainFolder)),
    ];
  };
  const folderVerdicts = (relativePath: string): FolderVerdicts | null => {
    const store = snapshot?.verdicts;
    if (store === undefined || liveIgnore === null) return null;
    const slash = relativePath.lastIndexOf('/');
    const folder = slash < 0 ? '' : relativePath.slice(0, slash);
    const checked = checkedFolders.get(folder);
    if (checked !== undefined) return checked;
    let inputs: readonly FolderInput[];
    try {
      inputs = folderInputs(liveIgnore, folder);
    } catch {
      checkedFolders.set(folder, null);
      return null;
    }
    const known = store.folders.get(folder);
    const current =
      known !== undefined && sameInputs(known.token, inputs)
        ? known
        : { folder, token: inputs, excluded: new Map<string, boolean>() };
    if (current !== known) {
      if (known !== undefined) store.size -= known.excluded.size;
      store.folders.set(folder, current);
    }
    checkedFolders.set(folder, current);
    return current;
  };
  const rememberVerdict = (entry: FolderVerdicts, relativePath: string, verdict: boolean) => {
    const store = snapshot?.verdicts;
    if (store === undefined) return;
    if (store.size >= MAX_REMEMBERED_VERDICTS) {
      store.folders.clear();
      store.size = 0;
    }
    if (store.folders.get(entry.folder) !== entry) return;
    entry.excluded.set(relativePath, verdict);
    store.size++;
  };

  function decideExcluded(
    relativePath: string,
    opts: ContentFilterFileReadOpts | undefined,
    readHead: ReadFileHead,
  ): boolean {
    if (isReservedPath(relativePath)) return true;

    if (isSecretPath(secretPrefix + relativePath, readHead)) return true;

    if (descendantBrains.isInside(relativePath, opts?.regularFile === true)) return true;

    if (
      !opts?.bypassFilters &&
      isUnderAnySkillRoot(relativePath, skillRootPaths) &&
      !isInPlaceSkillFile(relativePath, inPlaceSkillDirs)
    ) {
      return true;
    }

    if (
      !opts?.bypassFilters &&
      (isSkillContentFile(relativePath) ||
        (isInPlaceSkillFile(relativePath, inPlaceSkillDirs) && !isIgnored(relativePath)))
    ) {
      if (singleDocRelPath !== undefined) return relativePath !== singleDocRelPath;
      if (isSupportedDocFile(relativePath)) return false;
      if (textOnlyDocuments && isTextDocumentName(relativePath)) return false;
      if (!includeAssets) return true;
      const ext = extname(relativePath).slice(1).toLowerCase();
      return !LINKABLE_ASSET_EXTENSIONS.has(ext);
    }

    if (pathHasAlwaysSkipSegment(relativePath, opts?.showOk)) return true;

    if (isAlwaysSkipFile(relativePath)) return true;

    if (singleDocRelPath !== undefined) return relativePath !== singleDocRelPath;

    if (opts?.bypassFilters) return false;

    if (isRejectedByConfigurableRules(relativePath)) return true;

    if (isSupportedDocFile(relativePath)) return false;

    if (textOnlyDocuments && isTextDocumentName(relativePath)) return false;

    if (!includeAssets) return true;

    if (isDefaultAttachmentFolderAsset(relativePath, (dir) => (dirCount.get(dir) ?? 0) > 0))
      return false;

    const ext = extname(relativePath).slice(1).toLowerCase();
    if (LINKABLE_ASSET_EXTENSIONS.has(ext)) {
      const dir = dirname(relativePath);
      const normalizedDir = dir === '.' ? '' : dir;
      if ((dirCount.get(normalizedDir) ?? 0) > 0) return false;
    }

    return true;
  }

  let rebuildInFlight: Promise<RebuildResult> | null = null;
  let rebuildTrailing: Promise<RebuildResult> | null = null;

  const filter: LiveContentFilter = {
    readPolicyOnce: (decide) =>
      liveIgnore === null ? decide() : liveIgnore.readPolicyOnce(decide),
    isPhysicalReadExcluded(relativePath: string, directory: boolean): boolean {
      const view =
        liveIgnore === null
          ? filter
          : createContentFilterWithReader(
              { ...opts, inPlaceSkillDirs },
              liveIgnore.forkSnapshot(),
              { verdicts },
            );
      return isPhysicalReadExcluded(view, relativePath, directory);
    },
    isNestedBrainPath: descendantBrains.isInside,
    createDiscoverySnapshot() {
      const reader = liveIgnore?.forkSnapshot();
      const view =
        reader === undefined
          ? filter
          : createContentFilterWithReader({ ...opts, inPlaceSkillDirs }, reader, { verdicts });
      return {
        wasReadAsIgnoreFile: (path) => reader?.wasReadAsIgnoreFile(path) === true,
        isNestedBrainPath: view.isNestedBrainPath,
        isExcluded: view.isExcluded,
        isDirExcluded: view.isDirExcluded,
        isPathIgnored: view.isPathIgnored,
        isSkillFolderFile: view.isSkillFolderFile,
        isSkillFolderFileAsync: view.isSkillFolderFileAsync,
        isExcludedByIgnoreFiles: view.isExcludedByIgnoreFiles,
      };
    },
    isExcluded(relativePath: string, opts?: ContentFilterFileReadOpts): boolean {
      const head = secretFileHeadAt(contentDir, relativePath);
      const folder =
        opts?.regularFile === true && opts.bypassFilters !== true && opts.showOk !== true
          ? folderVerdicts(relativePath)
          : null;
      if (folder === null) return decideExcluded(relativePath, opts, head);
      const known = folder.excluded.get(relativePath);
      if (known !== undefined) return known;
      let headRead = false;
      const verdict = decideExcluded(relativePath, opts, () => {
        headRead = true;
        return head();
      });
      if (!headRead) rememberVerdict(folder, relativePath, verdict);
      return verdict;
    },

    isDirExcluded(relativePath: string, opts?: ContentFilterDirectoryReadOpts): boolean {
      if (pathHasSecretBearingDirSegment(secretPrefix + relativePath)) return true;
      if (descendantBrains.isInside(relativePath, false)) return true;
      if (
        !opts?.bypassFilters &&
        (isSkillContentAncestorDir(relativePath) ||
          isInPlaceSkillAncestorDir(relativePath, inPlaceSkillDirs))
      )
        return false;
      if (pathHasAlwaysSkipSegment(relativePath, opts?.showOk)) return true;
      if (singleDocRelPath !== undefined) {
        return !isSingleDocAncestorDir(relativePath, singleDocRelPath);
      }
      if (opts?.bypassFilters) return false;
      for (const segment of relativePath.split('/')) {
        if (isBuiltinSkipDirName(segment)) return true;
      }
      if (contentOutsideBrain) return false;
      if (opts?.symbolicLink && isIgnored(relativePath)) return true;
      return isIgnored(`${relativePath}/`);
    },

    isPathIgnored,

    isUnderSkillRoot(relativePath: string): boolean {
      return isUnderAnySkillRoot(relativePath, skillRootPaths);
    },

    isSkillFolderFile(relativePath: string, opts?: FileHeadReadOpts): boolean {
      return (
        mayBeSkillFolderFile(relativePath, opts) &&
        skillManifestCandidates(relativePath).some(companionHasManifest) &&
        admitsSkillFolderFile(relativePath, opts)
      );
    },

    async isSkillFolderFileAsync(relativePath: string): Promise<boolean> {
      if (!mayBeSkillFolderFile(relativePath)) return false;
      for (const document of skillManifestCandidates(relativePath))
        if (await companionHasManifestAsync(document)) return admitsSkillFolderFile(relativePath);
      return false;
    },

    isExcludedByIgnoreFiles(relativePath: string, opts?: IgnoreFileReadOpts): boolean {
      if (!opts?.includeBuiltinPaths && relativePath.split('/').some(isBuiltinSkipDirName))
        return false;
      if (contentOutsideBrain) return false;
      return isIgnored(relativePath);
    },

    getWatcherIgnoreGlobs(): string[] {
      return watcherIgnoreGlobs;
    },

    incrementMdDir(dir: string): void {
      const normalizedDir = dir === '.' ? '' : dir;
      dirCount.set(normalizedDir, (dirCount.get(normalizedDir) ?? 0) + 1);
    },

    decrementMdDir(dir: string): void {
      const normalizedDir = dir === '.' ? '' : dir;
      const current = dirCount.get(normalizedDir) ?? 0;
      if (current <= 1) {
        dirCount.delete(normalizedDir);
      } else {
        dirCount.set(normalizedDir, current - 1);
      }
    },

    rebuildDirCount(): void {
      const prev = new Map(dirCount);
      dirCount.clear();
      try {
        refreshDirCount();
      } catch (err) {
        for (const [k, v] of prev) dirCount.set(k, v);
        log.warn(
          { err: err instanceof Error ? err : new Error(String(err)) },
          'content-filter rebuildDirCount walk failed — retaining previous counts',
        );
      }
    },

    refreshInPlaceSkillDirs(): void {
      if (!opts.rescanInPlaceSkillDirs) return;
      try {
        inPlaceSkillDirs = opts.rescanInPlaceSkillDirs(inPlaceSkillDirs);
        skillRescan.succeeded();
      } catch (err) {
        skillRescan.failed(err);
      }
    },

    inPlaceSkillDirsFingerprint(): string {
      return [...inPlaceSkillDirs].sort().join('\n');
    },

    peekFreshInPlaceSkillDirsFingerprint(): string {
      if (!opts.rescanInPlaceSkillDirs) return [...inPlaceSkillDirs].sort().join('\n');
      try {
        return [...opts.rescanInPlaceSkillDirs(inPlaceSkillDirs)].sort().join('\n');
      } catch {
        return [...inPlaceSkillDirs].sort().join('\n');
      }
    },

    async rebuildIgnorePatterns(): Promise<RebuildResult> {
      const startRun = (runOnce: () => Promise<RebuildResult>): Promise<RebuildResult> => {
        rebuildInFlight = runOnce().finally(() => {
          rebuildInFlight = null;
        });
        return rebuildInFlight;
      };
      const runRebuild = async (): Promise<RebuildResult> => {
        descendantBrains.reset();
        if (opts.rescanInPlaceSkillDirs) {
          try {
            inPlaceSkillDirs = opts.rescanInPlaceSkillDirs(inPlaceSkillDirs);
            skillRescan.succeeded();
          } catch (err) {
            skillRescan.failed(err);
          }
        }

        const prevIg = ig;
        const prevRootPatterns = rootIgnorePatterns;
        const prevWatcherGlobs = watcherIgnoreGlobs;
        const prevPatternCount = lastPatternCount;
        const prevNestedFileCount = lastNestedFileCount;
        const prevBytes = lastBytes;

        const startedAt = Date.now();

        return withSpan('config.ignore.rebuild', { attributes: {} }, async (span) => {
          try {
            const counts = buildPatternState();
            dirCount.clear();
            if (singleDocRelPath === undefined && liveIgnore === null) {
              await populateDirCountYielding(contentDir, isIgnored, dirCount);
            }

            const durationMs = Date.now() - startedAt;
            span.setAttributes({
              'ok.ignore.pattern_count': counts.patternCount,
              'ok.ignore.nested_file_count': counts.nestedFileCount,
              'ok.ignore.bytes': counts.bytes,
            });
            log.info(
              {
                patternCount: counts.patternCount,
                nestedFileCount: counts.nestedFileCount,
                bytes: counts.bytes,
                durationMs,
              },
              'content-filter rebuild succeeded',
            );

            if (onAfterRebuild) {
              try {
                onAfterRebuild();
              } catch (err) {
                log.warn(
                  { err: err instanceof Error ? err : new Error(String(err)) },
                  'content-filter onAfterRebuild callback threw — derived views may be stale',
                );
              }
            }

            return {
              ok: true as const,
              patternCount: counts.patternCount,
              nestedFileCount: counts.nestedFileCount,
              bytes: counts.bytes,
              durationMs,
            };
          } catch (err) {
            ig = prevIg;
            rootIgnorePatterns = prevRootPatterns;
            watcherIgnoreGlobs = prevWatcherGlobs;
            lastPatternCount = prevPatternCount;
            lastNestedFileCount = prevNestedFileCount;
            lastBytes = prevBytes;
            dirCount.clear();
            try {
              refreshDirCount();
            } catch (rollbackErr) {
              log.warn(
                {
                  err: rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr)),
                },
                'content-filter rollback dirCount re-walk failed — sibling-asset counts may be stale until next rebuild',
              );
            }

            const message = err instanceof Error ? err.message : String(err);
            log.warn(
              { err: err instanceof Error ? err : new Error(message) },
              'content-filter rebuild failed — rolled back to previous state',
            );
            return { ok: false as const, error: { message } };
          }
        });
      };
      if (rebuildInFlight !== null) {
        if (rebuildTrailing === null) {
          rebuildTrailing = rebuildInFlight
            .catch(() => null)
            .then(() => {
              rebuildTrailing = null;
              return startRun(runRebuild);
            });
        }
        return rebuildTrailing;
      }
      return startRun(runRebuild);
    },
  };
  return filter;
}

const YIELD_EVERY_DIRS = 50;
async function populateDirCountYielding(
  dir: string,
  isIgnored: (path: string) => boolean,
  dirCount: Map<string, number>,
): Promise<void> {
  const stack: Array<{ dir: string; relPath: string }> = [{ dir, relPath: '' }];
  let sinceYield = 0;
  while (stack.length > 0) {
    const { dir: cur, relPath } = stack.pop() as { dir: string; relPath: string };
    sinceYield += 1;
    if (sinceYield >= YIELD_EVERY_DIRS) {
      sinceYield = 0;
      await new Promise((resolve) => setImmediate(resolve));
    }
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch (err) {
      log.warn({ dir: cur, err }, `Failed to read directory for dir-count: ${cur}`);
      continue;
    }
    for (const entry of entries) {
      const childRel = relPath ? `${relPath}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (isBuiltinSkipDirName(entry.name)) continue;
        if (isIgnored(`${childRel}/`)) continue;
        stack.push({ dir: join(cur, entry.name), relPath: childRel });
      } else if (entry.isFile() && isSupportedDocFile(entry.name) && !isIgnored(childRel)) {
        dirCount.set(relPath, (dirCount.get(relPath) ?? 0) + 1);
      }
    }
  }
}

function populateDirCount(
  dir: string,
  relPath: string,
  isIgnored: (path: string) => boolean,
  dirCount: Map<string, number>,
): void {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    log.warn({ dir, err }, `Failed to read directory for dir-count: ${dir}`);
    return;
  }
  for (const entry of entries) {
    const childRel = relPath ? `${relPath}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (isBuiltinSkipDirName(entry.name)) continue;
      if (isIgnored(`${childRel}/`)) continue;
      populateDirCount(join(dir, entry.name), childRel, isIgnored, dirCount);
    } else if (entry.isFile() && isSupportedDocFile(entry.name) && !isIgnored(childRel)) {
      dirCount.set(relPath, (dirCount.get(relPath) ?? 0) + 1);
    }
  }
}

function trimIgnoreLineEnd(line: string): string {
  let end = line.endsWith('\r') ? line.length - 1 : line.length;
  while (line[end - 1] === ' ') end--;
  if (end === line.length || line[end] !== ' ') return line.slice(0, end);
  let start = end;
  while (line[start - 1] === '\\') start--;
  return line.slice(0, end + ((end - start) % 2));
}

export function compileIgnoreFile(content: string, directory: string): (path: string) => boolean {
  const matcher = createIgnoreMatcher(true);
  matcher.add(parseIgnorePatterns(content), directory);
  return matcher.ignores;
}

function parseIgnorePatterns(content: string): string[] {
  return content
    .replace(/^\uFEFF/, '')
    .split('\n')
    .map(trimIgnoreLineEnd)
    .filter(
      (line) =>
        line !== '' && line !== '!' && line !== '/' && line !== '!/' && !line.startsWith('#'),
    );
}

function handleDirectoryReadFailure(
  dir: string,
  scope: string,
  ig: IgnoreMatcher,
  err: unknown,
): void {
  const code = boundedErrnoCode(err);
  if (scope && (code === 'EACCES' || code === 'EPERM')) ig.add(['*'], scope);
  else if (scope && code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
  log.warn({ dir, err }, `Failed to read directory ${dir}`);
}

function loadNestedIgnoreFiles(
  dir: string,
  brainDir: string,
  ig: IgnoreMatcher,
  bytesAcc: { value: number },
  includeGitExcludes: boolean,
  scope = '',
): number {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    handleDirectoryReadFailure(dir, scope, ig, err);
    return 0;
  }

  let count = 0;
  if (scope) {
    if (includeGitExcludes && entries.some((entry) => entry.name === '.git')) {
      const rules = nestedExcludeFiles(dir, brainDir).flatMap((path) =>
        parseAndCountPatterns(readIgnoreFile(path), bytesAcc),
      );
      ig.add(rules, scope, true);
    }
    const content = readFolderIgnoreFile(dir);
    if (content !== null) {
      ig.add(parseAndCountPatterns(content, bytesAcc), scope);
      count++;
    }
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;

    if (isBuiltinSkipDirName(entry.name)) continue;

    const dirPath = join(dir, entry.name);
    const relToBrain = toContentSeparators(relative(brainDir, dirPath));

    if (isOutsideIgnoreScope(relToBrain)) continue;

    if (ig.ignores(`${relToBrain}/`)) continue;

    count += loadNestedIgnoreFiles(dirPath, brainDir, ig, bytesAcc, includeGitExcludes, relToBrain);
  }

  return count;
}

async function initContentDirStateAsync(
  dir: string,
  relPath: string,
  brainDir: string,
  ig: IgnoreMatcher,
  contentRelPrefix: string,
  contentOutsideBrain: boolean,
  includeGitExcludes: boolean,
  dirCount: Map<string, number>,
): Promise<void> {
  const scope = contentOutsideBrain ? '' : toContentSeparators(relative(brainDir, dir));
  if (relPath && scope && (isOutsideIgnoreScope(scope) || ig.ignores(`${scope}/`))) return;

  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    handleDirectoryReadFailure(dir, scope, ig, err);
    return;
  }

  if (scope) {
    if (includeGitExcludes && entries.some((entry) => entry.name === '.git')) {
      const files = await Promise.all(nestedExcludeFiles(dir, brainDir).map(readIgnoreFileAsync));
      ig.add(
        files.flatMap((file) => parseIgnorePatterns(file ?? '')),
        scope,
        true,
      );
    }
    const content = await readFolderIgnoreFileAsync(dir);
    if (content !== null) ig.add(parseIgnorePatterns(content), scope);
  }

  for (const entry of entries) {
    const childRel = relPath ? `${relPath}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      if (isBuiltinSkipDirName(entry.name)) continue;

      await initContentDirStateAsync(
        join(dir, entry.name),
        childRel,
        brainDir,
        ig,
        contentRelPrefix,
        contentOutsideBrain,
        includeGitExcludes,
        dirCount,
      );
    } else if (entry.isFile() && isSupportedDocFile(entry.name)) {
      if (!contentOutsideBrain) {
        const brainRelPath = contentRelPrefix ? `${contentRelPrefix}/${childRel}` : childRel;
        if (ig.ignores(brainRelPath)) continue;
      }
      dirCount.set(relPath, (dirCount.get(relPath) ?? 0) + 1);
    }
  }
}

export async function createContentFilterAsync(opts: ContentFilterOptions): Promise<ContentFilter> {
  if (opts.liveIgnoreFiles || opts.includeIgnoreRules === false) return createContentFilter(opts);
  const { projectDir: brainDir, contentDir, onAfterRebuild, singleDocRelPath } = opts;
  const secretPrefix = secretPathPrefix(contentDir);
  const includeAssets = opts.includeAssets ?? true;
  const textOnlyDocuments = opts.textOnlyDocuments === true;
  let inPlaceSkillDirs: ReadonlySet<string> = opts.inPlaceSkillDirs ?? new Set();
  const skillRescan = createSkillRescanReporter();
  const skillRootPaths: ReadonlySet<string> = opts.skillRootPaths ?? new Set();
  const descendantBrains = createDescendantBrainGate(
    contentDir,
    singleDocRelPath,
    opts.excludedRoots,
  );

  const contentRelPrefix = toContentSeparators(relative(brainDir, contentDir));
  const contentOutsideBrain = isOutsideIgnoreScope(contentRelPrefix);

  let ig = createIgnoreMatcher(opts.normalizeIgnorePaths);
  let watcherIgnoreGlobs: string[] = [];
  let lastPatternCount = 0;

  const dirCount = new Map<string, number>();

  const refreshDirCount = (): void => {
    if (singleDocRelPath !== undefined) return;
    populateDirCount(contentDir, '', isIgnored, dirCount);
  };

  function isIgnored(relativePath: string): boolean {
    if (contentOutsideBrain) return false;
    const brainRelPath = contentRelPrefix ? `${contentRelPrefix}/${relativePath}` : relativePath;
    if (isRelativePathOutsideRoot(brainRelPath, 'posix')) return true;
    if (hasDotsOnlyLeadingSegment(brainRelPath)) return false;
    return ig.ignores(brainRelPath);
  }

  function isReservedPath(relativePath: string): boolean {
    return isReservedForUserTree(relativePath);
  }
  function isPathIgnored(relativePath: string, opts?: ContentFilterPathReadOpts): boolean {
    const floor = decideAlwaysWithheld(
      relativePath,
      (p) => isInPlaceSkillFile(p, inPlaceSkillDirs) && !isIgnored(p),
      opts?.readHead ?? secretFileHeadAt(contentDir, relativePath),
      secretPrefix,
    );
    if (floor.decided) return floor.withheld;
    if (opts?.bypassFilters) return false;
    return isRejectedByConfigurableRules(relativePath);
  }

  function isRejectedByConfigurableRules(relativePath: string): boolean {
    for (const segment of relativePath.split('/')) {
      if (isBuiltinSkipDirName(segment)) return true;
    }
    if (contentOutsideBrain) return false;
    return isIgnored(relativePath);
  }

  async function buildAndSwapPatternState(): Promise<void> {
    const newIg = createIgnoreMatcher(opts.normalizeIgnorePaths, { root: brainDir });
    newIg.add(['.git']);
    const bytesAcc = { value: 0 };
    const newRootPatterns =
      opts.includeGitExcludes === false ? [] : await loadGitExcludeSourcesAsync(brainDir, bytesAcc);
    newRootPatterns.push(
      ...parseAndCountPatterns(await readFolderIgnoreFileAsync(brainDir), bytesAcc),
    );
    newIg.add(newRootPatterns);

    if (singleDocRelPath !== undefined && contentRelPrefix && !contentOutsideBrain) {
      const content = await readFolderIgnoreFileAsync(contentDir);
      if (content !== null) newIg.add(parseIgnorePatterns(content), contentRelPrefix);
    }

    const newDirCount = new Map<string, number>();
    if (singleDocRelPath === undefined) {
      await initContentDirStateAsync(
        contentDir,
        '',
        brainDir,
        newIg,
        contentRelPrefix,
        contentOutsideBrain,
        opts.includeGitExcludes !== false,
        newDirCount,
      );
    }

    ig = newIg;
    watcherIgnoreGlobs = buildWatcherIgnoreGlobs(newRootPatterns);
    lastPatternCount = newRootPatterns.length;
    dirCount.clear();
    for (const [k, v] of newDirCount) dirCount.set(k, v);
  }

  await buildAndSwapPatternState();

  let rebuildInFlight: Promise<RebuildResult> | null = null;
  let rebuildTrailing: Promise<RebuildResult> | null = null;

  return {
    isExcluded(relativePath: string, opts?: ContentFilterFileReadOpts): boolean {
      if (isReservedPath(relativePath)) return true;
      if (isSecretPath(secretPrefix + relativePath, secretFileHeadAt(contentDir, relativePath)))
        return true;
      if (descendantBrains.isInside(relativePath, opts?.regularFile === true)) return true;

      if (
        !opts?.bypassFilters &&
        isUnderAnySkillRoot(relativePath, skillRootPaths) &&
        !isInPlaceSkillFile(relativePath, inPlaceSkillDirs)
      ) {
        return true;
      }

      if (
        !opts?.bypassFilters &&
        (isSkillContentFile(relativePath) ||
          (isInPlaceSkillFile(relativePath, inPlaceSkillDirs) && !isIgnored(relativePath)))
      ) {
        if (singleDocRelPath !== undefined) return relativePath !== singleDocRelPath;
        if (isSupportedDocFile(relativePath)) return false;
        if (textOnlyDocuments && isTextDocumentName(relativePath)) return false;
        if (!includeAssets) return true;
        const skillExt = extname(relativePath).slice(1).toLowerCase();
        return !LINKABLE_ASSET_EXTENSIONS.has(skillExt);
      }
      if (pathHasAlwaysSkipSegment(relativePath, opts?.showOk)) return true;
      if (isAlwaysSkipFile(relativePath)) return true;
      if (singleDocRelPath !== undefined) return relativePath !== singleDocRelPath;
      if (opts?.bypassFilters) return false;
      if (isRejectedByConfigurableRules(relativePath)) return true;
      if (isSupportedDocFile(relativePath)) return false;

      if (textOnlyDocuments && isTextDocumentName(relativePath)) return false;

      if (!includeAssets) return true;
      if (isDefaultAttachmentFolderAsset(relativePath, (dir) => (dirCount.get(dir) ?? 0) > 0))
        return false;
      const ext = extname(relativePath).slice(1).toLowerCase();
      if (LINKABLE_ASSET_EXTENSIONS.has(ext)) {
        const dir = dirname(relativePath);
        const normalizedDir = dir === '.' ? '' : dir;
        if ((dirCount.get(normalizedDir) ?? 0) > 0) return false;
      }
      return true;
    },

    isDirExcluded(relativePath: string, opts?: ContentFilterDirectoryReadOpts): boolean {
      if (pathHasSecretBearingDirSegment(secretPrefix + relativePath)) return true;
      if (descendantBrains.isInside(relativePath, false)) return true;
      if (
        !opts?.bypassFilters &&
        (isSkillContentAncestorDir(relativePath) ||
          isInPlaceSkillAncestorDir(relativePath, inPlaceSkillDirs))
      )
        return false;
      if (pathHasAlwaysSkipSegment(relativePath, opts?.showOk)) return true;
      if (singleDocRelPath !== undefined) {
        return !isSingleDocAncestorDir(relativePath, singleDocRelPath);
      }
      if (opts?.bypassFilters) return false;
      for (const segment of relativePath.split('/')) {
        if (isBuiltinSkipDirName(segment)) return true;
      }
      if (contentOutsideBrain) return false;
      if (opts?.symbolicLink && isIgnored(relativePath)) return true;
      return isIgnored(`${relativePath}/`);
    },

    isPathIgnored,

    isUnderSkillRoot(relativePath: string): boolean {
      return isUnderAnySkillRoot(relativePath, skillRootPaths);
    },

    isSkillFolderFile(relativePath: string, opts?: FileHeadReadOpts): boolean {
      if (isPathIgnored(relativePath, opts)) return false;
      return (
        skillCompanionDocumentPaths(relativePath).some(
          (document) =>
            !isIgnored(document) &&
            !skillDescendantIsSkipped(relativePath, document.slice(0, -'/SKILL.md'.length)) &&
            hasExactSkillManifest(contentDir, document),
        ) &&
        !isSecretPath(
          secretPrefix + relativePath,
          opts?.readHead ?? secretFileHeadAt(contentDir, relativePath),
        ) &&
        !isReservedForUserTree(relativePath) &&
        !isIgnored(relativePath) &&
        !descendantBrains.isInside(relativePath, false)
      );
    },

    isExcludedByIgnoreFiles(relativePath: string, opts?: IgnoreFileReadOpts): boolean {
      if (!opts?.includeBuiltinPaths && relativePath.split('/').some(isBuiltinSkipDirName))
        return false;
      if (contentOutsideBrain) return false;
      return isIgnored(relativePath);
    },

    getWatcherIgnoreGlobs(): string[] {
      return watcherIgnoreGlobs;
    },

    incrementMdDir(dir: string): void {
      const normalizedDir = dir === '.' ? '' : dir;
      dirCount.set(normalizedDir, (dirCount.get(normalizedDir) ?? 0) + 1);
    },

    decrementMdDir(dir: string): void {
      const normalizedDir = dir === '.' ? '' : dir;
      const current = dirCount.get(normalizedDir) ?? 0;
      if (current <= 1) {
        dirCount.delete(normalizedDir);
      } else {
        dirCount.set(normalizedDir, current - 1);
      }
    },

    rebuildDirCount(): void {
      const prev = new Map(dirCount);
      dirCount.clear();
      try {
        refreshDirCount();
      } catch (err) {
        for (const [k, v] of prev) dirCount.set(k, v);
        log.warn(
          { err: err instanceof Error ? err : new Error(String(err)) },
          'content-filter rebuildDirCount walk failed — retaining previous counts',
        );
      }
    },

    refreshInPlaceSkillDirs(): void {
      if (!opts.rescanInPlaceSkillDirs) return;
      try {
        inPlaceSkillDirs = opts.rescanInPlaceSkillDirs(inPlaceSkillDirs);
        skillRescan.succeeded();
      } catch (err) {
        skillRescan.failed(err);
      }
    },

    inPlaceSkillDirsFingerprint(): string {
      return [...inPlaceSkillDirs].sort().join('\n');
    },

    peekFreshInPlaceSkillDirsFingerprint(): string {
      if (!opts.rescanInPlaceSkillDirs) return [...inPlaceSkillDirs].sort().join('\n');
      try {
        return [...opts.rescanInPlaceSkillDirs(inPlaceSkillDirs)].sort().join('\n');
      } catch {
        return [...inPlaceSkillDirs].sort().join('\n');
      }
    },

    async rebuildIgnorePatterns(): Promise<RebuildResult> {
      const startRun = (runOnce: () => Promise<RebuildResult>): Promise<RebuildResult> => {
        rebuildInFlight = runOnce().finally(() => {
          rebuildInFlight = null;
        });
        return rebuildInFlight;
      };
      const runRebuild = async (): Promise<RebuildResult> => {
        descendantBrains.reset();
        if (opts.rescanInPlaceSkillDirs) {
          try {
            inPlaceSkillDirs = opts.rescanInPlaceSkillDirs(inPlaceSkillDirs);
            skillRescan.succeeded();
          } catch (err) {
            skillRescan.failed(err);
          }
        }
        const prevIg = ig;
        const prevWatcherGlobs = watcherIgnoreGlobs;
        const prevDirCount = new Map(dirCount);
        const startedAt = Date.now();

        return withSpan('config.ignore.rebuild', { attributes: {} }, async (span) => {
          try {
            await buildAndSwapPatternState();
            const durationMs = Date.now() - startedAt;
            span.setAttributes({
              'ok.ignore.pattern_count': lastPatternCount,
              'ok.ignore.nested_file_count': 0,
              'ok.ignore.bytes': 0,
            });
            log.info({ durationMs }, 'content-filter async rebuild succeeded');

            if (onAfterRebuild) {
              try {
                onAfterRebuild();
              } catch (err) {
                log.warn(
                  { err: err instanceof Error ? err : new Error(String(err)) },
                  'content-filter onAfterRebuild callback threw — derived views may be stale',
                );
              }
            }

            return {
              ok: true as const,
              patternCount: lastPatternCount,
              nestedFileCount: 0,
              bytes: 0,
              durationMs,
            };
          } catch (err) {
            ig = prevIg;
            watcherIgnoreGlobs = prevWatcherGlobs;
            dirCount.clear();
            for (const [k, v] of prevDirCount) dirCount.set(k, v);
            const message = err instanceof Error ? err.message : String(err);
            log.warn(
              { err: err instanceof Error ? err : new Error(message) },
              'content-filter async rebuild failed — rolled back',
            );
            return { ok: false as const, error: { message } };
          }
        });
      };
      if (rebuildInFlight !== null) {
        if (rebuildTrailing === null) {
          rebuildTrailing = rebuildInFlight
            .catch(() => null)
            .then(() => {
              rebuildTrailing = null;
              return startRun(runRebuild);
            });
        }
        return rebuildTrailing;
      }
      return startRun(runRebuild);
    },
  };
}
