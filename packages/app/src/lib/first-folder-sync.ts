import {
  type CloudFolderState,
  type CloudFolderTransferDirection,
  cloudFolderTransferred,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { t } from '@lingui/core/macro';
import * as z from 'zod';
import {
  type FirstFolderSync,
  type FolderLinkStatus,
  folderLinkOfCloud,
  folderProgressLabel,
  folderStatusLabel,
} from './folder-link';

export const FIRST_SYNC_SETTLE_MS = 5_000;

const firstFolderSyncRecordSchema = z
  .object({
    binding: z.string().nullable(),
    folder: z.string(),
    stage: z
      .enum(['running', 'done', 'settled'])
      .transform((stage) => (stage === 'done' ? 'settled' : stage)),
    caughtUpSince: z.number().int().nonnegative().nullable(),
  })
  .readonly();

export type FirstFolderSyncRecord = z.infer<typeof firstFolderSyncRecordSchema>;

function bindingOf(state: CloudFolderState): string | null {
  return state.safety?.bindingId ?? null;
}

type BindingMatch = 'same' | 'different' | 'undecided';

function bindingMatch(record: FirstFolderSyncRecord, state: CloudFolderState): BindingMatch {
  const binding = bindingOf(state);
  if (record.binding !== null) {
    if (binding === null) return 'undecided';
    return record.binding === binding ? 'same' : 'different';
  }
  return record.folder === state.folder ? 'same' : 'different';
}

export function nextFirstFolderSync(
  record: FirstFolderSyncRecord | null,
  state: CloudFolderState,
  status: FolderLinkStatus,
  now: number,
): FirstFolderSyncRecord {
  const binding = bindingOf(state);
  const folder = state.folder;
  const match = record === null ? 'different' : bindingMatch(record, state);
  if (record !== null && match === 'undecided') return record;
  if (record === null || match === 'different') {
    const settled = state.lastSyncedAt !== null || status.kind === 'in-sync';
    return { binding, folder, stage: settled ? 'settled' : 'running', caughtUpSince: null };
  }
  const current = { ...record, binding: record.binding ?? binding, folder };
  if (current.stage !== 'running') return current;
  if (status.kind !== 'in-sync') return { ...current, caughtUpSince: null };
  const since = current.caughtUpSince ?? now;
  return now - since >= FIRST_SYNC_SETTLE_MS
    ? { ...current, stage: 'settled', caughtUpSince: null }
    : { ...current, caughtUpSince: since };
}

export function firstFolderSyncSettlesAt(record: FirstFolderSyncRecord): number | null {
  return record.stage === 'running' && record.caughtUpSince !== null
    ? record.caughtUpSince + FIRST_SYNC_SETTLE_MS
    : null;
}

function firstSyncStep(state: CloudFolderState, status: FolderLinkStatus): FirstFolderSync {
  const transfer = state.transfer ?? null;
  if (transfer === null) {
    const counted = status.kind === 'working' ? folderProgressLabel(state, status.work) : null;
    return { kind: 'preparing', label: counted ?? folderStatusLabel(status) };
  }
  if (cloudFolderTransferred(transfer))
    return {
      kind: 'checking',
      label: status.kind === 'offline' ? folderStatusLabel(status) : t`Checking files`,
    };
  return { kind: 'transferring', label: transferLabel(status, transfer.direction), transfer };
}

function transferLabel(status: FolderLinkStatus, direction: CloudFolderTransferDirection): string {
  if (status.kind === 'offline') return folderStatusLabel(status);
  switch (direction) {
    case 'upload':
      return t`Uploading`;
    case 'download':
      return t`Downloading`;
    case 'both':
      return t`Syncing`;
  }
}

export function firstFolderSyncShown(
  record: FirstFolderSyncRecord | null,
  state: CloudFolderState,
  status: FolderLinkStatus,
): FirstFolderSync | null {
  if (record === null || bindingMatch(record, state) !== 'same') return null;
  if (record.stage === 'settled') return null;
  return status.kind === 'working' || status.kind === 'offline'
    ? firstSyncStep(state, status)
    : null;
}

export type FolderArrival = 'unknown' | 'arriving' | 'settled';

export function folderArrival(
  record: FirstFolderSyncRecord | null,
  state: CloudFolderState | null | undefined,
): FolderArrival {
  if (state === undefined) return 'unknown';
  const link = folderLinkOfCloud(state);
  if (state === null || link.folder === null || firstSyncOver(record, state)) return 'settled';
  if (link.status.kind === 'working') return 'arriving';
  return link.status.kind === 'in-sync' && firstTransferLanding(record, state)
    ? 'arriving'
    : 'settled';
}

export function firstSyncOver(
  record: FirstFolderSyncRecord | null,
  state: CloudFolderState,
): boolean {
  if (record?.stage !== 'settled') return false;
  const match = bindingMatch(record, state);
  return match === 'same' || (match === 'undecided' && record.folder === state.folder);
}

function firstTransferLanding(
  record: FirstFolderSyncRecord | null,
  state: CloudFolderState,
): boolean {
  if (record?.stage !== 'running' || bindingMatch(record, state) !== 'same') return false;
  const transfer = state.transfer ?? null;
  return transfer !== null && transfer.documents.total + transfer.assets.total > 0;
}

export function parseFirstFolderSyncRecord(raw: string | null): FirstFolderSyncRecord | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = firstFolderSyncRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
