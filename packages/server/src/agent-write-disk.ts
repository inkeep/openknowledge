import type { ReconcileMergeOutcome } from '@inkeep/openknowledge-core';
import type { LocalDiskNameHazard } from '@inkeep/openknowledge-core/asset-naming';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { FolderSyncPause } from '@inkeep/openknowledge-core/schemas/cc1';
import type { KeptBlockCounts } from './reconciliation.ts';
import { serializeError } from './serialize-error.ts';

export interface AgentWriteTakeIn {
  readonly kind: 'taken-in';
  readonly mergeOutcome: ReconcileMergeOutcome;
  readonly keptBlocks?: KeptBlockCounts;
  readonly baseBytes: number;
  readonly diskBytes: number;
}

type AgentWriteIntakeRefusal = 'invalid-utf8' | 'document-identity-changed';

export type HeldPathKind = 'file' | 'folder' | 'folders';

export type FailedWriteKind = Exclude<HeldPathKind, 'folders'>;

type AgentWritePathHazard =
  | 'hard-link'
  | 'symlink'
  | 'name-clash'
  | 'file-type'
  | 'outside-file'
  | 'held-unreadable'
  | 'unreadable'
  | 'folder-moved-aside'
  | 'publication-failed'
  | LocalDiskNameHazard;

export type AgentWriteIntake =
  | { readonly kind: 'none' }
  | { readonly kind: 'deferred'; readonly reason?: 'conflict-markers' }
  | { readonly kind: 'refused'; readonly reason: AgentWriteIntakeRefusal }
  | AgentWriteTakeIn;

export type AgentWriteSettle =
  | { readonly saved: true; readonly atSave?: AgentWriteTakeIn }
  | { readonly saved: false; readonly reason: 'held' | 'fenced' | 'late' | 'excluded' | 'writing' }
  | { readonly saved: false; readonly reason: 'branch-paused'; readonly pause: FolderSyncPause }
  | {
      readonly saved: false;
      readonly reason: 'conflict';
      readonly intakeRefusal?: 'invalid-utf8' | 'conflict-markers';
    }
  | {
      readonly saved: false;
      readonly reason: 'path-held';
      readonly hazard: AgentWritePathHazard;
      readonly heldPath: string;
      readonly heldKind: HeldPathKind;
      readonly cause: string;
    }
  | {
      readonly saved: false;
      readonly reason: 'write-error';
      readonly heldPath: string;
      readonly heldKind: FailedWriteKind;
      readonly cause: string;
    };

export interface AgentWriteDisk {
  pendingAssetPaths?(): Iterable<string>;
  takeInClearedPage?(path: DocumentPath, access: 'read' | 'write'): Promise<boolean>;
  afterExec?(paths: readonly DocumentPath[]): Promise<ReadonlyMap<DocumentPath, AgentWriteSettle>>;
  beforeWrite(path: DocumentPath, budgetMs: number): Promise<AgentWriteIntake>;
  afterWrite(
    path: DocumentPath,
    options: { readonly intake: boolean; readonly budgetMs: number },
  ): Promise<AgentWriteSettle>;
}

function saveTarget(target: DocumentPath | readonly DocumentPath[]) {
  return typeof target === 'string'
    ? { 'doc.name': target }
    : { count: target.length, paths: target.slice(0, 10) };
}

function saveFields(answer: Extract<AgentWriteSettle, { saved: false }>) {
  const { reason } = answer;
  if (reason === 'conflict') return { reason, intakeRefusal: answer.intakeRefusal };
  if (reason === 'path-held') return { reason, hazard: answer.hazard, heldPath: answer.heldPath };
  if (reason === 'write-error') return { reason, heldPath: answer.heldPath };
  return { reason };
}

export function reportExecSaves(results: ReadonlyMap<DocumentPath, AgentWriteSettle>) {
  const groups = Map.groupBy(results, ([, answer]) =>
    answer.saved ? undefined : JSON.stringify(saveFields(answer)),
  );
  for (const group of groups.values()) {
    const [first] = group;
    if (first !== undefined)
      reportHostSave(
        group.map(([path]) => path),
        first[1],
      );
  }
  return results;
}

export function reportHostSave(
  name: DocumentPath | readonly DocumentPath[],
  answer: AgentWriteSettle,
): AgentWriteSettle {
  if (!answer.saved)
    console.warn(
      JSON.stringify({
        event: 'agent-write-save-unconfirmed',
        ...saveTarget(name),
        ...saveFields(answer),
      }),
    );
  return answer;
}

export function failedHostSave(
  name: DocumentPath | readonly DocumentPath[],
  error: unknown,
): AgentWriteSettle {
  console.warn(
    JSON.stringify({
      event: 'agent-write-settle-failed',
      ...saveTarget(name),
      error: serializeError(error),
    }),
  );
  return { saved: false, reason: 'late' };
}
