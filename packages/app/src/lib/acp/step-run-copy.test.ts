import { describe, expect, test } from 'vitest';
import { stepRunLabel, stepTallyOf } from './step-run-copy';
import type { RenderedToolCall, RenderedTurn } from './thread-event-model';
import { transcriptSegments } from './transcript-segments';

type CallFacts = Partial<
  Pick<RenderedToolCall, 'status' | 'locations' | 'diffs' | 'rawInput' | 'identity'>
>;

function call(toolCallId: string, toolKind: string, facts: CallFacts = {}): RenderedToolCall {
  return {
    kind: 'tool_call',
    toolCallId,
    title: `${toolKind} ${toolCallId}`,
    toolKind,
    status: 'completed',
    diffs: [],
    terminalIds: [],
    content: [],
    locations: [],
    rawInput: null,
    identity: null,
    ...facts,
  };
}

function openKnowledge(
  toolCallId: string,
  tool: string,
  args: Record<string, unknown> = {},
  facts: CallFacts = {},
) {
  return call(toolCallId, 'other', {
    rawInput: args,
    identity: { name: `mcp__openknowledge__${tool}`, server: 'openknowledge', tool },
    ...facts,
  });
}

function diff(path: string) {
  return { path, oldText: 'before', newText: 'after' };
}

const runningTurn: RenderedTurn = { startedAt: 3_000 };

function runLabel(calls: readonly RenderedToolCall[]): string {
  const [segment] = transcriptSegments(
    calls.map((item, modelIndex) => ({ item, modelIndex })),
    [runningTurn],
    new Set(),
    stepTallyOf,
  );
  const row = segment?.end === null ? segment.rest[0] : undefined;
  if (row?.kind !== 'steps') throw new Error('expected the calls to form one step run');
  return stepRunLabel(row.run.summary, 'en');
}

describe('step run label', () => {
  test('a stopped command is not running alongside another command', () => {
    expect(
      runLabel([
        openKnowledge('a', 'exec', {}, { status: 'stopped' }),
        openKnowledge('b', 'exec', {}, { status: 'in_progress' }),
      ]),
    ).toBe('Running 1 command and tried to run 1 command');
  });

  test('two edits to the same file count as one edited file', () => {
    expect(
      runLabel([
        call('a', 'edit', { locations: [{ path: 'notes.md' }] }),
        call('b', 'edit', { locations: [{ path: 'notes.md', line: 4 }] }),
      ]),
    ).toBe('Edited 1 file');
  });

  test('a second edit still running on an already edited file reads as one file being edited', () => {
    expect(
      runLabel([
        call('a', 'edit', { locations: [{ path: 'notes.md' }] }),
        call('b', 'edit', { status: 'in_progress', locations: [{ path: 'notes.md' }] }),
      ]),
    ).toBe('Editing 1 file');
  });

  test('a retried edit that failed once and then succeeded counts its file as edited, not tried', () => {
    expect(
      runLabel([
        call('a', 'edit', { status: 'failed', locations: [{ path: 'notes.md' }] }),
        call('b', 'edit', { locations: [{ path: 'notes.md' }] }),
      ]),
    ).toBe('Edited 1 file');
  });

  test('a renamed file reported by its old and its new path counts as one edited file', () => {
    expect(
      runLabel([
        call('a', 'edit', {
          locations: [{ path: 'draft.md' }, { path: 'notes.md' }],
          diffs: [diff('notes.md')],
        }),
      ]),
    ).toBe('Edited 1 file');
  });

  test('one OpenKnowledge write naming two documents counts both files', () => {
    expect(
      runLabel([openKnowledge('a', 'write', { documents: [{ path: 'a.md' }, { path: 'b.md' }] })]),
    ).toBe('Edited 2 files');
  });

  test('listing installed skills and looking up the palette read as tools used, not files read', () => {
    expect(runLabel([openKnowledge('a', 'skills'), openKnowledge('b', 'palette')])).toBe(
      'Used 2 tools',
    );
  });

  test('reading the edit history of a document reads as a tool used, not a file read', () => {
    expect(runLabel([openKnowledge('a', 'history', { document: 'notes.md' })])).toBe('Used 1 tool');
  });

  test('edits to two different files count two files', () => {
    expect(
      runLabel([
        call('a', 'edit', { locations: [{ path: 'notes.md' }] }),
        call('b', 'edit', { locations: [{ path: 'todo.md' }] }),
      ]),
    ).toBe('Edited 2 files');
  });

  test('two commands reporting the same file count as two commands', () => {
    expect(
      runLabel([
        call('a', 'execute', { locations: [{ path: 'art.png' }] }),
        call('b', 'execute', { locations: [{ path: 'art.png' }] }),
      ]),
    ).toBe('Ran 2 commands');
  });

  test('a command that failed and was run again on the same file reads as one run and one tried', () => {
    expect(
      runLabel([
        call('a', 'execute', { status: 'failed', locations: [{ path: 'art.png' }] }),
        call('b', 'execute', { locations: [{ path: 'art.png' }] }),
      ]),
    ).toBe('Ran 1 command and tried to run 1 command');
  });

  test('calls of no named kind that all failed read as tools tried', () => {
    expect(
      runLabel(
        ['a', 'b', 'c'].map((toolCallId) => call(toolCallId, 'other', { status: 'failed' })),
      ),
    ).toBe('Tried to use 3 tools');
  });

  test('one search reporting two locations counts as one search', () => {
    expect(
      runLabel([call('a', 'search', { locations: [{ path: 'notes.md' }, { path: 'todo.md' }] })]),
    ).toBe('Ran 1 search');
  });

  test('reading the edit history of one document twice reads as two tools used', () => {
    expect(
      runLabel([
        openKnowledge('a', 'history', { document: 'notes.md' }),
        openKnowledge('b', 'history', { document: 'notes.md' }),
      ]),
    ).toBe('Used 2 tools');
  });

  test('an OpenKnowledge write with no arguments counts the file its diff names as edited', () => {
    expect(runLabel([openKnowledge('a', 'write', {}, { diffs: [diff('notes.md')] })])).toBe(
      'Edited 1 file',
    );
  });

  test('two edits naming the same file only in their diffs count as one edited file', () => {
    expect(
      runLabel([
        call('a', 'edit', { diffs: [diff('notes.md')] }),
        call('b', 'edit', { diffs: [diff('notes.md')] }),
      ]),
    ).toBe('Edited 1 file');
  });
});
