import { type Dirent, lstatSync, readdirSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { FOLDER_SYNC_LIMITS } from '@inkeep/openknowledge-core/public-api';
import { cloudNameFold, type PathAdmission } from './asset-model.ts';
import type { CustodyStore } from './custody-store.ts';
import { isMissingEntry } from './errno.ts';
import { FolderSyncOperationFailedError } from './failure-classes.ts';
import type { FolderCustodyRecord } from './folder-custody.ts';
import { toPosix } from './folder-escape.ts';
import type { FolderSyncFolders, MirroredFolder } from './folder-sync/folder-operations.ts';
import { ancestorPaths } from './folder-sync/manifest.ts';
import { nextRefusalRecheckMs } from './folder-sync-binding-machine.ts';
import type { FolderWalk } from './folder-walk.ts';
import { holdsOnlyDisposable } from './link-projection.ts';
import type { DaemonLogger } from './logger.ts';

const FOLDERS_PER_PASS = 200;
const DISK_CHECKS_PER_TURN = 64;

type LocatedFolder =
  | { readonly kind: 'folder'; readonly path: string }
  | { readonly kind: 'gone' }
  | { readonly kind: 'unknown' };

type FolderIndex = (absDir: string) => ReadonlyMap<string, readonly Dirent[]>;

export interface CloudFolder {
  readonly path: string;
  readonly id: string | null;
}

export interface FolderLifecycleDeps {
  readonly root: string;
  readonly workspaceId: string;
  readonly custody: Pick<
    CustodyStore,
    'folders' | 'allMappings' | 'assets' | 'symlinks' | 'atomically' | 'safetyFor'
  >;
  readonly operations: Pick<FolderSyncFolders, 'offers' | 'create' | 'delete'>;
  readonly admission: (relPath: string) => PathAdmission['kind'];
  readonly rootIntact: () => boolean;
  readonly replaced: (relPaths: readonly string[]) => void;
  readonly open: () => boolean;
  readonly now: () => number;
  readonly logger: DaemonLogger;
}

interface RespelledFolder extends MirroredFolder {
  readonly recreateAs: string | null;
}

interface CreateRefusal {
  readonly recheckMs: number;
  readonly recheckAt: number;
}

function depthOf(path: string): number {
  return path.split('/').length;
}

function isWithin(fold: string, ancestor: string): boolean {
  return ancestor === '' || fold === ancestor || fold.startsWith(`${ancestor}/`);
}

function nearAny(paths: Iterable<string>): (relPath: string) => boolean {
  const folds = new Set([...paths].map(cloudNameFold));
  const above = new Set([...folds].flatMap(ancestorPaths));
  return (relPath) => {
    const fold = cloudNameFold(relPath);
    return (
      folds.has(fold) ||
      above.has(fold) ||
      ancestorPaths(fold).some((ancestor) => folds.has(ancestor))
    );
  };
}

function sameSpelling(a: string, b: string): boolean {
  return a.normalize('NFC') === b.normalize('NFC');
}

function sameLeaf(a: string, b: string): boolean {
  return sameSpelling(posix.basename(a), posix.basename(b));
}

const indexFolder: FolderIndex = (absDir) => {
  const index = new Map<string, Dirent[]>();
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const fold = cloudNameFold(entry.name);
    const named = index.get(fold);
    if (named === undefined) index.set(fold, [entry]);
    else named.push(entry);
  }
  return index;
};

function indexOnce(): FolderIndex {
  const indexed = new Map<string, ReturnType<FolderIndex>>();
  return (absDir) => {
    const index = indexed.get(absDir) ?? indexFolder(absDir);
    indexed.set(absDir, index);
    return index;
  };
}

function locateFolder(root: string, relPath: string, index: FolderIndex): LocatedFolder {
  const found: string[] = [];
  for (const segment of relPath.split('/')) {
    let matches: readonly Dirent[];
    try {
      matches = index(join(root, ...found)).get(cloudNameFold(segment)) ?? [];
    } catch {
      return { kind: 'unknown' };
    }
    if (matches.length === 0) return { kind: 'gone' };
    const match =
      matches.find((entry) => sameSpelling(entry.name, segment)) ??
      (matches.length === 1 ? matches[0] : undefined);
    if (match === undefined) return { kind: 'unknown' };
    if (!match.isDirectory()) return { kind: 'gone' };
    found.push(match.name);
  }
  return { kind: 'folder', path: found.join('/') };
}

function localFolder(root: string, relPath: string, index: FolderIndex): LocatedFolder['kind'] {
  try {
    return [...ancestorPaths(relPath), relPath].every((path) =>
      lstatSync(join(root, path)).isDirectory(),
    )
      ? 'folder'
      : 'gone';
  } catch (error) {
    if (!isMissingEntry(error)) return 'unknown';
  }
  return locateFolder(root, relPath, index).kind;
}

function isEmptyFolder(root: string, relPath: string): boolean {
  try {
    if (
      ![...ancestorPaths(relPath), relPath].every((path) =>
        lstatSync(join(root, path)).isDirectory(),
      )
    )
      return false;
    return holdsOnlyDisposable(readdirSync(join(root, relPath), { withFileTypes: true }));
  } catch {
    return false;
  }
}

export class FolderLifecycle {
  readonly #deps: FolderLifecycleDeps;
  readonly #touched = new Set<string>();
  readonly #respelled = new Map<string, string>();
  readonly #recreate = new Map<string, string>();
  readonly #refused = new Map<string, CreateRefusal>();
  #empty: Map<string, string> | null = null;
  #walked: { readonly folders: readonly string[]; readonly unread: readonly string[] } | null =
    null;
  #unsurveyed: readonly string[] = [''];
  #cloud = new Map<string, CloudFolder>();
  #cloudNames = new Set<string>();
  #heldAtListing: ReadonlySet<string> | null = null;
  #baselineSettled = false;

  constructor(deps: FolderLifecycleDeps) {
    this.#deps = deps;
  }

  noteWalk(
    walk: Pick<FolderWalk, 'folders' | 'emptyFolders' | 'unlisted'>,
    from: string | null,
  ): void {
    if (from === null) {
      this.#empty = new Map(walk.emptyFolders.map((path) => [cloudNameFold(path), path]));
      const { root } = this.#deps;
      const unread = walk.unlisted.flatMap(({ dir, err }) =>
        isMissingEntry(err) ? [] : [cloudNameFold(toPosix(relative(root, dir)))],
      );
      this.#walked = this.#baselineOwed() ? { folders: walk.folders, unread } : null;
      const present = new Map(walk.folders.map((path) => [cloudNameFold(path), path]));
      const index = indexOnce();
      const removed: string[] = [];
      for (const record of this.#records()) {
        const local = present.get(cloudNameFold(record.relPath));
        if (local !== undefined) this.#noteSpelling(record, local);
        else if (record.folderId !== null) this.#touched.add(record.relPath);
        else if (localFolder(root, record.relPath, index) === 'gone') removed.push(record.relPath);
      }
      this.#forgetKeptLocal(removed);
      return;
    }
    const located = locateFolder(this.#deps.root, from, indexFolder);
    const spelled = located.kind === 'folder' ? located.path : from;
    const onDisk = (path: string) => `${spelled}${path.slice(from.length)}`;
    for (const path of walk.folders) {
      const record = this.#deps.custody.folders.read(this.#deps.workspaceId, path);
      if (record !== null) this.#noteSpelling(record, onDisk(path));
    }
    if (this.#empty === null) return;
    const within = cloudNameFold(from);
    for (const fold of this.#empty.keys()) if (isWithin(fold, within)) this.#empty.delete(fold);
    for (const path of walk.emptyFolders) this.#empty.set(cloudNameFold(path), onDisk(path));
  }

  #noteSpelling(record: FolderCustodyRecord, local: string): void {
    if (record.folderId !== null && !sameLeaf(record.relPath, local))
      this.#respelled.set(cloudNameFold(local), record.relPath);
  }

  touched(relPath: string): void {
    const { custody, root, workspaceId } = this.#deps;
    this.#touched.add(relPath);
    if (
      custody.folders.read(workspaceId, relPath)?.folderId === null &&
      localFolder(root, relPath, indexFolder) === 'gone'
    )
      this.#forgetKeptLocal([relPath]);
  }

  #forgetKeptLocal(relPaths: readonly string[]): void {
    const { custody, rootIntact, workspaceId } = this.#deps;
    if (relPaths.length === 0 || !rootIntact()) return;
    custody.atomically(() => {
      for (const relPath of relPaths) custody.folders.forget(workspaceId, relPath);
    });
  }

  listing(): void {
    this.#heldAtListing = new Set(
      this.#records().flatMap(({ folderId }) => (folderId === null ? [] : [folderId])),
    );
  }

  making(relPath: string): void {
    this.#deps.custody.folders.keepLocalUnlessKnown(this.#deps.workspaceId, relPath);
  }

  made(relPath: string): void {
    const listed = this.#cloud.get(cloudNameFold(relPath));
    if (listed === undefined || listed.id === null) return;
    this.#deps.custody.folders.mirror(this.#deps.workspaceId, relPath, listed.id);
  }

  removing(relPath: string): void {
    const { custody, workspaceId } = this.#deps;
    if (custody.folders.read(workspaceId, relPath) !== null)
      custody.folders.keepLocal(workspaceId, relPath);
  }

  forgetMissing(): void {
    const { custody, root, workspaceId } = this.#deps;
    const index = indexOnce();
    const missing = this.#records().filter(
      ({ relPath }) => localFolder(root, relPath, index) === 'gone',
    );
    custody.atomically(() => {
      for (const { relPath } of missing) custody.folders.forget(workspaceId, relPath);
    });
  }

  unsettled(): boolean {
    return (
      this.#foldersToSend().length > 0 ||
      this.#removedLocally().ready.length > 0 ||
      this.#emptyUnderOldSpelling().length > 0
    );
  }

  async reconcile(
    cloudFolders: readonly CloudFolder[],
    cloudNames: ReadonlySet<string>,
  ): Promise<boolean> {
    this.#cloud = new Map(cloudFolders.map((folder) => [cloudNameFold(folder.path), folder]));
    this.#cloudNames = new Set(cloudNames);
    await this.#alignRecords();
    this.#settleRespelled();
    this.#recordBaseline();
    const removed = await this.#removeFromCloud();
    const created = await this.#createInCloud();
    return removed || created;
  }

  #records(): FolderCustodyRecord[] {
    return this.#deps.custody.folders.list(this.#deps.workspaceId);
  }

  #baselineOwed(): boolean {
    if (this.#baselineSettled) return false;
    this.#baselineSettled = !this.#deps.custody
      .safetyFor(this.#deps.workspaceId)
      .folderBaselineOwed();
    return !this.#baselineSettled;
  }

  #awaitsBaseline(fold: string): boolean {
    return this.#baselineOwed() && this.#unsurveyed.some((dir) => isWithin(fold, dir));
  }

  #learnedSinceListing(record: FolderCustodyRecord | undefined): boolean {
    const folderId = record?.folderId ?? null;
    return folderId !== null && this.#heldAtListing?.has(folderId) === false;
  }

  async #alignRecords(): Promise<void> {
    const { admission, custody, root, workspaceId } = this.#deps;
    const records = new Map(
      this.#records().map((record) => [cloudNameFold(record.relPath), record]),
    );
    const changes: (() => void)[] = [];
    const change = (
      relPath: string,
      seen: FolderCustodyRecord | undefined,
      apply: () => void,
    ): void => {
      changes.push(() => {
        if (custody.folders.read(workspaceId, relPath)?.folderId === seen?.folderId) apply();
      });
    };
    const index = indexOnce();
    let checks = 0;
    const onDisk = async (relPath: string): Promise<LocatedFolder['kind']> => {
      checks += 1;
      if (checks % DISK_CHECKS_PER_TURN === 0) await setImmediate();
      return localFolder(root, relPath, index);
    };
    for (const [fold, { path, id }] of this.#cloud) {
      const record = records.get(fold);
      if (id === null || record?.folderId === id || this.#learnedSinceListing(record)) continue;
      const local = await onDisk(path);
      if (local === 'folder') {
        const located = locateFolder(root, path, index);
        if (located.kind === 'folder' && admission(located.path) === 'admitted')
          change(path, record, () => custody.folders.mirror(workspaceId, located.path, id));
      } else if (local === 'gone' && record !== undefined)
        change(path, record, () => custody.folders.forget(workspaceId, path));
    }
    for (const [fold, record] of records) {
      if (this.#cloud.has(fold) || this.#learnedSinceListing(record)) continue;
      const { relPath, folderId } = record;
      const local = await onDisk(relPath);
      if (local === 'gone')
        change(relPath, record, () => custody.folders.forget(workspaceId, relPath));
      else if (this.#recreate.has(fold))
        change(relPath, record, () => custody.folders.forget(workspaceId, relPath));
      else if (folderId !== null)
        change(relPath, record, () => custody.folders.keepLocal(workspaceId, relPath));
    }
    if (changes.length === 0) return;
    custody.atomically(() => {
      for (const change of changes) change();
    });
  }

  #recordBaseline(): void {
    if (this.#walked === null || !this.#baselineOwed()) return;
    const { custody, workspaceId } = this.#deps;
    const { folders, unread } = this.#walked;
    const unsurveyed = this.#unsurveyed;
    const surveyedNow = (fold: string) => unsurveyed.some((dir) => isWithin(fold, dir));
    const localOnly = folders.filter((path) => {
      const fold = cloudNameFold(path);
      return !this.#cloud.has(fold) && surveyedNow(fold);
    });
    const left = new Set(unread.filter(surveyedNow));
    for (const dir of unsurveyed) {
      if (unread.some((parent) => isWithin(dir, parent))) left.add(dir);
    }
    custody.atomically(() => {
      for (const path of localOnly) custody.folders.keepLocalUnlessKnown(workspaceId, path);
      if (left.size === 0) custody.safetyFor(workspaceId).settleFolderBaseline();
    });
    this.#unsurveyed = [...left];
    this.#walked = null;
  }

  #removedLocally(): {
    readonly ready: readonly MirroredFolder[];
    readonly waiting: readonly string[];
    readonly outOfScope: readonly string[];
  } {
    if (this.#touched.size === 0) return { ready: [], waiting: [], outOfScope: [] };
    const { admission, operations, root } = this.#deps;
    const near = nearAny(this.#touched);
    const index = indexOnce();
    const missing = this.#records().flatMap(({ relPath, folderId }) =>
      folderId !== null && near(relPath) && localFolder(root, relPath, index) === 'gone'
        ? [{ path: this.#cloud.get(cloudNameFold(relPath))?.path ?? relPath, folderId }]
        : [],
    );
    const occupied = this.#foldersHoldingSyncedFiles();
    const offered = operations.offers('folder_delete');
    const ready: MirroredFolder[] = [];
    const waiting = [...this.#touched].filter(
      (path) => occupied.has(cloudNameFold(path)) && localFolder(root, path, index) === 'gone',
    );
    const outOfScope: string[] = [];
    for (const folder of missing) {
      const admitted = admission(folder.path);
      if (admitted === 'excluded') outOfScope.push(folder.path);
      else if (admitted === 'admitted' && offered && !occupied.has(cloudNameFold(folder.path)))
        ready.push(folder);
      else waiting.push(folder.path);
    }
    return { ready, waiting, outOfScope };
  }

  #settleRespelled(): void {
    const { admission, custody, replaced, root, workspaceId } = this.#deps;
    const index = indexOnce();
    const freed: string[] = [];
    for (const [fold, relPath] of this.#respelled) {
      const local = locateFolder(root, relPath, index);
      if (local.kind === 'unknown') continue;
      const listed = this.#cloud.get(fold);
      const oldNameGone =
        listed === undefined || (local.kind === 'folder' && sameLeaf(listed.path, local.path));
      const record = custody.folders.read(workspaceId, relPath);
      const pending =
        local.kind === 'folder' && record !== null && !sameLeaf(record.relPath, local.path);
      if (pending && !oldNameGone) continue;
      this.#respelled.delete(fold);
      if (oldNameGone) freed.push(relPath);
    }
    for (const [fold, relPath] of this.#recreate)
      if (
        this.#cloud.has(fold) ||
        custody.folders.read(workspaceId, relPath) !== null ||
        localFolder(root, relPath, index) === 'gone' ||
        admission(relPath) === 'excluded'
      )
        this.#recreate.delete(fold);
    if (freed.length > 0) replaced(freed);
  }

  #emptyUnderOldSpelling(): readonly RespelledFolder[] {
    const { custody, operations, root, workspaceId } = this.#deps;
    if (
      this.#respelled.size === 0 ||
      !operations.offers('folder_delete') ||
      !operations.offers('folder_create')
    )
      return [];
    const index = indexOnce();
    const found = new Map<string, RespelledFolder[]>();
    for (const [fold, relPath] of this.#respelled) {
      const record = custody.folders.read(workspaceId, relPath);
      const listed = this.#cloud.get(fold);
      const local = locateFolder(root, relPath, index);
      if (
        record !== null &&
        listed !== undefined &&
        listed.id === record.folderId &&
        local.kind === 'folder' &&
        sameLeaf(record.relPath, listed.path) &&
        !sameLeaf(local.path, listed.path)
      )
        found.set(fold, []);
    }
    if (found.size === 0) return [];
    const mirrored = new Map(
      this.#records().map(({ relPath, folderId }) => [cloudNameFold(relPath), folderId]),
    );
    for (const name of this.#cloudNames) {
      const within = [...ancestorPaths(name), name].filter((fold) => found.has(fold));
      if (within.length === 0) continue;
      const replacement = this.#replacement(name, mirrored.get(name) ?? null, index);
      for (const fold of within)
        if (replacement === null) found.delete(fold);
        else found.get(fold)?.push(replacement);
    }
    return [...found.values()].flat();
  }

  #replacement(fold: string, folderId: string | null, index: FolderIndex): RespelledFolder | null {
    const listed = this.#cloud.get(fold);
    if (listed === undefined || folderId === null || listed.id !== folderId) return null;
    const local = locateFolder(this.#deps.root, listed.path, index);
    if (local.kind === 'unknown') return null;
    const recreateAs = local.kind === 'folder' ? local.path : null;
    if (this.#deps.admission(recreateAs ?? listed.path) !== 'admitted') return null;
    return { path: listed.path, folderId, recreateAs };
  }

  #foldersHoldingSyncedFiles(): ReadonlySet<string> {
    const { custody, workspaceId } = this.#deps;
    const folders = new Set<string>();
    const synced = [
      ...custody.allMappings(workspaceId),
      ...custody.assets.settlements(workspaceId),
      ...custody.assets.uploads(workspaceId),
      ...custody.symlinks.list(workspaceId),
    ];
    for (const { relPath } of synced)
      for (const ancestor of ancestorPaths(cloudNameFold(relPath))) folders.add(ancestor);
    return folders;
  }

  async #removeFromCloud(): Promise<boolean> {
    const { custody, logger, operations, open, replaced, workspaceId } = this.#deps;
    const { ready: removed, waiting, outOfScope } = this.#removedLocally();
    const respelled = this.#emptyUnderOldSpelling();
    const ready = new Map<string, MirroredFolder>(
      [...removed, ...respelled].map((folder) => [folder.path, folder]),
    );
    this.#touched.clear();
    for (const path of waiting) this.#touched.add(path);
    for (const path of outOfScope) custody.folders.forget(workspaceId, path);
    if (ready.size === 0) return false;
    const deepestFirst = [...ready.values()].sort((a, b) => depthOf(b.path) - depthOf(a.path));
    const batch = deepestFirst.slice(0, FOLDERS_PER_PASS);
    for (const { path } of removed) this.#touched.add(path);
    if (!open()) return false;
    const sending = new Set(batch.map(({ path }) => path));
    for (const { path, recreateAs } of respelled)
      if (recreateAs !== null && sending.has(path))
        this.#recreate.set(cloudNameFold(path), recreateAs);
    let outcomes: Awaited<ReturnType<FolderSyncFolders['delete']>>;
    try {
      outcomes = await operations.delete(batch);
    } catch (error) {
      if (!isForbidden(error)) throw error;
      logger.warn(
        { paths: batch.map(({ path }) => path), refusal: error.stop },
        'the cloud refused to remove folders deleted on this computer; they stay in the cloud',
      );
      for (const folder of batch) this.#forgetHeld(folder);
      return batch.length < deepestFirst.length;
    }
    let settled = 0;
    const respelledGone: string[] = [];
    for (const folder of batch) {
      const { path } = folder;
      const outcome = outcomes.get(path);
      if (outcome === undefined || outcome.kind === 'waiting') continue;
      settled += 1;
      this.#forgetHeld(folder);
      if (outcome.kind === 'kept') {
        logger.info(
          { path, reason: outcome.reason },
          'a folder deleted on this computer stays in the cloud',
        );
        continue;
      }
      const fold = cloudNameFold(path);
      this.#cloud.delete(fold);
      this.#cloudNames.delete(fold);
      if (this.#respelled.delete(fold)) respelledGone.push(path);
    }
    if (respelledGone.length > 0) replaced(respelledGone);
    return settled > 0 && batch.length < deepestFirst.length;
  }

  #forgetHeld({ path, folderId }: MirroredFolder): void {
    const { custody, workspaceId } = this.#deps;
    if (custody.folders.read(workspaceId, path)?.folderId === folderId)
      custody.folders.forget(workspaceId, path);
    this.#touched.delete(path);
  }

  #foldersToSend(): readonly string[] {
    const { admission, custody, operations, root, workspaceId } = this.#deps;
    const wanted = new Map([...(this.#empty ?? []), ...this.#recreate]);
    if (wanted.size === 0 || !operations.offers('folder_create')) return [];
    const now = this.#deps.now();
    const respelling = new Set(
      this.#emptyUnderOldSpelling().map(({ path }) => cloudNameFold(path)),
    );
    const send: string[] = [];
    for (const [fold, path] of wanted) {
      if ([...ancestorPaths(fold), fold].some((name) => respelling.has(name))) continue;
      const returning = this.#recreate.has(fold);
      if (!returning && this.#awaitsBaseline(fold)) continue;
      const admitted = admission(path);
      if (
        this.#cloudNames.has(fold) ||
        custody.folders.read(workspaceId, path) !== null ||
        !(returning
          ? localFolder(root, path, indexFolder) === 'folder'
          : isEmptyFolder(root, path)) ||
        admitted === 'excluded'
      ) {
        this.#empty?.delete(fold);
        continue;
      }
      if (admitted === 'unavailable') continue;
      const refusal = this.#refused.get(fold);
      if (refusal === undefined || refusal.recheckAt <= now) send.push(path);
    }
    return send;
  }

  async #createInCloud(): Promise<boolean> {
    const { custody, logger, operations, open, workspaceId } = this.#deps;
    const toSend = this.#foldersToSend();
    if (toSend.length === 0) return false;
    const missing = new Map<string, string>();
    for (const path of toSend)
      for (const folder of [...ancestorPaths(path), path]) {
        const fold = cloudNameFold(folder);
        if (!this.#cloudNames.has(fold)) missing.set(fold, this.#cloudSpelling(folder));
      }
    const parentsFirst = [...missing.values()].sort((a, b) => depthOf(a) - depthOf(b));
    const sendable = parentsFirst.filter((path) => path.length <= FOLDER_SYNC_LIMITS.pathLength);
    this.#refuseCreates(
      parentsFirst.filter((path) => path.length > FOLDER_SYNC_LIMITS.pathLength),
      () => 'path-too-long',
    );
    const batch = sendable.slice(0, FOLDERS_PER_PASS);
    if (batch.length === 0 || !open()) return false;
    let outcomes: Awaited<ReturnType<FolderSyncFolders['create']>>;
    try {
      outcomes = await operations.create(batch);
    } catch (error) {
      if (!isForbidden(error)) throw error;
      this.#refuseCreates(batch, () => 'forbidden');
      return false;
    }
    let settled = 0;
    custody.atomically(() => {
      for (const [path, outcome] of outcomes) {
        if (outcome.kind !== 'present') continue;
        settled += 1;
        custody.folders.mirror(workspaceId, path, outcome.folderId);
        this.#refused.delete(cloudNameFold(path));
        this.#recreate.delete(cloudNameFold(path));
      }
    });
    const refusals = new Map(
      [...outcomes].flatMap(([path, outcome]) =>
        outcome.kind === 'refused' ? [[path, outcome.reason] as const] : [],
      ),
    );
    this.#refuseCreates([...refusals.keys()], (path) => refusals.get(path));
    if (settled > 0) logger.debug({ folders: settled }, 'made local empty folders in the cloud');
    return settled > 0 && batch.length < sendable.length;
  }

  #cloudSpelling(relPath: string): string {
    return relPath
      .normalize('NFC')
      .split('/')
      .reduce((parent, name) => {
        const path = parent === '' ? name : `${parent}/${name}`;
        return this.#cloud.get(cloudNameFold(path))?.path ?? path;
      }, '');
  }

  #refuseCreates(paths: readonly string[], reasonFor: (path: string) => string | undefined): void {
    if (paths.length === 0) return;
    const byFold = new Map(paths.map((path) => [cloudNameFold(path), path]));
    const reported = new Set<string>();
    for (const fold of new Set([...(this.#empty?.keys() ?? []), ...this.#recreate.keys()])) {
      const refused = [...ancestorPaths(fold), fold].find((name) => byFold.has(name));
      const path = refused === undefined ? undefined : byFold.get(refused);
      if (path === undefined) continue;
      const recheckMs = nextRefusalRecheckMs(this.#refused.get(fold)?.recheckMs);
      this.#refused.set(fold, { recheckMs, recheckAt: this.#deps.now() + recheckMs });
      if (reported.has(path)) continue;
      reported.add(path);
      this.#deps.logger.warn(
        { path, reason: reasonFor(path), recheckMs },
        'the cloud refused a folder made on this computer; it stays on this computer only',
      );
    }
  }
}

function isForbidden(error: unknown): error is FolderSyncOperationFailedError {
  return error instanceof FolderSyncOperationFailedError && error.stop.kind === 'forbidden';
}
