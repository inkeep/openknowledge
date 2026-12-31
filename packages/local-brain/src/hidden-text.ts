import { createHash } from 'node:crypto';
import { type BigIntStats, closeSync, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeTextLines } from '@inkeep/openknowledge-core';
import { filesystemIdentity } from '@inkeep/openknowledge-core/server';
import {
  CustodyStore,
  equalPublicationBytes,
  isZeroed,
  type PublicationRecord,
  publicationArtifactPath,
  standsBesideAsAPage,
} from '@inkeep/openknowledge-daemon';
import { MAX_LCS_CELLS } from '@inkeep/openknowledge-server/merge';
import type { DocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { readLogHead } from '@inkeep/openknowledge-sqlite-storage/doclog/log-state';
import { lexicalDocClass, READ_WITHOUT_WAITING } from './document-class.ts';
import {
  type BaselinePredicate,
  type LocalEmbeds,
  type LocalFileBinding,
  type LocalFileDecision,
  reconcileLocalFile,
} from './file-intake.ts';

export const SLOWEST_WRITE_MS = 10_000;

interface HiddenText {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly startedFrom: Uint8Array;
  readonly mayBeUnfinished: boolean;
  readonly zeroed: boolean;
}

const NO_SUCH_FILE = new Set(['ENOENT', 'ENAMETOOLONG', 'ELOOP']);

function openedFile(path: string): { file: BigIntStats; bytes: Uint8Array } | undefined {
  let opened: number;
  try {
    if (!lstatSync(path).isFile()) return undefined;
    opened = openSync(path, READ_WITHOUT_WAITING);
  } catch (error) {
    if (NO_SUCH_FILE.has((error as NodeJS.ErrnoException).code ?? '')) return undefined;
    throw error;
  }
  try {
    const file = fstatSync(opened, { bigint: true });
    return file.isFile() ? { file, bytes: readFileSync(opened) } : undefined;
  } finally {
    closeSync(opened);
  }
}

export function unreadHiddenText(
  root: string,
  publication: PublicationRecord,
  relPath: string,
): HiddenText | undefined {
  if (publication.phase !== 'held') return undefined;
  const path = publicationArtifactPath(join(root, relPath), publication, 'capture');
  const opened = openedFile(path);
  if (opened === undefined || standsBesideAsAPage(path, relPath)) return undefined;
  const { file, bytes } = opened;
  const known = [publication.accountedBytes, publication.incomingBytes, publication.takenBytes];
  if (known.some((version) => version != null && equalPublicationBytes(version, bytes)))
    return undefined;
  const written =
    filesystemIdentity(file) === publication.stagedIdentity
      ? publication.incomingBytes
      : publication.accountedBytes;
  const startedFrom = publication.takenBytes ?? written ?? new Uint8Array();
  return {
    path,
    bytes,
    startedFrom,
    mayBeUnfinished:
      Date.now() - Number(file.ctimeMs) < SLOWEST_WRITE_MS && endsBefore(bytes, startedFrom),
    zeroed: isZeroed(bytes, [startedFrom], Number(file.mtimeMs)),
  };
}

export function hasReadableHiddenText(
  root: string,
  publication: PublicationRecord,
  relPath: string,
): boolean {
  const hidden = unreadHiddenText(root, publication, relPath);
  return hidden !== undefined && decode(hidden.bytes) !== undefined;
}

export function endsBefore(bytes: Uint8Array, startedFrom: Uint8Array): boolean {
  if (equalPublicationBytes(startedFrom.subarray(0, bytes.byteLength), bytes)) return true;
  const [written, before] = [bytes, startedFrom].map((text) =>
    linesOf(Buffer.from(text).toString('utf8')),
  );
  return written.length < before.length && written.at(-1) !== before.at(-1);
}

interface HiddenTextHistory {
  readonly lastRecord: PublicationRecord | undefined;
  readonly refusedBefore: string | undefined;
}

export class HiddenTextRefused extends Error {
  readonly attempt: string;

  constructor(attempt: string) {
    super('The page refused the text that another program wrote during its save');
    this.name = 'HiddenTextRefused';
    this.attempt = attempt;
  }
}

export type HiddenTextIntake =
  | { readonly kind: 'none' }
  | { readonly kind: 'waits' }
  | {
      readonly kind: 'read';
      readonly decision: LocalFileDecision | undefined;
      readonly leftOver: string | undefined;
    };

const NO_HIDDEN_TEXT: HiddenTextIntake = { kind: 'none' };
export const WAITS: HiddenTextIntake = { kind: 'waits' };

export function takeInHiddenText(
  tx: BrainTransaction,
  root: string,
  binding: LocalFileBinding,
  docId: DocId,
  { lastRecord, refusedBefore }: HiddenTextHistory,
  embeds: LocalEmbeds | undefined,
  rendersAsBaseline: BaselinePredicate | undefined,
): HiddenTextIntake {
  const custody = CustodyStore.fromTransaction(tx);
  const key = {
    workspaceId: `${binding.bindingId}:${binding.generation}:${binding.bindingEpoch}`,
    docId,
  };
  const page = tx.query<{ current_epoch: string }>(
    'SELECT current_epoch FROM docs WHERE doc_id = ? AND deleted_at IS NULL',
    [docId],
  ).rows[0];
  const recorded = custody.readPublication(key);
  const isRecorded = recorded !== null && (lastRecord?.id ?? recorded.id) === recorded.id;
  const publication = isRecorded ? recorded : lastRecord;
  const mapping = custody.readMapping(key);
  const base = custody.readBase(key);
  if (page === undefined || publication === undefined || mapping === null || base === null)
    return NO_HIDDEN_TEXT;
  const hidden =
    unreadHiddenText(root, publication, mapping.relPath) ??
    (mapping.relPath === publication.relPath
      ? undefined
      : unreadHiddenText(root, publication, publication.relPath));
  if (hidden === undefined) return NO_HIDDEN_TEXT;
  if (hidden.mayBeUnfinished) return WAITS;
  const agreed = custody.readAgreedBytes(key, base.baseBytes);
  const [since, text, standing] = [hidden.startedFrom, hidden.bytes, agreed].map(decode);
  if (since === undefined || text === undefined || standing === undefined) return WAITS;
  const headSeq = readLogHead(tx, docId, page.current_epoch);
  const attempt = `${createHash('sha256').update(hidden.bytes).digest('hex')}:${page.current_epoch}:${headSeq}`;
  if (attempt === refusedBefore) return WAITS;

  const setBase = (bytes: Uint8Array): boolean =>
    custody.commitBase(key, custody.readBase(key)?.seq ?? base.seq, bytes);
  const takeIn = (bytes: Uint8Array, startedFrom: Uint8Array): LocalFileDecision => {
    setBase(startedFrom);
    const decision = reconcileLocalFile(
      tx,
      {
        ...binding,
        docId,
        relPath: mapping.relPath,
        bytes,
        fileIdentity: mapping.fileIdentity ?? undefined,
        fileBirth: mapping.fileBirth,
        expectedHead: {
          epoch: page.current_epoch,
          seq: readLogHead(tx, docId, page.current_epoch),
        },
      },
      embeds,
      rendersAsBaseline,
    );
    setBase(base.baseBytes);
    return decision;
  };
  const kind = lexicalDocClass(mapping.relPath);
  const joined =
    kind === 'excalidraw' ? undefined : joinLines(since, text, standing, kind === 'mermaid');
  const takeInJoinedOrAlone = (): LocalFileDecision => {
    const together = joined === undefined ? undefined : takeIn(Buffer.from(joined), agreed);
    return together === undefined || wasRefused(kind, together)
      ? takeIn(hidden.bytes, hidden.startedFrom)
      : together;
  };
  const holdsNothingNew = hidden.zeroed || holdsAdditions(standing, since, text);
  const decision = holdsNothingNew ? undefined : takeInJoinedOrAlone();
  if (decision !== undefined && wasRefused(kind, decision)) throw new HiddenTextRefused(attempt);
  if (isRecorded) custody.writePublication(key, { ...publication, takenBytes: hidden.bytes });
  return { kind: 'read', decision, leftOver: isRecorded ? undefined : hidden.path };
}

function wasRefused(
  kind: ReturnType<typeof lexicalDocClass>,
  decision: LocalFileDecision,
): boolean {
  if (decision.kind === 'accepted')
    return kind === 'markdown' && decision.kept.mergeOutcome === 'kept-live';
  return decision.kind !== 'unchanged';
}

function joinLines(
  since: string,
  hidden: string,
  standing: string,
  joinsWords: boolean,
): string | undefined {
  const merge = mergeTextLines(since, hidden, standing, MAX_LCS_CELLS, { joinsWords });
  if (merge.kind === 'over-budget') return undefined;
  const keepsStanding =
    merge.kind === 'merged' ||
    !merge.losesTheirs ||
    holdsEvery(merge.text, additions(since, standing));
  return keepsStanding ? merge.text : undefined;
}

function holdsAdditions(text: string, from: string, to: string): boolean {
  const added = additions(from, to);
  return added.size > 0 && holdsEvery(text, added);
}

function holdsEvery(text: string, lines: ReadonlyMap<string, number>): boolean {
  const counts = countLines(text);
  return [...lines].every(([line, count]) => (counts.get(line) ?? 0) >= count);
}

function additions(from: string, to: string): ReadonlyMap<string, number> {
  const before = countLines(from);
  return new Map([...countLines(to)].filter(([line, count]) => count > (before.get(line) ?? 0)));
}

function countLines(text: string): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const line of linesOf(text)) counts.set(line, (counts.get(line) ?? 0) + 1);
  return counts;
}

function linesOf(text: string): readonly string[] {
  return text.split('\n').filter((line) => line.trim() !== '');
}

function decode(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}
