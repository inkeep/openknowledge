import { transcriptItemId } from '../../components/acp/transcript-item-id';
import type { EndedTurn, RenderedItem, RenderedToolCall, RenderedTurn } from './thread-event-model';
import { isUnfinishedToolStatus } from './tool-call-status';

type ThoughtMessage = Extract<RenderedItem, { kind: 'message'; turn: number }> & {
  role: 'thought';
};

type StepItem = RenderedToolCall | ThoughtMessage;

export interface TranscriptEntry<Item extends RenderedItem = RenderedItem> {
  readonly item: Item;
  readonly modelIndex: number;
  readonly index: number;
}

type StepEntry = TranscriptEntry<StepItem>;

interface StepKindCount<Kind extends string> {
  readonly kind: Kind;
  readonly count: number;
  readonly completed: number;
  readonly failed: number;
}

export interface StepTally<Kind extends string> {
  readonly kind: Kind;
  readonly targets: readonly string[];
}

export type StepTallyOf<Kind extends string> = (call: RenderedToolCall) => StepTally<Kind>;

export interface StepRunSummary<Kind extends string> {
  readonly toolCalls: number;
  readonly kinds: readonly StepKindCount<Kind>[];
  readonly failed: number;
  readonly unfinished: number;
}

export interface StepRun<Kind extends string> {
  readonly id: string;
  readonly steps: readonly [StepEntry, ...StepEntry[]];
  readonly summary: StepRunSummary<Kind>;
}

export type SegmentRow<Kind extends string> =
  | { readonly kind: 'entry'; readonly entry: TranscriptEntry }
  | { readonly kind: 'steps'; readonly run: StepRun<Kind> };

interface TurnEndMarker {
  readonly turn: EndedTurn;
  readonly turnIndex: number;
}

type Rows<Kind extends string> = readonly SegmentRow<Kind>[];

export interface TurnSteer<Kind extends string> {
  readonly steer: SegmentRow<Kind>;
  readonly work: Rows<Kind>;
}

export type TurnSegment<Kind extends string> =
  | {
      readonly lead: Rows<Kind>;
      readonly end: TurnEndMarker;
      readonly work: Rows<Kind>;
      readonly steers: readonly TurnSteer<Kind>[];
      readonly waiting: Rows<Kind>;
      readonly reply: Rows<Kind>;
      readonly failed: number;
    }
  | { readonly lead: Rows<Kind>; readonly end: null; readonly rest: Rows<Kind> };

function isLead<Kind extends string>(row: SegmentRow<Kind>): boolean {
  if (row.kind === 'steps') return false;
  const { item } = row.entry;
  return item.kind !== 'tool_call' && !(item.kind === 'message' && item.role === 'agent');
}

function splitLead<Kind extends string>(rows: Rows<Kind>): [Rows<Kind>, Rows<Kind>] {
  const at = rows.findIndex((row) => !isLead(row));
  return at === -1 ? [rows, []] : [rows.slice(0, at), rows.slice(at)];
}

function awaitsAnswer<Kind extends string>(
  row: SegmentRow<Kind>,
  awaitingApproval: ReadonlySet<string>,
): boolean {
  if (row.kind === 'steps') return false;
  const { item } = row.entry;
  switch (item.kind) {
    case 'permission':
    case 'binary_consent':
    case 'runtime_consent':
      return item.resolved === null;
    case 'tool_call':
      return awaitingApproval.has(item.toolCallId);
    default:
      return false;
  }
}

function isUserMessage<Kind extends string>(row: SegmentRow<Kind>): boolean {
  return (
    row.kind === 'entry' && row.entry.item.kind === 'message' && row.entry.item.role === 'user'
  );
}

function isAgentMessage<Kind extends string>(row: SegmentRow<Kind>): boolean {
  return (
    row.kind === 'entry' && row.entry.item.kind === 'message' && row.entry.item.role === 'agent'
  );
}

function staysInView<Kind extends string>(
  row: SegmentRow<Kind>,
  awaitingApproval: ReadonlySet<string>,
): boolean {
  if (awaitsAnswer(row, awaitingApproval)) return true;
  if (row.kind === 'steps') return false;
  const { item } = row.entry;
  return item.kind === 'notice' && item.tone === 'error' && item.superseded !== true;
}

function sentIntoTurn(sentAt: number | undefined, turn: RenderedTurn | undefined): boolean {
  return turn !== undefined && (sentAt === undefined || sentAt > turn.startedAt);
}

export function splitAtSteers<Kind extends string>(
  rows: Rows<Kind>,
): [Rows<Kind>, TurnSteer<Kind>[]] {
  const first: SegmentRow<Kind>[] = [];
  const steers: { steer: SegmentRow<Kind>; work: SegmentRow<Kind>[] }[] = [];
  for (const row of rows) {
    if (isUserMessage(row)) steers.push({ steer: row, work: [] });
    else (steers.at(-1)?.work ?? first).push(row);
  }
  return [first, steers];
}

export function segmentRows<Kind extends string>(segment: TurnSegment<Kind>): Rows<Kind> {
  return segment.end === null
    ? [...segment.lead, ...segment.rest]
    : [
        ...segment.lead,
        ...foldedRows(segment),
        ...segment.steers.map(({ steer }) => steer),
        ...segment.waiting,
        ...segment.reply,
      ];
}

export function foldedRows<Kind extends string>(segment: TurnSegment<Kind>): Rows<Kind> {
  return segment.end === null
    ? []
    : [...segment.work, ...segment.steers.flatMap(({ work }) => work)];
}

function failedIn<Kind extends string>(rows: Rows<Kind>): number {
  return rows.reduce(
    (failed, row) => (row.kind === 'steps' ? failed + row.run.summary.failed : failed),
    0,
  );
}

function isThought(item: RenderedItem): item is ThoughtMessage {
  return item.kind === 'message' && item.role === 'thought';
}

function callsAwaitingApproval(entries: readonly { item: RenderedItem }[]): ReadonlySet<string> {
  return new Set(
    entries.flatMap(({ item }) =>
      item.kind === 'permission' && item.resolved === null && item.toolCallId !== null
        ? [item.toolCallId]
        : [],
    ),
  );
}

function asStep(entry: TranscriptEntry, awaitingApproval: ReadonlySet<string>): StepEntry | null {
  const { item } = entry;
  if (item.kind === 'tool_call') {
    return awaitingApproval.has(item.toolCallId) ? null : { ...entry, item };
  }
  if (isThought(item)) return { ...entry, item };
  return null;
}

function turnEndMarkers(
  turns: readonly RenderedTurn[],
  revertedModelIndices: ReadonlySet<number>,
): TurnEndMarker[] {
  return turns.flatMap((turn, turnIndex) => {
    if (turn.outcome === undefined) return [];
    if (turn.noticeIndex !== undefined && revertedModelIndices.has(turn.noticeIndex)) return [];
    return [{ turn, turnIndex }];
  });
}

interface UnitTally {
  readonly units: Set<string>;
  readonly completed: Set<string>;
  readonly failed: Set<string>;
  readonly unfinished: Set<string>;
}

function unitsOf(call: RenderedToolCall, targets: readonly string[]): string[] {
  return targets.length > 0
    ? targets.map((target) => `target:${target}`)
    : [`call:${call.toolCallId}`];
}

function stepRun<Kind extends string>(
  steps: readonly [StepEntry, ...StepEntry[]],
  tallyOf: StepTallyOf<Kind>,
): StepRun<Kind> {
  const kinds = new Map<Kind, UnitTally>();
  let toolCalls = 0;
  let failed = 0;
  let unfinished = 0;
  for (const { item } of steps) {
    if (item.kind === 'message') continue;
    toolCalls += 1;
    const { kind, targets } = tallyOf(item);
    const tally = kinds.get(kind) ?? {
      units: new Set<string>(),
      completed: new Set<string>(),
      failed: new Set<string>(),
      unfinished: new Set<string>(),
    };
    kinds.set(kind, tally);
    for (const unit of unitsOf(item, targets)) {
      tally.units.add(unit);
      if (item.status === 'completed') tally.completed.add(unit);
      if (item.status === 'failed') tally.failed.add(unit);
      if (isUnfinishedToolStatus(item.status)) tally.unfinished.add(unit);
    }
    if (item.status === 'failed') failed += 1;
    if (isUnfinishedToolStatus(item.status)) unfinished += 1;
  }
  const [first] = steps;
  return {
    id: transcriptItemId(first.item, first.modelIndex),
    steps,
    summary: {
      toolCalls,
      kinds: [...kinds].map(([kind, tally]) => ({
        kind,
        count: tally.units.size,
        completed: tally.completed.size,
        failed: [...tally.failed].filter(
          (unit) => !tally.completed.has(unit) && !tally.unfinished.has(unit),
        ).length,
      })),
      failed,
      unfinished,
    },
  };
}

export function transcriptSegments<Kind extends string>(
  entries: readonly { item: RenderedItem; modelIndex: number }[],
  turns: readonly RenderedTurn[],
  revertedModelIndices: ReadonlySet<number>,
  tallyOf: StepTallyOf<Kind>,
  supersededAttemptEnds: readonly number[] = [],
): TurnSegment<Kind>[] {
  const ends = turnEndMarkers(turns, revertedModelIndices);
  const lastTurn = turns.at(-1);
  const runningTurn = lastTurn?.outcome === undefined ? lastTurn : undefined;
  const awaitingApproval = callsAwaitingApproval(entries);
  const segments: TurnSegment<Kind>[] = [];
  let rows: SegmentRow<Kind>[] = [];
  let steps: StepEntry[] = [];
  let nextEnd = 0;
  let nextSuperseded = 0;

  const closeRun = () => {
    const [first, ...rest] = steps;
    if (first === undefined) return;
    rows.push({ kind: 'steps', run: stepRun([first, ...rest], tallyOf) });
    steps = [];
  };

  const closeSegment = (end: TurnEndMarker) => {
    closeRun();
    const [lead, rest] = splitLead(rows);
    const lastStepEnd = rest.findLastIndex((row) => row.kind === 'steps') + 1;
    const finalReply = rest.findLastIndex(isAgentMessage);
    const workLength = finalReply === -1 ? lastStepEnd : Math.min(lastStepEnd, finalReply);
    const folding = rest.slice(0, workLength);
    const [work, steers] = splitAtSteers(
      folding.filter((row) => !staysInView(row, awaitingApproval)),
    );
    segments.push({
      lead,
      end,
      work,
      steers,
      waiting: folding.filter((row) => staysInView(row, awaitingApproval)),
      reply: rest.slice(workLength),
      failed: failedIn([...work, ...steers.flatMap((steer) => steer.work)]),
    });
    rows = [];
  };

  const closeOpenSegment = () => {
    closeRun();
    if (rows.length === 0) return;
    const [lead, rest] = splitLead(rows);
    segments.push({ lead, end: null, rest });
    rows = [];
  };

  const closeEndsBefore = (modelIndex: number) => {
    for (;;) {
      const end = ends[nextEnd];
      const superseded = supersededAttemptEnds[nextSuperseded];
      if (
        superseded !== undefined &&
        superseded <= modelIndex &&
        (end === undefined || superseded <= end.turn.itemsBefore)
      ) {
        closeOpenSegment();
        nextSuperseded += 1;
        continue;
      }
      if (end === undefined || end.turn.itemsBefore > modelIndex) return;
      closeSegment(end);
      nextEnd += 1;
    }
  };

  entries.forEach(({ item, modelIndex }, index) => {
    closeEndsBefore(modelIndex);
    const entry: TranscriptEntry = { item, modelIndex, index };
    if (
      item.kind === 'message' &&
      item.role === 'user' &&
      (steps.length > 0 || !rows.every(isLead)) &&
      !sentIntoTurn(item.sentAt, ends[nextEnd]?.turn ?? runningTurn)
    ) {
      closeOpenSegment();
    }
    const step = asStep(entry, awaitingApproval);
    if (step === null) {
      closeRun();
      rows.push({ kind: 'entry', entry });
    } else {
      steps.push(step);
    }
  });
  closeEndsBefore(Number.POSITIVE_INFINITY);
  closeOpenSegment();
  return segments;
}
