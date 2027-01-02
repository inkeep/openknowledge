import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep, win32 } from 'node:path';
import {
  AGENTS_SKILLS_ROOT,
  classifySkillServability,
  decodeSkillCompanions,
  detectFmRegion,
  type FrontmatterValue,
  fmRegionSizeError,
  isProtectedSkillName,
  isReservedSkillName,
  isSkillInstallTarget,
  isValidAgentSkillName,
  LEGACY_SKILL_STORE_ROOT,
  parseFrontmatterRecord,
  type SkillImportSuccessSchema,
  skillFilePathSegments,
} from '@inkeep/openknowledge-core';
import { decodeWholeFileUtf8 } from '@inkeep/openknowledge-core/asset-type';
import { parseSkillDir, type SkillHostId } from '@inkeep/openknowledge-core/skills-catalog';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { z } from 'zod';
import { patchSkillMd } from './content/skill-content.ts';
import {
  applySkillBundleFileRename,
  applySkillDelete,
  applySkillDirNameSync,
  applySkillMove,
  applySkillWrite,
  readSkillMdToRewrite,
} from './content/skills-write.ts';
import { describeFmEditError, fmEditProblemInWords } from './fm-edit-error.ts';
import {
  tracedChmodSync,
  tracedCpSync,
  tracedMkdirSync,
  tracedRenameSync,
  tracedRmdirSync,
  tracedRmSync,
  tracedSymlinkSync,
  tracedWriteFileSync,
} from './fs-traced.ts';
import { errnoCode } from './http/handler-utils.ts';
import {
  type InPlaceSkill,
  isLinkedOutSkillDir,
  knownSkillRootsFor,
  linkedOutSkillDirNamed,
  manifestLinksOut,
  realOrSelf,
  scanGlobalInPlaceSkills,
  scanGlobalInPlaceSkillsNamed,
} from './in-place-skills.ts';
import {
  readInstalledSkills,
  recordSkillInstall,
  removeSkillInstall,
} from './installed-skills-marker.ts';
import { getLogger } from './logger.ts';
import type { MachineSkillCatalog } from './machine-skill-catalog.ts';
import {
  contentHashOnceMoved,
  copyManagedSkillDir,
  manifestOnceMoved,
  removeManagedSkillCopy,
  setAsideSkillCopy,
} from './managed-skill-copy.ts';
import { escapesRoot } from './path-utils.ts';
import {
  canSurrenderSkillCopyAt,
  holdsNothingNew,
  inspectSkillFolder,
  isCheckoutOfRepositoryElsewhere,
  ownsNothing,
  surrenderedTo,
} from './skill-folder-ownership.ts';
import {
  clearSkillMoveRetentionQuietly,
  describeRetainedOccupant,
  readSkillContentHash,
  SKILL_MOVE_COLLISION_DETAIL,
} from './skill-move-occupant.ts';
import { readSkillMoveRetention } from './skill-move-retained-store.ts';
import {
  clearSkillPlacements,
  forgetSkillCopyPlacements,
  removeSkillPlacement,
} from './skill-placements.ts';
import {
  listSkillBundledFilePaths,
  listSkillFilesLeftOutByName,
  projectInPlaceSkill,
  removeInPlaceSkillCopies,
  skillProjectionRoots,
} from './skill-projection.ts';
import { rewriteSkillRefsAcrossScope } from './skill-ref-rename.ts';
import type { SkillRenameHashes } from './skill-reimport-plan.ts';
import { skillFolderWithin } from './skill-source-folders.ts';
import type { SkillInlineImportRequest } from './skills-served/studio-api-contract.ts';
import { wellFormedSkillName } from './skills-served/studio-reads.ts';

export function insideDir(dir: string, rel: string): string | null {
  const norm = rel.split('\\').join('/');
  if (
    norm === '' ||
    win32.isAbsolute(norm) ||
    norm.includes('\0') ||
    norm.split('/').some((seg) => seg === '..')
  ) {
    return null;
  }
  const abs = resolve(dir, norm);
  return abs.startsWith(dir + sep) ? abs : null;
}

function nearestExistingPath(path: string): string | null {
  let cursor = path;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
  return cursor;
}

export function insideRealSkill(
  home: string,
  skillDir: string,
  rel: string,
  allowMissing = false,
): string | null {
  const abs = insideDir(skillDir, rel);
  if (abs === null) return null;
  try {
    const root = realpathSync(skillDir);
    const homeRel = relative(realpathSync(home), root);
    if (homeRel === '' || escapesRoot(homeRel)) return null;
    const existing = allowMissing ? nearestExistingPath(abs) : abs;
    if (existing === null) return null;
    const actual = realpathSync(existing);
    const relActual = relative(root, actual);
    if ((!allowMissing && relActual === '') || escapesRoot(relActual)) return null;
    return resolve(actual, relative(existing, abs));
  } catch {
    return null;
  }
}

export function skillFileEtag(bytes: Uint8Array): string {
  return `"sha256-${createHash('sha256').update(bytes).digest('hex')}"`;
}

export async function readListedSkillFile(
  skill: { readonly dir: string; readonly filePaths: readonly string[] } | undefined,
  path: string,
): Promise<{ path: string; text: string | null; etag: string } | undefined> {
  if (skill === undefined) return undefined;
  const listed = ['SKILL.md', ...skill.filePaths].find((file) => file === path);
  if (listed === undefined) return undefined;
  let bytes: Buffer;
  try {
    const root = realpathSync(skill.dir);
    const file = realpathSync(join(root, listed));
    if (escapesRoot(relative(root, file))) return undefined;
    bytes = await readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  return { path: listed, text: decodeWholeFileUtf8(bytes) ?? null, etag: skillFileEtag(bytes) };
}

export function insideRealHome(home: string, path: string): boolean {
  try {
    const existing = nearestExistingPath(path);
    if (existing === null) return false;
    return !escapesRoot(relative(realpathSync(home), realpathSync(existing)));
  } catch {
    return false;
  }
}

function absentPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function existsPathEntry(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (absentPathError(error)) return false;
    throw error;
  }
}

function isDirectoryPath(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (error) {
    if (absentPathError(error)) return false;
    throw error;
  }
}

export function isAdmittedMachineSkillPath(home: string, skillDir: string, name: string): boolean {
  try {
    if (!insideRealHome(home, skillDir)) return false;
    const realHome = realpathSync(home);
    const physical = realpathSync(skillDir);
    if (basename(physical) !== name) return false;
    const physicalRoot = dirname(physical);
    return knownSkillRootsFor(home, 'global').some(({ root }) => {
      const lexicalRoot = resolve(home, root);
      const expectedRoot = resolve(realHome, root);
      try {
        return realpathSync(lexicalRoot) === expectedRoot && physicalRoot === expectedRoot;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function isAdmittedMachineSkillLink(home: string, skillDir: string, name: string): boolean {
  try {
    if (basename(skillDir) !== name || !lstatSync(skillDir).isSymbolicLink()) return false;
    if (!insideRealHome(home, dirname(skillDir))) return false;
    const realHome = realpathSync(home);
    const linkRoot = dirname(skillDir);
    return knownSkillRootsFor(home, 'global').some(({ root }) => {
      const lexicalRoot = resolve(home, root);
      try {
        return linkRoot === lexicalRoot && realpathSync(lexicalRoot) === resolve(realHome, root);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

function isLegacyStoreResident(home: string, skillDir: string, name: string): boolean {
  try {
    if (skillDir !== resolve(home, LEGACY_SKILL_STORE_ROOT, name)) return false;
    return realpathSync(skillDir) === resolve(realpathSync(home), LEGACY_SKILL_STORE_ROOT, name);
  } catch {
    return false;
  }
}

interface MachineSkillRefusalFields {
  readonly ok: false;
  readonly status: 400 | 404 | 409 | 422 | 500;
  readonly urn:
    | 'urn:openknowledge:error:invalid-request'
    | 'urn:openknowledge:error:not-found'
    | 'urn:openknowledge:error:document-already-exists'
    | 'urn:openknowledge:error:skill-forked'
    | 'urn:openknowledge:error:skill-folder-linked'
    | 'urn:openknowledge:error:concurrent-operation'
    | 'urn:openknowledge:error:disk-divergence'
    | 'urn:openknowledge:error:internal';
  readonly title: string;
  readonly detail?: string;
  readonly detailIsCode?: true;
  readonly divergence?: SkillCopyDivergence;
  readonly link?: { readonly link: string; readonly target: string };
  readonly path?: string;
  readonly cause?: unknown;
  readonly removed?: true;
  readonly blocked?: string;
}

export type MachineSkillRefusal = MachineSkillRefusalFields &
  (
    | {
        readonly stranded?: readonly { readonly backup: string; readonly path: string }[];
        readonly leftOut?: never;
      }
    | { readonly leftOut?: readonly string[]; readonly stranded?: never }
  );

export interface SkillCopyDivergence {
  readonly differing: readonly string[];
  readonly unverified: readonly string[];
}

export const ANOTHER_SKILL_FOLDER = 'another skill folder';

export function listed(items: readonly string[]): string {
  const unique = [...new Set(items)].sort();
  return unique.length < 2
    ? unique.join('')
    : `${unique.slice(0, -1).join(', ')} and ${unique.at(-1)}`;
}

function skillFolders(editors: readonly string[]): string {
  return listed(
    editors.map((editor) =>
      editor === ANOTHER_SKILL_FOLDER ? editor : `the ${editor} skill folder`,
    ),
  );
}

export function divergenceParts(
  name: string,
  { differing, unverified }: SkillCopyDivergence,
  version: string,
  matchTarget: string,
): { readonly causes: string; readonly steps: string } {
  const severalDiffer = new Set(differing).size > 1;
  const severalUnverified = new Set(unverified).size > 1;
  const copies = severalDiffer ? 'the copies' : 'the copy';
  return {
    causes: [
      ...(differing.length > 0
        ? [
            `${copies} for ${listed(differing)} ${severalDiffer ? 'differ' : 'differs'} from ${version}`,
          ]
        : []),
      ...(unverified.length > 0
        ? [
            `${skillFolders(unverified)} ${severalUnverified ? 'are' : 'is'} named "${name}" but could not be verified as a copy of it`,
          ]
        : []),
    ].join(', and '),
    steps: [
      ...(differing.length > 0
        ? [`make ${copies} for ${listed(differing)} match ${matchTarget}`]
        : []),
      ...(unverified.length > 0
        ? [
            `make ${severalUnverified ? 'each of ' : ''}${skillFolders(unverified)} readable if it holds a copy of "${name}", or move it aside if it does not`,
          ]
        : []),
    ].join(', and '),
  };
}

function blockedEntry(path: string): string {
  return `OpenKnowledge cannot remove the entry at ${path}. Check the entry and its parent folder for links before changing anything there.`;
}

export function sourceRemovalBlocked(name: string, refusal: MachineSkillRefusal): string {
  if (refusal.divergence === undefined)
    return refusal.blocked === undefined
      ? `"${name}" has a copy that a move cannot remove, so nothing was moved.`
      : `For "${name}", nothing was moved. ${blockedEntry(refusal.blocked)}`;
  const { causes, steps } = divergenceParts(
    name,
    refusal.divergence,
    'the version that would be copied',
    'the one that would be copied',
  );
  return `A move removes every copy of "${name}", but ${causes}, so nothing was moved. To move it, ${steps}, then move it again.`;
}

function divergenceDetail(differing: readonly string[], unverified: readonly string[]): string {
  const list = (items: readonly string[]) => [...new Set(items)].sort().join(', ');
  return [
    ...(differing.length > 0
      ? [`The copy for ${list(differing)} differs from the verified one.`]
      : []),
    ...(unverified.length > 0
      ? [`The skill folder for ${list(unverified)} could not be verified.`]
      : []),
  ].join(' ');
}

function invalid(title: string, detail?: string): MachineSkillRefusal {
  return {
    ok: false,
    status: 400,
    urn: 'urn:openknowledge:error:invalid-request',
    title,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function invalidCode(title: string, code: string): MachineSkillRefusal {
  return { ...invalid(title, code), detailIsCode: true };
}

function missing(title: string): MachineSkillRefusal {
  return { ok: false, status: 404, urn: 'urn:openknowledge:error:not-found', title };
}

function occupied(title: string, detail?: string): MachineSkillRefusal {
  return {
    ok: false,
    status: 409,
    urn: 'urn:openknowledge:error:document-already-exists',
    title,
    ...(detail !== undefined ? { detail } : {}),
  };
}

function linkTargetAt(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'EINVAL' || code === 'ENOENT') return undefined;
    throw error;
  }
}

function folderLinked(
  title: string,
  link: { readonly link: string; readonly target: string },
): MachineSkillRefusal {
  return {
    ok: false,
    status: 409,
    urn: 'urn:openknowledge:error:skill-folder-linked',
    title,
    link,
  };
}

class LeftOutFilesFound extends Error {}

class RemovalTargetChanged extends Error {}

const SELECTED_SKILL_CHANGED: MachineSkillRefusal = {
  ok: false,
  status: 409,
  urn: 'urn:openknowledge:error:disk-divergence',
  title: 'The selected skill changed. Read it again before retrying.',
};

function thoseFiles(files: readonly string[]): string {
  return files.length === 1 ? 'that file' : 'those files';
}

export function leftOutRecovery(files: readonly string[], then: string): string {
  return `Move ${thoseFiles(files)} to a folder outside your skill folders, or delete ${files.length === 1 ? 'it' : 'them'}, then ${then}.`;
}

export function backupLocationsAtRemoval(
  staged: readonly string[],
  current: readonly string[],
): string {
  const unconfirmed = staged.filter((path) => !current.includes(path));
  return [
    ...(current.length > 0 ? [`The move left out ${current.join(', ')}.`] : []),
    ...(unconfirmed.length > 0
      ? [`These paths may have changed since removal stopped. Check ${unconfirmed.join(', ')}.`]
      : []),
    'Save any work you need outside your skill folders and compare both copies before removing either.',
  ].join(' ');
}

export interface MachineSkillMerge {
  readonly removed: readonly string[];
  readonly installed: readonly string[] | undefined;
}

function keepLocalFiles(from: string, to: string, merge: MachineSkillMerge): string | undefined {
  const removed = new Set(merge.removed);
  const installed = merge.installed && new Set(['SKILL.md', ...merge.installed]);
  const removedPaths = new Set([...removed].map((rel) => join(from, rel)));
  const walk = (prefix: string): string | undefined => {
    for (const entry of readdirSync(join(from, prefix), { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (removed.has(rel)) continue;
      const source = join(from, rel);
      const staged = join(to, rel);
      const there = lstatSync(staged, { throwIfNoEntry: false });
      if (there !== undefined && entry.isDirectory() !== there.isDirectory()) return rel;
      if (entry.isDirectory()) {
        if (there === undefined) tracedMkdirSync(staged);
        const clash = walk(rel);
        if (clash !== undefined) return clash;
      } else if (there !== undefined) {
        const replaceable =
          installed === undefined ||
          installed.has(rel) ||
          (entry.isFile() && readFileSync(source).equals(readFileSync(staged)));
        if (!replaceable) return rel;
      } else if (entry.isSymbolicLink()) {
        const target = readlinkSync(source);
        if (!removedPaths.has(resolve(dirname(source), target))) tracedSymlinkSync(target, staged);
      } else if (entry.isFile()) tracedCpSync(source, staged);
    }
    return undefined;
  };
  return walk('');
}

function concurrentOperation(title: string): MachineSkillRefusal {
  return { ok: false, status: 409, urn: 'urn:openknowledge:error:concurrent-operation', title };
}

function failuresOf(steps: readonly (() => void)[]): unknown[] {
  return steps.flatMap((step) => {
    try {
      step();
      return [];
    } catch (failure) {
      return [failure];
    }
  });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function internalError(title: string, detail?: string): MachineSkillRefusalFields {
  return {
    ok: false,
    status: 500,
    urn: 'urn:openknowledge:error:internal',
    title,
    ...(detail !== undefined ? { detail } : {}),
  };
}

type MachineSkillRead =
  | MachineSkillRefusal
  | { readonly ok: true; readonly selected: string; readonly dir: string; readonly raw: string };

type MachineSkillFileRead =
  | MachineSkillRefusal
  | { readonly ok: true; readonly bytes: Buffer<ArrayBuffer> };

type MachineSkillBundleRead =
  | MachineSkillRefusal
  | {
      readonly ok: true;
      readonly skillMd: string;
      readonly files: readonly { readonly path: string; readonly bytes: Buffer<ArrayBuffer> }[];
      readonly contentHash?: string;
      readonly leftOut?: readonly string[];
    };

type MachineSkillImport =
  | MachineSkillRefusal
  | { readonly ok: true; readonly success: z.input<typeof SkillImportSuccessSchema> };

type MachineSkillDelete =
  | MachineSkillRefusal
  | { readonly ok: true; readonly existed: boolean; readonly path: string };

type MachineSkillDuplicate = MachineSkillRefusal | { readonly ok: true; readonly name: string };
type MachineSkillMove = MachineSkillRefusal | { readonly ok: true };

interface MachineSkillRenameEdits {
  readonly body?: string;
  readonly description?: string;
}

type MachineSkillRenameFailure =
  | { readonly records: 'install records' | 'skill placement records'; readonly error: unknown }
  | {
      readonly records: 'editor copies';
      readonly step: 'remove' | 'create';
      readonly hosts: readonly SkillHostId[];
      readonly error: unknown;
    };

type MachineSkillRenameContentError =
  | { readonly stage: 'read' | 'write'; readonly cause: unknown }
  | { readonly stage: 'invalid'; readonly detail: string; readonly message: string };

type MachineSkillRename =
  | MachineSkillRefusal
  | {
      readonly ok: true;
      readonly from: string;
      readonly to: string;
      readonly preferred: boolean;
      readonly hashes: SkillRenameHashes | undefined;
      readonly bookkeepingFailures: readonly MachineSkillRenameFailure[];
      readonly contentEditError?: MachineSkillRenameContentError;
    };

type MachineSkillFileRename =
  | MachineSkillRefusal
  | { readonly ok: true; readonly bytes: Buffer<ArrayBuffer> };

function renamePatch(
  raw: string,
  name: string,
  edits: MachineSkillRenameEdits,
): Readonly<Record<string, FrontmatterValue>> {
  if (edits.description !== undefined) return { name, description: edits.description };
  if (edits.body === undefined) return { name };
  return fmRegionSizeError(detectFmRegion(raw).fenced) !== null ||
    typeof parseFrontmatterRecord(raw)?.description === 'string'
    ? { name }
    : { name, description: '' };
}

function rewriteRenamedSkillMd(
  home: string,
  skillsRoot: string,
  name: string,
  edits: MachineSkillRenameEdits,
): MachineSkillRenameContentError | null {
  const skillDir = join(skillsRoot, name);
  if (edits.body === undefined && edits.description === undefined) {
    const synced = applySkillDirNameSync({ skillDir, toName: name });
    if (synced.ok) return null;
    if (synced.stage !== 'patch') return { stage: synced.stage, cause: synced.cause };
    const failure = describeFmEditError(synced.error);
    return { stage: 'invalid', detail: failure, message: failure };
  }
  let raw: string;
  try {
    raw = readSkillMdToRewrite(skillDir);
  } catch (cause) {
    return { stage: 'read', cause };
  }
  const patched = patchSkillMd(
    raw,
    renamePatch(raw, name, edits),
    edits.body === undefined ? {} : { body: edits.body },
  );
  if (!patched.ok) {
    const failure = describeFmEditError(patched.error);
    return { stage: 'invalid', detail: failure, message: failure };
  }
  const description = parseFrontmatterRecord(patched.text)?.description;
  const written = applySkillWrite({
    boundary: home,
    skillsRoot,
    name,
    body: detectFmRegion(patched.text).body,
    frontmatter: { name, description: typeof description === 'string' ? description : '' },
    settledContent: patched.text,
  });
  if (written.ok) return null;
  return written.error.code === 'WRITE_ERROR'
    ? { stage: 'write', cause: written.error.cause ?? new Error(written.error.message) }
    : { stage: 'invalid', detail: written.error.code, message: written.error.message };
}

export interface MachineSkillSelection {
  readonly host?: string;
  readonly row: InPlaceSkill;
  readonly preferred: boolean;
}

export function machineSkillForHost(
  home: string,
  group: InPlaceSkill,
  host: string,
): InPlaceSkill | undefined {
  if (!group.hosts.includes(host)) return undefined;
  if (group.copyDirs.length === 0 && group.linkedHosts.length === 0) return group;
  const roots = knownSkillRootsFor(home, 'global');
  const directory = (id: string) => {
    const root = roots.find((entry) => entry.editor === id)?.root;
    if (root === undefined) return undefined;
    const dir = `${root}/${group.name}`;
    if (!group.linkedHosts.includes(id)) return dir;
    try {
      const target = skillFolderWithin(realpathSync(home), realpathSync(join(home, dir)));
      if (escapesRoot(target)) return undefined;
      return target === group.dir || group.copyDirs.includes(target) ? target : dir;
    } catch (error) {
      const code = errnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
      throw error;
    }
  };
  const dir = directory(host);
  if (dir === undefined) return undefined;
  const hosts = group.hosts.filter((id) => id === host || directory(id) === dir);
  return {
    ...group,
    dir,
    hosts,
    linkedHosts: group.linkedHosts.filter((id) => hosts.includes(id)),
    copyDirs: [],
    conflictHosts: [...group.conflictHosts, ...group.hosts.filter((id) => !hosts.includes(id))],
  };
}

interface SelectedSkillFolder {
  readonly dir: string;
  readonly folder: string | undefined;
}

interface MachineSkillRemoval {
  readonly expectedContentHash?: string;
  readonly selected?: SelectedSkillFolder;
  readonly kept?: SelectedSkillFolder;
  readonly ifMissing?: () => Error;
  readonly keepLeftOut?: boolean;
  readonly signal?: AbortSignal;
  readonly onStage?: (stage: string) => void;
}

export interface MachineSkillOperations {
  scan(): InPlaceSkill[];
  select(name: string, host?: string): MachineSkillSelection | undefined;
  selectionFailure(target: MachineSkillSelection): MachineSkillRefusal | undefined;
  find(name: string, host?: string): InPlaceSkill | undefined;
  findDir(name: string, host?: string): string | null;
  selectFolder(name: string, host?: string): SelectedSkillFolder | undefined;
  heldByLinkedOutCopy(name: string): MachineSkillRefusal | undefined;
  skillCreationBlocked(name: string): boolean;
  readSkill(name: string, host?: string): Promise<MachineSkillRead>;
  readFile(name: string, rel: string, host?: string): Promise<MachineSkillFileRead>;
  readBundle(
    name: string,
    options?: { readonly forRemoval?: boolean },
  ): Promise<MachineSkillBundleRead>;
  importInline(
    body: SkillInlineImportRequest,
    files: NonNullable<SkillInlineImportRequest['files']>,
    target?: MachineSkillSelection,
    signal?: AbortSignal,
    merge?: MachineSkillMerge,
  ): Promise<MachineSkillImport>;
  deleteSkill(
    name: string,
    host?: string,
    options?: MachineSkillRemoval,
  ): Promise<MachineSkillDelete>;
  removalRefusal(name: string, expectedContentHash: string): MachineSkillRefusal | undefined;
  agentsFolderRefusal(
    kept: InPlaceSkill,
    freedHosts?: readonly string[],
  ): MachineSkillRefusal | undefined;
  moveToAgents(name: string, host?: string): Promise<MachineSkillMove>;
  duplicateSkill(name: string, toName: string, host?: string): Promise<MachineSkillDuplicate>;
  renameSkill(
    fromName: string,
    toName: string,
    edits: MachineSkillRenameEdits,
    host?: string,
  ): Promise<MachineSkillRename>;
  renameSkillFile(name: string, from: string, to: string): Promise<MachineSkillFileRename>;
}

export function createMachineSkillOperations(shared: MachineSkillCatalog): MachineSkillOperations {
  const log = getLogger('machine-skills');
  const { home, changing, synced } = shared;
  const scan = () => scanGlobalInPlaceSkills(home);
  const select = (name: string, host?: string): MachineSkillSelection | undefined => {
    const rows = scanGlobalInPlaceSkillsNamed(home, name);
    const group = host === undefined ? rows[0] : rows.find((skill) => skill.hosts.includes(host));
    if (!group) return undefined;
    const row = host === undefined ? group : machineSkillForHost(home, group, host);
    return row === undefined ? undefined : { host, row, preferred: row.dir === rows[0]?.dir };
  };
  const selectionFailure = ({ host, row, preferred }: MachineSkillSelection) => {
    const current = select(row.name, host);
    if (!current) return missing('Skill not found.');
    if (
      current.row.dir !== row.dir ||
      current.preferred !== preferred ||
      current.row.contentHash !== row.contentHash
    )
      return concurrentOperation('The selected skill changed. Read it again before retrying.');
    return undefined;
  };
  const find = (name: string, host?: string) =>
    scanGlobalInPlaceSkillsNamed(home, name).find(
      (row) => host === undefined || row.hosts.includes(host),
    );
  const findDir = (name: string, host?: string): string | null => {
    const row = find(name, host);
    if (!row) return null;
    if (host === undefined) return row.dir;
    const root = knownSkillRootsFor(home, 'global').find((entry) => entry.editor === host)?.root;
    return root === undefined ? null : `${root}/${name}`;
  };
  const folderAt = (dir: string): string | undefined => {
    const entry = statSync(dir, { bigint: true, throwIfNoEntry: false });
    return entry && `${entry.dev}:${entry.ino}`;
  };
  const selectFolder = (name: string, host?: string): SelectedSkillFolder | undefined => {
    const dir = findDir(name, host);
    return dir === null ? undefined : { dir, folder: folderAt(resolve(home, dir)) };
  };
  const isStillThere = ({ dir, folder }: SelectedSkillFolder) =>
    folderAt(resolve(home, dir)) === folder;
  const heldByLinkedOutCopy = (name: string): MachineSkillRefusal | undefined => {
    const held = find(name) === undefined ? linkedOutSkillDirNamed(home, name) : undefined;
    if (held === undefined) return undefined;
    return {
      ...occupied(
        `Something else named "${name}" is already in ~/${dirname(held)}. Its SKILL.md leads to another place, so nothing was written.`,
      ),
      path: `~/${held}/SKILL.md`,
    };
  };

  const readSkill = async (name: string, host?: string): Promise<MachineSkillRead> => {
    if (!wellFormedSkillName(name)) return invalid('Invalid skill name.');
    const selected = findDir(name, host);
    if (selected === null) return missing('Skill not found.');
    const dir = resolve(home, selected);
    if (insideRealSkill(home, dir, 'SKILL.md') === null) return invalid('Invalid skill file path.');
    const path = join(dir, 'SKILL.md');
    const bytes = await readFile(path);
    synced.read(path, bytes);
    return { ok: true, selected, dir, raw: bytes.toString('utf-8') };
  };

  const readSkillFile = async (
    name: string,
    rel: string,
    host?: string,
  ): Promise<MachineSkillFileRead> => {
    if (!wellFormedSkillName(name)) return invalid('Invalid skill name.');
    const dir = findDir(name, host);
    if (dir === null) return missing('Skill not found.');
    const skillDir = resolve(home, dir);
    const abs = insideDir(skillDir, rel);
    if (abs === null) return invalid('Invalid skill file path.');
    if (!existsSync(abs)) return missing('Skill file not found.');
    if (insideRealSkill(home, skillDir, rel) === null) return invalid('Invalid skill file path.');
    const bytes = await readFile(abs);
    synced.read(abs, bytes);
    return { ok: true, bytes };
  };

  const readBundle = async (
    name: string,
    options: { readonly forRemoval?: boolean } = {},
  ): Promise<MachineSkillBundleRead> => {
    const forRemoval = options.forRemoval === true;
    const contentHash = forRemoval ? find(name)?.contentHash : undefined;
    const skill = await readSkill(name);
    if (!skill.ok) return skill;
    const files: { path: string; bytes: Buffer<ArrayBuffer> }[] = [];
    if (!isDirectoryPath(skill.dir)) return missing('Skill not found.');
    for (const path of listSkillBundledFilePaths(skill.dir, { forRemoval })) {
      const file = await readSkillFile(name, path);
      if (!file.ok) return file;
      files.push({ path, bytes: file.bytes });
    }
    if (!isDirectoryPath(skill.dir)) return missing('Skill not found.');
    if (!forRemoval) return { ok: true, skillMd: skill.raw, files };
    if (contentHash === undefined || find(name)?.contentHash !== contentHash)
      return concurrentOperation(
        'The skill changed while it was read. Read it again before retrying.',
      );
    return {
      ok: true,
      skillMd: skill.raw,
      files,
      contentHash,
      leftOut: leftOutOfRemovableCopies(name),
    };
  };

  const stageForRemoval = (path: string, backup: string): { mode?: number } => {
    try {
      tracedRenameSync(path, backup);
      return {};
    } catch (error) {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      const code = (error as NodeJS.ErrnoException).code;
      if (entry?.isDirectory() !== true || (code !== 'EACCES' && code !== 'EPERM')) throw error;
      const mode = entry.mode & 0o7777;
      tracedChmodSync(path, mode | 0o700);
      try {
        tracedRenameSync(path, backup);
      } catch (retryError) {
        tracedChmodSync(path, mode);
        throw retryError;
      }
      return { mode };
    }
  };

  const importInline = async (
    body: SkillInlineImportRequest,
    files: NonNullable<SkillInlineImportRequest['files']>,
    target?: MachineSkillSelection,
    signal?: AbortSignal,
    merge?: MachineSkillMerge,
  ): Promise<MachineSkillImport> => {
    const name = body.skill ?? '';
    if (!isValidAgentSkillName(name) || isReservedSkillName(name)) {
      return invalid('Invalid skill name.');
    }
    const manifest = files.find((file) => file.path === 'SKILL.md');
    if (!manifest) {
      return invalid('An inline skill bundle needs a SKILL.md.');
    }
    let companions: Awaited<ReturnType<typeof decodeSkillCompanions>>;
    try {
      companions = await decodeSkillCompanions(files, body.companions ?? []);
    } catch (error) {
      return invalid('Invalid skill bundle.', error instanceof Error ? error.message : undefined);
    }
    const validity = classifySkillServability({
      dirName: name,
      skillMd: manifest.text,
      fileCount: files.length + companions.length,
      totalBytes:
        files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0) +
        companions.reduce((sum, file) => sum + file.bytes.byteLength, 0),
      hasBinaryAsset: false,
    });
    if (!validity.servable) {
      return invalidCode('Invalid skill bundle.', validity.reason);
    }
    const existing = target?.row ?? find(name);
    if (existing && body.replace !== true) {
      return occupied(`A skill named ${name} already exists.`);
    }
    const held = heldByLinkedOutCopy(name);
    if (held !== undefined) return held;
    const rootRel = existing ? dirname(existing.dir) : AGENTS_SKILLS_ROOT;
    const root = resolve(home, rootRel);
    if (!insideRealHome(home, root)) {
      return invalid('Invalid skill file path.');
    }
    if (existing && !isAdmittedMachineSkillPath(home, resolve(home, existing.dir), name)) {
      return invalid('Invalid skill file path.');
    }
    signal?.throwIfAborted();
    tracedMkdirSync(root, { recursive: true });
    const tmp = await mkdtemp(join(dirname(root), '.ok-skill-move-'));
    const dest = join(root, name);
    const backup = `${tmp}-old`;
    try {
      for (const [path, contents] of [
        ...files.map((file) => [file.path, file.text] as const),
        ...companions.map((file) => [file.path, file.bytes] as const),
      ]) {
        const abs = insideDir(tmp, path);
        if (abs === null) return invalid('Unsafe file path in skill.');
        tracedMkdirSync(dirname(abs), { recursive: true });
        tracedWriteFileSync(abs, contents);
      }
      const refused = await changing(async () => {
        signal?.throwIfAborted();
        const failure = target && selectionFailure(target);
        if (failure) return failure;
        const clash = existing && merge && keepLocalFiles(dest, tmp, merge);
        if (clash)
          return occupied(
            `Updating ${escapeNameForDisplay(clash)} would replace a local file or folder. Move it and try again.`,
          );
        tracedMkdirSync(root, { recursive: true });
        let oldMoved = false;
        let oldMode: number | undefined;
        let placed = false;
        try {
          if (existing) {
            oldMode = stageForRemoval(dest, backup).mode;
            oldMoved = true;
          }
          tracedRenameSync(tmp, dest);
          placed = true;
          if (target === undefined || target.preferred) {
            await recordSkillInstall(home, name, {
              scope: 'global',
              hosts: [...(find(name)?.hosts ?? [])],
              scripts: existsSync(join(dest, 'scripts')),
              installedAt: new Date().toISOString(),
            });
          } else {
            await forgetSkillCopyPlacements(home, name, [target.row.dir]);
          }
        } catch (error) {
          if (placed) tracedRmSync(dest, { recursive: true, force: true });
          if (oldMoved) {
            tracedRenameSync(backup, dest);
            if (oldMode !== undefined) tracedChmodSync(dest, oldMode);
          }
          throw error;
        }
        synced.wroteSkill(dest);
        if (oldMoved) {
          try {
            removeManagedSkillCopy(backup);
          } catch (error) {
            log.warn({ error, backup }, 'could not remove replaced skill backup');
          }
        }
        return undefined;
      });
      if (refused) return refused;
    } finally {
      tracedRmSync(tmp, { recursive: true, force: true });
    }
    return {
      ok: true,
      success: {
        name,
        path: `${rootRel}/${name}/SKILL.md`,
        created: existing === undefined,
        alreadyImported: false,
        collisionRenamedFrom: null,
        provenance: {
          source: body.source,
          ref: null,
          contentHash: find(name, target?.host)?.contentHash ?? '',
          publisher: null,
        },
        warnings: [],
        warningCodes: [],
      },
    };
  };

  const admittedForRemoval = (abs: string, name: string) =>
    isAdmittedMachineSkillPath(home, abs, name) ||
    isAdmittedMachineSkillLink(home, abs, name) ||
    isLegacyStoreResident(home, abs, name);

  const goesWithItsSkill = (legacy: string, skill: InPlaceSkill | undefined) => {
    if (skill === undefined) return ownsNothing(inspectSkillFolder(legacy));
    const dir = resolve(home, skill.dir);
    return realOrSelf(dir) === realOrSelf(legacy) || canSurrenderSkillCopyAt(dir, legacy);
  };

  const removalScope = (name: string, host?: string) => {
    const rows = scanGlobalInPlaceSkillsNamed(home, name);
    const selected = host === undefined ? null : findDir(name, host);
    const otherSkills = new Set(
      selected === null
        ? rows
            .slice(1)
            .flatMap((r) => [r.dir, ...r.copyDirs].map((dir) => realOrSelf(resolve(home, dir))))
        : [],
    );
    const legacy = resolve(home, LEGACY_SKILL_STORE_ROOT, name);
    const candidateDirs =
      selected === null
        ? [
            ...new Set([
              ...knownSkillRootsFor(home, 'global').map(({ root }) => join(root, name)),
              ...rows.flatMap((r) => [r.dir, ...r.copyDirs]),
              ...(isLegacyStoreResident(home, legacy, name) && goesWithItsSkill(legacy, rows[0])
                ? [join(LEGACY_SKILL_STORE_ROOT, name)]
                : []),
            ]),
          ].filter((dir) => {
            const abs = resolve(home, dir);
            const leftAlone =
              rows.length > 0 ? isLinkedOutSkillDir(home, abs) : manifestLinksOut(abs);
            return !otherSkills.has(realOrSelf(abs)) && !leftAlone;
          })
        : [selected];
    return { rows, selected, otherSkills, candidateDirs };
  };

  const leftOutShownAt = (actual: string, shownAt: string): string[] =>
    lstatSync(actual).isDirectory()
      ? listSkillFilesLeftOutByName(actual).map((rel) =>
          escapeNameForDisplay(`~/${relative(home, join(shownAt, rel)).split(sep).join('/')}`),
        )
      : [];

  const leftOutOfRemovableCopies = (name: string): string[] => {
    const { rows, candidateDirs } = removalScope(name);
    const copies = new Set(
      rows
        .flatMap((row) => [row.dir, ...row.copyDirs])
        .map((dir) => realOrSelf(resolve(home, dir))),
    );
    const legacy = join(LEGACY_SKILL_STORE_ROOT, name);
    return [
      ...new Set(
        candidateDirs.flatMap((dir) => {
          const path = resolve(home, dir);
          return (dir === legacy || copies.has(realOrSelf(path))) &&
            existsPathEntry(path) &&
            admittedForRemoval(path, name)
            ? leftOutShownAt(path, path)
            : [];
        }),
      ),
    ].sort();
  };

  const refusalIn = (
    name: string,
    { rows, candidateDirs }: ReturnType<typeof removalScope>,
    expectedContentHash: string | undefined,
  ): MachineSkillRefusal | undefined => {
    const blocked = candidateDirs.find((dir) => {
      const abs = resolve(home, dir);
      return existsPathEntry(abs) && !admittedForRemoval(abs, name);
    });
    if (blocked !== undefined) {
      const shown = escapeNameForDisplay(`~/${blocked.split(sep).join('/')}`);
      return {
        ...invalid('Invalid skill file path.', blockedEntry(shown)),
        blocked: shown,
      };
    }
    const verified = new Set(
      rows
        .flatMap((row) => [row.dir, ...row.copyDirs])
        .map((dir) => realOrSelf(resolve(home, dir))),
    );
    const differing =
      expectedContentHash === undefined
        ? []
        : rows.flatMap((row) =>
            row.contentHash === expectedContentHash ? row.conflictHosts : row.hosts,
          );
    const editorOf = new Map(
      knownSkillRootsFor(home, 'global').map(({ editor, root }) => [
        resolve(home, root, name),
        editor,
      ]),
    );
    const unverified = candidateDirs.flatMap((dir) => {
      const abs = resolve(home, dir);
      return existsPathEntry(abs) &&
        !verified.has(realOrSelf(abs)) &&
        !(expectedContentHash === undefined && isAdmittedMachineSkillLink(home, abs, name)) &&
        !isLegacyStoreResident(home, abs, name)
        ? [editorOf.get(abs) ?? ANOTHER_SKILL_FOLDER]
        : [];
    });
    if (differing.length === 0 && unverified.length === 0) return undefined;
    return {
      ok: false,
      status: 409,
      urn: 'urn:openknowledge:error:disk-divergence',
      title: 'A copy of the skill differs from the verified one, so nothing was removed.',
      detail: divergenceDetail(differing, unverified),
      divergence: { differing, unverified },
    };
  };

  const removalRefusal = (name: string, expectedContentHash: string) =>
    refusalIn(name, removalScope(name), expectedContentHash);

  const deleteSkill = async (
    name: string,
    host?: string,
    {
      expectedContentHash,
      selected: selectedFolder,
      kept,
      ifMissing,
      keepLeftOut,
      signal,
      onStage,
    }: MachineSkillRemoval = {},
  ): Promise<MachineSkillDelete> => {
    if (!wellFormedSkillName(name) || isProtectedSkillName(name))
      return invalid('Invalid skill name.');
    let removedFrom: string | undefined;
    let refused: MachineSkillRefusal | undefined;
    const moved: { path: string; backup: string; tmp: string; manifest?: string; mode?: number }[] =
      [];
    let markerChanged = false;
    let completed = false;
    const cleanupFailures: string[] = [];
    let leftOut: readonly string[] = [];
    const unrestored: { readonly backup: string; readonly path: string }[] = [];
    const modesUnrestored: string[] = [];
    const requested = expectedContentHash === undefined ? find(name, host) : undefined;
    const target = selectedFolder ?? (requested && selectFolder(name, host));
    const removal = shared.removing(async () => {
      onStage?.('check');
      signal?.throwIfAborted();
      const scope = removalScope(name, host);
      const { rows, selected, otherSkills, candidateDirs } = scope;
      if (ifMissing && rows.length === 0) throw ifMissing();
      if (host !== undefined && selected === null) {
        refused = missing('Skill not found.');
        return;
      }
      const allCopiesHash = host === undefined ? expectedContentHash : undefined;
      if (allCopiesHash === undefined) {
        if (host === undefined && rows.length > 1 && !requested?.conflictHosts.length) {
          refused = {
            ok: false,
            status: 409,
            urn: 'urn:openknowledge:error:skill-forked',
            title: `${name} now has differing copies in ${rows.flatMap((row) => row.hosts).join(', ')}, so nothing was deleted. Check the copies and retry with the host of the one you want to delete.`,
          };
          return;
        }
        const current = host === undefined ? rows[0] : rows.find((row) => row.hosts.includes(host));
        if (
          current?.contentHash !== (expectedContentHash ?? requested?.contentHash) ||
          (target !== undefined &&
            (target.dir !== (selected ?? current?.dir) || !isStillThere(target))) ||
          (kept !== undefined && !isStillThere(kept))
        ) {
          refused = SELECTED_SKILL_CHANGED;
          return;
        }
      }
      refused = refusalIn(name, scope, allCopiesHash);
      if (refused !== undefined) return;
      removedFrom = selected ?? rows[0]?.dir ?? name;
      const present = new Set(candidateDirs.filter((dir) => existsPathEntry(resolve(home, dir))));
      const identicalCopies = new Map(
        (selected === null ? rows.slice(0, 1) : [])
          .flatMap((row) => row.copyDirs)
          .map((dir) => [resolve(home, dir), inspectSkillFolder(resolve(home, dir))] as const),
      );
      let markerBefore = readInstalledSkills(home).skills[name];
      const forgets = candidateDirs.map((dir) => synced.forgetting(resolve(home, dir)));
      try {
        onStage?.('set-aside');
        let changed = false;
        for (const dir of candidateDirs) {
          const path = resolve(home, dir);
          if (!present.has(dir) || !existsPathEntry(path)) continue;
          const tmp = await mkdtemp(join(dirname(path), '.ok-skill-delete-'));
          const backup = `${tmp}-backup`;
          const copy = identicalCopies.get(path);
          let manifest: string | undefined;
          try {
            if (moved.length === 0) signal?.throwIfAborted();
            if (copy !== undefined) manifest = manifestOnceMoved(path, backup);
            else if (ifMissing) {
              try {
                manifest = manifestOnceMoved(path, backup);
              } catch {}
            }
            moved.push({ path, backup, tmp, manifest, ...stageForRemoval(path, backup) });
          } catch (error) {
            tracedRmSync(tmp, { recursive: true, force: true });
            if (ifMissing && !existsPathEntry(path)) throw ifMissing();
            throw error;
          }
          changed ||=
            (copy !== undefined &&
              (!holdsNothingNew(backup, copy) ||
                contentHashOnceMoved(backup, manifest) !== rows[0]?.contentHash)) ||
            (target !== undefined &&
              path === resolve(home, target.dir) &&
              folderAt(backup) !== target.folder);
        }
        if (keepLeftOut) {
          onStage?.('left-out-check');
          leftOut = [
            ...new Set(moved.flatMap(({ path, backup }) => leftOutShownAt(backup, path))),
          ].sort();
          if (leftOut.length > 0) throw new LeftOutFilesFound();
        }
        if (changed || (kept !== undefined && !isStillThere(kept)))
          throw new RemovalTargetChanged();
        if (
          ifMissing &&
          !moved.some(({ backup, manifest }) => existsSync(manifest ?? join(backup, 'SKILL.md')))
        )
          throw ifMissing();
        onStage?.('install-record');
        const remaining =
          selected === null && otherSkills.size === 0 ? [] : scan().filter((s) => s.name === name);
        if (remaining.length === 0) {
          const removed = await removeSkillInstall(home, name);
          if (removed !== null) {
            markerBefore = removed;
            markerChanged = true;
          }
          onStage?.('placement-record');
          await clearSkillPlacements(home, name);
        } else {
          if (markerBefore !== undefined) {
            await recordSkillInstall(home, name, {
              ...markerBefore,
              hosts: [...new Set(remaining.flatMap((s) => s.hosts))],
            });
            markerChanged = true;
          }
          onStage?.('placement-record');
          for (const dir of selected === null ? candidateDirs : [selected])
            await removeSkillPlacement(home, name, dir);
        }
        completed = true;
        for (const forget of forgets) forget();
      } catch (error) {
        const rollbackFailures: unknown[] = [];
        if (markerChanged && markerBefore !== undefined) {
          try {
            await recordSkillInstall(home, name, markerBefore);
          } catch (rollbackError) {
            rollbackFailures.push(rollbackError);
          }
        }
        for (const { path, backup, mode } of moved.reverse()) {
          try {
            tracedRenameSync(backup, path);
          } catch (rollbackError) {
            unrestored.push({ backup, path });
            rollbackFailures.push(rollbackError);
            continue;
          }
          try {
            if (mode !== undefined) tracedChmodSync(path, mode);
          } catch (rollbackError) {
            modesUnrestored.push(path);
            rollbackFailures.push(rollbackError);
          }
        }
        if (rollbackFailures.length > 0) {
          throw new AggregateError([error, ...rollbackFailures], 'Skill deletion rollback failed.');
        }
        throw error;
      } finally {
        for (const { backup, tmp } of moved) {
          if (completed) {
            try {
              removeManagedSkillCopy(backup);
            } catch (error) {
              cleanupFailures.push(backup);
              log.warn({ error, backup }, 'could not remove skill deletion backup');
            }
          }
          try {
            if (completed || !existsPathEntry(backup)) {
              tracedRmSync(tmp, { recursive: true, force: true });
            }
          } catch (error) {
            cleanupFailures.push(tmp);
            log.warn({ error, tmp }, 'could not remove skill deletion staging directory');
          }
        }
      }
    });
    try {
      await removal;
    } catch (error) {
      if (error instanceof RemovalTargetChanged) return SELECTED_SKILL_CHANGED;
      if (error instanceof LeftOutFilesFound)
        return {
          ok: false,
          status: 409,
          urn: 'urn:openknowledge:error:concurrent-operation',
          title: `The skill holds ${leftOut.join(', ')}, which would be deleted with it, so nothing was removed.`,
          detail: `${leftOut.join(', ')} would not have moved with the skill. ${leftOutRecovery(leftOut, 'try again')}`,
          leftOut,
        };
      const foundLeftOut =
        error instanceof AggregateError && error.errors[0] instanceof LeftOutFilesFound;
      if (!foundLeftOut && !(error instanceof AggregateError && unrestored.length > 0)) throw error;
      log.error({ err: error, name }, 'a skill could not be put back after its removal stopped');
      const stopped = foundLeftOut
        ? `The skill held ${leftOut.join(', ')}, so it was not removed`
        : 'The skill could not be removed';
      const permissions = modesUnrestored.map(escapeNameForDisplay).join(', ');
      if (unrestored.length === 0)
        return {
          ...internalError(
            `${stopped}. It was put back, but the permissions of ${permissions} could not be restored.`,
            backupLocationsAtRemoval(leftOut, []),
          ),
          leftOut,
        };
      const occupancy = (path: string): 'free' | 'taken' | 'unknown' => {
        try {
          return existsPathEntry(path) ? 'taken' : 'free';
        } catch {
          return 'unknown';
        }
      };
      const putBack = ({ backup, path }: { readonly backup: string; readonly path: string }) => {
        const [from, to] = [escapeNameForDisplay(backup), escapeNameForDisplay(path)];
        switch (occupancy(path)) {
          case 'taken':
            return `${to} is in use again, so compare ${from} with it before replacing or removing either.`;
          case 'unknown':
            return `${to} could not be checked, so check whether it exists before moving ${from} back to it.`;
          case 'free':
            return `Move ${from} back to ${to}.`;
        }
      };
      return {
        ...internalError(
          `${stopped}, but it could not be put back: its files are in ${unrestored.map(({ backup }) => escapeNameForDisplay(backup)).join(', ')}.${
            permissions === ''
              ? ''
              : ` Its other copies were put back, but the permissions of ${permissions} could not be restored.`
          }`,
          `${unrestored.map(putBack).join(' ')} Before using or moving the skill again, keep any files you need in a folder outside your skill folders.`,
        ),
        stranded: unrestored,
      };
    }
    if (cleanupFailures.length > 0) {
      return {
        ...internalError(
          'Skill deletion is incomplete.',
          `Staged backup disposal failed at ${cleanupFailures.map(escapeNameForDisplay).join(', ')}. The skill was removed from its installed location; inspect these recovery paths for retained content.`,
        ),
        removed: true,
      };
    }
    if (refused !== undefined) return refused;
    return { ok: true, existed: moved.length > 0, path: removedFrom ?? name };
  };

  const moveFailed = (name: string, error: unknown): MachineSkillRefusal =>
    internalError(
      `Couldn't move "${name}" to ~/.agents/skills, so it was left where it was.`,
      messageOf(error),
    );

  const rollbackFailed = (
    name: string,
    error: unknown,
    failures: readonly unknown[],
    left: readonly string[],
  ): MachineSkillRefusal =>
    internalError(
      `Couldn't move "${name}" to ~/.agents/skills, and couldn't put everything back.`,
      `Check ${left.join(', ')}. ${[error, ...failures].map(messageOf).join('; ')}`,
    );

  const linkCopiesTo = (name: string): Promise<MachineSkillMove> =>
    changing(async (): Promise<MachineSkillMove> => {
      const row = find(name);
      if (row === undefined) return missing('Skill not found.');
      if (dirname(row.dir) !== AGENTS_SKILLS_ROOT) return takenInAgents(name);
      const real = resolve(home, row.dir);
      const staged: { readonly copy: string; readonly aside: string }[] = [];
      let refusal: MachineSkillRefusal | undefined;
      let cause: unknown;
      try {
        for (const dir of row.copyDirs) {
          const copy = resolve(home, dir);
          const aside = setAsideSkillCopy(copy, surrenderedTo(real), row.contentHash);
          if (aside === undefined) {
            cause = new Error(`${dir} changed while the skill was moving.`);
            refusal = concurrentOperation(
              `A copy of "${row.name}" changed while it was moving, so nothing was moved. Try again.`,
            );
            break;
          }
          staged.push({ copy, aside });
          tracedSymlinkSync(relative(dirname(copy), real), copy, 'dir');
        }
      } catch (error) {
        cause = error;
        refusal = moveFailed(row.name, error);
      }
      if (refusal !== undefined) {
        const failures = failuresOf(
          staged
            .toReversed()
            .flatMap(({ copy, aside }) => [
              () => tracedRmSync(copy, { force: true }),
              () => tracedRenameSync(aside, copy),
            ]),
        );
        return failures.length === 0
          ? refusal
          : rollbackFailed(
              row.name,
              cause,
              failures,
              staged.map(({ copy, aside }) => (existsPathEntry(aside) ? aside : copy)),
            );
      }
      for (const { aside } of staged) {
        try {
          removeManagedSkillCopy(aside);
        } catch (error) {
          log.warn({ error, aside }, 'could not remove a replaced skill copy');
        }
      }
      for (const dir of row.copyDirs) {
        try {
          await removeSkillPlacement(home, row.name, dir);
        } catch (error) {
          log.warn({ error, dir }, 'could not forget a replaced skill copy');
        }
      }
      return { ok: true };
    });

  const takenInAgents = (name: string) =>
    occupied(
      `Something else named "${name}" is already in ~/.agents/skills, so nothing was moved.`,
    );

  const checkoutElsewhere = (name: string) =>
    invalid(
      `"${name}" is a linked Git worktree or a submodule, so its folder was not moved. Remove any copy at the destination first, then move it with git worktree move or git mv instead.`,
    );

  const agentsFolderRefusal = (kept: InPlaceSkill, freedHosts: readonly string[] = []) => {
    for (const rel of ['.agents', AGENTS_SKILLS_ROOT]) {
      const target = linkTargetAt(resolve(home, rel));
      if (target !== undefined)
        return folderLinked(
          `~/${rel} is a link, so nothing was moved. Remove that link from a terminal or ask your agent, then try again.`,
          { link: `~/${rel}`, target },
        );
    }
    if (dirname(kept.dir) === AGENTS_SKILLS_ROOT) return undefined;
    if (isCheckoutOfRepositoryElsewhere(resolve(home, kept.dir)))
      return checkoutElsewhere(kept.name);
    if (freedHosts.includes('agents')) return undefined;
    const real = resolve(home, AGENTS_SKILLS_ROOT, kept.name);
    const linksToKept =
      linkTargetAt(real) !== undefined &&
      existsSync(real) &&
      realpathSync(real) === realpathSync(resolve(home, kept.dir));
    return linksToKept || !existsPathEntry(real) ? undefined : takenInAgents(kept.name);
  };

  const moveToAgents = async (name: string, host?: string): Promise<MachineSkillMove> => {
    let wrote: (() => void) | undefined;
    const moved = await changing((): MachineSkillMove | InPlaceSkill => {
      const row = find(name, host);
      if (row === undefined) return missing('Skill not found.');
      const canonical = find(name);
      if (canonical !== undefined && canonical.dir !== row.dir)
        return dirname(canonical.dir) === AGENTS_SKILLS_ROOT
          ? takenInAgents(name)
          : occupied(
              `A different skill named "${name}" is in ${canonical.dir}, so this one cannot be moved.`,
            );
      const from = resolve(home, row.dir);
      if (!isAdmittedMachineSkillPath(home, from, name)) return invalid('Invalid skill file path.');
      const refused = agentsFolderRefusal(row);
      if (refused !== undefined) return refused;
      if (dirname(row.dir) === AGENTS_SKILLS_ROOT)
        return row.copyDirs.length === 0 ? { ok: true } : row;
      const real = resolve(home, AGENTS_SKILLS_ROOT, name);
      const sameSkillLink = linkTargetAt(real);
      const created = ['.agents', AGENTS_SKILLS_ROOT].filter(
        (rel) => !existsPathEntry(resolve(home, rel)),
      );
      const forget = synced.forgetting(from);
      let renamed = false;
      try {
        tracedMkdirSync(dirname(real), { recursive: true });
        if (sameSkillLink !== undefined) tracedRmSync(real);
        tracedRenameSync(from, real);
        renamed = true;
        tracedSymlinkSync(relative(dirname(from), real), from, 'dir');
        wrote = () => {
          forget();
          synced.wroteSkill(real);
        };
        return { ok: true };
      } catch (error) {
        const failures = failuresOf([
          () => {
            if (renamed) tracedRenameSync(real, from);
          },
          () => {
            if (sameSkillLink !== undefined && !existsPathEntry(real))
              tracedSymlinkSync(sameSkillLink, real, 'dir');
          },
          ...created.toReversed().map((rel) => () => {
            if (existsPathEntry(resolve(home, rel))) tracedRmdirSync(resolve(home, rel));
          }),
        ]);
        return failures.length === 0
          ? moveFailed(name, error)
          : rollbackFailed(name, error, failures, [existsPathEntry(from) ? from : real]);
      }
    });
    wrote?.();
    if ('ok' in moved) return moved;
    return linkCopiesTo(moved.name);
  };

  const occupantDir = (name: string, ...dirs: readonly string[]): string | undefined => {
    const row = find(name);
    if (row !== undefined) return resolve(home, row.dir);
    return [
      ...dirs,
      ...knownSkillRootsFor(home, 'global').map(({ root }) => resolve(home, root, name)),
    ].find(existsPathEntry);
  };

  const skillCreationBlocked = (name: string) =>
    knownSkillRootsFor(home, 'global').some(({ root }) => {
      const dir = resolve(home, root, name);
      const entry = lstatSync(dir, { throwIfNoEntry: false });
      return (
        entry !== undefined && (!entry.isDirectory() || existsPathEntry(join(dir, 'SKILL.md')))
      );
    });

  const duplicateSkill = async (
    name: string,
    toName: string,
    host?: string,
  ): Promise<MachineSkillDuplicate> => {
    if (!wellFormedSkillName(name) || !wellFormedSkillName(toName) || isReservedSkillName(toName))
      return invalid('Invalid skill name.');
    const selected = select(name, host);
    if (!selected) return { ...missing('Skill not found.'), detail: 'SOURCE_NOT_FOUND' };
    const sourceDir = resolve(home, selected.row.dir);
    if (!existsSync(join(sourceDir, 'SKILL.md')))
      return { ...missing('Skill not found.'), detail: 'SOURCE_NOT_FOUND' };
    if (!isAdmittedMachineSkillPath(home, sourceDir, name))
      return invalid('Invalid skill file path.');
    const targetRoot = resolve(home, AGENTS_SKILLS_ROOT);
    if (!insideRealHome(home, targetRoot)) return invalid('Invalid skill file path.');
    const targetDir = join(targetRoot, toName);
    const held = heldByLinkedOutCopy(toName);
    if (held !== undefined) return held;
    if (occupantDir(toName, targetDir) !== undefined)
      return occupied(`A global skill named "${toName}" already exists.`);
    const source = parseSkillDir(sourceDir);
    if (!source) {
      return {
        ok: false,
        status: 422,
        urn: 'urn:openknowledge:error:invalid-request',
        title: 'Source has no readable skill.',
      };
    }
    const targetDirRel = skillFolderWithin(home, targetDir);
    let copyStarted = false;
    let copied = false;
    try {
      return await changing((): MachineSkillDuplicate => {
        const stale = host === undefined ? undefined : selectionFailure(selected);
        if (stale) return stale.status === 404 ? { ...stale, detail: 'SOURCE_NOT_FOUND' } : stale;
        tracedMkdirSync(targetRoot, { recursive: true });
        copyStarted = true;
        copyManagedSkillDir({ source: sourceDir, destination: targetDir });
        copied = true;
        const renamed = applySkillDirNameSync({
          skillDir: targetDir,
          toName,
          skillMd: source.skillMd,
        });
        if (renamed.ok) {
          synced.wroteSkill(targetDir);
          return { ok: true, name: toName };
        }
        const failure =
          renamed.stage === 'patch' ? describeFmEditError(renamed.error) : 'WRITE_FAILED';
        const cleanup = applySkillDelete({ skillsRoot: targetRoot, name: toName });
        log.error(
          { name, toName, failure, cleanup: cleanup.ok ? 'removed' : cleanup.error.code },
          'a duplicated global skill could not be renamed',
        );
        const refusal = cleanup.ok && renamed.stage === 'patch' ? invalid : internalError;
        return refusal(
          cleanup.ok
            ? 'Failed to write duplicated skill; destination copy removed.'
            : 'Failed to write duplicated skill; destination cleanup failed.',
          cleanup.ok
            ? `Duplicate failed (${failure}). The source "global:${name}" was not touched.`
            : `Duplicate failed (${failure}); destination cleanup failed (${cleanup.error.code}). The source "global:${name}" was not touched. A partial copy may remain at "global:${toName}" (${targetDirRel}). Inspect the destination before retrying.`,
        );
      });
    } catch (error) {
      log.error({ err: error, name, toName }, 'a global skill could not be duplicated');
      return internalError(
        'Failed to duplicate skill.',
        copied
          ? `A complete copy was created at "global:${toName}" and was left in place. Inspect it before retrying.`
          : copyStarted
            ? `A copy of "global:${name}" was started at "global:${toName}" and may be incomplete; it was left in place, and its SKILL.md may still carry the source's name. Inspect or remove it before retrying.`
            : undefined,
      );
    }
  };

  const renameSkill = async (
    fromName: string,
    toName: string,
    edits: MachineSkillRenameEdits,
    host?: string,
  ): Promise<MachineSkillRename> => {
    if (
      !wellFormedSkillName(fromName) ||
      !wellFormedSkillName(toName) ||
      isReservedSkillName(toName)
    )
      return invalid('Invalid skill name.');
    const selected = select(fromName, host);
    if (selected === undefined) return missing('Skill not found.');
    const { row, preferred } = selected;
    const fromAbs = resolve(home, row.dir);
    if (!isAdmittedMachineSkillPath(home, fromAbs, fromName))
      return invalid('Invalid skill file path.');
    if (isCheckoutOfRepositoryElsewhere(fromAbs)) return checkoutElsewhere(fromName);
    const skillsRoot = dirname(fromAbs);
    const toAbs = join(skillsRoot, toName);
    const held = heldByLinkedOutCopy(toName);
    if (held !== undefined) return held;
    const occupant = occupantDir(toName, toAbs);
    if (occupant !== undefined) {
      const toDirRel = skillFolderWithin(home, occupant);
      const ledger = readSkillMoveRetention(home, 'global', toName);
      const { verdict, detail, cause } = describeRetainedOccupant(
        toDirRel,
        ledger,
        readSkillContentHash(occupant),
      );
      if (ledger.state === 'record' && verdict.kind === 'plain-collision')
        await clearSkillMoveRetentionQuietly(home, 'global', toName, {
          handler: 'machine-skill-move',
          toDirRel,
        });
      return {
        ...occupied(
          `A skill named "${toName}" already exists.`,
          detail ?? SKILL_MOVE_COLLISION_DETAIL,
        ),
        ...(cause === undefined ? {} : { cause }),
      };
    }
    let raw: string | undefined;
    try {
      raw = decodeWholeFileUtf8(readFileSync(join(fromAbs, 'SKILL.md')));
    } catch (err) {
      log.error({ err, fromName, toName }, 'a global skill rename could not read SKILL.md');
      return internalError(
        `The SKILL.md of "${fromName}" could not be read, so the skill was not renamed.`,
        'READ_ERROR',
      );
    }
    if (raw === undefined)
      return invalid(
        `The SKILL.md of "${fromName}" is not valid UTF-8 text, so the skill was not renamed. Save it as UTF-8, then rename it again.`,
      );
    const patchable = patchSkillMd(raw, renamePatch(raw, toName, edits));
    if (!patchable.ok) {
      const problem = fmEditProblemInWords(patchable.error, 'cannot take the new name');
      return invalid(
        `The frontmatter of "${fromName}" ${problem}, so the skill was not renamed. Fix its SKILL.md, then rename it again.`,
        describeFmEditError(patchable.error),
      );
    }
    const roots = skillProjectionRoots('global');
    const priorInstall = preferred ? readInstalledSkills(home).skills[fromName] : undefined;
    const recordedHosts = host === undefined ? (priorInstall?.hosts ?? []) : [];
    const rootOf = (id: SkillHostId) => (id === 'agents' ? AGENTS_SKILLS_ROOT : roots[id]);
    const priorHosts = [...new Set([...recordedHosts, ...row.hosts])].filter(
      (id): id is SkillHostId =>
        isSkillInstallTarget(id) &&
        !row.conflictHosts.includes(id) &&
        !isLinkedOutSkillDir(home, resolve(home, rootOf(id) ?? '', fromName)),
    );
    const linked = new Set(row.linkedHosts);
    const canonicalRootRel = dirname(row.dir);
    const copyHosts = priorHosts.filter((host) => rootOf(host) !== canonicalRootRel);
    const forgets = [row.dir, ...row.copyDirs].map((dir) => synced.forgetting(resolve(home, dir)));
    const bookkeepingFailures: MachineSkillRenameFailure[] = [];
    return changing(async (): Promise<MachineSkillRename> => {
      const failure = host === undefined ? undefined : selectionFailure(selected);
      if (failure) return failure;
      let before: Omit<SkillRenameHashes, 'after'> | undefined;
      if (preferred) {
        try {
          const bundle = parseSkillDir(fromAbs);
          if (bundle !== null)
            before = {
              before: bundle.contentHash,
              files: bundle.files.map((file) => file.relPath),
            };
        } catch (err) {
          log.warn(
            { event: 'skill-provenance.local-hash-failed', operation: 'rename', fromName, err },
            'could not hash the Global skill before its rename; its recorded hash stays as it is',
          );
        }
      }
      const moved = await applySkillMove({
        skillsRoot,
        fromName,
        toName,
        relocate: async (from, to) => {
          tracedRenameSync(from, to);
          return false;
        },
      });
      if (!moved.ok) {
        if (moved.error.code === 'SKILL_NOT_FOUND') return missing('Skill not found.');
        if (moved.error.code === 'SKILL_EXISTS')
          return occupied(moved.error.message, moved.error.code);
        if (moved.error.code === 'MOVE_FAILED') {
          log.error(
            { fromName, toName, detail: moved.error.message },
            'a global skill rename failed',
          );
          return internalError('Failed to move skill.', moved.error.code);
        }
        return invalid('Invalid skill move request.', moved.error.code);
      }
      for (const forget of forgets) forget();
      try {
        removeInPlaceSkillCopies({
          canonicalAbs: toAbs,
          canonicalHash: row.contentHash,
          name: fromName,
          cwd: home,
          targets: priorHosts,
          roots,
        });
      } catch (error) {
        bookkeepingFailures.push({
          records: 'editor copies',
          step: 'remove',
          hosts: copyHosts,
          error,
        });
      }

      const contentEditError = rewriteRenamedSkillMd(home, skillsRoot, toName, edits);
      if (contentEditError === null && (host === undefined || row.conflictHosts.length === 0)) {
        try {
          rewriteSkillRefsAcrossScope({ base: home, scope: 'global', fromName, toName });
        } catch (err) {
          log.warn(
            { err, fromName, toName },
            'skill-ref rewrite failed; rename succeeded, refs to the old name are left as authored',
          );
        }
      }

      let localHash: string | undefined;
      let unreadable: unknown = new Error(`${toName}/SKILL.md is missing after the move.`);
      try {
        localHash = parseSkillDir(toAbs)?.contentHash;
      } catch (error) {
        unreadable = error;
      }
      if (localHash === undefined) {
        if (copyHosts.length > 0) {
          bookkeepingFailures.push({
            records: 'editor copies',
            step: 'create',
            hosts: copyHosts,
            error: unreadable,
          });
        } else {
          log.warn(
            { err: unreadable, fromName, toName },
            'the renamed global skill could not be read',
          );
        }
      }
      const projected: SkillHostId[] = [];
      for (const mode of ['copy', 'link'] as const) {
        const targets = priorHosts.filter((host) => linked.has(host) === (mode === 'link'));
        if (targets.length === 0 || localHash === undefined) continue;
        try {
          projected.push(
            ...projectInPlaceSkill({
              canonicalAbs: toAbs,
              canonicalHash: localHash,
              canonicalRootRel,
              name: toName,
              cwd: home,
              targets,
              mode,
              roots,
            }).hosts,
          );
        } catch (error) {
          bookkeepingFailures.push({
            records: 'editor copies',
            step: 'create',
            hosts: targets.filter((host) => copyHosts.includes(host)),
            error,
          });
        }
      }
      const bookkeep = async (
        records: 'install records' | 'skill placement records',
        step: () => Promise<unknown>,
      ): Promise<void> => {
        try {
          await step();
        } catch (error) {
          bookkeepingFailures.push({ records, error });
        }
      };
      if (preferred) {
        await bookkeep('install records', () => removeSkillInstall(home, fromName));
        await bookkeep('skill placement records', () => clearSkillPlacements(home, fromName));
      }
      if (projected.length > 0) {
        await bookkeep('install records', () =>
          recordSkillInstall(home, toName, {
            ...priorInstall,
            scope: 'global',
            hosts: projected,
            scripts: priorInstall?.scripts ?? existsSync(join(toAbs, 'scripts')),
            installedAt: priorInstall?.installedAt ?? new Date().toISOString(),
          }),
        );
      }
      synced.wroteSkill(toAbs);
      return {
        ok: true,
        from: skillFolderWithin(home, fromAbs),
        to: skillFolderWithin(home, toAbs),
        preferred,
        hashes: before && localHash !== undefined ? { ...before, after: localHash } : undefined,
        bookkeepingFailures,
        ...(contentEditError === null ? {} : { contentEditError }),
      };
    });
  };

  const renameSkillFile = async (
    name: string,
    from: string,
    to: string,
  ): Promise<MachineSkillFileRename> => {
    if (!wellFormedSkillName(name) || isProtectedSkillName(name))
      return invalid('Invalid skill name.');
    const dir = findDir(name);
    if (dir === null) return missing('Skill not found.');
    const skillDir = resolve(home, dir);
    if (!isAdmittedMachineSkillPath(home, skillDir, name))
      return invalid('Invalid skill file path.');
    const escapes = [from, to].find((rel) => {
      const segments = skillFilePathSegments(rel);
      return (
        (segments.length === 1 && segments[0]?.toLowerCase() === 'skill.md') ||
        insideRealSkill(home, skillDir, rel, true) === null
      );
    });
    if (escapes !== undefined)
      return invalid('Both paths must stay inside the skill dir.', escapes);
    const fromAbs = join(skillDir, from);
    if (existsSync(fromAbs) && !statSync(fromAbs).isFile()) return missing('Skill file not found.');
    const forget = synced.forgetting(fromAbs);
    let bytes: Buffer<ArrayBuffer> = Buffer.alloc(0);
    const renamed = await changing(() => {
      if (existsSync(fromAbs)) bytes = readFileSync(fromAbs);
      return applySkillBundleFileRename({
        boundary: home,
        skillsRoot: dirname(skillDir),
        name,
        relPath: from,
        toRelPath: to,
      });
    });
    if (!renamed.ok) {
      if (renamed.error.code === 'RENAME_FAILED') {
        log.error(
          { name, from, to, detail: renamed.error.message },
          'a global skill file rename failed',
        );
        return internalError(renamed.error.message, renamed.error.code);
      }
      if (renamed.error.code === 'DEST_EXISTS') return occupied(renamed.error.message);
      if (renamed.error.code === 'FILE_NOT_FOUND') return missing('Skill file not found.');
      return invalid(renamed.error.message, renamed.error.code);
    }
    forget();
    return { ok: true, bytes };
  };

  return {
    scan,
    select,
    selectionFailure,
    find,
    findDir,
    selectFolder,
    heldByLinkedOutCopy,
    skillCreationBlocked,
    readSkill,
    readFile: readSkillFile,
    readBundle,
    importInline,
    deleteSkill,
    removalRefusal,
    agentsFolderRefusal,
    moveToAgents,
    duplicateSkill,
    renameSkill,
    renameSkillFile,
  };
}
