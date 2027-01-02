import {
  type GroupedWrite,
  SERVICE_WRITER_ID,
  writeGroupKey,
} from '@inkeep/openknowledge-core/utils/identity';
import { isOwnEntrySession } from '@inkeep/openknowledge-server/storage-runtime';
import { isResidualEchoSession } from '../writer-sessions.ts';
import type { ChangeSource, HistoryLineagePolicy } from './lineage-policy.ts';

export interface WriterColumns {
  readonly principalId: string | null;
  readonly actorClientId: string | null;
  readonly actorConnectionType: string | null;
  readonly actorSessionId: string | null;
  readonly actorSessionName: string | null;
}

export type RecordedWrite = GroupedWrite;

export interface LogEntryMeta {
  readonly isToolRemoval?: boolean;
  readonly seq: number;
  readonly session: string;
  readonly written: RecordedWrite | null;
  readonly source?: ChangeSource;
  readonly actorTimestamp: number;
  readonly summary: string | null;
}

type ScanFloorRow = Pick<LogEntryMeta, 'seq' | 'session' | 'actorTimestamp' | 'written' | 'source'>;

export type ScanFloor =
  | { readonly kind: 'log-start' }
  | { readonly kind: 'row'; readonly row: ScanFloorRow }
  | { readonly kind: 'unseen' };

export interface PeriodContributor {
  readonly key: string;
  readonly written: RecordedWrite | null;
  readonly source?: ChangeSource;
  readonly summaries: readonly string[];
}

export interface EditingPeriod {
  readonly newestSeq: number;
  readonly oldestSeq: number;
  readonly newestTimestamp: number;
  readonly oldestTimestamp: number;
  readonly rowCount: number;
  readonly contributors: readonly [PeriodContributor, ...PeriodContributor[]];
}

export interface PeriodBoundaries {
  readonly idleMs: number;
  readonly closesAt: ReadonlySet<number>;
}

export interface GroupedWindow {
  readonly periods: readonly EditingPeriod[];
  readonly horizon: EditingPeriod | null;
}

export const CLOUD_IDLE_THRESHOLD_MS = 60_000;

export function recordedWriteOf(columns: WriterColumns): RecordedWrite | null {
  const { principalId } = columns;
  if (principalId === null) return null;
  return {
    principalId,
    actorClientId: columns.actorClientId,
    actorConnectionType: columns.actorConnectionType,
    actorSessionId: columns.actorSessionId,
    actorSessionName: columns.actorSessionName,
  };
}

export const PERIOD_ROW_LIMIT = 10_000;
const EDITORS: ReadonlySet<string | null> = new Set(['browser', 'desktop']);

export function logEntryOf(
  row: Pick<LogEntryMeta, 'seq' | 'session' | 'actorTimestamp' | 'summary'>,
  writer: WriterColumns,
  endOfUpdate: Uint8Array | null,
  { sourceOf }: HistoryLineagePolicy,
): LogEntryMeta {
  return {
    seq: row.seq,
    session: row.session,
    actorTimestamp: row.actorTimestamp,
    summary: row.summary,
    written: recordedWriteOf(writer),
    source: sourceOf(row.session),
    isToolRemoval: !EDITORS.has(writer.actorConnectionType) && endOfUpdate?.at(-1) !== 0,
  };
}

function isServiceWrite(written: RecordedWrite | null): boolean {
  return written?.principalId === SERVICE_WRITER_ID;
}

export function isEchoEntry(entry: Pick<LogEntryMeta, 'written' | 'session'>): boolean {
  return isServiceWrite(entry.written) && isResidualEchoSession(entry.session);
}

function continuesPeriod(
  periodOldest: Pick<LogEntryMeta, 'session' | 'actorTimestamp'>,
  row: Pick<LogEntryMeta, 'session' | 'actorTimestamp'>,
  boundaries: PeriodBoundaries,
): boolean {
  return (
    !isOwnEntrySession(periodOldest.session) &&
    !isOwnEntrySession(row.session) &&
    periodOldest.actorTimestamp - row.actorTimestamp <= boundaries.idleMs
  );
}

export function echoJoinsBelow(
  newer: Pick<LogEntryMeta, 'actorTimestamp'>,
  older: Pick<LogEntryMeta, 'seq' | 'actorTimestamp'>,
  boundaries: PeriodBoundaries,
): boolean {
  return (
    !boundaries.closesAt.has(older.seq) &&
    newer.actorTimestamp - older.actorTimestamp <= boundaries.idleMs
  );
}

type WriterRow = Pick<LogEntryMeta, 'written' | 'source'>;

const UNKNOWN_CONTRIBUTOR_KEY = 'unknown';

function contributorKey({ written, source }: WriterRow): string {
  const writer = written === null ? UNKNOWN_CONTRIBUTOR_KEY : writeGroupKey(written);
  return source === undefined ? writer : `${source}:${writer}`;
}

class ContributorBuilder {
  readonly key: string;
  private readonly newest: WriterRow;
  private readonly summariesNewestFirst: string[] = [];

  constructor(newest: WriterRow) {
    this.key = contributorKey(newest);
    this.newest = newest;
  }

  credit(summary: string | null): void {
    if (summary !== null) this.summariesNewestFirst.push(summary);
  }

  finish(): PeriodContributor {
    return {
      key: this.key,
      written: this.newest.written,
      source: this.newest.source,
      summaries: [...this.summariesNewestFirst].reverse(),
    };
  }
}

class PeriodBuilder {
  private readonly contributors = new Map<string, ContributorBuilder>();
  private readonly newestSeq: number;
  private readonly newestTimestamp: number;
  private oldestSeq: number;
  private oldestTimestamp: number;
  private rowCount = 0;

  constructor(newest: Pick<LogEntryMeta, 'seq' | 'actorTimestamp'>) {
    this.newestSeq = newest.seq;
    this.newestTimestamp = newest.actorTimestamp;
    this.oldestSeq = newest.seq;
    this.oldestTimestamp = newest.actorTimestamp;
  }

  absorb(row: LogEntryMeta, credited = !isEchoEntry(row)): void {
    this.oldestSeq = row.seq;
    this.oldestTimestamp = row.actorTimestamp;
    this.rowCount += 1;
    if (credited) this.credit(row, row.summary);
  }

  credit(writer: WriterRow, summary: string | null): void {
    const key = contributorKey(writer);
    const existing = this.contributors.get(key);
    if (existing !== undefined) {
      existing.credit(summary);
      return;
    }
    const opened = new ContributorBuilder(writer);
    opened.credit(summary);
    this.contributors.set(key, opened);
  }

  finish(): EditingPeriod {
    const [first, ...rest] = [...this.contributors.values()].map((c) => c.finish());
    return {
      newestSeq: this.newestSeq,
      oldestSeq: this.oldestSeq,
      newestTimestamp: this.newestTimestamp,
      oldestTimestamp: this.oldestTimestamp,
      rowCount: this.rowCount,
      contributors: [first, ...rest],
    };
  }
}

function openPeriod(rowsNewestFirst: readonly LogEntryMeta[]): PeriodBuilder {
  const builder = new PeriodBuilder(rowsNewestFirst[0]);
  for (const row of rowsNewestFirst) builder.absorb(row);
  return builder;
}

function servicePeriods(
  orphansNewestFirst: readonly LogEntryMeta[],
  boundaries: PeriodBoundaries,
): EditingPeriod[] {
  const periods: EditingPeriod[] = [];
  let chain: { readonly builder: PeriodBuilder; oldest: LogEntryMeta } | null = null;
  for (const echo of orphansNewestFirst) {
    if (chain !== null && echoJoinsBelow(chain.oldest, echo, boundaries)) {
      chain.builder.absorb(echo, true);
      chain.oldest = echo;
      continue;
    }
    if (chain !== null) periods.push(chain.builder.finish());
    const builder = new PeriodBuilder(echo);
    builder.absorb(echo, true);
    chain = { builder, oldest: echo };
  }
  if (chain !== null) periods.push(chain.builder.finish());
  return periods;
}

function splitPending(
  pendingNewestFirst: readonly LogEntryMeta[],
  older: Pick<LogEntryMeta, 'seq' | 'actorTimestamp'>,
  boundaries: PeriodBoundaries,
): { readonly attached: readonly LogEntryMeta[]; readonly orphans: readonly LogEntryMeta[] } {
  let prev = older;
  let attachedCount = 0;
  for (let i = pendingNewestFirst.length - 1; i >= 0; i -= 1) {
    const echo = pendingNewestFirst[i];
    if (!echoJoinsBelow(echo, prev, boundaries)) break;
    prev = echo;
    attachedCount += 1;
  }
  const split = pendingNewestFirst.length - attachedCount;
  return { attached: pendingNewestFirst.slice(split), orphans: pendingNewestFirst.slice(0, split) };
}

interface OpenPeriod {
  readonly builder: PeriodBuilder;
  oldestReal: LogEntryMeta;
}

function closeInto(out: EditingPeriod[], open: OpenPeriod | null): null {
  if (open !== null) out.push(open.builder.finish());
  return null;
}

export function groupEditingPeriods(
  rows: readonly LogEntryMeta[],
  floor: ScanFloor,
  boundaries: PeriodBoundaries,
): GroupedWindow {
  const out: EditingPeriod[] = [];
  let open: OpenPeriod | null = null;
  let pending: LogEntryMeta[] = [];

  for (const row of rows) {
    if (boundaries.closesAt.has(row.seq)) {
      open = closeInto(out, open);
      out.push(...servicePeriods(pending, boundaries));
      pending = [];
    }
    if (isEchoEntry(row)) {
      pending.push(row);
      continue;
    }
    if (open !== null && continuesPeriod(open.oldestReal, row, boundaries)) {
      for (const echo of pending) open.builder.absorb(echo);
      open.builder.absorb(row);
      open.oldestReal = row;
      pending = [];
      continue;
    }
    open = closeInto(out, open);
    const { attached, orphans } = splitPending(pending, row, boundaries);
    out.push(...servicePeriods(orphans, boundaries));
    open = { builder: openPeriod([...attached, row]), oldestReal: row };
    pending = [];
  }

  const bottom = rows.at(-1);
  if (bottom === undefined) return { periods: out, horizon: null };
  if (floor.kind === 'log-start' || boundaries.closesAt.has(bottom.seq - 1)) {
    open = closeInto(out, open);
    out.push(...servicePeriods(pending, boundaries));
    return { periods: out, horizon: null };
  }
  const below = floor.kind === 'row' && floor.row.seq === bottom.seq - 1 ? floor.row : undefined;
  if (below === undefined) {
    return { periods: out, horizon: open === null ? null : open.builder.finish() };
  }
  if (open !== null && continuesPeriod(open.oldestReal, below, boundaries)) {
    if (!isEchoEntry(below)) for (const echo of pending) open.builder.absorb(echo);
    return { periods: out, horizon: open.builder.finish() };
  }
  open = closeInto(out, open);
  if (isEchoEntry(below)) return { periods: out, horizon: null };
  const { attached, orphans } = splitPending(pending, below, boundaries);
  out.push(...servicePeriods(orphans, boundaries));
  if (attached.length === 0) return { periods: out, horizon: null };
  const horizon = openPeriod(attached);
  horizon.credit(below, null);
  return { periods: out, horizon: horizon.finish() };
}

export function finishedPeriodsOfFullWindow(
  rows: readonly LogEntryMeta[],
  below: ScanFloorRow,
  boundaries: PeriodBoundaries,
  cutEvery: number,
): readonly EditingPeriod[] {
  const { periods, horizon } = groupEditingPeriods(rows, { kind: 'row', row: below }, boundaries);
  if (periods.length > 0) return periods;
  const orphans = horizon === null ? servicePeriods(rows, boundaries) : [];
  if (orphans.length > 1) return orphans.slice(0, -1);
  const cut = Math.floor((rows[0].seq - 1) / cutEvery) * cutEvery;
  const cutAt = rows.findIndex((row) => row.seq <= cut);
  const piece = cutAt === -1 ? rows : rows.slice(0, cutAt);
  const floor: ScanFloor = { kind: 'row', row: cutAt === -1 ? below : rows[cutAt] };
  const listed = groupEditingPeriods(piece, floor, boundaries).horizon;
  return listed === null ? servicePeriods(piece, boundaries) : [listed];
}

export function isServiceOnlyPeriod(period: EditingPeriod): boolean {
  return period.contributors.every((contributor) => isServiceWrite(contributor.written));
}

export interface MergedTimelineRow {
  readonly kind: 'wip';
  readonly period: EditingPeriod;
}

type WrittenEntry = LogEntryMeta & { readonly written: RecordedWrite };

function isWrittenBySomebody(row: LogEntryMeta): row is WrittenEntry {
  return row.written !== null && !isServiceWrite(row.written);
}

function writerOf(row: WrittenEntry): string {
  const { principalId, actorConnectionType: type, actorSessionId } = row.written;
  if (type === 'folder_sync') return JSON.stringify([type, principalId, actorSessionId]);
  const contributor = contributorKey(row);
  return EDITORS.has(type) ? contributor : `tool:${contributor}`;
}

export function splitAtRemovals(
  listed: readonly EditingPeriod[],
  rows: readonly LogEntryMeta[],
  floor: ScanFloor,
  boundaries: PeriodBoundaries,
  breakEvery: number,
): readonly EditingPeriod[] {
  const out: EditingPeriod[] = [];
  const bottom = rows.at(-1);
  const goesOnBelow =
    bottom !== undefined &&
    floor.kind !== 'log-start' &&
    (floor.kind === 'unseen' ||
      floor.row.seq !== bottom.seq - 1 ||
      continuesPeriod(bottom, floor.row, boundaries));
  let at = 0;
  for (const period of listed) {
    while (at < rows.length && rows[at].seq > period.newestSeq) at++;
    const top = at;
    while (at < rows.length && rows[at].seq >= period.oldestSeq) at++;
    let beneath = at;
    while (beneath < rows.length && isEchoEntry(rows[beneath])) beneath++;
    const before = rows.at(beneath)?.seq;
    let othersMayComeBefore =
      before === undefined
        ? goesOnBelow
        : [PERIOD_ROW_LIMIT, breakEvery].some(
            (every) => Math.floor((period.oldestSeq - 1) / every) * every >= before,
          );
    let hasWriterBeneath = false;
    const writers = new Set<string>();
    const cuts: number[] = [];
    for (let i = at - 1; i >= top; i--) {
      const row = rows[i];
      if (!isWrittenBySomebody(row)) continue;
      const writer = writerOf(row);
      const isAfterOthers = othersMayComeBefore || writers.size > (writers.has(writer) ? 1 : 0);
      if (row.isToolRemoval && hasWriterBeneath && isAfterOthers) {
        cuts.push(i + 1);
        othersMayComeBefore = false;
        writers.clear();
      }
      hasWriterBeneath = true;
      writers.add(writer);
    }
    if (cuts.length === 0) {
      out.push(period);
      continue;
    }
    let start = top;
    for (const end of [...cuts.reverse(), at]) {
      out.push(openPeriod(rows.slice(start, end)).finish());
      start = end;
    }
  }
  return out;
}
