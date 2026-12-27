import {
  afterTextEvent,
  blockId,
  type CollaborationPersistence,
  changedSince,
  type DocId,
  getLogger,
  type LineRows,
  rowsAfterTextEvent,
  rowsBeforeTheLog,
  type TextAuthorship,
  type WrittenText,
  wholeHands,
  wholeText,
  writtenByOthers,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';
import type { BrainTransaction } from '../db/contract.ts';
import type { BrainDb } from '../db/open.ts';
import { EMPTY_LOG_HEAD, readLogHead } from '../doclog/log-state.ts';
import { RESIDUAL_DERIVE_SESSION } from '../writer-sessions.ts';
import type { DocLineageResolver } from './capture.ts';
import { readBinaryPayloadRange, StoredPayloadIntegrityError } from './payloads.ts';
import {
  applyStoredUpdate,
  replayContiguousInTransaction,
  replayPages,
  type TailRow,
} from './replay.ts';

const log = getLogger('sqlite-storage:text-authorship');

const FIRST_SEQ = 1;

const MOST_ROWS = 10_000;
const MOST_BYTES = 16 * 1024 * 1024;

interface LogRow extends TailRow {
  readonly session: string;
}

interface ReadableLog {
  readonly start: number;
  readonly rows: readonly LogRow[];
}

function readableLog(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  head: number,
): ReadableLog | undefined {
  if (head === EMPTY_LOG_HEAD) return undefined;
  const newestFirst = tx.query<LogRow>(
    `SELECT seq, session, total_bytes FROM doc_updates
      WHERE doc_id = ? AND epoch = ? AND seq <= ? ORDER BY seq DESC LIMIT ?`,
    [docId, epoch, head, MOST_ROWS + 1],
  ).rows;
  let bytes = 0;
  const past = newestFirst.findIndex((row, at) => {
    bytes += row.total_bytes;
    return at === MOST_ROWS || bytes > MOST_BYTES;
  });
  if (past === -1) {
    const rows = newestFirst.reverse();
    return { start: (rows[0]?.seq ?? head + 1) - 1, rows };
  }
  const keyframe = tx.query<{ upto_seq: number | null }>(
    `SELECT MIN(upto_seq) AS upto_seq FROM doc_keyframes
      WHERE doc_id = ? AND epoch = ? AND upto_seq >= ? AND upto_seq <= ?`,
    [docId, epoch, newestFirst[past].seq, head],
  ).rows[0];
  const start = keyframe?.upto_seq ?? undefined;
  const size = tx.query<{ rows: number; bytes: number }>(
    'SELECT COUNT(*) AS rows, SUM(total_bytes) AS bytes FROM doc_updates WHERE doc_id = ? AND epoch = ?',
    [docId, epoch],
  ).rows[0];
  log.info(
    { docId, rows: size?.rows, bytes: size?.bytes, readFrom: start },
    'The log of a page is too long to read whole, so who wrote its older text stays unknown',
  );
  if (start === undefined) return undefined;
  return {
    start,
    rows: newestFirst
      .slice(0, past)
      .reverse()
      .filter(({ seq }) => seq > start),
  };
}

function wasInStepAt(tx: BrainTransaction, docId: DocId, epoch: string, seq: number): boolean {
  if (seq < FIRST_SEQ) return true;
  const last = tx.query<{ session: string | null }>(
    `SELECT session FROM doc_updates WHERE doc_id = ? AND epoch = ? AND seq = ?
     UNION ALL
     SELECT truncated_session FROM doc_log_state
      WHERE doc_id = ? AND epoch = ? AND truncated_through = ?`,
    [docId, epoch, seq, docId, epoch, seq],
  ).rows[0];
  return last?.session === RESIDUAL_DERIVE_SESSION;
}

export function readTextAuthorshipInTransaction(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  throughSeq = readLogHead(tx, docId, epoch),
): TextAuthorship | undefined {
  const readable = readableLog(tx, docId, epoch, throughSeq);
  if (readable === undefined) return undefined;
  try {
    return followLog(tx, docId, epoch, readable);
  } catch (err) {
    if (!(err instanceof StoredPayloadIntegrityError)) throw err;
    log.warn({ docId, err }, 'The log of a page is damaged, so who wrote its text stays unknown');
    return undefined;
  }
}

function blocksAround(inside: unknown, known: ReadonlySet<Y.XmlElement>): Y.XmlElement[] {
  const blocks: Y.XmlElement[] = [];
  for (let at = inside; at instanceof Y.XmlElement && !known.has(at); at = at.parent)
    blocks.push(at);
  return blocks;
}

function blocksIn(
  { target, changes }: Y.YEvent<Y.XmlElement | Y.XmlText>,
  known: ReadonlySet<Y.XmlElement>,
): Y.XmlElement[] {
  const within = (type: unknown): Y.XmlElement[] =>
    type instanceof Y.XmlElement ? [type, ...type.toArray().flatMap(within)] : [];
  const added = target instanceof Y.XmlText ? [] : [...changes.added];
  return [
    ...blocksAround(target instanceof Y.XmlText ? target.parent : target, known),
    ...added.flatMap(({ content }) => content.getContent().flatMap(within)),
  ];
}

interface TextInLog {
  readonly written: WrittenText;
  readonly lines: LineRows;
}

function authorshipOf(
  { written, lines }: TextInLog,
  rowThatRead: ReadonlyMap<string, number>,
  holdsWholePast: boolean,
): TextAuthorship {
  const hasChangedSince = changedSince(lines);
  return {
    textInStep: wholeText(written),
    hands: wholeHands(written),
    holdsWholePast,
    wasReadAsItStands: (block, inText) => {
      const row = rowThatRead.get(block);
      return row !== undefined && !hasChangedSince(row, inText);
    },
  };
}

function followLog(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  { start, rows }: ReadableLog,
): TextAuthorship | undefined {
  const page = new Y.Doc();
  try {
    if (start >= FIRST_SEQ && !replayContiguousInTransaction(tx, page, docId, epoch, start).ok)
      return undefined;
    const source = page.getText('source');
    let text: TextInLog = {
      written: writtenByOthers(source.toString()),
      lines: rowsBeforeTheLog(source.toString()),
    };
    const cameAsOneRow =
      start < FIRST_SEQ && rows[0]?.session === RESIDUAL_DERIVE_SESSION ? rows[0].seq : undefined;
    let inStep = wasInStepAt(tx, docId, epoch, start) ? text : undefined;
    let isDerived = false;
    let changedBlocks = new Set<Y.XmlElement>();
    let changedPage = false;
    const rowThatRead = new Map<string, number>();
    let row = 0;
    source.observe((event) => {
      text = {
        written: afterTextEvent(text.written, event, isDerived ? 'server' : 'others'),
        lines: rowsAfterTextEvent(text.lines, event, row),
      };
    });
    page.getXmlFragment('default').observeDeep((events) => {
      changedPage = true;
      for (const event of events)
        for (const block of blocksIn(event, changedBlocks)) changedBlocks.add(block);
    });
    for (const [from, through] of replayPages(start, rows)) {
      for (const update of readBinaryPayloadRange(tx, 'update', { docId, epoch }, from, through)) {
        const { seq, session } = rows[row];
        row += 1;
        isDerived = session === RESIDUAL_DERIVE_SESSION && seq !== cameAsOneRow;
        changedPage = false;
        changedBlocks = new Set();
        const earlier = text;
        applyStoredUpdate(page, update);
        if (changedPage || (isDerived && text !== earlier)) inStep = text;
        const isReading = seq !== cameAsOneRow && (isDerived || text !== earlier);
        for (const block of changedBlocks)
          if (isReading) rowThatRead.set(blockId(block), row);
          else rowThatRead.delete(blockId(block));
      }
    }
    if (inStep === undefined) return undefined;
    return authorshipOf(inStep, rowThatRead, start < FIRST_SEQ && cameAsOneRow === undefined);
  } finally {
    page.destroy();
  }
}

export function createTextAuthorshipReader(options: {
  readonly db: BrainDb;
  readonly registry: DocLineageResolver;
}): NonNullable<CollaborationPersistence['readTextAuthorship']> {
  const { db, registry } = options;
  return async (name) => {
    const lineage = registry.lookupForLoad(name);
    if (!lineage) return undefined;
    return db.transaction((tx) => readTextAuthorshipInTransaction(tx, lineage.id, lineage.epoch), {
      mode: 'deferred',
    });
  };
}
