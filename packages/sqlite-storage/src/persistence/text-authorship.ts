import {
  afterTextEvent,
  blockId,
  type CollaborationPersistence,
  changedSince,
  type DocId,
  getLogger,
  isEditorSession,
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
import {
  EMPTY_LOG_HEAD,
  readLogHead,
  readNewestRowBy,
  readTruncatedThrough,
} from '../doclog/log-state.ts';
import { RESIDUAL_DERIVE_SESSION, RESIDUAL_SESSION } from '../writer-sessions.ts';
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

export function readTextAuthorshipInTransaction(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  throughSeq = readLogHead(tx, docId, epoch),
): TextAuthorship | undefined {
  const readable = readableLog(tx, docId, epoch, throughSeq);
  const recent = readable && followUnlessDamaged(tx, docId, epoch, readable);
  if (recent?.matchBefore === undefined) return recent?.authorship;
  const whole = readLogAfter(tx, docId, epoch, throughSeq, recent.matchBefore);
  return followUnlessDamaged(tx, docId, epoch, whole)?.authorship ?? recent.authorship;
}

interface FollowedLog {
  readonly authorship: TextAuthorship | undefined;
  readonly matchBefore: number | undefined;
}

function followUnlessDamaged(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  readable: ReadableLog,
): FollowedLog | undefined {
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
  changedOnPage: ReadonlySet<string>,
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
    wasChangedOnPage: (block) => changedOnPage.has(block),
  };
}

function pageThrough(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  seq: number,
): Uint8Array | undefined {
  const page = new Y.Doc();
  try {
    if (seq >= FIRST_SEQ && !replayContiguousInTransaction(tx, page, docId, epoch, seq).ok)
      return undefined;
    return Y.encodeStateAsUpdate(page);
  } finally {
    page.destroy();
  }
}

function readLogAfter(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  head: number,
  start: number,
): ReadableLog {
  const { rows } = tx.query<LogRow>(
    `SELECT seq, session, total_bytes FROM doc_updates
      WHERE doc_id = ? AND epoch = ? AND seq > ? AND seq <= ? ORDER BY seq`,
    [docId, epoch, start, head],
  );
  return { start, rows };
}

function followLog(
  tx: BrainTransaction,
  docId: DocId,
  epoch: string,
  { start, rows }: ReadableLog,
): FollowedLog | undefined {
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
    const lastDerived =
      start < FIRST_SEQ ? start : readNewestRowBy(tx, docId, epoch, RESIDUAL_DERIVE_SESSION, start);
    let inStepThrough = lastDerived ?? Math.max(FIRST_SEQ, readTruncatedThrough(tx, docId, epoch));
    let inStep = lastDerived === start ? text : undefined;
    let isPageAhead = inStepThrough !== start;
    let isTextAhead = false;
    let isDerived = false;
    let changedBlocks = new Set<Y.XmlElement>();
    let changedPage = false;
    const rowThatRead = new Map<string, number>();
    const changedOnPage = new Set<string>();
    let row = 0;
    source.observe((event) => {
      text = {
        written: afterTextEvent(text.written, event, isDerived ? 'server' : 'others'),
        lines: rowsAfterTextEvent(text.lines, event, row),
      };
    });
    const shown = page.getXmlFragment('default');
    shown.observeDeep((events) => {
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
        const changedText = text !== earlier;
        if (changedPage || (isDerived && changedText)) inStep = text;
        const wasReadFromText =
          isTextAhead && (isDerived || (!isPageAhead && session !== RESIDUAL_SESSION));
        const cameWhole = seq === FIRST_SEQ && changedPage && changedText;
        const joins = changedPage
          ? cameWhole || (!isEditorSession(session) && (changedText || wasReadFromText))
          : changedText && isDerived;
        if (joins || shown.length === 0) {
          isPageAhead = false;
          isTextAhead = false;
        } else if (!isDerived) {
          isPageAhead ||= changedPage;
          isTextAhead ||= changedText;
        }
        if (!isPageAhead && !isTextAhead) inStepThrough = seq;
        const isReading = seq !== cameAsOneRow && (isDerived || changedText);
        for (const block of [...changedBlocks].map(blockId)) {
          if (isReading) {
            rowThatRead.set(block, row);
            changedOnPage.delete(block);
          } else {
            rowThatRead.delete(block);
            changedOnPage.add(block);
          }
        }
      }
    }
    const holdsWholePast = start < FIRST_SEQ && cameAsOneRow === undefined;
    const authorship = inStep && {
      ...authorshipOf(inStep, rowThatRead, changedOnPage, holdsWholePast),
      ...(isPageAhead && {
        pageBeforeUnwrittenEdits:
          pageThrough(tx, docId, epoch, inStepThrough) ?? pageThrough(tx, docId, epoch, start),
      }),
    };
    return {
      authorship,
      matchBefore: isPageAhead && inStepThrough < start ? inStepThrough : undefined,
    };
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
