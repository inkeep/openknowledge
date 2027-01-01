import type {
  FolderSyncOperation,
  FolderSyncOperationRefusalReason,
  FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import type { FolderSyncSnapshotEntry } from './api.ts';
import type { FolderSyncBindingIdentity } from './identity.ts';
import { RESNAPSHOT_REASONS } from './link-operations.ts';
import {
  ManifestBuilder,
  type ManifestProblem,
  ManifestProblemError,
  pathSubjects,
  SnapshotIndex,
} from './manifest.ts';
import { effectFor, type FolderSyncSession, targetPath } from './session.ts';

export interface MirroredFolder {
  readonly path: string;
  readonly folderId: string;
}

export type FolderCreateOutcome =
  | { readonly kind: 'present'; readonly folderId: string }
  | { readonly kind: 'waiting' }
  | { readonly kind: 'refused'; readonly reason: FolderSyncOperationRefusalReason | 'occupied' };

export type FolderDeleteOutcome =
  | { readonly kind: 'gone' }
  | { readonly kind: 'waiting' }
  | { readonly kind: 'kept'; readonly reason: FolderSyncOperationRefusalReason | 'replaced' };

type Planned<Outcome> =
  | { readonly kind: 'settled'; readonly outcome: Outcome }
  | { readonly kind: 'send' };

interface FolderBatch<Outcome> {
  readonly paths: readonly string[];
  readonly withAncestors: boolean;
  readonly plan: (entry: FolderSyncSnapshotEntry, path: string) => Planned<Outcome>;
  readonly add: (builder: ManifestBuilder, path: string) => string;
  readonly applied: (receipt: FolderSyncReceipt) => Outcome;
  readonly refused: (reason: FolderSyncOperationRefusalReason) => Outcome;
  readonly blocked: Outcome;
  readonly waiting: Outcome;
}

const WAITING = { kind: 'waiting' } as const;
const OCCUPIED = { kind: 'refused', reason: 'occupied' } as const;
const SEND = { kind: 'send' } as const;

function isTemporary({ code }: ManifestProblem): boolean {
  return code === 'unavailable' || code === 'unobserved';
}

export class FolderSyncFolders {
  readonly #session: FolderSyncSession;

  constructor(session: FolderSyncSession) {
    this.#session = session;
  }

  offers(kind: 'folder_create' | 'folder_delete'): boolean {
    return this.#session.offers(kind);
  }

  create(parentsFirst: readonly string[]): Promise<ReadonlyMap<string, FolderCreateOutcome>> {
    return this.#run<FolderCreateOutcome>({
      paths: parentsFirst,
      withAncestors: true,
      plan: (entry) => {
        if (entry.kind === 'folder')
          return { kind: 'settled', outcome: { kind: 'present', folderId: entry.folderId } };
        if (entry.kind === 'absent') return SEND;
        if (entry.kind === 'missing' || entry.kind === 'unavailable')
          return { kind: 'settled', outcome: WAITING };
        return { kind: 'settled', outcome: OCCUPIED };
      },
      add: (builder, path) => builder.createFolder(path),
      applied: (receipt) => ({ kind: 'present', folderId: receipt.item.itemId }),
      refused: (reason) => ({ kind: 'refused', reason }),
      blocked: OCCUPIED,
      waiting: WAITING,
    });
  }

  delete(
    deepestFirst: readonly MirroredFolder[],
  ): Promise<ReadonlyMap<string, FolderDeleteOutcome>> {
    const mirrored = new Map(deepestFirst.map(({ path, folderId }) => [path, folderId]));
    return this.#run<FolderDeleteOutcome>({
      paths: [...mirrored.keys()],
      withAncestors: false,
      plan: (entry, path) => {
        if (entry.kind === 'absent') return { kind: 'settled', outcome: { kind: 'gone' } };
        if (entry.kind === 'missing' || entry.kind === 'unavailable')
          return { kind: 'settled', outcome: WAITING };
        return entry.kind === 'folder' && entry.folderId === mirrored.get(path)
          ? SEND
          : { kind: 'settled', outcome: { kind: 'kept', reason: 'replaced' } };
      },
      add: (builder, path) => builder.deleteFolder(path),
      applied: () => ({ kind: 'gone' }),
      refused: (reason) => ({ kind: 'kept', reason }),
      blocked: WAITING,
      waiting: WAITING,
    });
  }

  async #run<Outcome>(batch: FolderBatch<Outcome>): Promise<ReadonlyMap<string, Outcome>> {
    const outcomes = new Map<string, Outcome>();
    let remaining = batch.paths;
    while (remaining.length > 0) {
      const paths = remaining;
      const settled = await this.#session.exclusive((identity) =>
        this.#attempt(identity, batch, paths),
      );
      if (settled.size === 0) break;
      for (const [path, outcome] of settled) outcomes.set(path, outcome);
      remaining = remaining.filter((path) => !outcomes.has(path));
    }
    return outcomes;
  }

  async #attempt<Outcome>(
    identity: FolderSyncBindingIdentity,
    batch: FolderBatch<Outcome>,
    paths: readonly string[],
  ): Promise<ReadonlyMap<string, Outcome>> {
    const { entries } = await this.#session.api.snapshot(
      identity,
      pathSubjects(paths, batch.withAncestors),
    );
    const view = new SnapshotIndex(entries);
    const builder = new ManifestBuilder(view);
    const settled = new Map<string, Outcome>();
    const sent = new Map<string, string>();
    for (const path of paths) {
      const entry = view.at(path);
      if (entry === undefined) continue;
      const planned = batch.plan(entry, path);
      if (planned.kind === 'settled') {
        settled.set(path, planned.outcome);
        continue;
      }
      try {
        sent.set(batch.add(builder, path), path);
      } catch (error) {
        if (!(error instanceof ManifestProblemError)) throw error;
        settled.set(path, isTemporary(error.problem) ? batch.waiting : batch.blocked);
      }
    }
    if (sent.size === 0) return settled;
    const operations = builder.operations();
    const permits = new Map(
      operations.map((operation) => [operation.operationId, this.#permit(operation)]),
    );
    const result = await this.#session.runAutomatic(
      identity,
      operations.map((operation) => ({ operation, sourcePath: null })),
      {
        admit: (op) => permits.get(op.operationId) ?? this.#permit(op.operation),
        content: async () => ({ kind: 'none' }),
      },
    );
    const receipts = new Map(result.receipts.map((receipt) => [receipt.result.path, receipt]));
    for (const path of sent.values()) {
      const receipt = receipts.get(path);
      if (receipt !== undefined) settled.set(path, batch.applied(receipt));
    }
    if (result.kind === 'refused') {
      const refused = sent.get(result.operationId);
      if (refused === undefined)
        throw new Error('the cloud refused a folder operation that was not sent');
      if (RESNAPSHOT_REASONS.has(result.reason)) return settled;
      settled.set(refused, batch.refused(result.reason));
    }
    return settled;
  }

  #permit(operation: FolderSyncOperation) {
    return this.#session.gate.require(effectFor(operation.kind), {
      relPath: targetPath(operation),
    });
  }
}
