import {
  type BigIntStats,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  brainLocatorFileNames,
  currentDesktopProduct,
  DESKTOP_PRODUCTS,
  DEV_CHANNEL,
  type DesktopProduct,
  type DesktopProductName,
  EDITOR_PROJECT_SKILL_ROOT,
  INSTALLED_DESKTOP_PRODUCT_NAMES,
  LOCAL_DIR,
  OK_USER_HOME_AUTH_FILE,
  OPENKNOWLEDGE_DIR,
  openKnowledgeUserHomeDisplayPath,
  PROJECT_SKILL_PROJECTION_PATHS,
  RENAMED_BUILTIN_SKILLS,
  RETIRED_HYPHENATED_CONFIG_DIR,
  RETIRED_SHADOW_STORE_DIR,
  resolveDesktopProductName,
  retiredPiExtensionProjectPaths,
  SHARED_HOME_ENTRIES,
  SKILLS_STORE_DIRNAME,
} from '@inkeep/openknowledge-core';
import {
  brainStateFoldersDir,
  brainStateRootOfLiteralPath,
  canonicalizeForCompare,
  EARLIER_LOCAL_PROJECTS_FOLDER,
  LOCAL_BRAIN_BACKUPS_FOLDER,
  LOCAL_BRAINS_FOLDER,
  localBrainsFolder,
} from '@inkeep/openknowledge-core/brain-discovery';
import { ISOLATED_PROFILE } from '@inkeep/openknowledge-core/constants/product';
import {
  atomicWriteFileSync,
  journalHoldsSavedSignIn,
  openKnowledgeUserHomeDir,
} from '@inkeep/openknowledge-core/server';
import { boundedErrnoCode } from '@inkeep/openknowledge-core/util/cause-code';
import {
  brainDirOfLockDir,
  createProbeFailureReporter,
  type LockProcessScan,
  readStateManifest,
  STATE_MANIFEST_FILENAME,
  scanLockProcesses,
} from '@inkeep/openknowledge-server';
import {
  type ClearHostSignInResult,
  clearHostSignInCredentials,
  clearTokenFromAllBackends,
} from '../auth/github-credential-cleanup.ts';
import { closeCliLogger } from '../cli-logger.ts';
import {
  assertSkillTargetContained,
  cloudSkillFolderState,
} from '../integrations/cloud-skill-roots.ts';
import {
  DESKTOP_LEGACY_PRODUCT_NAME,
  desktopUpdaterCacheDir,
  desktopUserDataDir,
  stateDirIsOurs,
} from '../integrations/desktop-state.ts';
import { classifyDiscoverySkillCopy } from '../integrations/discovery-skill-index.ts';
import { editionAppInstalled } from '../integrations/edition-app-installed.ts';
import {
  extraSymlinkStillOurs,
  type PathInstallMarker,
  pathShimFishConfNames,
  stripManagedPathBlock,
} from '../integrations/path-shim.ts';
import {
  isRetiredBuiltinSkillName,
  retiredSkillCopyState,
} from '../integrations/retired-skill-copies.ts';
import { userGlobalSkillBundleTargets } from '../integrations/skill-teardown.ts';
import { assertBrainRemovalSafe } from '../integrations/write-brain-skill.ts';
import { compileCacheLocation } from '../private-compile-cache.ts';
import { ownedShadowRepo, shadowRepoCandidate } from '../sharing/git-cleanup.ts';
import {
  getInstalledSkillProjectionPaths,
  getOkArtifactPaths,
  removeOkPathsFromGitExclude,
} from '../sharing/git-exclude.ts';
import { asSentence } from '../utils/as-sentence.ts';
import { configFileDeclineDetail, configFileDeclineReason } from '../utils/config-file-error.ts';
import { escapeDisplayPath } from '../utils/escape-display-path.ts';
import { ALL_EDITOR_IDS, EDITOR_TARGETS, type EditorId, userMcpTarget } from './editors.ts';
import { endProcessAdvice } from './end-process-advice.ts';
import { existingFileMode } from './jsonc-surgical.ts';
import { removeOwnLaunchEntry } from './launch-json-removal.ts';
import { describeLockOwnershipRefusal, readLockFile } from './lock-state.ts';
import { removeOwnMcpEntry } from './mcp-config-removal.ts';
import type { McpConfigDeclineReason } from './mcp-entry-classification.ts';
import {
  cliCloudKeyringService,
  cliCloudPointerPath,
  cliCloudStateDirectory,
  retiredCliCloudKeyringServices,
} from './pointer.ts';
import { resolveRemovalFilePath } from './removal-file-path.ts';
import {
  type RemoveStartAtLoginOptions,
  removeStartAtLoginForRemoval,
  type StartAtLoginRemoval,
} from './remove-start-at-login.ts';
import { probeCollabClients } from './stop.ts';
import {
  type BackgroundHostStop,
  stopBackgroundHostForRemoval,
} from './stop-background-host-for-removal.ts';
import { stopServerForRemoval } from './stop-for-removal.ts';
import { userMcpConfigPaths } from './user-mcp-places.ts';

export type RemovalGroup = string;

export type RemovalOp = (
  | { kind: 'refuse-folder'; group: RemovalGroup; label: string; folderPath: string }
  | {
      kind: 'stop-server';
      group: RemovalGroup;
      label: string;
      lockDir: string;
      preserveBrainState?: true;
    }
  | {
      kind: 'keychain-token';
      group: RemovalGroup;
      label: string;
      host: string;
      platform: NodeJS.Platform;
    }
  | {
      kind: 'host-sign-in-credentials';
      group: RemovalGroup;
      label: string;
      service: string;
      platform: NodeJS.Platform;
    }
  | {
      kind: 'terminal-sign-in-credentials';
      signInRoots: string[];
      group: RemovalGroup;
      label: string;
      service: string;
      home: string;
      platform: NodeJS.Platform;
    }
  | {
      kind: 'start-at-login';
      group: RemovalGroup;
      label: string;
      home: string;
      platform: NodeJS.Platform;
      channel: DesktopProductName;
    }
  | { kind: 'stop-background-host'; group: RemovalGroup; label: string; home: string }
  | { kind: 'shell-block'; group: RemovalGroup; label: string; rcFile: string }
  | { kind: 'extra-symlink'; group: RemovalGroup; label: string; path: string; target: string }
  | {
      kind: 'mcp-entry';
      group: RemovalGroup;
      label: string;
      editorId: EditorId;
      scope: 'user' | 'project';
      cwd: string;
      home: string;
      configPath: string;
    }
  | { kind: 'launch-entry'; group: RemovalGroup; label: string; brainRoot: string }
  | { kind: 'git-exclude'; group: RemovalGroup; label: string; brainRoot: string }
  | {
      kind: 'remove-path';
      group: RemovalGroup;
      label: string;
      path: string;
      preserve?: string[];
      unlinkOnly?: true;
      folderState?: { channel: DesktopProductName; layout: 'external' | 'in-folder' };
      requireOurState?: boolean;
      requireOurSkill?: boolean;
      skillAlsoUsedBy?: DesktopProduct['productName'];
      requireOurShadow?: true;
      containWithin?: string;
      noSymlinkParents?: readonly string[];
      requiresSuccessfulCleanup?: boolean;
    }
) & {
  folderPath?: string;
  folderRealPath?: string | null;
  folderId?: CleanupFolderId | null;
  requiresStoppedServers?: readonly string[];
};

export interface RemovalPlan {
  ops: RemovalOp[];
}

type RemovalStatus = 'removed' | 'not-present' | 'skipped' | 'failed' | 'blocked';

interface RemovalOpResult {
  op: RemovalOp;
  status: RemovalStatus;
  uncheckedService?: string;
  detail?: string;
}

export interface RemovalOutcome {
  results: RemovalOpResult[];
  removed: RemovalOpResult[];
  failed: RemovalOpResult[];
}

function sharedHomeEntriesKept(purgeContent: boolean): string[] {
  return purgeContent
    ? SHARED_HOME_ENTRIES.filter((entry) => entry !== SKILLS_STORE_DIRNAME)
    : [...SHARED_HOME_ENTRIES];
}

export function sharedHomeEntriesList(purgeContent: boolean): string {
  return sharedHomeEntriesKept(purgeContent)
    .map((entry) => `~/${OPENKNOWLEDGE_DIR}/${entry}`)
    .join(', ');
}

function tildify(p: string, home: string): string {
  return p === home ? '~' : p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
}

function toPosix(p: string): string {
  return sep === '/' ? p : p.split(sep).join('/');
}

function resolveCleanupFolder(folderPath: string) {
  try {
    return realpathSync.native(folderPath);
  } catch (error) {
    if (boundedErrnoCode(error) === 'ENOENT') return null;
    throw error;
  }
}

interface CleanupFolderId {
  readonly device: string;
  readonly inode: string;
  readonly birth: string;
  readonly birthKnown: boolean;
}

type BirthEvidence = Pick<BigIntStats, 'dev' | 'birthtimeNs' | 'ctimeNs'>;

function showsBirthBeforeChange({ birthtimeNs, ctimeNs }: BirthEvidence): boolean {
  return birthtimeNs > 0n && birthtimeNs < ctimeNs;
}

function birthKnown(folder: BirthEvidence, parent: BirthEvidence): boolean {
  return (
    folder.birthtimeNs > 0n &&
    folder.birthtimeNs <= folder.ctimeNs &&
    (showsBirthBeforeChange(folder) ||
      (parent.dev === folder.dev && showsBirthBeforeChange(parent)))
  );
}

function currentCleanupFolder(folderPath: string): {
  folderRealPath: string | null;
  folderId: CleanupFolderId | null;
} {
  const folderRealPath = resolveCleanupFolder(folderPath);
  if (folderRealPath === null) return { folderRealPath, folderId: null };
  const folder = statSync(folderRealPath, { bigint: true });
  const parent = statSync(dirname(folderRealPath), { bigint: true });
  return {
    folderRealPath,
    folderId: {
      device: String(folder.dev),
      inode: String(folder.ino),
      birth: String(folder.birthtimeNs),
      birthKnown: birthKnown(folder, parent),
    },
  };
}

function sameFolderId(left: CleanupFolderId | null, right: CleanupFolderId | null): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.device === right.device &&
    left.inode === right.inode &&
    (left.birth === right.birth || (!left.birthKnown && !right.birthKnown))
  );
}

export function inspectionFailure(inspection: { path: string; code: string }): string {
  return `Could not inspect ${escapeDisplayPath(inspection.path)} (${inspection.code}). Check the folder path and permissions, then try again.`;
}

export function selectCleanupFolder(folderPath: string, home: string) {
  const { folderRealPath, folderId } = currentCleanupFolder(folderPath);
  const stateTarget = folderRealPath ?? resolve(folderPath);
  const stateRoot = brainStateRootOfLiteralPath(stateTarget, home);
  return {
    folderPath,
    folderRealPath,
    folderId,
    externalStateRoot: stateRoot === stateTarget ? undefined : stateRoot,
  };
}

export function sameCleanupFolder(
  left: Pick<CleanupFolder, 'folderRealPath' | 'folderId'>,
  right: Pick<CleanupFolder, 'folderRealPath' | 'folderId'>,
): boolean {
  return (
    left.folderRealPath === right.folderRealPath && sameFolderId(left.folderId, right.folderId)
  );
}

export type CleanupFolder = ReturnType<typeof selectCleanupFolder>;

function externalStateMayExist(stateRoot: string): boolean {
  const config = join(stateRoot, OPENKNOWLEDGE_DIR);
  return existsSync(config) || readLockFile(join(config, LOCAL_DIR), 'server').status !== 'missing';
}

export function folderCleanupOps(
  selection: string | CleanupFolder,
  home: string,
  groupName?: RemovalGroup,
): RemovalOp[] {
  const ops: RemovalOp[] = [];

  const folder = typeof selection === 'string' ? selectCleanupFolder(selection, home) : selection;
  const { folderPath: brainRoot } = folder;
  const folderRealPath = folder.folderRealPath ?? brainRoot;
  const group = groupName ?? `Brain: ${escapeDisplayPath(brainRoot)}`;
  const channel = resolveDesktopProductName();
  const appName = DESKTOP_PRODUCTS[channel].productName;
  const stateRoot =
    folder.externalStateRoot !== undefined && externalStateMayExist(folder.externalStateRoot)
      ? folder.externalStateRoot
      : undefined;
  const localConfig = join(brainRoot, OPENKNOWLEDGE_DIR);
  const legacyLock = join(folderRealPath, OPENKNOWLEDGE_DIR, LOCAL_DIR);
  const lockDirs =
    stateRoot === undefined ? [] : [resolve(stateRoot, OPENKNOWLEDGE_DIR, LOCAL_DIR)];
  if (!ISOLATED_PROFILE) lockDirs.push(legacyLock);
  const folderIdentity = {
    folderPath: folder.folderPath,
    folderRealPath: folder.folderRealPath,
    folderId: folder.folderId,
  };
  function orderedOps(): RemovalOp[] {
    return ops.map((op) =>
      op.kind === 'stop-server'
        ? { ...op, ...folderIdentity }
        : {
            ...op,
            ...folderIdentity,
            requiresStoppedServers: lockDirs,
            ...(op.kind === 'remove-path' ? { requiresSuccessfulCleanup: true } : {}),
          },
    );
  }
  for (const lockDir of lockDirs) {
    ops.push({
      kind: 'stop-server',
      group,
      label:
        stateRoot !== undefined && lockDir === legacyLock
          ? `Check for an earlier server at ${escapeDisplayPath(legacyLock)} and stop it if running`
          : `Stop the brain server at ${escapeDisplayPath(brainRoot)} (if running)`,
      lockDir,
    });
  }

  const mcpRelPaths = new Set<string>();
  for (const id of ALL_EDITOR_IDS) {
    const target = EDITOR_TARGETS[id];
    if (!target.projectConfigPath) continue;
    const configPath = target.projectConfigPath(brainRoot);
    mcpRelPaths.add(toPosix(relative(brainRoot, configPath)));
    if (target.format === 'file') {
      for (const path of retiredPiExtensionProjectPaths(currentDesktopProduct()))
        mcpRelPaths.add(path);
    }
    ops.push({
      kind: 'mcp-entry',
      group,
      label: `Remove ${appName}'s MCP entry from ${target.label} (${toPosix(relative(brainRoot, configPath))})`,
      editorId: id,
      scope: 'project',
      cwd: brainRoot,
      home,
      configPath,
    });
  }

  if (ISOLATED_PROFILE) {
    if (stateRoot !== undefined)
      ops.push({
        kind: 'remove-path',
        group,
        label: `Remove internal folder records at ${tildify(stateRoot, home)}`,
        path: stateRoot,
        containWithin: brainStateFoldersDir(home),
      });
    return orderedOps();
  }

  ops.push({
    kind: 'launch-entry',
    group,
    label: "Remove OpenKnowledge's entry from .claude/launch.json",
    brainRoot,
  });

  ops.push({
    kind: 'git-exclude',
    group,
    label: 'Remove OpenKnowledge paths from .git/info/exclude',
    brainRoot,
  });

  const removeRelPaths = new Set<string>([
    ...getOkArtifactPaths(brainRoot),
    `${RETIRED_HYPHENATED_CONFIG_DIR}/`,
    `${RETIRED_SHADOW_STORE_DIR}/`,
    ...getInstalledSkillProjectionPaths(folderRealPath),
    ...PROJECT_SKILL_PROJECTION_PATHS,
  ]);
  for (const rel of removeRelPaths) {
    const bare = rel.replace(/\/$/, '');
    if (mcpRelPaths.has(bare)) continue;
    if (bare === '.claude/launch.json') continue;
    ops.push({
      kind: 'remove-path',
      group,
      label:
        bare === OPENKNOWLEDGE_DIR
          ? `Clean up ${rel} (keep other editions’ brain IDs)`
          : `Remove ${rel}`,
      path: join(brainRoot, bare),
      ...(bare === OPENKNOWLEDGE_DIR ? { folderState: { channel, layout: 'in-folder' } } : {}),
      containWithin: folderRealPath,
    });
  }
  const projectSkillRoots = new Set(
    [AGENTS_SKILLS_ROOT, ...Object.values(EDITOR_PROJECT_SKILL_ROOT)].filter(
      (root): root is string => root !== null,
    ),
  );
  for (const root of projectSkillRoots)
    for (const retiredName of Object.keys(RENAMED_BUILTIN_SKILLS))
      ops.push({
        kind: 'remove-path',
        group,
        label: `Remove ${root}/${retiredName}/ (only if it is OpenKnowledge's)`,
        path: join(brainRoot, ...root.split('/'), retiredName),
        containWithin: folderRealPath,
        requireOurSkill: true,
      });

  const selectedRealPath = folder.folderRealPath;
  const shadow = selectedRealPath && shadowRepoCandidate(selectedRealPath);
  if (shadow) {
    ops.push({
      kind: 'remove-path',
      group,
      label:
        ownedShadowRepo(selectedRealPath) === shadow
          ? `Remove the OpenKnowledge shadow repo at ${escapeDisplayPath(shadow)}`
          : `Remove the shadow repo at ${escapeDisplayPath(shadow)} (only if it is OpenKnowledge's)`,
      path: shadow,
      requireOurShadow: true,
    });
  }

  if (stateRoot !== undefined) {
    ops.push({
      kind: 'remove-path',
      group,
      label: `Remove this edition's folder records at ${tildify(stateRoot, home)} (keep shared files while another edition uses them)`,
      folderState: { channel, layout: 'external' },
      path: stateRoot,
      containWithin: brainStateFoldersDir(home),
    });
  }
  ops.sort(
    (left, right) =>
      Number(left.kind === 'remove-path' && left.path === localConfig) -
      Number(right.kind === 'remove-path' && right.path === localConfig),
  );
  return orderedOps();
}

export interface UninstallPlanInput {
  home: string;
  systemRoot?: string;
  platform: NodeJS.Platform;
  channel?: DesktopProductName;
  env?: NodeJS.ProcessEnv;
  host: string;
  lockDirs: string[];
  markers: readonly PathInstallMarker[];
  selectedBrainRoots: (string | CleanupFolder)[];
  purgeContent: boolean;
}

export function buildUninstallPlan(input: UninstallPlanInput): RemovalPlan {
  const { home, platform, host, lockDirs, markers, selectedBrainRoots, purgeContent } = input;
  const ops: RemovalOp[] = [];

  for (const lockDir of lockDirs) {
    ops.push({
      kind: 'stop-server',
      group: 'Running servers',
      label: `Stop server at ${tildify(brainDirOfLockDir(lockDir), home)}`,
      lockDir,
      preserveBrainState: true,
    });
  }

  for (const brainRoot of selectedBrainRoots) {
    ops.push(...folderCleanupOps(brainRoot, home));
  }

  const channel = input.channel ?? resolveDesktopProductName();
  const product = DESKTOP_PRODUCTS[channel];
  const appName = product.productName;
  const startAtLoginOp: RemovalOp = {
    kind: 'start-at-login',
    group: 'Start at login',
    label: `Remove ${product.productName} from Start at login (if registered)`,
    home,
    platform,
    channel,
  };
  const stopHostOp: RemovalOp = {
    kind: 'stop-background-host',
    group: 'Running servers',
    label: `Stop the ${product.productName} background process (if running)`,
    home,
  };
  if (platform === 'linux') ops.push(stopHostOp, startAtLoginOp);
  else ops.push(startAtLoginOp, stopHostOp);
  ops.push({
    kind: 'keychain-token',
    group: 'Credentials',
    label: `Remove the GitHub credential (${host}) from the OS keychain and ${openKnowledgeUserHomeDisplayPath(OK_USER_HOME_AUTH_FILE)}`,
    host,
    platform,
  });
  const signInTarget = product.productName.endsWith('Cloud')
    ? product.productName
    : `${product.productName} Cloud`;
  ops.push({
    kind: 'host-sign-in-credentials',
    group: 'Credentials',
    label: `Remove saved ${signInTarget} sign-in credentials (${product.hostSignInKeyringService}) from the OS keychain`,
    service: product.hostSignInKeyringService,
    platform,
  });
  const terminalService = cliCloudKeyringService(home);
  ops.push({
    kind: 'terminal-sign-in-credentials',
    group: 'Credentials',
    label: `Remove saved ${signInTarget} terminal sign-in credentials (${terminalService}) from the OS keychain`,
    service: terminalService,
    signInRoots: [product.userHomeDirName, ...product.retiredUserHomeDirNames].map((dir) =>
      join(home, dir),
    ),
    home,
    platform,
  });
  for (const service of [
    ...product.retiredSignInKeyringServices,
    ...retiredCliCloudKeyringServices(home, product),
  ]) {
    ops.push({
      kind: 'host-sign-in-credentials',
      group: 'Credentials',
      label: `Remove ${signInTarget} sign-in credentials an earlier version saved (${service}) from the OS keychain`,
      service,
      platform,
    });
  }

  ops.push(...pathRevertOps(markers, home, appName));

  for (const id of ALL_EDITOR_IDS) {
    const target = userMcpTarget(id);
    for (const configPath of userMcpConfigPaths(target, home)) {
      ops.push({
        kind: 'mcp-entry',
        group: 'Editor MCP configs',
        label: `Remove ${appName}'s MCP entry from ${target.label} (${tildify(configPath, home)})`,
        editorId: id,
        scope: 'user',
        cwd: home,
        home,
        configPath,
      });
    }
  }

  const sharing = installedEditionSharingSkill(channel, input);
  for (const target of userGlobalSkillBundleTargets(home, { cloud: true, env: input.env })) {
    const requireOurSkill = target.requireOurSkill === true || target.bundleId === 'discovery';
    const skillAlsoUsedBy =
      basename(target.path) === product.discoverySkillDirName ? sharing : undefined;
    ops.push({
      kind: 'remove-path',
      group: 'Skill bundles',
      label: skillAlsoUsedBy
        ? `Remove ${tildify(target.path, home)} (kept while ${skillAlsoUsedBy} is installed)`
        : requireOurSkill
          ? `Remove ${tildify(target.path, home)} (only if it is ${isRetiredBuiltinSkillName(basename(target.path)) ? 'OpenKnowledge' : appName}'s)`
          : `Remove ${tildify(target.path, home)}`,
      path: target.path,
      containWithin: target.containWithin,
      ...(requireOurSkill ? { requireOurSkill: true } : {}),
      ...(skillAlsoUsedBy ? { skillAlsoUsedBy } : {}),
    });
  }

  ops.push(
    ...applicationDataOps(home, platform, input.env).map((op) =>
      op.kind === 'remove-path' ? { ...op, requiresSuccessfulCleanup: true } : op,
    ),
  );

  for (const op of globalDirectoryOps(home, product, purgeContent)) {
    if (op.kind === 'remove-path') {
      try {
        if (lstatSync(op.path, { throwIfNoEntry: false })?.isSymbolicLink()) op.unlinkOnly = true;
      } catch {}
    }
    ops.push(op);
  }

  return { ops };
}

function installedEditionSharingSkill(
  channel: DesktopProductName,
  input: UninstallPlanInput,
): DesktopProduct['productName'] | undefined {
  const { discoverySkillDirName } = DESKTOP_PRODUCTS[channel];
  return INSTALLED_DESKTOP_PRODUCT_NAMES.filter((name) => name !== channel)
    .map((name) => DESKTOP_PRODUCTS[name])
    .find(
      (product) =>
        product.discoverySkillDirName === discoverySkillDirName &&
        editionAppInstalled(product, input),
    )?.productName;
}

const KEPT_USER_CONTENT = [SKILLS_STORE_DIRNAME, EARLIER_LOCAL_PROJECTS_FOLDER] as const;

const BRAIN_STORE_FOLDERS = [LOCAL_BRAINS_FOLDER, LOCAL_BRAIN_BACKUPS_FOLDER];

const PURGED_USER_CONTENT = 'including user-authored skills, SQLite brains and their backups';

const PURGED_FOLDER_CONTENT = {
  [SKILLS_STORE_DIRNAME]: 'user-authored skills',
} as const;

function keptUserContent(home: string, dir: string): string {
  const kept = [SKILLS_STORE_DIRNAME, sharedStoreFolder(home)].map((name) => `${dir}/${name}`);
  return pathPresent(join(home, OPENKNOWLEDGE_DIR, LOCAL_BRAIN_BACKUPS_FOLDER))
    ? `${kept.join(', ')} and ${dir}/${LOCAL_BRAIN_BACKUPS_FOLDER}`
    : kept.join(' and ');
}

function sharedStoreFolder(home: string): string {
  return basename(localBrainsFolder(join(home, OPENKNOWLEDGE_DIR)));
}

function holdsUserContent(product: DesktopProduct): boolean {
  return product.userHomeDirName === OPENKNOWLEDGE_DIR;
}

function pathPresent(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

function globalDirectoryOps(
  home: string,
  product: DesktopProduct,
  purgeContent: boolean,
): RemovalOp[] {
  const dir = `~/${product.userHomeDirName}`;
  if (holdsUserContent(product)) {
    const shared = `${sharedHomeEntriesList(true)}, shared by every channel`;
    return [
      {
        kind: 'remove-path',
        group: 'Global directory',
        requiresSuccessfulCleanup: true,
        label: purgeContent
          ? `Remove ${dir} (${PURGED_USER_CONTENT}; keeping ${shared})`
          : `Remove ${dir} (keeping ${keptUserContent(home, dir)}; ${shared})`,
        path: openKnowledgeUserHomeDir(home),
        preserve: purgeContent
          ? sharedHomeEntriesKept(true)
          : [
              ...new Set([
                ...sharedHomeEntriesKept(false),
                ...KEPT_USER_CONTENT,
                ...BRAIN_STORE_FOLDERS,
              ]),
            ],
      },
    ];
  }
  if (product === DESKTOP_PRODUCTS.oss && !purgeContent) {
    const preserve = [
      ...KEPT_USER_CONTENT,
      ...BRAIN_STORE_FOLDERS,
      'daemon',
      'background/folder-bindings.json',
      'background/asset-handoffs.json',
      'background/pending-folder-brains.json',
      'background/cloud-staging',
    ];
    return [
      {
        kind: 'remove-path',
        group: 'Global directory',
        requiresSuccessfulCleanup: true,
        label: `Clear ${dir} (keeping ${preserve.map((name) => `${dir}/${name}`).join(', ')})`,
        path: openKnowledgeUserHomeDir(home),
        preserve,
      },
    ];
  }
  const sharedHome = `~/${OPENKNOWLEDGE_DIR}`;
  if (ISOLATED_PROFILE) {
    const preserve = [
      basename(brainStateFoldersDir(home)),
      ...(purgeContent ? [] : [LOCAL_BRAIN_BACKUPS_FOLDER]),
    ];
    return [
      {
        kind: 'remove-path',
        group: 'Global directory',
        requiresSuccessfulCleanup: true,
        label: `Clear ${dir} except ${preserve.join(' and ')}`,
        path: openKnowledgeUserHomeDir(home),
        preserve,
      },
    ];
  }
  const ops: RemovalOp[] = [
    {
      kind: 'remove-path',
      group: 'Global directory',
      requiresSuccessfulCleanup: true,
      label: purgeContent
        ? `Remove ${dir} (including this edition's SQLite brains and their backups)`
        : `Clear ${dir} except ${dir}/${LOCAL_BRAIN_BACKUPS_FOLDER} (keeping ${keptUserContent(home, sharedHome)}, shared by every channel)`,
      path: openKnowledgeUserHomeDir(home),
      ...(purgeContent ? {} : { preserve: [LOCAL_BRAIN_BACKUPS_FOLDER] }),
    },
  ];
  if (purgeContent) {
    ops.push({
      kind: 'remove-path',
      group: 'Global directory',
      requiresSuccessfulCleanup: true,
      label: `Remove ${sharedHome}/${SKILLS_STORE_DIRNAME} (${PURGED_FOLDER_CONTENT[SKILLS_STORE_DIRNAME]}, shared by every channel)`,
      path: join(home, OPENKNOWLEDGE_DIR, SKILLS_STORE_DIRNAME),
    });
  }
  return ops;
}

function standardRcFiles(home: string): string[] {
  return [
    join(home, '.zshrc'),
    join(home, '.bash_profile'),
    ...pathShimFishConfNames().map((name) => join(home, '.config', 'fish', 'conf.d', name)),
  ];
}

function pathRevertOps(
  markers: readonly PathInstallMarker[],
  home: string,
  appName: string,
): RemovalOp[] {
  const ops: RemovalOp[] = [];
  const rcCandidates = new Set([
    ...standardRcFiles(home),
    ...markers.flatMap((marker) => marker.rcFiles ?? []),
  ]);
  for (const rcFile of rcCandidates) {
    if (resolveRemovalFilePath(rcFile).kind === 'not-present') continue;
    ops.push({
      kind: 'shell-block',
      group: 'Shell PATH',
      label: `Strip the ${appName} PATH blocks from ${tildify(rcFile, home)}`,
      rcFile,
    });
  }
  for (const extra of markers.flatMap((marker) => marker.extraSymlinks ?? [])) {
    ops.push({
      kind: 'extra-symlink',
      group: 'Shell PATH',
      label: `Remove the ${appName} CLI symlink at ${tildify(extra.path, home)}`,
      path: extra.path,
      target: extra.target,
    });
  }
  return ops;
}

export function applicationDataOps(
  home: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv | undefined,
): RemovalOp[] {
  const options = { home, platformName: platform, env };

  const current = desktopUserDataDir(options);
  const updaterCache = desktopUpdaterCacheDir(options);
  const ops: RemovalOp[] = [
    {
      kind: 'remove-path',
      group: 'Application data',
      label: `Remove ${tildify(current, home)}`,
      path: current,
    },
  ];

  if (platform === 'darwin' && resolveDesktopProductName() === 'stable') {
    const legacy = desktopUserDataDir({ ...options, productName: DESKTOP_LEGACY_PRODUCT_NAME });
    ops.push({
      kind: 'remove-path',
      group: 'Application data',
      label: `Remove ${tildify(legacy, home)} (only if it is OpenKnowledge's)`,
      path: legacy,
      requireOurState: true,
    });
  }

  ops.push({
    kind: 'remove-path',
    group: 'Application data',
    label: `Remove ${tildify(updaterCache, home)}`,
    path: updaterCache,
  });

  const compileCache = compileCacheLocation({ platform, env, homedir: () => home });
  if (compileCache !== undefined && resolveDesktopProductName() === 'stable') {
    ops.push({
      kind: 'remove-path',
      group: 'Application data',
      label: `Remove ${tildify(compileCache.compileCacheDir, home)}`,
      path: compileCache.compileCacheDir,
      noSymlinkParents: [compileCache.cacheHome, compileCache.productDir],
    });
  }

  return ops;
}

interface RunRemovalSharedDeps {
  env?: NodeJS.ProcessEnv;
  selfChannel?: DesktopProductName;
  clearToken?: (host: string) => Promise<{
    touched: Array<'keychain' | 'file'>;
    keychainError?: string;
    keychainServices?: string[];
    keychainOperation?: 'load' | 'open' | 'read' | 'delete';
  }>;
  clearHostSignIn?: (service: string) => Promise<ClearHostSignInResult>;
  stopBackgroundHost?: (home: string) => Promise<BackgroundHostStop>;
  removeStartAtLogin?: (options: RemoveStartAtLoginOptions) => Promise<StartAtLoginRemoval>;
}

type RemovalStopServer = (lockDir: string) => Promise<{
  stopped: number;
  failed: Array<{ pid: number; error: string }>;
  skipped?: string;
}>;

export type RunRemovalDeps = RunRemovalSharedDeps &
  (
    | { stopServer?: RemovalStopServer; scanProcesses?: never }
    | { stopServer?: never; scanProcesses?: () => Promise<LockProcessScan> }
  );

export async function runRemoval(
  plan: RemovalPlan,
  deps: RunRemovalDeps = {},
): Promise<RemovalOutcome> {
  if (deps.stopServer !== undefined && deps.scanProcesses !== undefined) {
    throw new Error(
      'runRemoval received both stopServer and scanProcesses. scanProcesses only parameterizes the ' +
        'default stopServer, so a supplied stopServer never reads it and the scan would never run. ' +
        'Supply stopServer to replace shutdown entirely, or scanProcesses to parameterize the default one.',
    );
  }
  const clearToken = deps.clearToken ?? clearTokenFromAllBackends;
  const clearHostSignIn = deps.clearHostSignIn ?? clearHostSignInCredentials;
  const removals = plan.ops.filter((op) => op.kind === 'remove-path');
  const unlinkOnly = new Set(removals.filter((op) => op.unlinkOnly).map((op) => op.path));
  const rejectedFolders = new Map<string, string>();
  const removesLock = (lockDir: string): boolean => {
    const lock = join(canonicalizeForCompare(lockDir), 'server.lock');
    return removals.some(({ path: root, preserve, folderPath }) => {
      if (folderPath !== undefined && rejectedFolders.has(folderPath)) return false;
      if (unlinkOnly.has(root)) return false;
      const path = relative(canonicalizeForCompare(root), lock);
      if (outsideBrain(path)) return false;
      const local = toPosix(path);
      if (preserve?.some((kept) => local === kept || local.startsWith(`${kept}/`))) return false;
      try {
        if (!lstatSync(root).isSymbolicLink()) return true;
      } catch {
        return true;
      }
      unlinkOnly.add(root);
      return false;
    });
  };
  const selectedStops = new Set<string>();
  const runProbe = createProbeFailureReporter();
  const scan = deps.scanProcesses ?? (() => scanLockProcesses(runProbe));
  let processScan: Promise<LockProcessScan> | undefined;
  let verifiedByDefaultStop: string | null | undefined;
  const stopServer =
    deps.stopServer ??
    ((lockDir: string) =>
      stopServerForRemoval(lockDir, {
        preserveBrainState: !selectedStops.has(resolve(lockDir)) && !removesLock(lockDir),
        selfChannel: deps.selfChannel,
        probe: runProbe,
        scanProcesses: () => (processScan ??= scan()),
        onVerifiedLock: (text) => {
          verifiedByDefaultStop = text;
        },
      }));

  const resolvedDeps = {
    unlinkOnly,
    clearToken,
    clearHostSignIn,
    stopServer,
    stopBackgroundHost:
      deps.stopBackgroundHost ??
      ((home: string) => stopBackgroundHostForRemoval(home, undefined, deps.env)),
    removeStartAtLogin: deps.removeStartAtLogin ?? removeStartAtLoginForRemoval,
    env: deps.env ?? {},
  };
  const checkFolderIdentity = (op: RemovalOp): RemovalOpResult | undefined => {
    const { folderPath, folderRealPath, folderId = null } = op;
    if (!folderPath || folderRealPath === undefined) return undefined;
    const rejection = rejectedFolders.get(folderPath);
    if (rejection !== undefined) return { op, status: 'blocked', detail: rejection };
    let current: ReturnType<typeof currentCleanupFolder>;
    try {
      current = currentCleanupFolder(folderPath);
    } catch (error) {
      const code = boundedErrnoCode(error) ?? 'UNKNOWN';
      rejectedFolders.set(folderPath, `The selected folder could not be inspected (${code}).`);
      return { op, status: 'failed', detail: inspectionFailure({ path: folderPath, code }) };
    }
    if (sameCleanupFolder(current, { folderRealPath, folderId })) return undefined;
    rejectedFolders.set(folderPath, 'The selected folder changed.');
    return {
      op,
      status: 'failed',
      detail: 'The selected folder changed. Check the folder path and retry cleanup.',
    };
  };
  const executeUnchecked = async (op: RemovalOp): Promise<RemovalOpResult> => {
    try {
      return await executeOp(op, resolvedDeps);
    } catch (err) {
      return { op, status: 'failed', detail: err instanceof Error ? err.message : String(err) };
    }
  };
  const execute = async (op: RemovalOp): Promise<RemovalOpResult> => {
    const mismatch = checkFolderIdentity(op);
    if (mismatch) return mismatch;
    return executeUnchecked(op);
  };
  const stopFailuresByOp = new Map<RemovalOp, RemovalOpResult>();
  const failedStopsByFolder = new Map<string, Set<string>>();
  const recordFolderStopFailure = (
    op: Extract<RemovalOp, { kind: 'stop-server' }>,
    result: RemovalOpResult,
  ) => {
    stopFailuresByOp.set(op, result);
    if (op.folderPath) {
      let keys = failedStopsByFolder.get(op.folderPath);
      if (!keys) {
        keys = new Set();
        failedStopsByFolder.set(op.folderPath, keys);
      }
      keys.add(resolve(op.lockDir));
    }
  };
  const stopOpsByKey = new Map<string, Extract<RemovalOp, { kind: 'stop-server' }>[]>();
  for (const op of plan.ops) {
    if (op.kind !== 'stop-server') continue;
    const key = resolve(op.lockDir);
    let group = stopOpsByKey.get(key);
    if (!group) {
      group = [];
      stopOpsByKey.set(key, group);
    }
    group.push(op);
  }
  const verifySelectedFolders = (group: readonly Extract<RemovalOp, { kind: 'stop-server' }>[]) => {
    for (const op of group) {
      if (stopFailuresByOp.has(op)) continue;
      const mismatch = checkFolderIdentity(op);
      if (mismatch) recordFolderStopFailure(op, mismatch);
    }
  };
  const expectedPostStopLocks = new Map<string, ReturnType<typeof readLockFile>>();
  const stops = new Map<string, RemovalOpResult>();
  for (const [key, group] of stopOpsByKey) {
    for (const other of stopOpsByKey.values()) if (other !== group) verifySelectedFolders(other);
    verifySelectedFolders(group);
    const eligible = group.filter((op) => !stopFailuresByOp.has(op));
    if (eligible.length === 0) continue;
    const representative = eligible.find((op) => !op.preserveBrainState) ?? eligible[0];
    if (!representative.preserveBrainState) selectedStops.add(key);
    const beforeStop = readLockFile(key, 'server');
    verifiedByDefaultStop = undefined;
    const result = await executeUnchecked(representative);
    stops.set(key, result);
    if (result.status !== 'failed' && result.status !== 'blocked') {
      const afterStop = readLockFile(key, 'server');
      const verified =
        deps.stopServer === undefined
          ? verifiedByDefaultStop === undefined
            ? null
            : verifiedByDefaultStop
          : beforeStop.status === 'read'
            ? beforeStop.text
            : null;
      expectedPostStopLocks.set(
        key,
        verified !== null &&
          beforeStop.status === 'read' &&
          beforeStop.text === verified &&
          afterStop.status === 'read' &&
          afterStop.text === verified
          ? { status: 'read', lockPath: afterStop.lockPath, text: verified }
          : { status: 'missing', lockPath: beforeStop.lockPath },
      );
    }
  }
  for (const [key, group] of stopOpsByKey) {
    const shared = stops.get(key);
    const expected = expectedPostStopLocks.get(key);
    for (const op of group) {
      if (!op.folderPath || stopFailuresByOp.has(op)) continue;
      const mismatch = checkFolderIdentity(op);
      if (mismatch) recordFolderStopFailure(op, mismatch);
    }
    if (!shared || shared.status === 'failed' || shared.status === 'blocked') continue;
    const eligible = group.filter((op) => op.folderPath && !stopFailuresByOp.has(op));
    if (eligible.length === 0) continue;
    const current = readLockFile(key, 'server');
    let failureDetail: string | undefined;
    if (current.status === 'read-error') {
      failureDetail =
        current.obstruction !== undefined || current.error.includes(current.lockPath)
          ? current.error
          : `Cannot read the server lock at ${current.lockPath}: ${current.error}`;
    } else if (current.status === 'foreign-owner') {
      failureDetail = describeLockOwnershipRefusal(current);
    } else if (
      current.status === 'read' &&
      (expected?.status !== 'read' || expected.text !== current.text)
    ) {
      failureDetail = `Server lock at ${current.lockPath} changed or was not verified by shutdown; dependent files were left untouched; confirm no server is running for this folder and retry cleanup.`;
    }
    if (failureDetail !== undefined) {
      stops.set(key, { op: eligible[0], status: 'failed', detail: failureDetail });
      for (const op of eligible) {
        recordFolderStopFailure(op, { op, status: 'failed', detail: failureDetail });
      }
    }
  }

  const results: RemovalOpResult[] = [];
  for (const op of plan.ops) {
    if (op.kind === 'stop-server') {
      const ownFailure = stopFailuresByOp.get(op);
      if (ownFailure) {
        results.push(ownFailure);
        continue;
      }
      const result = stops.get(resolve(op.lockDir));
      if (result) results.push({ ...result, op });
      continue;
    }
    if (
      !op.folderPath &&
      results.some(
        ({ op, status }) => op.folderPath && (status === 'failed' || status === 'blocked'),
      )
    ) {
      results.push({
        op,
        status: 'blocked',
        detail: 'Global cleanup skipped because folder cleanup failed.',
      });
      continue;
    }
    const rejection = op.folderPath ? rejectedFolders.get(op.folderPath) : undefined;
    if (rejection !== undefined) {
      results.push({ op, status: 'blocked', detail: rejection });
      continue;
    }
    const folderFailures = op.folderPath ? failedStopsByFolder.get(op.folderPath) : undefined;
    const required = op.requiresStoppedServers ?? [...stops.keys()];
    const blocked = required.filter((lockDir) => {
      const key = resolve(lockDir);
      if (folderFailures?.has(key)) return true;
      const stop = stops.get(key);
      return !stop || stop.status === 'failed' || stop.status === 'blocked';
    });
    if (blocked.length > 0) {
      results.push({
        op,
        status: 'blocked',
        detail: `left untouched because server shutdown was not verified (${blocked.length} server blocker${blocked.length === 1 ? '' : 's'}; see the stop-server failures).`,
      });
      continue;
    }
    if (
      (op.kind === 'host-sign-in-credentials' || op.kind === 'terminal-sign-in-credentials') &&
      results.some(
        (result) => result.op.kind === 'stop-background-host' && result.status === 'failed',
      )
    ) {
      results.push({
        op,
        status: 'blocked',
        detail:
          'kept because the background process was not stopped; run uninstall again after it stops to remove it',
      });
      continue;
    }
    if (op.kind === 'remove-path' && op.requiresSuccessfulCleanup) {
      if (!op.folderPath) resolveMissingSecretService(results);
      const previousFailure = results.some((result) => {
        if (result.status !== 'failed' && result.status !== 'blocked') return false;
        if (!op.requiresStoppedServers) return true;
        if (result.op.folderPath && rejectedFolders.has(result.op.folderPath)) return false;
        return result.op.requiresStoppedServers?.some((lockDir) => required.includes(lockDir));
      });
      if (previousFailure) {
        results.push({
          op,
          status: 'blocked',
          detail:
            'left untouched so cleanup can be retried after the earlier failures are resolved',
        });
        continue;
      }
    }
    results.push(await execute(op));
  }

  return {
    results,
    removed: results.filter((r) => r.status === 'removed'),
    failed: results.filter((r) => r.status === 'failed' || r.status === 'blocked'),
  };
}

export async function describeAttachedClients(
  plan: RemovalPlan,
  probe: (lockDir: string) => Promise<number | null> = probeCollabClients,
): Promise<string[]> {
  const lines: string[] = [];
  const home = plan.ops.find((op) => op.group === 'Global directory');
  const removesDatabases =
    home?.kind === 'remove-path' &&
    !home.unlinkOnly &&
    !home.preserve?.includes(LOCAL_BRAINS_FOLDER);
  const stops = await Promise.all(
    plan.ops
      .filter((op) => op.kind === 'stop-server')
      .map(async ({ lockDir, preserveBrainState }) => {
        const folder = resolve(lockDir, '../..');
        const realFolder = await realpath(folder).catch(() => folder);
        return { lockDir: join(realFolder, relative(folder, lockDir)), preserveBrainState };
      }),
  );
  for (const [lockDir, group] of Map.groupBy(stops, (op) => op.lockDir)) {
    const clients = await probe(lockDir);
    if (clients === null || clients === 0) continue;
    const warning =
      removesDatabases || group.some((op) => !op.preserveBrainState)
        ? 'Those windows will stop working, and restarting will NOT recover them — this removes the brain state they depend on.'
        : 'Those windows will disconnect. Save what you are writing first.';
    lines.push(
      `${clients} collaboration client${clients === 1 ? '' : 's'} ` +
        `(editor window${clients === 1 ? '' : 's'} or agents) ${clients === 1 ? 'is' : 'are'} ` +
        `connected to the server at ${lockDir}. ${warning}`,
    );
  }
  return lines;
}

type ResolvedDeps = Required<Omit<RunRemovalDeps, 'scanProcesses' | 'selfChannel'>> & {
  unlinkOnly: ReadonlySet<string>;
};

async function executeOp(op: RemovalOp, deps: ResolvedDeps): Promise<RemovalOpResult> {
  switch (op.kind) {
    case 'refuse-folder':
      return { op, status: 'failed' };
    case 'stop-server': {
      const { stopped, failed, skipped } = await deps.stopServer(op.lockDir);
      if (failed.length > 0) {
        const detail = failed.map((f) => `pid ${f.pid}: ${f.error}`).join('; ');
        return {
          op,
          status: 'failed',
          detail: `could not stop the server (${detail}); dependent files were left untouched; stop the server and retry cleanup`,
        };
      }
      if (skipped) return { op, status: 'skipped', detail: skipped };
      return { op, status: stopped > 0 ? 'removed' : 'not-present' };
    }
    case 'keychain-token': {
      const { touched, keychainError, keychainServices, keychainOperation } = await deps.clearToken(
        op.host,
      );
      if (keychainError) {
        const services = keychainServices ?? [currentDesktopProduct().keyringService];
        const entry = keychainEntries(op.platform, op.host, services);
        if (keychainOperation === 'open') {
          return {
            op,
            status: 'skipped',
            detail: `could not open the OS keychain (${keychainError}); if an earlier version saved a GitHub token there, remove it manually: ${entry}`,
          };
        }
        return {
          op,
          status: 'failed',
          detail: `keychain unreachable (${keychainError}); remove manually: ${entry}`,
        };
      }
      return { op, status: touched.length > 0 ? 'removed' : 'not-present' };
    }
    case 'start-at-login': {
      const outcome = await deps.removeStartAtLogin({
        home: op.home,
        platform: op.platform,
        channel: op.channel,
        env: deps.env,
      });
      switch (outcome.kind) {
        case 'removed':
          return { op, status: 'removed' };
        case 'not-present':
          return { op, status: 'not-present' };
        case 'skipped':
          return { op, status: 'skipped', detail: outcome.detail };
        case 'failed':
          return { op, status: 'failed', detail: outcome.cause };
        default: {
          const exhaustive: never = outcome;
          throw new Error(`unhandled start-at-login outcome: ${JSON.stringify(exhaustive)}`);
        }
      }
    }
    case 'stop-background-host':
      return backgroundHostStopResult(op, await deps.stopBackgroundHost(op.home));
    case 'host-sign-in-credentials':
      return signInClearResult(op, await deps.clearHostSignIn(op.service));
    case 'terminal-sign-in-credentials': {
      const clear = async () => {
        const cleared = await deps.clearHostSignIn(op.service);
        if (!cleared.keychainError) rmSync(cliCloudPointerPath(op.home), { force: true });
        return cleared;
      };
      const clearLocked = async () =>
        (await import('./cli-auth.ts')).withCliAuthLock(op.home, clear);
      if (pathPresent(cliCloudStateDirectory(op.home)))
        return signInClearResult(op, await clearLocked());
      const unlocked = await clear();
      if (unlocked.keychainError || !pathPresent(cliCloudStateDirectory(op.home)))
        return signInClearResult(op, unlocked);
      const locked = await clearLocked();
      return signInClearResult(op, { ...locked, removed: unlocked.removed + locked.removed });
    }
    case 'shell-block': {
      const resolved = resolveRemovalFilePath(op.rcFile);
      if (resolved.kind === 'not-present') return { op, status: 'not-present' };
      if (resolved.kind === 'declined' && resolved.reason === 'missing-symlink-target') {
        return {
          op,
          status: 'skipped',
          detail: `left the dangling shell symlink untouched; no target file contains a PATH block to remove: ${op.rcFile}`,
        };
      }
      if (resolved.kind === 'declined')
        return {
          op,
          status: 'failed',
          detail: `${configurationDeclineDetail(resolved.reason)}: ${op.rcFile}`,
        };
      let before: string;
      try {
        before = readFileSync(resolved.path, 'latin1');
      } catch (error) {
        return {
          op,
          status: 'failed',
          detail: `${configurationDeclineDetail(configFileDeclineReason(error))}: ${op.rcFile}`,
        };
      }
      const { text, changed, madeFile } = stripManagedPathBlock(before);
      if (!changed) return { op, status: 'not-present' };
      if (madeFile && !resolved.symlink) {
        rmSync(op.rcFile, { force: true });
        return { op, status: 'removed', detail: 'file removed (was OpenKnowledge-owned)' };
      }
      atomicWriteFileSync(resolved.path, Buffer.from(text, 'latin1'), {
        mode: existingFileMode(resolved.path),
      });
      return { op, status: 'removed' };
    }
    case 'extra-symlink': {
      if (!extraSymlinkStillOurs(op.path, op.target)) return { op, status: 'not-present' };
      unlinkSync(op.path);
      return { op, status: 'removed' };
    }
    case 'mcp-entry': {
      const outcome = removeOwnMcpEntry(
        op.scope === 'user'
          ? { ...userMcpTarget(op.editorId), configPath: () => op.configPath }
          : EDITOR_TARGETS[op.editorId],
        op.cwd,
        op.home,
        op.scope === 'project' ? op.configPath : undefined,
        deps.env,
      );
      switch (outcome.kind) {
        case 'removed':
          if (outcome.trustDetail) {
            return {
              op,
              status: 'removed',
              detail: outcome.trustDetail,
            };
          }
          return { op, status: 'removed' };
        case 'not-present':
          return { op, status: 'not-present' };
        case 'left-foreign':
          return {
            op,
            status: 'skipped',
            detail:
              'could not verify this entry. Check the listed file before removing it by hand.',
          };
        case 'declined':
          if (
            op.scope === 'project' &&
            (outcome.reason === 'unresolved-symlink' ||
              (op.editorId === 'pi' && outcome.reason === 'missing-symlink-target'))
          ) {
            return projectConfigLinkFailure(op);
          }
          if (outcome.reason === 'missing-symlink-target') {
            return {
              op,
              status: 'skipped',
              detail: `left the dangling configuration symlink untouched; no target file contains an OpenKnowledge entry to remove: ${op.configPath}`,
            };
          }
          return {
            op,
            status: 'failed',
            detail: configurationDeclineDetail(outcome.reason, op.editorId),
          };
        default: {
          const _exhaustive: never = outcome;
          throw new Error(
            `unhandled mcp-remove outcome: ${(_exhaustive as { kind: string }).kind}`,
          );
        }
      }
    }
    case 'launch-entry': {
      const outcome = removeOwnLaunchEntry(op.brainRoot);
      switch (outcome.kind) {
        case 'removed':
          return { op, status: 'removed' };
        case 'not-present':
          return { op, status: 'not-present' };
        case 'declined':
          if (outcome.reason === 'unresolved-symlink') return projectConfigLinkFailure(op);
          if (outcome.reason === 'missing-symlink-target') {
            return {
              op,
              status: 'skipped',
              detail: `left the dangling configuration symlink untouched; no target file contains an OpenKnowledge entry to remove: ${join(op.brainRoot, '.claude', 'launch.json')}`,
            };
          }
          return {
            op,
            status: 'failed',
            detail: configurationDeclineDetail(outcome.reason),
          };
        default: {
          const _exhaustive: never = outcome;
          throw new Error(
            `unhandled launch-remove outcome: ${(_exhaustive as { kind: string }).kind}`,
          );
        }
      }
    }
    case 'git-exclude': {
      const result = removeOkPathsFromGitExclude(
        op.brainRoot,
        removableGitExcludePaths(op.brainRoot),
      );
      if (result.kind === 'no-exclude') {
        switch (result.reason) {
          case 'unverified':
            return {
              op,
              status: 'skipped',
              detail: 'Could not verify the Git exclude file for this folder',
            };
          case 'inaccessible':
            return {
              op,
              status: 'failed',
              detail: 'could not write .git/info/exclude (inaccessible)',
            };
          case 'malformed-pointer':
            return {
              op,
              status: 'failed',
              detail: `could not locate .git/info/exclude; repair the .git pointer at ${join(op.brainRoot, '.git')} by restoring permissions or access to its repository, including any mounted volume. If its contents are malformed, restore a valid gitdir: <path> line pointing to the existing Git directory. For a linked worktree, run git worktree repair from the main repository with this worktree's path. If the repository is permanently gone, back up and remove only the stale .git pointer file, then retry cleanup`,
            };
          case 'network-pointer':
            return {
              op,
              status: 'skipped',
              detail: `left the Git exclude file unchanged: the repository of ${op.brainRoot} is on a network path, which OpenKnowledge doesn't open. The repository and this folder's link to it need no repair. To finish, remove only the lines for this brain from info/exclude in that repository. A line with no folder in front, such as ${OPENKNOWLEDGE_DIR}/, also hides the files of other brains there, so if the repository holds any, keep that line and add an exception below it for this brain, such as !/notes/${OPENKNOWLEDGE_DIR}/ for a brain in notes`,
            };
          case 'no-git':
          case 'no-info-dir':
            return { op, status: 'not-present' };
        }
      }
      if (result.addedExceptions.length > 0) {
        return {
          op,
          status: 'removed',
          detail: 'added brain-scoped exceptions; preserved broader Git exclusions',
        };
      }
      return { op, status: result.removed.length > 0 ? 'removed' : 'not-present' };
    }
    case 'remove-path': {
      if (op.group === 'Global directory') await closeCliLogger();
      return executeRemovePath(op, deps.unlinkOnly.has(op.path));
    }
  }
}

function keychainApp(platform: NodeJS.Platform): string {
  if (platform === 'win32') return 'Credential Manager';
  return platform === 'darwin' ? 'Keychain Access' : 'a Secret Service password manager';
}

function keychainEntries(
  platform: NodeJS.Platform,
  host: string,
  services: readonly string[],
): string {
  if (platform === 'win32') {
    const targets = services.map((service) => `${host}.${service}`);
    return `${keychainApp(platform)} → ${quotedNames('entry', 'entries', targets)}`;
  }
  return `${keychainApp(platform)} → ${quotedNames('service', 'services', services)}, account "${host}"`;
}

function quotedNames(singular: string, plural: string, names: readonly string[]): string {
  const quoted = names.map((name) => `"${name}"`);
  if (quoted.length === 1) return `${singular} ${quoted[0]}`;
  return `${plural} ${quoted.slice(0, -1).join(', ')} and ${quoted.at(-1)}`;
}

function hasSavedSignIn(stateRoots: readonly string[]): boolean {
  return stateRoots.some(
    (root) =>
      pathPresent(join(root, 'cloud-cli', 'account.json')) ||
      journalHoldsSavedSignIn(join(root, 'background', 'credential-persistence')),
  );
}

function resolveMissingSecretService(results: RemovalOpResult[]): void {
  const signIns = results.filter(
    ({ op }) =>
      op.kind === 'host-sign-in-credentials' || op.kind === 'terminal-sign-in-credentials',
  );
  if (!signIns.every((result) => result.uncheckedService)) return;
  const terminal = signIns.find(({ op }) => op.kind === 'terminal-sign-in-credentials')?.op;
  if (terminal?.kind !== 'terminal-sign-in-credentials' || terminal.platform !== 'linux') return;
  if (results.some(({ op, status }) => op.kind === 'stop-background-host' && status === 'skipped'))
    return;
  let kept: string | undefined;
  try {
    if (hasSavedSignIn(terminal.signInRoots)) kept = 'a Cloud sign-in was saved on this computer';
  } catch {
    kept = 'could not read whether a Cloud sign-in was saved on this computer';
  }
  for (const result of signIns) {
    result.status = kept ? 'failed' : 'skipped';
    result.detail = kept
      ? `${kept}; start or install a Secret Service password store, then run uninstall again`
      : `could not check for a Cloud sign-in; if you signed in here, remove manually: ${keychainApp(terminal.platform)} → service "${result.uncheckedService}"`;
  }
}

function signInClearResult(
  op: Extract<RemovalOp, { kind: 'host-sign-in-credentials' | 'terminal-sign-in-credentials' }>,
  { removed, keychainError, secretServiceMissing }: ClearHostSignInResult,
): RemovalOpResult {
  if (keychainError) {
    const entries =
      op.platform === 'win32' ? `entries ending in ".${op.service}"` : `service "${op.service}"`;
    return {
      op,
      status: 'failed',
      uncheckedService: secretServiceMissing ? op.service : undefined,
      detail: `keychain unreachable (${keychainError}); remove manually: ${keychainApp(op.platform)} → ${entries}`,
    };
  }
  return { op, status: removed > 0 ? 'removed' : 'not-present' };
}

function causeSentence(cause: string): string {
  return asSentence(`${cause.charAt(0).toUpperCase()}${cause.slice(1)}`);
}

const RERUN_IF_SIGN_IN_SAVED =
  'If it saves its sign-in again before it ends, run uninstall again afterwards to remove it';

function mayStillRunDetail(pid: number): string {
  return `It may still be running; to end it, quit ${currentDesktopProduct().productName} from the menu bar or tray. ${endProcessAdvice(pid)} ${RERUN_IF_SIGN_IN_SAVED}`;
}

function backgroundHostStopResult(
  op: Extract<RemovalOp, { kind: 'stop-background-host' }>,
  stop: BackgroundHostStop,
): RemovalOpResult {
  switch (stop.kind) {
    case 'stopped':
      return { op, status: 'removed' };
    case 'not-running':
      return { op, status: 'not-present' };
    case 'read-failure':
      return { op, status: 'failed', detail: stop.message };
    case 'refused':
      return {
        op,
        status: 'failed',
        detail: `the background process (pid ${stop.pid}) refused to stop. ${causeSentence(stop.cause)} Its files and saved sign-ins were kept; resolve that, then run uninstall again`,
      };
    case 'not-asked':
      if (resolveDesktopProductName() === 'oss')
        return {
          op,
          status: 'failed',
          detail: `did not ask the background process (pid ${stop.pid}) to stop. ${causeSentence(stop.cause)} Its files and saved sign-ins were kept; stop that running background process (pid ${stop.pid}) first, then run uninstall again`,
        };
      return {
        op,
        status: 'skipped',
        detail: `did not ask the background process (pid ${stop.pid}) to stop. ${causeSentence(stop.cause)} ${mayStillRunDetail(stop.pid)}`,
      };
    case 'other-build':
      return {
        op,
        status: 'failed',
        detail: `did not ask the background process (pid ${stop.pid}) to stop because it belongs to a different ${currentDesktopProduct().productName} build or server. Its files and saved sign-ins were kept; quit that running ${currentDesktopProduct().productName} build first, then run uninstall again`,
      };
    case 'older':
      return {
        op,
        status: 'skipped',
        detail: `did not ask the background process (pid ${stop.pid}) to stop. It is older than this CLI, so this build cannot control it. If an earlier ${currentDesktopProduct().productName} app is still open, quit that app first: while it is open, it keeps this process running and can start it again after it is ended. Without the app, it ends by itself once nothing has used it for ten minutes. ${endProcessAdvice(stop.pid)} ${RERUN_IF_SIGN_IN_SAVED}`,
      };
    case 'unanswered':
      return {
        op,
        status: 'skipped',
        detail: `asked the background process (pid ${stop.pid}) to stop but could not confirm that it did. ${causeSentence(stop.cause)} ${mayStillRunDetail(stop.pid)}`,
      };
    case 'still-stopping':
      return {
        op,
        status: 'skipped',
        detail: `the background process (pid ${stop.pid}) is stopping but had not exited after ${Math.round(stop.waitedMs / 1000)} seconds. It ends by itself when its stop finishes. ${RERUN_IF_SIGN_IN_SAVED}`,
      };
  }
}

function projectConfigLinkFailure(
  op: Extract<RemovalOp, { kind: 'mcp-entry' | 'launch-entry' }>,
): RemovalOpResult {
  const brainRoot = op.kind === 'mcp-entry' ? op.cwd : op.brainRoot;
  const path = op.kind === 'mcp-entry' ? op.configPath : join(brainRoot, '.claude', 'launch.json');
  const pi = op.kind === 'mcp-entry' && op.editorId === 'pi';
  const trust = pi ? " Pi's separate folder trust grant has not been checked or removed." : '';
  const link = inspectProjectConfigLink(brainRoot, path);
  let action: string;
  if (link.kind === 'ancestor-link') {
    action = `Fix the linked folder ${escapeDisplayPath(link.folder)} first. Replace it with a regular folder, point it inside the brain or remove the link`;
  } else if (link.kind === 'file-link') {
    action = pi
      ? 'Restore the OpenKnowledge bridge file in place of this link or remove the obsolete link'
      : 'Replace this symbolic link with a regular file inside the brain or remove the obsolete link';
  } else {
    action = 'Check the symbolic links along this brain path';
  }
  return {
    op,
    status: 'failed',
    detail: `Left ${escapeDisplayPath(path)} untouched.${trust} ${action}, then retry cleanup.`,
  };
}

type ProjectConfigLink =
  | { kind: 'ancestor-link'; folder: string }
  | { kind: 'file-link' }
  | { kind: 'unknown' };

function outsideBrain(relativePath: string): boolean {
  return isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith(`..${sep}`);
}

function inspectProjectConfigLink(brainRoot: string, path: string): ProjectConfigLink {
  const localPath = relative(brainRoot, path);
  if (!localPath || outsideBrain(localPath)) return { kind: 'unknown' };
  try {
    const realRoot = realpathSync(brainRoot);
    let folder = brainRoot;
    for (const segment of localPath.split(sep).slice(0, -1)) {
      folder = join(folder, segment);
      const entry = lstatSync(folder);
      let resolvedFolder: string;
      try {
        resolvedFolder = realpathSync(folder);
      } catch {
        return entry.isSymbolicLink() ? { kind: 'ancestor-link', folder } : { kind: 'unknown' };
      }
      if (outsideBrain(relative(realRoot, resolvedFolder))) {
        return { kind: 'ancestor-link', folder };
      }
      if (!lstatSync(resolvedFolder).isDirectory()) return { kind: 'unknown' };
    }
    return lstatSync(path).isSymbolicLink() ? { kind: 'file-link' } : { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' };
  }
}

function configurationDeclineDetail(reason: McpConfigDeclineReason, editorId?: EditorId): string {
  switch (reason) {
    case 'permission-denied':
    case 'missing-symlink-target':
    case 'unresolved-symlink':
    case 'not-a-file':
    case 'unreadable':
    case 'disappeared':
      return `configuration left untouched: ${configFileDeclineDetail(reason)}`;
    case 'oversize':
      return 'configuration left untouched (file is too large to edit safely); back up the file and reduce its size to 10 MiB or less while preserving needed settings, then retry cleanup';
    case 'duplicate-container':
      return 'configuration left untouched (duplicate server configuration blocks); combine the duplicate blocks while preserving their settings, then retry cleanup';
    case 'no-native-writer':
      return 'configuration left untouched (this install has no format-preserving TOML writer); remove the OpenKnowledge entry manually or reinstall OpenKnowledge, then retry cleanup';
    case 'unparseable':
      return editorId === 'openclaw'
        ? 'configuration left untouched (not plain JSON, which OpenClaw also accepts); if it has an OpenKnowledge entry, remove that by hand or with `openclaw mcp unset`'
        : 'configuration left untouched (unparseable); repair it and retry cleanup';
    default: {
      const exhaustive: never = reason;
      throw new Error(`unhandled configuration decline reason: ${exhaustive}`);
    }
  }
}

function removeEditionRecords(
  configDir: string,
  channel: DesktopProductName,
): 'removed' | 'not-present' | 'last-edition' {
  const local = join(configDir, LOCAL_DIR);
  for (const dir of [configDir, local]) {
    const entry = lstatSync(dir, { throwIfNoEntry: false });
    if (!entry) return 'last-edition';
    if (!entry.isDirectory()) throw new Error(`Expected a folder at ${dir}`);
  }
  const files = new Set(readdirSync(local));
  const channels: readonly DesktopProductName[] = [...INSTALLED_DESKTOP_PRODUCT_NAMES, DEV_CHANNEL];
  const otherLocator = channels.some(
    (name) => name !== channel && brainLocatorFileNames(name).some((file) => files.has(file)),
  );
  const manifestPath = join(local, STATE_MANIFEST_FILENAME);
  if (files.has(STATE_MANIFEST_FILENAME) && !lstatSync(manifestPath).isFile())
    throw new Error(`Expected a regular file at ${manifestPath}`);
  const state = readStateManifest(local);
  const projects =
    state.status === 'present' && 'convergedProjects' in state.manifest
      ? state.manifest.convergedProjects
      : {};
  if (!projects || typeof projects !== 'object' || Array.isArray(projects))
    throw new Error(`Invalid brain records at ${manifestPath}`);
  const remaining = Object.entries(projects).filter(([name]) => name !== channel);
  if (!otherLocator && remaining.length === 0) return 'last-edition';

  let status: RemovalStatus = 'not-present';
  if (state.status === 'present' && Object.hasOwn(projects, channel)) {
    const updated = { ...state.manifest, convergedProjects: Object.fromEntries(remaining) };
    atomicWriteFileSync(manifestPath, JSON.stringify(updated, null, 2), {
      mode: 0o600,
      flush: true,
    });
    status = 'removed';
  }
  for (const file of brainLocatorFileNames(channel)) {
    if (!files.has(file)) continue;
    unlinkSync(join(local, file));
    status = 'removed';
  }
  return status;
}

function entryGone(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function executeRemovePath(
  op: Extract<RemovalOp, { kind: 'remove-path' }>,
  unlinkOnly: boolean,
): RemovalOpResult {
  if (op.requireOurShadow) {
    if (entryGone(op.path)) return { op, status: 'not-present' };
    if (!op.folderRealPath || ownedShadowRepo(op.folderRealPath) !== op.path) {
      return { op, status: 'skipped', detail: 'Shadow repository ownership could not be verified' };
    }
  }
  if (op.requireOurState && !stateDirIsOurs(op.path)) {
    return { op, status: 'skipped', detail: 'not verified as OpenKnowledge — left untouched' };
  }
  if (op.requireOurSkill) {
    const kept = keptSkillCopy(op);
    if (kept !== null) return kept;
  }
  if (op.noSymlinkParents) {
    for (const parent of op.noSymlinkParents) {
      try {
        if (lstatSync(parent).isSymbolicLink()) {
          return {
            op,
            status: 'skipped',
            detail: `${parent} is a symbolic link; left untouched`,
          };
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
  }
  if (op.containWithin) {
    if (op.requireOurSkill) assertSkillTargetContained(op.path, op.containWithin);
    else assertBrainRemovalSafe(op.path, op.containWithin);
  }
  let leafStat: ReturnType<typeof lstatSync> | undefined;
  try {
    leafStat = lstatSync(op.path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (!leafStat) return { op, status: 'not-present' };

  if (leafStat.isSymbolicLink()) {
    unlinkSync(op.path);
    return { op, status: 'removed' };
  }

  if (unlinkOnly) {
    return {
      op,
      status: 'failed',
      detail: `Expected a symbolic link at ${op.path}. The path changed during shutdown. Check it and retry cleanup.`,
    };
  }

  if (op.folderState) {
    const configDir =
      op.folderState.layout === 'external' ? join(op.path, OPENKNOWLEDGE_DIR) : op.path;
    const status = removeEditionRecords(configDir, op.folderState.channel);
    if (status !== 'last-edition')
      return { op, status, detail: 'Kept folder records used by other editions' };
  }

  if (op.preserve && op.preserve.length > 0) {
    return { op, status: removeAllExcept(op.path, op.preserve) ? 'removed' : 'not-present' };
  }

  rmSync(op.path, {
    recursive: true,
    force: true,
    maxRetries: process.platform === 'win32' ? 10 : 3,
    ...(process.platform === 'win32' ? { retryDelay: 200 } : {}),
  });
  return { op, status: 'removed' };
}

const CHANGED_SKILL_COPY_DETAIL =
  'differs from the skill OpenKnowledge installs (edited, or left by an older version) — left untouched; delete it yourself if you no longer want it';

function keptRetiredSkillCopy(
  op: Extract<RemovalOp, { kind: 'remove-path' }>,
): RemovalOpResult | null {
  const state = retiredSkillCopyState(op.path);
  switch (state) {
    case 'ours':
      return null;
    case 'absent':
      return { op, status: 'not-present' };
    case 'changed':
      return { op, status: 'skipped', detail: CHANGED_SKILL_COPY_DETAIL };
    case 'foreign':
    case 'unreadable':
      return {
        op,
        status: 'skipped',
        detail: "not verified as OpenKnowledge's skill folder — left untouched",
      };
    default: {
      const exhaustive: never = state;
      throw new Error(`unhandled retired skill copy: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function keptSkillCopy(op: Extract<RemovalOp, { kind: 'remove-path' }>): RemovalOpResult | null {
  if (isRetiredBuiltinSkillName(basename(op.path))) return keptRetiredSkillCopy(op);
  if (cloudSkillFolderState(op.path) !== 'cloud') {
    return pathPresent(op.path)
      ? {
          op,
          status: 'skipped',
          detail: "not verified as OpenKnowledge's skill folder — left untouched",
        }
      : { op, status: 'not-present' };
  }
  const copy = classifyDiscoverySkillCopy(op.path, currentDesktopProduct());
  switch (copy.kind) {
    case 'ours':
      return op.skillAlsoUsedBy === undefined
        ? null
        : {
            op,
            status: 'skipped',
            detail: `${op.skillAlsoUsedBy} uses it too — left untouched`,
          };
    case 'changed':
      return { op, status: 'skipped', detail: CHANGED_SKILL_COPY_DETAIL };
    case 'other-edition':
      return {
        op,
        status: 'skipped',
        detail: copy.writer
          ? `written by ${copy.writer.productName}, which may still use it — left untouched`
          : 'written by another OpenKnowledge edition — left untouched',
      };
    default: {
      const exhaustive: never = copy;
      throw new Error(`unhandled skill copy: ${JSON.stringify(exhaustive)}`);
    }
  }
}

function removeAllExcept(dir: string, keep: readonly string[]): boolean {
  let removedAny = false;
  for (const entry of readdirSync(dir)) {
    if (keep.includes(entry)) continue;
    const path = join(dir, entry);
    const nested = keep.flatMap((kept) =>
      kept.startsWith(`${entry}/`) ? [kept.slice(entry.length + 1)] : [],
    );
    if (nested.length > 0 && lstatSync(path).isDirectory()) {
      if (removeAllExcept(path, nested)) removedAny = true;
      continue;
    }
    rmSync(path, {
      recursive: true,
      force: true,
      maxRetries: process.platform === 'win32' ? 10 : 3,
      ...(process.platform === 'win32' ? { retryDelay: 200 } : {}),
    });
    removedAny = true;
  }
  return removedAny;
}

function removableGitExcludePaths(brainRoot: string): readonly string[] {
  const sharedPaths = new Set<string>([join(brainRoot, '.claude', 'launch.json')]);
  for (const id of ALL_EDITOR_IDS) {
    const path = EDITOR_TARGETS[id].projectConfigPath?.(brainRoot);
    if (path) sharedPaths.add(path);
  }
  return getOkArtifactPaths(brainRoot).filter((path) => {
    const absolute = join(brainRoot, path);
    if (!sharedPaths.has(absolute)) return true;
    try {
      lstatSync(absolute);
      return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw err;
    }
  });
}
