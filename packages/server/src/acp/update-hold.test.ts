import { describe, expect, test } from 'vitest';
import {
  blockerOf,
  cutOffStands,
  quietNow,
  type TranscriptTailEntry,
  toolCallOpenAfter,
  type UpdateBlockerSubject,
} from './update-hold.ts';

const idleChat: UpdateBlockerSubject = {
  status: 'ready',
  turn: 'idle',
  restart: 'idle',
  awaitingAnswer: false,
  liveTerminals: 0,
  closed: false,
  archived: false,
};

describe('blockerOf', () => {
  test.each([
    ['an idle chat', {}, null],
    ['a running turn', { status: 'running', turn: 'running' }, 'working'],
    ['a turn being cancelled', { turn: 'cancelling' }, 'working'],
    ['an agent still installing', { status: 'installing' }, 'working'],
    ['an agent still starting', { status: 'spawning' }, 'working'],
    ['a sign-in in progress', { status: 'authenticating' }, 'working'],
    ['a chat being resumed', { status: 'exited', restart: 'resuming' }, 'working'],
    [
      'a permission or form question waiting for an answer',
      { status: 'awaiting_permission', turn: 'running', awaitingAnswer: true },
      'needs-you',
    ],
    ['a start waiting for an answer', { status: 'awaiting_permission' }, 'needs-you'],
    ['a chat that needs sign-in', { status: 'auth_required' }, 'needs-you'],
    ['an idle chat with a live terminal', { liveTerminals: 1 }, 'background-command'],
    ['a running turn with a live terminal', { turn: 'running', liveTerminals: 2 }, 'working'],
    ['a chat whose agent exited', { status: 'exited' }, null],
    ['a failed chat', { status: 'error' }, null],
    ['a chat being closed', { turn: 'running', closed: true }, null],
    ['an archived chat', { status: 'exited', archived: true, liveTerminals: 1 }, null],
  ] as const)('%s', (_name, overrides, expected) => {
    expect(blockerOf({ ...idleChat, ...overrides })).toBe(expected);
  });
});

describe('toolCallOpenAfter', () => {
  test.each([
    [{ sessionUpdate: 'tool_call' }, true],
    [{ sessionUpdate: 'tool_call', status: 'pending' }, true],
    [{ sessionUpdate: 'tool_call', status: 'in_progress' }, true],
    [{ sessionUpdate: 'tool_call', status: 'completed' }, false],
    [{ sessionUpdate: 'tool_call_update' }, null],
    [{ sessionUpdate: 'tool_call_update', status: 'in_progress' }, true],
    [{ sessionUpdate: 'tool_call_update', status: 'completed' }, false],
    [{ sessionUpdate: 'tool_call_update', status: 'failed' }, false],
  ] as const)('%j', (report, expected) => {
    expect(toolCallOpenAfter(report)).toBe(expected);
  });
});

describe('quietNow', () => {
  test.each<[string, readonly string[], readonly string[], boolean]>([
    ['no tool call is open', [], [], true],
    ['a tool call is running', ['a'], [], false],
    ['two tool calls are running', ['a', 'b'], [], false],
    ['the only open tool call waits on a permission', ['a'], ['a'], true],
    ['a permission waits for a tool call that was never reported', [], ['b'], true],
    ['one tool call runs while another waits on a permission', ['a', 'b'], ['b'], false],
    ['every open tool call waits on a permission', ['a', 'b'], ['a', 'b'], true],
  ])('%s', (_, open, awaiting, expected) => {
    expect(quietNow(new Set(open), new Set(awaiting))).toBe(expected);
  });
});

describe('cutOffStands', () => {
  const cancelledAt7: TranscriptTailEntry = { seq: 7, kind: 'turn_ended', stopReason: 'cancelled' };
  test.each<[string, readonly TranscriptTailEntry[], boolean]>([
    ['the cancelled turn end is the last event', [cancelledAt7], true],
    [
      'only status events follow',
      [cancelledAt7, { seq: 8, kind: 'status' }, { seq: 9, kind: 'status' }],
      true,
    ],
    ['the transcript does not reach the recorded seq', [], false],
    ['the recorded seq is not a turn end', [{ seq: 7, kind: 'status' }], false],
    [
      'the turn at the recorded seq ended by itself',
      [{ seq: 7, kind: 'turn_ended', stopReason: 'end_turn' }],
      false,
    ],
    ['the user wrote after it', [cancelledAt7, { seq: 8, kind: 'user_message' }], false],
    [
      'a later turn ended after it',
      [cancelledAt7, { seq: 9, kind: 'turn_ended', stopReason: 'end_turn' }],
      false,
    ],
    [
      'the chat was already continued',
      [cancelledAt7, { seq: 8, kind: 'continued_after_update' }],
      false,
    ],
  ])('%s', (_name, tail, expected) => {
    expect(cutOffStands(7, tail)).toBe(expected);
  });
});
