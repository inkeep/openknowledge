import { mkdir, rename as nodeRename, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathFold } from './asset-model.ts';
import { ensureDirectoryInRoot } from './binding-safety/root-directory.ts';
import { crossWith, type EffectGate, type SafetyPermit } from './binding-safety/safety-model.ts';
import { contentHash } from './content-hash.ts';
import type { CustodyStore, DocKey, DocMapping, DocMappingWithId } from './custody-store.ts';
import { resolveDiskSpelling } from './disk-spelling.ts';
import { PageRenameNameRefusedError } from './failure-classes.ts';
import type { FileId } from './file-id.ts';
import { isWithinFolder, WriteEscapeError } from './folder-escape.ts';
import type { ConditionalRenameOutcome } from './folder-sync/document-operations.ts';
import { pagePathRefusal } from './folder-sync/path-refusal.ts';
import { birthsAgree, fileStatHints, probeFsIdentity, sameFsIdentity } from './fs-identity.ts';
import type { IdentityLookup, PathIdentity } from './rename-detect.ts';
import { countRenameGuard } from './telemetry.ts';

const encoder = new TextEncoder();

const DOC_EXTENSION = /\.mdx?$/i;

export function renameChangesKind(fromPath: string, toPath: string): boolean {
  return DOC_EXTENSION.test(fromPath) !== DOC_EXTENSION.test(toPath);
}

export function custodyLookup(custody: CustodyStore, workspaceId: string): IdentityLookup {
  return {
    byPath: (relPath) => {
      const mapping = custody.findMappingByPath(workspaceId, relPath);
      return mapping === null ? null : pathIdentity(mapping);
    },
    byInode: (inode) => custody.findMappingsByInode(workspaceId, inode).map(pathIdentity),
    byContentHash: (hash) => custody.findMappingsByContentHash(workspaceId, hash).map(pathIdentity),
  };
}

export function aliasAwareLookup(
  lookup: IdentityLookup,
  mappingAt: (relPath: string) => DocMappingWithId | null,
): IdentityLookup {
  return {
    ...lookup,
    byPath: (relPath) => {
      const mapping = mappingAt(relPath);
      return mapping === null ? null : pathIdentity(mapping);
    },
  };
}

export function mappingVacated(
  custody: CustodyStore,
  workspaceId: string,
  boundFolder: string,
  onUndetermined: (source: PathIdentity, cause: Error) => void,
): (source: PathIdentity) => Promise<boolean> {
  const verdicts = new Map<string, Promise<boolean>>();
  const check = async (source: PathIdentity): Promise<boolean> => {
    if (!custody.hasBase({ workspaceId, docId: source.docId })) return false;
    const spelling = await resolveDiskSpelling(boundFolder, source.relPath);
    if (spelling.kind === 'undetermined') onUndetermined(source, spelling.cause);
    if (spelling.kind === 'found') return pathFold(spelling.relPath) !== pathFold(source.relPath);
    return spelling.kind === 'absent';
  };
  return (source) => {
    let verdict = verdicts.get(source.docId);
    if (verdict === undefined) {
      verdict = check(source);
      verdicts.set(source.docId, verdict);
    }
    return verdict;
  };
}

export function pathIdentity(mapping: DocMappingWithId): PathIdentity {
  return {
    docId: mapping.docId,
    relPath: mapping.relPath,
    inode: mapping.inode ?? null,
    fileBirth: mapping.fileBirth ?? null,
    contentHash: mapping.contentHash ?? null,
  };
}

export class RenameGuardError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`Refusing to rename '${path}' onto itself: the rename would have no source to move.`);
    this.name = 'RenameGuardError';
    this.path = path;
  }
}

export interface RenameServerClient {
  conditionalRename(
    fromPath: string,
    toPath: string,
    permit: SafetyPermit | undefined,
    pageId?: string,
  ): Promise<ConditionalRenameOutcome>;
}

class ConditionalRenameRefusedError extends Error {
  readonly outcome: Exclude<
    ConditionalRenameOutcome['kind'],
    'renamed' | 'name-refused' | 'source-moved'
  >;

  constructor(fromPath: string, toPath: string, outcome: ConditionalRenameRefusedError['outcome']) {
    super(
      outcome === 'occupied'
        ? `Refusing to rename '${fromPath}' to '${toPath}': the cloud already has something at '${toPath}'.`
        : outcome === 'source-gone'
          ? `Cannot rename '${fromPath}': the cloud document is no longer there.`
          : `The rename of '${fromPath}' waits: the cloud document changed after this folder saw it.`,
    );
    this.name = 'ConditionalRenameRefusedError';
    this.outcome = outcome;
  }
}

function landingOf(
  fromAbs: string,
  toAbs: string,
  heldFile: Pick<DocMapping, 'inode' | 'fileBirth'> | null,
): 'move' | 'nothing-to-move' | 'occupied' {
  const source = probeFsIdentity(fromAbs);
  const occupant = probeFsIdentity(toAbs);
  const taken = occupant.kind === 'present' && !occupant.isDirectory;
  if (source.kind === 'absent' && heldFile !== null)
    return taken && !isFileAt(toAbs, heldFile) ? 'occupied' : 'nothing-to-move';
  return taken && source.kind === 'present' && !sameFsIdentity(occupant.identity, source.identity)
    ? 'occupied'
    : 'move';
}

function isFileAt(absPath: string, file: Pick<DocMapping, 'inode' | 'fileBirth'>): boolean {
  const found = fileStatHints(absPath);
  return found.inode === file.inode && birthsAgree(found.fileBirth, file.fileBirth);
}

interface StatHints {
  readonly inode: FileId | null;
  readonly fileBirth: string | null;
  readonly size: number | null;
  readonly mtimeMs: number | null;
}

const NO_STAT_HINTS: StatHints = { inode: null, fileBirth: null, size: null, mtimeMs: null };

export interface RenameFsAdapter {
  rename(from: string, to: string): Promise<void>;
}

const defaultRenameFs: RenameFsAdapter = {
  rename: (from, to) => nodeRename(from, to),
};

export interface DiskRename {
  readonly docId: string;
  readonly fromPath: string;
  readonly toPath: string;
  readonly pageId?: string;
}

export interface ServerRename {
  readonly key: DocKey;
  readonly fromRelPath: string;
  readonly toRelPath: string;
  readonly fromAbsPath: string;
  readonly toAbsPath: string;
  readonly content: string;
  readonly replicaUpdate: Uint8Array;
  readonly generation: number;
  readonly awaitsChoice?: boolean;
  readonly assertAdmitted?: (relPath: string) => void;
  readonly beforeMove?: () => void;
}

export interface RenameSyncConfig {
  readonly workspaceId: string;
  readonly boundFolder: string;
  readonly custody: CustodyStore;
  readonly server: RenameServerClient;
  readonly fsAdapter?: RenameFsAdapter;
  readonly safety?: EffectGate;
  readonly assertAdmitted?: (relPath: string) => void;
  readonly ownDirectory?: (absDir: string) => void;
}

export class RenameSync {
  readonly #workspaceId: string;
  readonly #boundFolder: string;
  readonly #custody: CustodyStore;
  readonly #server: RenameServerClient;
  readonly #fs: RenameFsAdapter;
  readonly #safety: EffectGate | undefined;
  readonly #assertAdmitted: ((relPath: string) => void) | undefined;
  readonly #ownDirectory: ((absDir: string) => void) | undefined;

  constructor(config: RenameSyncConfig) {
    this.#workspaceId = config.workspaceId;
    this.#boundFolder = config.boundFolder;
    this.#custody = config.custody;
    this.#server = config.server;
    this.#fs = config.fsAdapter ?? defaultRenameFs;
    this.#safety = config.safety;
    this.#assertAdmitted = config.assertAdmitted;
    this.#ownDirectory = config.ownDirectory;
  }

  async propagateDiskRename(
    rename: DiskRename,
    seq: number,
  ): Promise<'source-gone' | 'source-moved' | 'renamed'> {
    const key: DocKey = { workspaceId: this.#workspaceId, docId: rename.docId };
    const permit = this.#safety?.require('remote-document-rename', {
      docId: rename.docId,
      relPath: rename.toPath,
    });
    if (this.#custody.readPublication(key) !== null)
      throw new Error('Cannot rename a document with unresolved publication custody');
    this.#custody.readPublicationAbsence(key);
    if (rename.fromPath === rename.toPath) {
      countRenameGuard();
      throw new RenameGuardError(rename.toPath);
    }
    const send = () =>
      this.#server.conditionalRename(rename.fromPath, rename.toPath, permit, rename.pageId);
    const first = await send();
    const outcome = first.kind === 'stale' && rename.pageId ? await send() : first;
    if (outcome.kind === 'source-moved' || (outcome.kind === 'source-gone' && rename.pageId))
      return outcome.kind;
    if (outcome.kind === 'name-refused')
      throw new PageRenameNameRefusedError(
        rename.fromPath,
        rename.toPath,
        pagePathRefusal(rename.toPath) === null ? 'name' : 'path',
      );
    if (outcome.kind !== 'renamed')
      throw new ConditionalRenameRefusedError(rename.fromPath, rename.toPath, outcome.kind);

    const mapping = this.#custody.readMapping(key);
    const found = await this.#statHints(join(this.#boundFolder, rename.toPath));
    const { inode, fileBirth } = found.inode === null ? (mapping ?? found) : found;
    this.#custody.commitMapping(key, seq, {
      relPath: rename.toPath,
      contentHash: mapping?.contentHash,
      inode,
      fileBirth,
    });
    return 'renamed';
  }

  async applyServerRename(
    intent: ServerRename,
  ): Promise<'applied' | 'stale' | 'held' | 'occupied'> {
    const permit = this.#safety?.require('local-landing', {
      docId: intent.key.docId,
      relPath: intent.toRelPath,
    });
    if (this.#custody.readPublication(intent.key) !== null) return 'held';
    const durableSeq = this.#custody.readReplica(intent.key)?.seq ?? null;
    if (durableSeq !== null && intent.generation <= durableSeq) return 'stale';
    this.#custody.readPublicationAbsence(intent.key);

    const { fromAbsPath: fromAbs, toAbsPath: toAbs } = intent;
    for (const [abs, rel] of [
      [fromAbs, intent.fromRelPath],
      [toAbs, intent.toRelPath],
    ] as const) {
      if (!isWithinFolder(abs, this.#boundFolder)) {
        throw new WriteEscapeError(rel, 'path-traversal');
      }
    }
    const hash = contentHash(intent.content);
    const baseBytes = encoder.encode(intent.content);
    const before = await this.#statHints(fromAbs);
    const holdsBase = await this.#holdsBytes(fromAbs, baseBytes);
    const source = await this.#statHints(fromAbs);
    const unedited =
      holdsBase &&
      source.inode === before.inode &&
      source.size === before.size &&
      source.mtimeMs === before.mtimeMs;
    const known = source.inode === null ? this.#custody.readMapping(intent.key) : source;
    const identity = { inode: known?.inode ?? null, fileBirth: known?.fileBirth ?? null };
    const hints = unedited ? source : { ...NO_STAT_HINTS, ...identity };
    const assertAdmitted = intent.assertAdmitted ?? this.#assertAdmitted;
    const assertPathsAdmitted = () => {
      assertAdmitted?.(intent.fromRelPath);
      assertAdmitted?.(intent.toRelPath);
    };
    assertPathsAdmitted();
    if (permit === undefined) await mkdir(dirname(toAbs), { recursive: true });
    else {
      this.#ownDirectory?.(dirname(toAbs));
      await ensureDirectoryInRoot(permit, this.#boundFolder, dirname(toAbs), assertPathsAdmitted);
    }

    assertPathsAdmitted();
    const landing = landingOf(fromAbs, toAbs, intent.awaitsChoice ? identity : null);
    if (landing === 'occupied') return 'occupied';
    intent.beforeMove?.();
    const incomingRename =
      pathFold(intent.fromRelPath) === pathFold(intent.toRelPath)
        ? undefined
        : {
            fromRelPath: intent.fromRelPath,
            toRelPath: intent.toRelPath,
            ...identity,
          };
    crossWith(permit, () =>
      this.#custody.commitReplicaPhase({
        key: intent.key,
        seq: intent.generation,
        replicaUpdate: intent.replicaUpdate,
        baseBytes,
        mapping: {
          relPath: incomingRename?.fromRelPath ?? intent.toRelPath,
          contentHash: hash,
          ...hints,
        },
        ...(incomingRename !== undefined && { incomingRename }),
      }),
    );
    if (landing === 'move') await crossWith(permit, () => this.#fs.rename(fromAbs, toAbs));

    this.#custody.commitLandedRename(intent.key, intent.generation, baseBytes);
    return 'applied';
  }

  async #holdsBytes(absPath: string, bytes: Uint8Array): Promise<boolean> {
    try {
      return Buffer.compare(await readFile(absPath), bytes) === 0;
    } catch {
      return false;
    }
  }

  async #statHints(absPath: string): Promise<StatHints> {
    try {
      const { inode, fileBirth, size, mtimeMs } = fileStatHints(absPath);
      return { inode, fileBirth, size, mtimeMs };
    } catch {
      return NO_STAT_HINTS;
    }
  }
}
