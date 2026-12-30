import { identifyOpenKnowledgeToolCall } from '@inkeep/openknowledge-core/acp/tool-call-input';
import { plural, t } from '@lingui/core/macro';
import { formatDuration } from '../time-display';
import { formatToolList } from '../tool-list-format';
import {
  type EndedTurn,
  type RenderedPermission,
  type RenderedToolCall,
  resolvePermissionOutcome,
  type TurnOutcome,
} from './thread-event-model';
import {
  describeToolCall,
  reportedPaths,
  type ToolCallGlyph,
  targetPaths,
} from './tool-call-display';
import type { SegmentRow, StepRunSummary, StepTally, StepTallyOf } from './transcript-segments';

export type StepKind =
  | 'command'
  | 'edit'
  | 'read'
  | 'search'
  | 'delete'
  | 'move'
  | 'fetch'
  | 'other';

const GLYPH_KINDS: Record<ToolCallGlyph, StepKind> = {
  execute: 'command',
  edit: 'edit',
  read: 'read',
  history: 'other',
  search: 'search',
  delete: 'delete',
  move: 'move',
  fetch: 'fetch',
  think: 'other',
  switch_mode: 'other',
  link: 'other',
  install: 'other',
  restore: 'other',
  other: 'other',
};

const FILE_KINDS: ReadonlySet<StepKind> = new Set(['edit', 'read', 'delete', 'move']);

export function stepTallyOf(call: RenderedToolCall): StepTally<StepKind> {
  const kind = GLYPH_KINDS[describeToolCall(call).glyph];
  if (!FILE_KINDS.has(kind)) return { kind, targets: [] };
  const openKnowledge = identifyOpenKnowledgeToolCall(call.identity, call.rawInput);
  const named = openKnowledge === null ? [] : targetPaths(openKnowledge.args);
  const targets = named.length > 0 ? named : reportedPaths(call);
  return openKnowledge !== null && targets.length === 0
    ? { kind: 'other', targets: [] }
    : { kind, targets };
}

const RUNNING: Record<StepKind, (count: number) => string> = {
  command: (count) => plural(count, { one: 'running # command', other: 'running # commands' }),
  edit: (count) => plural(count, { one: 'editing # file', other: 'editing # files' }),
  read: (count) => plural(count, { one: 'reading # file', other: 'reading # files' }),
  search: (count) => plural(count, { one: 'running # search', other: 'running # searches' }),
  delete: (count) => plural(count, { one: 'deleting # file', other: 'deleting # files' }),
  move: (count) => plural(count, { one: 'moving # file', other: 'moving # files' }),
  fetch: (count) => plural(count, { one: 'fetching # page', other: 'fetching # pages' }),
  other: (count) => plural(count, { one: 'using # tool', other: 'using # tools' }),
};

const FINISHED: Record<StepKind, (count: number) => string> = {
  command: (count) => plural(count, { one: 'ran # command', other: 'ran # commands' }),
  edit: (count) => plural(count, { one: 'edited # file', other: 'edited # files' }),
  read: (count) => plural(count, { one: 'read # file', other: 'read # files' }),
  search: (count) => plural(count, { one: 'ran # search', other: 'ran # searches' }),
  delete: (count) => plural(count, { one: 'deleted # file', other: 'deleted # files' }),
  move: (count) => plural(count, { one: 'moved # file', other: 'moved # files' }),
  fetch: (count) => plural(count, { one: 'fetched # page', other: 'fetched # pages' }),
  other: (count) => plural(count, { one: 'used # tool', other: 'used # tools' }),
};

const TRIED: Record<StepKind, (count: number) => string> = {
  command: (count) =>
    plural(count, { one: 'tried to run # command', other: 'tried to run # commands' }),
  edit: (count) => plural(count, { one: 'tried to edit # file', other: 'tried to edit # files' }),
  read: (count) => plural(count, { one: 'tried to read # file', other: 'tried to read # files' }),
  search: (count) =>
    plural(count, { one: 'tried to run # search', other: 'tried to run # searches' }),
  delete: (count) =>
    plural(count, { one: 'tried to delete # file', other: 'tried to delete # files' }),
  move: (count) => plural(count, { one: 'tried to move # file', other: 'tried to move # files' }),
  fetch: (count) =>
    plural(count, { one: 'tried to fetch # page', other: 'tried to fetch # pages' }),
  other: (count) => plural(count, { one: 'tried to use # tool', other: 'tried to use # tools' }),
};

function stepRunPhrases(summary: StepRunSummary<StepKind>): string[] {
  const active = summary.unfinished > 0;
  const phrases = active ? RUNNING : FINISHED;
  const done = summary.kinds.flatMap(({ kind, count, completed, tried }) => {
    const shown = active ? count - tried : completed;
    return shown > 0 ? [phrases[kind](shown)] : [];
  });
  const tried = summary.kinds.flatMap(({ kind, tried }) => (tried > 0 ? [TRIED[kind](tried)] : []));
  return [...done, ...tried];
}

export function stepRunLabel(summary: StepRunSummary<StepKind>, locale: string): string {
  const text = formatToolList(stepRunPhrases(summary), locale);
  return text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
}

export function stepRunFailures(failed: number): string {
  return plural(failed, { one: '# failed', other: '# failed' });
}

export function unapprovedCommands(
  rows: readonly SegmentRow<StepKind>[],
  permissions: Record<string, RenderedPermission>,
  tallyOf: StepTallyOf<StepKind>,
): string | null {
  let count = 0;
  for (const row of rows) {
    if (row.kind !== 'steps') continue;
    for (const { item } of row.run.steps) {
      if (item.kind !== 'tool_call' || item.status !== 'stopped') continue;
      const permission = permissions[item.toolCallId];
      if (permission === undefined || resolvePermissionOutcome(permission)?.kind === 'approved')
        continue;
      if (tallyOf(item).kind === 'command') count++;
    }
  }
  return count === 0 ? null : TRIED.command(count);
}

export function turnFailures(failed: number): string {
  return plural(failed, { one: '# tool call failed', other: '# tool calls failed' });
}

export function turnEndText(
  turn: EndedTurn,
  locale: string,
  style: 'narrow' | 'long' = 'narrow',
): string {
  if (turn.outcome === 'stopped' && turn.unwatchedMs !== undefined) {
    const minutes = Math.round(turn.unwatchedMs / 60_000);
    return t`Stopped because this chat wasn't open in any window for ${plural(minutes, { one: '# minute', other: '# minutes' })}`;
  }
  const duration = formatDuration(turn.endedAt - turn.startedAt, locale, style);
  const text = {
    completed: t`Worked for ${duration}`,
    stopped: t`Interrupted after ${duration}`,
    failed: t`Failed after ${duration}`,
  } satisfies Record<TurnOutcome, string>;
  return text[turn.outcome];
}
