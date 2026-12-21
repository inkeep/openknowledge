import type { SessionUpdate, ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { assert, expect, test } from 'vitest';
import { buildThreadRenderModel } from './thread-event-model';
import { describeToolCall } from './tool-call-display';

const edit = {
  sessionUpdate: 'tool_call',
  toolCallId: 'patch',
  kind: 'edit',
  title: 'Editing files',
  status: 'in_progress',
  locations: [{ path: 'notes.md' }, { path: 'index.md' }],
} satisfies SessionUpdate;
const start: ThreadEvent = { kind: 'session_update', ts: 1, update: edit };
const completion = {
  sessionUpdate: 'tool_call_update',
  toolCallId: 'patch',
  status: 'completed',
} satisfies SessionUpdate;

function display(...events: ThreadEvent[]) {
  const [call] = buildThreadRenderModel(events, { source: 'registry', id: 'codex-acp' }).items;
  assert(call?.kind === 'tool_call');
  return describeToolCall(call);
}

function label(...events: ThreadEvent[]) {
  return display(...events).text;
}

test('shows a finished edit after a status-only update', () => {
  expect(label(start, { kind: 'session_update', ts: 2, update: completion })).toMatch(/^Edited\b/);
});

test('shows an edit received already complete as finished', () => {
  expect(label({ ...start, update: { ...edit, status: 'completed' } })).toMatch(/^Edited\b/);
});

test('keeps the specific title supplied on completion', () => {
  const title = 'Updated the index';
  expect(label(start, { kind: 'session_update', ts: 2, update: { ...completion, title } })).toBe(
    title,
  );
});

test('keeps the active title while editing', () => {
  expect(label(start)).toBe('Editing files');
});

test('does not report a failed edit as successful', () => {
  expect(
    label(start, { kind: 'session_update', ts: 2, update: { ...completion, status: 'failed' } }),
  ).toBe('Editing files');
});

test('does not report a stopped edit as successful', () => {
  expect(label(start, { kind: 'turn_ended', ts: 2, stopReason: 'end_turn' })).toBe('Editing files');
});

test('compares the preview of a finished edit with the label it shows', () => {
  const preview = (path: string) =>
    display({ ...start, update: { ...edit, status: 'completed', rawInput: { path } } }).preview;
  expect(preview('Editing')).toBe('Editing');
  expect(preview('Edited')).toBeUndefined();
});
