import {
  askingSession,
  type CommittedCommand,
  type DocId,
  DUPLICATE_WINDOW_MS,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { isResidualEchoSession } from '../writer-sessions.ts';

const RECENT_WRITES_RETENTION_MS = 3 * DUPLICATE_WINDOW_MS;
const RECENT_WRITE_RESOLUTION_MS = 10_000;

interface RecentWrite {
  readonly docId: DocId;
  readonly session: string;
  readonly principal: string;
  readonly commandHash: string | null;
  readonly actorTimestamp: number;
}

export interface DuplicateGuard {
  readonly session: string;
  readonly principal: string;
  readonly hash: string;
  readonly since: number;
}

function writeKey(write: RecentWrite): string {
  return JSON.stringify([write.docId, write.session, write.principal, write.commandHash]);
}

export function recordRecentWrites(
  tx: BrainTransaction,
  writes: readonly RecentWrite[],
  page: { readonly writtenLately: boolean },
): void {
  const newestByKey = new Map<string, RecentWrite>();
  for (const { session, ...written } of writes) {
    if (isResidualEchoSession(session)) continue;
    const write = { ...written, session: askingSession(session) };
    const key = writeKey(write);
    const seen = newestByKey.get(key);
    if (!seen || seen.actorTimestamp < write.actorTimestamp) newestByKey.set(key, write);
  }
  if (newestByKey.size === 0) return;
  let newest = Number.NEGATIVE_INFINITY;
  for (const write of newestByKey.values()) {
    if (page.writtenLately && write.commandHash === null && writtenJustBefore(tx, write)) continue;
    tx.query(
      'INSERT INTO recent_writes (doc_id, session, principal, command_hash, actor_timestamp) VALUES (?, ?, ?, ?, ?)',
      [write.docId, write.session, write.principal, write.commandHash, write.actorTimestamp],
    );
    newest = Math.max(newest, write.actorTimestamp);
  }
  if (newest === Number.NEGATIVE_INFINITY) return;
  tx.query('DELETE FROM recent_writes WHERE actor_timestamp < ?', [
    newest - RECENT_WRITES_RETENTION_MS,
  ]);
}

function writtenJustBefore(tx: BrainTransaction, write: RecentWrite): boolean {
  return (
    tx.query(
      `SELECT 1 FROM recent_writes kept
        WHERE kept.session = $1 AND kept.actor_timestamp > $2 AND kept.actor_timestamp <= $3
          AND kept.doc_id = $4 AND kept.principal = $5 AND kept.command_hash IS NULL
          AND NOT EXISTS (SELECT 1 FROM recent_writes command
            WHERE command.actor_timestamp >= kept.actor_timestamp AND command.command_hash IS NOT NULL)
        LIMIT 1`,
      [
        write.session,
        write.actorTimestamp - RECENT_WRITE_RESOLUTION_MS,
        write.actorTimestamp,
        write.docId,
        write.principal,
      ],
    ).rows.length > 0
  );
}

const GUARDED_WRITES =
  'FROM recent_writes WHERE session = $1 AND actor_timestamp >= $2 AND command_hash = $3 AND principal = $4';

export function readCommittedCommand(
  tx: BrainTransaction,
  guard: DuplicateGuard,
): CommittedCommand | undefined {
  const params = [guard.session, guard.since, guard.hash, guard.principal];
  const [row] = tx.query<{ committed_at: number | null; files: number }>(
    `SELECT MAX(actor_timestamp) AS committed_at, COUNT(DISTINCT doc_id) AS files ${GUARDED_WRITES}`,
    params,
  ).rows;
  if (row?.committed_at == null) return undefined;
  const committedAt = Number(row.committed_at);
  const [changed] = tx.query<{ changed: number }>(
    `SELECT COUNT(DISTINCT doc_id) AS changed FROM recent_writes WHERE actor_timestamp > $5 AND doc_id IN (SELECT doc_id ${GUARDED_WRITES})`,
    [...params, committedAt],
  ).rows;
  const changedSince = Number(changed?.changed ?? 0);
  return {
    committedAt,
    files: Number(row.files),
    ...(changedSince > 0 ? { changedSince } : {}),
  };
}

export function readRecentlyWrittenDocIds(
  tx: BrainTransaction,
  session: string,
  since: number,
): string[] {
  return tx
    .query<{ doc_id: string }>(
      `SELECT DISTINCT doc_id FROM recent_writes WHERE session = $1 AND actor_timestamp > $2
         AND (actor_timestamp >= $3 OR command_hash IS NULL)`,
      [session, since - RECENT_WRITE_RESOLUTION_MS, since],
    )
    .rows.map((row) => row.doc_id);
}
