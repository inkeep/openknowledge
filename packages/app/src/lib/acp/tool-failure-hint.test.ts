import { expect, test } from 'vitest';
import type { RenderedPermission } from './thread-event-model';
import { classifyToolFailure, toolFailureHint } from './tool-failure-hint';

const okTool = (tool: string) => ({
  name: `mcp__openknowledge__${tool}`,
  server: 'openknowledge',
  tool,
});

const answered = (resolved: RenderedPermission['resolved']): RenderedPermission => ({
  kind: 'permission',
  requestId: 'r1',
  title: 'Run npm test?',
  toolKind: 'execute',
  command: 'npm test',
  options: [
    { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
    { optionId: 'no', name: 'Reject', kind: 'reject_once' },
  ],
  resolved,
  toolCallId: 'c1',
  mergedIntoToolCall: true,
  seq: 1,
});

test.for([
  [
    'an unreachable server',
    'write',
    'Error: Server unreachable: fetch failed',
    'server-unreachable',
  ],
  ['a write that timed out', 'write', 'Error: Server timed out: aborted', 'server-timeout'],
  ['a read that timed out', 'search', 'Error: Server timed out: aborted', 'server-timeout-read'],
  [
    'a timeout an older server words as unreachable',
    'write',
    'Error: Server unreachable: The operation was aborted due to timeout',
    'server-timeout',
  ],
  ['a timeout of the command itself', 'exec', 'The operation was aborted due to timeout', null],
  ['a refusal by the tool', 'write', 'Error: Document not found', null],
] as const)('%s in an OpenKnowledge call is told apart', ([, tool, error, failure]) => {
  expect(classifyToolFailure({ status: 'failed', identity: okTool(tool), content: [error] })).toBe(
    failure,
  );
});

test('a failure with no words, or that OpenKnowledge does not know, gets no advice', () => {
  for (const content of [[], ['exit code 2']]) {
    expect(toolFailureHint({ status: 'failed', identity: okTool('write'), content })).toBeNull();
  }
});

test('only a write that timed out is said to maybe have gone through', () => {
  const advice = (tool: string, error: string) =>
    toolFailureHint({ status: 'failed', identity: okTool(tool), content: [error] });
  const mayHaveHappened = 'the change may still have gone through';
  expect(advice('write', 'Server timed out: aborted')).toContain(mayHaveHappened);
  const readTimedOut = advice('search', 'Server timed out: aborted');
  expect(readTimedOut).toContain('took too long');
  expect(readTimedOut).not.toContain(mayHaveHappened);
  expect(advice('write', 'Server unreachable: fetch failed')).toContain(
    "couldn't reach the server",
  );
});

test('another tool that fails with the same words is not blamed on OpenKnowledge', () => {
  const content = ['Error: Server unreachable: fetch failed'];
  expect(classifyToolFailure({ status: 'failed', identity: null, content })).toBeNull();
});

test.for([
  ['you rejected it with the agent option', { optionId: 'no', auto: false }, 'permission-denied'],
  [
    'you denied it with no option of the agent',
    { optionId: null, auto: false },
    'permission-denied',
  ],
  ['you allowed it', { optionId: 'yes', auto: false }, null],
  ['it was allowed for you', { optionId: 'yes', auto: true }, null],
  ['the turn ended before you answered', { optionId: null, auto: true }, null],
] as const)('a call that failed after %s', ([, resolved, failure]) => {
  const call = { status: 'failed', identity: null, content: ['Error: exit code 1'] } as const;
  expect(classifyToolFailure({ ...call, content: [...call.content] }, answered(resolved))).toBe(
    failure,
  );
});

test('a call the agent ran after you denied it carries no denial', () => {
  for (const status of ['in_progress', 'completed'] as const) {
    const call = { status, identity: null, content: ['Error: exit code 1'] };
    expect(classifyToolFailure(call, answered({ optionId: 'no', auto: false }))).toBeNull();
  }
});
