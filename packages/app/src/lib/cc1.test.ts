import { expect, test, vi } from 'vitest';
import { dispatchCC1Stateless } from './cc1';

type Handlers = Parameters<typeof dispatchCC1Stateless>[1];

function heard(raw: string): Array<[string, unknown]> {
  const calls: Array<[string, unknown]> = [];
  const on = (name: string) => (payload: unknown) => {
    calls.push([name, payload]);
  };
  const handlers: Required<Handlers> = {
    onServerInfo: on('server-info'),
    onStillPresent: on('still present'),
    onDiskAck: on('disk-ack'),
    onDerivedView: on('derived view'),
    onAgentReply: on('agent reply'),
    onContent: on('content'),
    onBrainOpen: on('brain open'),
    onUnreadableBrainOpen: on('unreadable brain open'),
    onUnreadableFolderSync: on('unreadable folder sync'),
    onUnknown: on('unknown'),
  };
  dispatchCC1Stateless(raw, handlers);
  return calls;
}

const DISK_ACK = { v: 1, ch: 'disk-ack', seq: 1, docName: 'notes/intro', sv: '3q2+7w==' };
const REPLY = {
  v: 1,
  ch: 'agent-reply',
  seq: 4,
  threadId: 't-1',
  title: 'q3',
  agentName: null,
};

test.each([
  ['server-info', { v: 1, ch: 'server-info', seq: 0, serverInstanceId: 'abc-123' }],
  ['still present', { v: 1, ch: 'still-present', seq: 0, clients: [[2_147_483_648, 7]] }],
  ['derived view', { v: 1, ch: 'files', seq: 3 }],
  ['content', { v: 1, ch: 'content', seq: 1, docs: ['notes/a'] }],
  ['agent reply', REPLY],
])('a %s message reaches its own handler and no other', (name, message) => {
  expect(heard(JSON.stringify(message))).toEqual([[name, message]]);
});

test('a disk-ack reaches its own handler with its state vector decoded', () => {
  expect(heard(JSON.stringify(DISK_ACK))).toEqual([
    ['disk-ack', { documentPath: 'notes/intro', sv: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) }],
  ]);
});

test.each([
  ['text that is not JSON', '{not-json'],
  ['another contract version', JSON.stringify({ v: 2, ch: 'files', seq: 1 })],
  ['a channel only an older host sends', '{"v":1,"ch":"branch-switched","seq":1,"branch":"main"}'],
  ['a field of the wrong type', JSON.stringify({ v: 1, ch: 'files', seq: '1' })],
  ['a disk-ack whose state vector is not base64', JSON.stringify({ ...DISK_ACK, sv: 'no!!!' })],
  ['a disk-ack without a state vector', JSON.stringify({ ...DISK_ACK, sv: '' })],
  ['a disk-ack without a page', JSON.stringify({ ...DISK_ACK, docName: '' })],
  ['an agent reply without a thread', JSON.stringify({ ...REPLY, threadId: '' })],
])('%s reaches only the handler for messages this build does not know', (_label, raw) => {
  expect(heard(raw)).toEqual([['unknown', raw]]);
});

test('a message whose handler is left out is dropped', () => {
  const onUnknown = vi.fn();
  dispatchCC1Stateless(JSON.stringify({ v: 1, ch: 'content', seq: 2 }), { onUnknown });
  expect(onUnknown).not.toHaveBeenCalled();
});

test('server-info carries the brain open phase, and a phase it cannot read is left out and reported', () => {
  const onServerInfo = vi.fn();
  const onUnreadableBrainOpen = vi.fn();
  const onUnknown = vi.fn();
  const handlers = { onServerInfo, onUnreadableBrainOpen, onUnknown };
  const info = { v: 1, ch: 'server-info', seq: 0, serverInstanceId: 'abc-123' };
  const checking = { phase: 'checking', done: 3, total: 10 };
  const unreadable = JSON.stringify({ ...info, projectOpen: { phase: 'later' } });
  dispatchCC1Stateless(JSON.stringify(info), handlers);
  dispatchCC1Stateless(JSON.stringify({ ...info, projectOpen: checking }), handlers);
  dispatchCC1Stateless(unreadable, handlers);
  expect(onServerInfo.mock.calls).toEqual([
    [info],
    [{ ...info, projectOpen: checking }],
    [{ ...info, projectOpen: undefined }],
  ]);
  expect(onUnreadableBrainOpen.mock.calls).toEqual([[unreadable]]);
  expect(onUnknown).not.toHaveBeenCalled();
});

test('server-info keeps a folder sync pause it does not know, and leaves out and reports one it cannot read', () => {
  const onServerInfo = vi.fn();
  const onUnreadableFolderSync = vi.fn();
  const handlers = { onServerInfo, onUnreadableFolderSync };
  const info = { v: 1, ch: 'server-info', seq: 0, serverInstanceId: 'abc-123' };
  const paused = {
    kind: 'paused',
    repositories: [{ path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
    pauses: [{ kind: 'mismatch', path: '', lockedBranch: 'main', checkedOutBranch: 'feature' }],
    action: 'switch',
  };
  const unknownKind = { ...paused, pauses: [{ ...paused.pauses[0], kind: 'future-kind' }] };
  const unreadable = JSON.stringify({
    ...info,
    folderSync: { ...paused, pauses: [{ ...paused.pauses[0], kind: 7 }] },
  });
  dispatchCC1Stateless(JSON.stringify({ ...info, folderSync: paused }), handlers);
  dispatchCC1Stateless(JSON.stringify({ ...info, folderSync: unknownKind }), handlers);
  dispatchCC1Stateless(unreadable, handlers);
  expect(onServerInfo.mock.calls).toEqual([
    [{ ...info, folderSync: paused }],
    [{ ...info, folderSync: unknownKind }],
    [{ ...info, folderSync: undefined }],
  ]);
  expect(onUnreadableFolderSync.mock.calls).toEqual([[unreadable]]);
});

test('routes each brain open phase to onBrainOpen, and one it cannot read as no phase', () => {
  const onBrainOpen = vi.fn();
  const onUnreadableBrainOpen = vi.fn();
  const onUnknown = vi.fn();
  const handlers = {
    onBrainOpen,
    onUnreadableBrainOpen,
    onUnknown,
  };
  const envelope = { v: 1, ch: 'project-open', seq: 2 };
  const failure = { file: 'notes/a.md', mismatch: 'stored-copy' };
  const phases = [
    { ...envelope, phase: 'checking', done: 0, total: 10_000 },
    {
      ...envelope,
      phase: 'failed',
      reason: 'copy-mismatch',
      failures: [failure],
      failureCount: 3,
    },
    { ...envelope, phase: 'open' },
  ];
  for (const phase of phases) {
    dispatchCC1Stateless(JSON.stringify(phase), handlers);
  }
  const malformed = [
    { ...envelope, phase: 'checking', done: -1, total: 10 },
    { ...envelope, phase: 'failed', reason: 'copy-mismatch', failures: [], failureCount: 1 },
    {
      ...envelope,
      phase: 'failed',
      reason: 'copy-mismatch',
      failures: Array.from({ length: 101 }, () => failure),
      failureCount: 101,
    },
    { ...envelope, phase: 'later' },
  ].map((payload) => JSON.stringify(payload));
  for (const payload of malformed) dispatchCC1Stateless(payload, handlers);
  expect(onBrainOpen.mock.calls).toEqual([
    ...phases.map((phase) => [phase]),
    ...malformed.map(() => [undefined]),
  ]);
  expect(onUnreadableBrainOpen.mock.calls).toEqual(malformed.map((payload) => [payload]));
  expect(onUnknown).not.toHaveBeenCalled();
});
