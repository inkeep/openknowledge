import { createHash } from 'node:crypto';
import { type BigIntStats, constants, type Dirent, lstatSync, statSync } from 'node:fs';
import { access, lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  type HostNameRules,
  hostNameRulesOf,
  type LocalDiskNameHazard,
  localDiskSegmentHazard,
} from '@inkeep/openknowledge-core/asset-naming';
import { boundedErrnoCode, statMtimeMs } from '@inkeep/openknowledge-core/server';
import {
  birthsAgree,
  type ConfirmedFile,
  fsIdentityOf,
  knownBirth,
  statKeepsBirthTimesNow,
} from '@inkeep/openknowledge-daemon';
import { isDatalessFile } from '@inkeep/openknowledge-native-config';
import {
  type ContentDiscoverySnapshot,
  type ContentFilter,
  getLogger,
} from '@inkeep/openknowledge-server';
import { portablePathKey } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/portable-name';
import {
  type ImportedDocClass,
  inImportScope,
  lexicalDocClass,
  READ_WITHOUT_WAITING,
} from './document-class.ts';
import { brainFolderIdentity, type FolderIdentity } from './folder-identity.ts';
import { lstatPages, type PageStatResult, pageStatOf } from './page-stat-worker.ts';
import { osErrorCode } from './publication-failure.ts';

const log = getLogger('local-brain');

export interface RootIdentity {
  readonly path: string;
  readonly device: string;
  readonly inode: string;
  readonly birth?: string;
  readonly metadataRoot?: string;
}

export interface BrainFolderGone {
  readonly folder: string;
  readonly reason: 'missing' | 'replaced';
}

export class BrainFolderGoneError extends Error implements BrainFolderGone {
  readonly folder: string;
  readonly reason: BrainFolderGone['reason'];

  constructor(folder: string, reason: BrainFolderGone['reason']) {
    super(
      reason === 'missing'
        ? `The folder ${folder} is gone`
        : `The folder at ${folder} is not the folder that was opened`,
    );
    this.name = 'BrainFolderGoneError';
    this.folder = folder;
    this.reason = reason;
  }
}

export interface ImportedFile {
  readonly relPath: string;
  readonly namespaceKey: string;
  readonly docClass: ImportedDocClass;
  readonly bytes: Uint8Array;
  readonly contentHash: string;
  readonly device: string;
  readonly inode: string;
  readonly modifiedNs: string;
  readonly changedNs: string;
  readonly birthNs: string | null;
  readonly signature: string;
  readonly settledWhenRead: boolean;
}

export function fileMetadata(file: ImportedFile) {
  return {
    fileIdentity: `${file.device}:${file.inode}`,
    fileBirth: file.birthNs,
    mtimeMs: statMtimeMs({ mtimeNs: BigInt(file.modifiedNs) }),
    contentHash: file.contentHash,
  };
}

export interface UnchangedLocalFile {
  readonly docId: string;
  readonly baseSeq: number;
  readonly file: ImportedFile;
}

export const NO_BYTES = new Uint8Array(0);
export const UNCHANGED_SETTLE_NS = 2_000_000_000n;

function isSettled({ mtimeNs, ctimeNs }: Pick<BigIntStats, 'mtimeNs' | 'ctimeNs'>): boolean {
  const now = BigInt(Date.now()) * 1_000_000n;
  return now - mtimeNs > UNCHANGED_SETTLE_NS && now - ctimeNs > UNCHANGED_SETTLE_NS;
}

export function confirmedFileOf(file: ImportedFile): ConfirmedFile {
  const { device, inode, modifiedNs, changedNs, signature, contentHash } = file;
  return {
    fileIdentity: `${device}:${inode}`,
    size: Number(signature.split(':')[2]),
    mtimeNs: modifiedNs,
    ctimeNs: changedNs,
    contentHash,
  };
}

export function fileConfirmedBefore(
  relPath: string,
  birthNs: string | null,
  { fileIdentity, size, mtimeNs, ctimeNs, contentHash }: ConfirmedFile,
): ImportedFile | undefined {
  const docClass = lexicalDocClass(relPath);
  const [device, inode] = fileIdentity.split(':');
  if (docClass === undefined || device === undefined || inode === undefined) return undefined;
  return {
    relPath,
    namespaceKey: portablePathKey(relPath),
    docClass,
    bytes: NO_BYTES,
    contentHash,
    device,
    inode,
    modifiedNs: mtimeNs,
    changedNs: ctimeNs,
    birthNs,
    signature: fileSignature({ dev: device, ino: inode, size, mtimeNs, ctimeNs }),
    settledWhenRead: true,
  };
}

export type FileSignatureStat = Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs'>;

export type InventoryReuse = (relPath: string, stat: FileSignatureStat) => ImportedFile | undefined;

type InventoryFileHold = (relPath: string, stat: BigIntStats) => boolean | Promise<boolean>;

export type HeldEntryKind = 'document' | 'folder' | 'file';

export interface HeldEntryUnreadable {
  readonly relPath: string;
  readonly code: string;
}

export type HeldEntryReason =
  | LocalDiskNameHazard
  | 'name-clash'
  | 'hard-link'
  | 'symlink'
  | 'file-type'
  | 'unreadable';

interface HeldEntry {
  readonly kind: HeldEntryKind;
  readonly fileIdentities: readonly string[];
  readonly unreadable?: HeldEntryUnreadable;
}

export type InventoryHeldName =
  | [relPath: string, hazard: 'name-clash', entry: HeldEntry & { readonly clashesWith: string }]
  | [
      relPath: string,
      hazard: 'unreadable',
      entry: HeldEntry & {
        readonly unreadable: HeldEntryUnreadable;
        readonly clashesWith?: undefined;
      },
    ]
  | [
      relPath: string,
      hazard: 'file-type',
      entry: HeldEntry & { readonly kind: 'document'; readonly clashesWith?: undefined },
    ]
  | [
      relPath: string,
      hazard: Exclude<HeldEntryReason, 'name-clash' | 'file-type' | 'unreadable'>,
      entry: HeldEntry & { readonly clashesWith?: undefined },
    ];

type InventoryNameHold = (...hold: InventoryHeldName) => void;

export function collectUnread(into: HeldEntryUnreadable[]): InventoryNameHold {
  return (...[relPath, hazard, entry]) => {
    if (hazard === 'unreadable') into.push(entry.unreadable);
    else if (hazard === 'file-type') into.push({ relPath, code: hazard });
  };
}

type InventoryStored = (relPath: string, kind: 'document' | 'folder') => boolean;

interface PathNames {
  readonly namespaceKey: string;
  readonly pathKeys: readonly string[];
}

export class InventoryNames {
  #previous = new Map<string, PathNames>();
  #current = new Map<string, PathNames>();

  turn(): void {
    this.#previous = this.#current;
    this.#current = new Map();
  }

  of(relPath: string): PathNames {
    const known = this.#current.get(relPath);
    if (known !== undefined) return known;
    const names = this.#previous.get(relPath) ?? pathNamesOf(relPath);
    this.#current.set(relPath, names);
    return names;
  }
}

function pathNamesOf(relPath: string): PathNames {
  const namespaceKey = portablePathKey(relPath);
  return { namespaceKey, pathKeys: [`path:${namespaceKey}`] };
}

export interface InventoryOptions {
  readonly names?: InventoryNames;
  readonly onDirectory?: (path: string) => void;
  readonly encoding?: 'utf8' | 'bytes';
  readonly reuse?: InventoryReuse;
  readonly holdAlias?: InventoryFileHold;
  readonly holdOnlineOnly?: InventoryFileHold;
  readonly onOtherFile?: (relPath: string, filter: WalkFilter) => void;
  readonly onDirectoryIdentity?: (path: string, identity: FolderIdentity) => void;
  readonly onDirectoryListing?: (
    directory: string,
    names: ReadonlySet<string>,
    entries: readonly Dirent[],
  ) => void;
  readonly onHeldName?: InventoryNameHold;
  readonly isStored?: InventoryStored;
  readonly ownsLink?: (relPath: string) => boolean;
  readonly onLink?: (relPath: string) => void;
  readonly nameRules?: HostNameRules;
  readonly holdsChanging?: boolean;
  readonly readFirst?: ReadonlySet<string>;
}

export const LOCAL_DISK_NAME_RULES: HostNameRules = hostNameRulesOf(process.platform);

const INVENTORY_READ_AHEAD = 4;

const INVENTORY_QUEUE_LIMIT = 64;

type InventoryReport = () => void;

type DocumentRead = ImportedFile | InventoryReport | undefined;

type SettledRead = Promise<PromiseSettledResult<DocumentRead>>;

interface ReadyFile {
  readonly ready: ImportedFile;
}

type InventoryBatches<Result = void> = AsyncGenerator<readonly ImportedFile[], Result>;

interface OpenFolder {
  readonly enterAlone: (
    relPath: string,
    ahead: ReadAhead,
  ) => InventoryBatches<OpenFolder | undefined>;
  readonly readPage: (relPath: string, ahead: ReadAhead) => Promise<void>;
  readonly readRest: (ahead: ReadAhead) => InventoryBatches;
}

type InventoryStep = InventoryReport | SettledRead | ReadyFile;

class ReadAhead {
  readonly #steps: InventoryStep[] = [];
  readonly #unsettled = new Set<SettledRead>();
  #reading = 0;
  #failed = false;

  get full(): boolean {
    return this.#reading >= INVENTORY_READ_AHEAD || this.#steps.length >= INVENTORY_QUEUE_LIMIT;
  }

  report(report: InventoryReport): void {
    if (this.#steps.length === 0) report();
    else this.#steps.push(report);
  }

  ready(file: ImportedFile): void {
    this.#steps.push({ ready: file });
  }

  read(work: Promise<DocumentRead>): void {
    const read: SettledRead = work.then(
      (value): PromiseSettledResult<DocumentRead> => {
        this.#unsettled.delete(read);
        return { status: 'fulfilled', value };
      },
      (reason: unknown): PromiseSettledResult<DocumentRead> => {
        this.#unsettled.delete(read);
        return { status: 'rejected', reason };
      },
    );
    this.#steps.push(read);
    this.#unsettled.add(read);
    this.#reading++;
  }

  async *deliver(keepReading = 0): AsyncGenerator<readonly ImportedFile[]> {
    let batch: ImportedFile[] = [];
    while (!this.#failed) {
      const step = this.#steps[0];
      if (step === undefined) break;
      if (typeof step !== 'function' && 'ready' in step) {
        this.#steps.shift();
        batch.push(step.ready);
        continue;
      }
      if (
        typeof step !== 'function' &&
        this.#reading <= keepReading &&
        this.#steps.length < INVENTORY_QUEUE_LIMIT
      )
        break;
      if (batch.length > 0) {
        yield batch;
        batch = [];
      }
      this.#steps.shift();
      const file = await this.#settle(step);
      if (file !== undefined) batch.push(file);
    }
    if (batch.length > 0) yield batch;
  }

  async settled(): Promise<void> {
    await Promise.all(this.#unsettled);
  }

  async #settle(step: InventoryReport | SettledRead): Promise<ImportedFile | undefined> {
    try {
      if (typeof step === 'function') {
        step();
        return undefined;
      }
      this.#reading--;
      const read = await step;
      if (read.status === 'rejected') throw read.reason;
      if (typeof read.value !== 'function') return read.value;
      read.value();
      return undefined;
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }
}

async function collectFileIdentities(
  path: string,
  relPath: string,
  filter: Pick<ContentFilter, 'isExcluded' | 'isDirExcluded'>,
  into: { fileIdentities: string[]; unreadable?: HeldEntryUnreadable },
): Promise<void> {
  const unreadable = (error: unknown): undefined => {
    if (isGone(error, relPath))
      throw new InventoryChangedError(`Held entry changed during inventory: ${relPath}`);
    into.unreadable ??= {
      relPath,
      code: unreadableCode(error, relPath) ?? boundedErrnoCode(error) ?? 'unknown',
    };
    return undefined;
  };
  const stat = await lstat(path, { bigint: true }).catch(unreadable);
  if (stat?.isFile()) into.fileIdentities.push(`${stat.dev}:${stat.ino}`);
  if (!stat?.isDirectory()) return;
  for (const entry of (await readdir(path, { withFileTypes: true }).catch(unreadable)) ?? []) {
    const child = `${relPath}/${entry.name}`;
    if (entry.isDirectory() ? filter.isDirExcluded(child) : filter.isExcluded(child)) continue;
    await collectFileIdentities(join(path, entry.name), child, filter, into);
  }
}

export function fileSignature({
  dev,
  ino,
  size,
  mtimeNs,
  ctimeNs,
}: Readonly<
  Record<'dev' | 'ino' | 'mtimeNs' | 'ctimeNs', bigint | string> & { size: bigint | number }
>): string {
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

export interface LandedFileIdentity {
  readonly fileIdentity: string | null;
  readonly fileBirth: string | null;
}

const NO_LANDED_FILE: LandedFileIdentity = { fileIdentity: null, fileBirth: null };

const LANDING_KEEPS_BIRTH_TIME = process.platform !== 'win32';

export function stagedFileIdentity(path: string): LandedFileIdentity {
  const file = lstatSync(path, { bigint: true });
  const folder = statSync(dirname(path), { bigint: true });
  return {
    fileIdentity: `${file.dev}:${file.ino}`,
    fileBirth: LANDING_KEEPS_BIRTH_TIME ? knownBirth(file, folder) : null,
  };
}

export function redatedFileIdentity(
  path: string,
  { fileIdentity }: LandedFileIdentity,
): LandedFileIdentity {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  const folder = statSync(dirname(path), { bigint: true, throwIfNoEntry: false });
  const same =
    file !== undefined && folder !== undefined && `${file.dev}:${file.ino}` === fileIdentity;
  return { fileIdentity, fileBirth: same ? knownBirth(file, folder) : null };
}

export async function landedFileIdentity(
  path: string,
  fileIdentity: string | null,
  lastSeen?: Partial<LandedFileIdentity> | null,
): Promise<LandedFileIdentity> {
  if (fileIdentity === null) return NO_LANDED_FILE;
  try {
    const [file, folder] = await Promise.all([
      lstat(path, { bigint: true }),
      stat(dirname(path), { bigint: true }),
    ]);
    const fileBirth = knownBirth(file, folder);
    return `${file.dev}:${file.ino}` === fileIdentity &&
      (lastSeen?.fileIdentity !== fileIdentity || birthsAgree(lastSeen.fileBirth, fileBirth))
      ? { fileIdentity, fileBirth }
      : NO_LANDED_FILE;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    return lastSeen?.fileIdentity === fileIdentity
      ? { fileIdentity, fileBirth: lastSeen.fileBirth ?? null }
      : NO_LANDED_FILE;
  }
}

export async function spelledOnDisk(path: string): Promise<boolean> {
  const name = basename(path).normalize('NFC');
  return (await readdir(dirname(path))).some((entry) => entry.normalize('NFC') === name);
}

export function recordedBirth(
  observed: { readonly fileIdentity: string; readonly fileBirth: string | null },
  recorded:
    | { readonly fileIdentity?: string | null; readonly fileBirth?: string | null }
    | undefined,
): string | null {
  if (observed.fileBirth !== null) return observed.fileBirth;
  return recorded?.fileIdentity === observed.fileIdentity ? (recorded.fileBirth ?? null) : null;
}

export class DiskChangedDuringPassError extends Error {}

export class InventoryChangedError extends DiskChangedDuringPassError {}

class DocumentChangedError extends InventoryChangedError {}

const NOT_ABOUT_THE_ENTRY: ReadonlySet<string> = new Set([
  'ENOENT',
  'ENOTDIR',
  'EMFILE',
  'ENFILE',
  'ENOMEM',
]);
const UNDECODED_NAME = '\uFFFD';
const NOT_FETCHED_BY_WINDOWS = 'UNKNOWN';

export function isGitignore(relPath: string): boolean {
  return basename(relPath).toLowerCase() === '.gitignore';
}

export function unreadableCode(error: unknown, relPath: string): string | undefined {
  if ((error as NodeJS.ErrnoException).code === 'ERR_FS_FILE_TOO_LARGE') return 'EFBIG';
  const code = osErrorCode(error);
  if (code === 'ENOENT' && relPath.includes(UNDECODED_NAME)) return 'EILSEQ';
  if (code === NOT_FETCHED_BY_WINDOWS && isGitignore(relPath)) return undefined;
  return code === undefined || NOT_ABOUT_THE_ENTRY.has(code) ? undefined : code;
}

function isGone(error: unknown, relPath: string): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return (code === 'ENOENT' || code === 'ENOTDIR') && unreadableCode(error, relPath) === undefined;
}

function vanished(error: unknown, relPath: string): never {
  if (isGone(error, relPath))
    throw new InventoryChangedError(`Document removed during inventory: ${relPath}`);
  throw error;
}

function folderVanished(error: unknown, relPath: string): never {
  if (isGone(error, relPath))
    throw new InventoryChangedError(`Folder removed during inventory: ${relPath || '.'}`);
  throw error;
}

function listedDirectoryNames(entries: readonly Dirent[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const entry of entries)
    if (entry.isDirectory() || (entry.name === '.git' && entry.isFile())) names.add(entry.name);
  return names;
}

export async function directoryListingsMatch(
  listings: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<boolean> {
  for (const [directory, listed] of listings) {
    let entries: Dirent[];
    try {
      if ((await realpath(directory)) !== directory) return false;
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      const code = boundedErrnoCode(error);
      if (code === 'ENOENT' || code === 'ENOTDIR') return false;
      throw error;
    }
    const current = listedDirectoryNames(entries);
    if (current.size !== listed.size) return false;
    for (const name of current) if (!listed.has(name)) return false;
  }
  return true;
}

export type RootStat = Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs' | 'ctimeNs'>;

export function rootIdentityOf(path: string, stat: RootStat, metadataRoot?: string): RootIdentity {
  const { dev, ino, birth } = fsIdentityOf(stat);
  return {
    path,
    device: dev,
    inode: ino,
    ...(birth === undefined ? {} : { birth }),
    ...(metadataRoot === undefined ? {} : { metadataRoot }),
  };
}

export async function identifyRoot(folder: string, metadataRoot?: string): Promise<RootIdentity> {
  const path = await realpath(folder);
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error('Project root is not a directory');
  return rootIdentityOf(path, stat, metadataRoot);
}

const rootsComparedByIds = new WeakSet<RootIdentity>();

export function sameRootFolder(
  started: RootIdentity,
  current: RootIdentity,
  readsBirthTimesNow: () => boolean = statKeepsBirthTimesNow,
): boolean {
  if (
    current.path !== started.path ||
    current.device !== started.device ||
    current.inode !== started.inode
  )
    return false;
  if (rootsComparedByIds.has(started) || birthsAgree(started.birth, current.birth)) return true;
  if (readsBirthTimesNow()) return false;
  rootsComparedByIds.add(started);
  log.warn(
    { folder: started.path, outcome: 'creation-times-lost' },
    'This process no longer reads real creation times, so the folder is recognized by its device and file id alone from now on',
  );
  return true;
}

export async function assertRootIdentity(root: RootIdentity): Promise<BigIntStats> {
  let path: string;
  let stat: BigIntStats;
  try {
    path = await realpath(root.path);
    stat = await lstat(path, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      throw new BrainFolderGoneError(root.path, 'missing');
    throw error;
  }
  if (!stat.isDirectory() || !sameRootFolder(root, rootIdentityOf(path, stat)))
    throw new BrainFolderGoneError(root.path, 'replaced');
  return stat;
}

interface ClashCandidate {
  readonly relPath: string;
  readonly kind: 'document' | 'folder';
  readonly keys: readonly string[];
}

function siblingNameClashes(
  candidates: readonly ClashCandidate[],
  isStored: InventoryStored,
): Map<string, string> {
  const byKey = new Map<string, ClashCandidate[]>();
  for (const candidate of candidates)
    for (const key of candidate.keys) byKey.set(key, [...(byKey.get(key) ?? []), candidate]);
  const held = new Map<string, string>();
  const grouped = new Set<ClashCandidate>();
  for (const candidate of candidates) {
    if (grouped.has(candidate)) continue;
    const group: ClashCandidate[] = [];
    const pending = [candidate];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      if (grouped.has(next)) continue;
      grouped.add(next);
      group.push(next);
      for (const key of next.keys) pending.push(...(byKey.get(key) ?? []));
    }
    if (group.length < 2) continue;
    group.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    const stored = group.filter(({ relPath, kind }) => isStored(relPath, kind));
    for (const member of group) {
      if (stored.includes(member)) continue;
      const other = stored[0] ?? group.find((peer) => peer !== member);
      if (other !== undefined) held.set(member.relPath, other.relPath);
    }
  }
  return held;
}

const REGULAR_FILE = { regularFile: true };

export type WalkFilter = Pick<ContentFilter, 'isExcluded' | 'isDirExcluded'> &
  Partial<
    Pick<
      ContentDiscoverySnapshot,
      'isSkillFolderFile' | 'isPathIgnored' | 'wasReadAsIgnoreFile' | 'isNestedBrainPath'
    >
  >;

export type InventoryFilter = WalkFilter & { readonly createWalkSnapshot?: () => WalkFilter };

function onlineOnly(root: RootIdentity, filter: WalkFilter, relPath: string): boolean {
  return (
    !isGitignore(relPath) &&
    !filter.wasReadAsIgnoreFile?.(relPath) &&
    isDatalessFile(join(root.path, relPath))
  );
}

export async function countImportedDocs(
  root: RootIdentity,
  liveFilter: InventoryFilter,
  owned: ReadonlySet<string> = new Set(),
  nameRules: HostNameRules = LOCAL_DISK_NAME_RULES,
): Promise<number> {
  const filter = liveFilter.createWalkSnapshot?.() ?? liveFilter;
  let count = 0;
  const pending: string[] = [''];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    const entries = await readdir(join(root.path, parent), { withFileTypes: true }).catch(
      (error: unknown) => {
        if (parent === '' || unreadableCode(error, parent) === undefined)
          return folderVanished(error, parent);
        return [];
      },
    );
    for (const entry of entries) {
      const relPath = parent ? `${parent}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (
          !filter.isDirExcluded(relPath) &&
          localDiskSegmentHazard(entry.name, nameRules) === null
        )
          pending.push(relPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const docClass = lexicalDocClass(relPath);
      if (docClass === undefined || filter.isExcluded(relPath, REGULAR_FILE)) continue;
      if (localDiskSegmentHazard(entry.name, nameRules) !== null) continue;
      if (docClass === 'markdown' || owned.has(relPath)) {
        count++;
        continue;
      }
      if (onlineOnly(root, filter, relPath)) continue;
      const bytes = await readFile(join(root.path, relPath), { flag: READ_WITHOUT_WAITING }).catch(
        (error: unknown) =>
          unreadableCode(error, relPath) === undefined ? vanished(error, relPath) : undefined,
      );
      if (bytes !== undefined && inImportScope({ relPath, bytes }, false)) count++;
    }
  }
  return count;
}

export async function* inventoryImportedDocs(
  root: RootIdentity,
  liveFilter: InventoryFilter,
  options?: InventoryOptions,
): AsyncGenerator<ImportedFile> {
  for await (const batch of inventoryImportedDocBatches(root, liveFilter, options))
    for (const file of batch) yield file;
}

export async function* inventoryImportedDocBatches(
  root: RootIdentity,
  liveFilter: InventoryFilter,
  {
    onDirectory,
    encoding = 'utf8',
    reuse,
    holdAlias,
    holdOnlineOnly,
    onOtherFile,
    onDirectoryIdentity,
    onDirectoryListing,
    onHeldName,
    isStored = () => false,
    ownsLink,
    onLink,
    nameRules = LOCAL_DISK_NAME_RULES,
    holdsChanging,
    readFirst,
    names: pathNames = new InventoryNames(),
  }: InventoryOptions = {},
): AsyncGenerator<readonly ImportedFile[]> {
  const filter = liveFilter.createWalkSnapshot?.() ?? liveFilter;
  const claimed = new Map<string, string>();
  const readAlone = new Set<string>();
  const covered = async (
    relPath: string,
  ): Promise<{ fileIdentities: string[]; unreadable?: HeldEntryUnreadable }> => {
    const identities: { fileIdentities: string[]; unreadable?: HeldEntryUnreadable } = {
      fileIdentities: [],
    };
    await collectFileIdentities(join(root.path, relPath), relPath, filter, identities);
    return identities;
  };
  pathNames.turn();
  const holdName = async (
    ahead: ReadAhead,
    relPath: string,
    hazard: LocalDiskNameHazard,
    kind: HeldEntryKind,
  ): Promise<void> => {
    const entry = { kind, ...(await covered(relPath)) };
    ahead.report(() => onHeldName?.(relPath, hazard, entry));
  };
  const holdUnreadable = async (
    relPath: string,
    kind: 'document' | 'folder',
    code: string,
  ): Promise<InventoryReport> => {
    const entry = { ...(await covered(relPath)), unreadable: { relPath, code }, kind };
    return () => onHeldName?.(relPath, 'unreadable', entry);
  };
  const holdIfUnreadable =
    (relPath: string, kind: 'document' | 'folder') =>
    (error: unknown): Promise<InventoryReport> => {
      const code =
        holdsChanging === true && error instanceof DocumentChangedError
          ? 'changed-during-read'
          : unreadableCode(error, relPath);
      if (code === undefined) throw error;
      return holdUnreadable(relPath, kind, code);
    };
  const clashTarget = (candidate: ClashCandidate, sibling: string | undefined) => {
    const clashesWith =
      sibling ??
      (isStored(candidate.relPath, candidate.kind)
        ? undefined
        : candidate.keys
            .map((key) => claimed.get(key))
            .find((path) => path !== undefined && path !== candidate.relPath));
    if (clashesWith === undefined)
      for (const key of candidate.keys) if (!claimed.has(key)) claimed.set(key, candidate.relPath);
    return clashesWith;
  };
  const holdClash = async (
    ahead: ReadAhead,
    candidate: ClashCandidate,
    clashesWith: string,
  ): Promise<void> => {
    const entry = { kind: candidate.kind, ...(await covered(candidate.relPath)), clashesWith };
    ahead.report(() => onHeldName?.(candidate.relPath, 'name-clash', entry));
  };
  const readDocument = async (
    relPath: string,
    docClass: ImportedDocClass,
    namespaceKey: string,
    directoryStat: BigIntStats,
    probe: () => Promise<PageStatResult | undefined>,
  ): Promise<DocumentRead> => {
    if (reuse) {
      const current =
        (await probe()) ??
        pageStatOf(
          await lstat(join(root.path, relPath), { bigint: true }).catch((error) =>
            vanished(error, relPath),
          ),
        );
      if (current instanceof Error) vanished(current, relPath);
      const cached =
        current.regularFile && current.nlink === 1n ? reuse(relPath, current) : undefined;
      if (cached) return cached;
    }
    const handle = await open(join(root.path, relPath), READ_WITHOUT_WAITING).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ELOOP')
        throw new InventoryChangedError(`Document replaced during inventory: ${relPath}`);
      return vanished(error, relPath);
    });
    try {
      const before = await handle.stat({ bigint: true });
      const settledWhenRead = isSettled(before);
      if (!before.isFile())
        throw new InventoryChangedError(`Document replaced during inventory: ${relPath}`);
      if (before.nlink !== 1n) {
        if (holdAlias !== undefined && (await holdAlias(relPath, before))) return undefined;
        if ((await handle.stat({ bigint: true })).nlink < 2n) {
          throw new InventoryChangedError(
            `Document link topology changed during inventory: ${relPath}`,
          );
        }
        return () =>
          onHeldName?.(relPath, 'hard-link', {
            kind: 'document',
            fileIdentities: [`${before.dev}:${before.ino}`],
          });
      }
      if (onlineOnly(root, filter, relPath)) {
        if ((await holdOnlineOnly?.(relPath, before)) === false) return undefined;
        return holdUnreadable(relPath, 'document', 'SF_DATALESS');
      }
      const bytes = await handle.readFile();
      try {
        if (encoding === 'utf8' || filter.isSkillFolderFile?.(relPath))
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        return undefined;
      }
      const after = await handle.stat({ bigint: true });
      const current = await lstat(join(root.path, relPath), { bigint: true }).catch((error) =>
        vanished(error, relPath),
      );
      if (
        before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs ||
        before.ctimeNs !== after.ctimeNs ||
        current.isSymbolicLink() ||
        current.dev !== before.dev ||
        current.ino !== before.ino
      ) {
        throw new DocumentChangedError(`Document changed during inventory: ${relPath}`);
      }
      await assertRootIdentity(root);
      return {
        relPath,
        namespaceKey,
        docClass,
        bytes,
        contentHash: createHash('sha256').update(bytes).digest('hex'),
        device: String(before.dev),
        inode: String(before.ino),
        modifiedNs: String(before.mtimeNs),
        changedNs: String(before.ctimeNs),
        birthNs: knownBirth(before, directoryStat),
        signature: fileSignature(before),
        settledWhenRead,
      };
    } finally {
      await handle.close();
    }
  };
  const folderPath = (parent: string) => (parent === '' ? root.path : join(root.path, parent));
  const checkFolder = async (directory: string) => {
    const [entered] = await Promise.allSettled([access(directory, constants.X_OK)]);
    const [resolved, stated] = await Promise.allSettled([
      realpath(directory),
      lstat(directory, { bigint: true }),
    ]);
    return { resolved, stated, entered };
  };
  const listFolder = async (
    parent: string,
    rootStat: BigIntStats,
    { resolved, stated, entered }: Awaited<ReturnType<typeof checkFolder>>,
  ): Promise<{ readonly directoryStat: BigIntStats; readonly entries: Dirent[] }> => {
    const directory = folderPath(parent);
    const gone = (error: unknown): never => folderVanished(error, parent);
    if (resolved.status === 'rejected') return gone(resolved.reason);
    if (resolved.value !== directory)
      throw new DiskChangedDuringPassError('Import directory identity changed');
    if (stated.status === 'rejected') return gone(stated.reason);
    const directoryStat = stated.value;
    if (directoryStat.isSymbolicLink())
      throw new DiskChangedDuringPassError('Import directory identity changed');
    if (!directoryStat.isDirectory()) {
      throw new InventoryChangedError(`Folder replaced during inventory: ${parent || '.'}`);
    }
    if (parent)
      onDirectoryIdentity?.(parent, brainFolderIdentity(directoryStat, root.path, rootStat));
    if (entered.status === 'rejected') return gone(entered.reason);
    const listed = await readdir(directory, { withFileTypes: true }).catch(gone);
    onDirectoryListing?.(directory, listedDirectoryNames(listed), listed);
    listed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return {
      directoryStat,
      entries: listed.filter(({ name }, index) => name !== listed[index - 1]?.name),
    };
  };
  async function* readingAhead(
    walk: (ahead: ReadAhead) => InventoryBatches,
  ): AsyncGenerator<readonly ImportedFile[]> {
    const ahead = new ReadAhead();
    try {
      yield* walk(ahead);
      yield* ahead.deliver();
    } catch (error) {
      yield* ahead.deliver();
      throw error;
    } finally {
      await ahead.settled();
    }
  }
  const openFolder = async (parent: string, ahead: ReadAhead): Promise<OpenFolder | undefined> => {
    const directory = folderPath(parent);
    const checking = checkFolder(directory);
    const rootStat = await assertRootIdentity(root);
    const checked = await checking;
    const listed =
      parent === ''
        ? await listFolder(parent, rootStat, checked)
        : await listFolder(parent, rootStat, checked).catch(holdIfUnreadable(parent, 'folder'));
    if (typeof listed === 'function') {
      ahead.report(listed);
      return undefined;
    }
    const { directoryStat, entries } = listed;
    let pageStats: Promise<ReadonlyMap<string, PageStatResult> | undefined> | undefined;
    const statPages = async (): Promise<ReadonlyMap<string, PageStatResult> | undefined> => {
      const names = entries
        .filter(
          (entry) =>
            entry.isFile() &&
            lexicalDocClass(parent ? `${parent}/${entry.name}` : entry.name) !== undefined,
        )
        .map((entry) => entry.name);
      const stats = await lstatPages(names.map((name) => join(directory, name)));
      const byName = stats && new Map(names.map((name, index) => [name, stats[index]]));
      statsInHand = byName;
      return byName;
    };
    let statsInHand: ReadonlyMap<string, PageStatResult | undefined> | undefined;
    const probeOf = (name: string) => async (): Promise<PageStatResult | undefined> => {
      pageStats ??= statPages();
      return (await pageStats)?.get(name);
    };
    const reusedInHand = (relPath: string, name: string): ImportedFile | undefined => {
      const current = statsInHand?.get(name);
      if (
        reuse === undefined ||
        current === undefined ||
        current instanceof Error ||
        !current.regularFile ||
        current.nlink !== 1n
      )
        return undefined;
      return reuse(relPath, current);
    };
    const candidateOf = (relPath: string, kind: ClashCandidate['kind']): ClashCandidate => ({
      relPath,
      kind,
      keys: pathNames.of(relPath).pathKeys,
    });
    const hazards = entries.map((entry) => localDiskSegmentHazard(entry.name, nameRules));
    const named = entries.flatMap((entry, index) => {
      const relPath = parent ? `${parent}/${entry.name}` : entry.name;
      if (hazards[index] !== null) return [];
      if (entry.isDirectory()) return [candidateOf(relPath, 'folder')];
      return lexicalDocClass(relPath) !== undefined && entry.isFile()
        ? [candidateOf(relPath, 'document')]
        : [];
    });
    const sharing = new Map<string, number>();
    for (const { keys } of named)
      for (const key of keys) sharing.set(key, (sharing.get(key) ?? 0) + 1);
    const siblingClashes = siblingNameClashes(
      named
        .filter(({ keys }) => keys.some((key) => (sharing.get(key) ?? 0) > 1))
        .flatMap(({ relPath, kind }) => {
          if (kind === 'folder')
            return filter.isDirExcluded(relPath) ? [] : [candidateOf(relPath, kind)];
          const docClass = lexicalDocClass(relPath);
          if (docClass === undefined || filter.isExcluded(relPath, REGULAR_FILE)) return [];
          return [candidateOf(relPath, kind)];
        }),
      isStored,
    );
    const unread = new Map(
      entries.map((entry, index) => [
        parent ? `${parent}/${entry.name}` : entry.name,
        { entry, hazard: hazards[index] ?? null },
      ]),
    );
    const relPaths = [...unread.keys()];
    const open = new Map<string, OpenFolder>();
    const read = async (relPath: string, ahead: ReadAhead, isAlone: boolean): Promise<void> => {
      const found = unread.get(relPath);
      if (found === undefined) return;
      const { entry, hazard } = found;
      if (entry.isDirectory()) return;
      unread.delete(relPath);
      if (readAlone.has(relPath)) return;
      if (isAlone) readAlone.add(relPath);
      if (entry.isSymbolicLink()) {
        const excluded =
          lexicalDocClass(relPath) === undefined
            ? filter.isDirExcluded(relPath, { symbolicLink: true })
            : filter.isExcluded(relPath);
        if (!excluded && ownsLink?.(relPath) !== true) ahead.report(() => onLink?.(relPath));
        return;
      }
      const docClass = lexicalDocClass(relPath);
      if (docClass === undefined) {
        if (
          entry.isFile() &&
          !isDatalessFile(join(root.path, relPath)) &&
          !filter.isExcluded(relPath, REGULAR_FILE) &&
          hazard !== null
        ) {
          await holdName(ahead, relPath, hazard, 'file');
          return;
        }
        ahead.report(() => onOtherFile?.(relPath, filter));
        return;
      }
      if (filter.isExcluded(relPath, entry.isFile() ? REGULAR_FILE : undefined)) return;
      if (!entry.isFile()) {
        ahead.report(() =>
          onHeldName?.(relPath, 'file-type', { kind: 'document', fileIdentities: [] }),
        );
        return;
      }
      if (hazard !== null) {
        await holdName(ahead, relPath, hazard, 'document');
        return;
      }
      const { namespaceKey } = pathNames.of(relPath);
      const candidate = candidateOf(relPath, 'document');
      const clashesWith = clashTarget(candidate, siblingClashes.get(relPath));
      if (clashesWith !== undefined) {
        await holdClash(ahead, candidate, clashesWith);
        return;
      }
      const reused = isAlone ? undefined : reusedInHand(relPath, entry.name);
      if (reused !== undefined) ahead.ready(reused);
      else
        ahead.read(
          readDocument(
            relPath,
            docClass,
            namespaceKey,
            directoryStat,
            isAlone ? async () => undefined : probeOf(entry.name),
          ).catch(holdIfUnreadable(relPath, 'document')),
        );
    };
    async function* enter(
      relPath: string,
      ahead: ReadAhead,
    ): InventoryBatches<OpenFolder | undefined> {
      const found = unread.get(relPath);
      if (found?.entry.isDirectory() !== true) return undefined;
      unread.delete(relPath);
      if (filter.isDirExcluded(relPath)) return undefined;
      if (found.hazard !== null) {
        await holdName(ahead, relPath, found.hazard, 'folder');
        return undefined;
      }
      const candidate = candidateOf(relPath, 'folder');
      const clashesWith = clashTarget(candidate, siblingClashes.get(relPath));
      if (clashesWith !== undefined) {
        await holdClash(ahead, candidate, clashesWith);
        return undefined;
      }
      yield* ahead.deliver();
      onDirectory?.(relPath);
      const folder = await openFolder(relPath, ahead);
      if (folder !== undefined) open.set(relPath, folder);
      return folder;
    }
    async function* enterAlone(
      relPath: string,
      ahead: ReadAhead,
    ): InventoryBatches<OpenFolder | undefined> {
      const entered = open.get(relPath);
      if (entered !== undefined) return entered;
      const found = unread.get(relPath);
      const folder = yield* enter(relPath, ahead);
      if (folder !== undefined && found !== undefined) unread.set(relPath, found);
      return folder;
    }
    return {
      enterAlone,
      readPage: (relPath, ahead) => read(relPath, ahead, true),
      async *readRest(ahead) {
        for (const relPath of relPaths) {
          if (ahead.full) yield* ahead.deliver(INVENTORY_READ_AHEAD - 1);
          await read(relPath, ahead, false);
          const folder = yield* enter(relPath, ahead);
          if (folder === undefined) continue;
          yield* readingAhead(folder.readRest);
          open.delete(relPath);
        }
      },
    };
  };
  const asked = new Set<string>();
  async function* readAwaited(top: OpenFolder): AsyncGenerator<readonly ImportedFile[]> {
    if (readFirst === undefined || readFirst.size === asked.size) return;
    for (const relPath of readFirst) {
      if (asked.has(relPath)) continue;
      asked.add(relPath);
      yield* readingAhead(async function* (ahead) {
        let folder: OpenFolder | undefined = top;
        for (
          let at = relPath.indexOf('/');
          folder !== undefined && at !== -1;
          at = relPath.indexOf('/', at + 1)
        )
          folder = yield* folder.enterAlone(relPath.slice(0, at), ahead);
        await folder?.readPage(relPath, ahead);
      });
    }
  }
  yield* readingAhead(async function* (ahead) {
    const top = await openFolder('', ahead);
    if (top === undefined) return;
    yield* readAwaited(top);
    for await (const batch of top.readRest(ahead)) {
      yield batch;
      yield* readAwaited(top);
    }
  });
  await assertRootIdentity(root);
}
