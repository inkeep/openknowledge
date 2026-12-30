import type {
  QueuedMessage,
  ThreadEvent,
  ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import {
  hasThreadDraft,
  readThreadDraft,
  resetStagedThreadDrafts,
} from '@/lib/acp/thread-draft-staging';
import {
  dropThreadSocket,
  echoThread,
  framesOf,
  mountThread,
  nextFrame,
  openThreadSocket,
  receive,
  resetThreadView,
  typeDraft,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(() => {
  resetThreadView();
  resetStagedThreadDrafts();
});

const RUNNING: ThreadEvent[] = [
  { kind: 'status', status: 'ready', ts: 1 },
  { kind: 'user_message', content: 'Refactor the parser', ts: 2 },
  { kind: 'turn_started', ts: 3 },
];

function runningWithQueue(overrides: Partial<ThreadInfo>): ThreadInfo {
  return echoThread({
    status: 'running',
    lastSeq: RUNNING.length - 1,
    queue: [{ id: 'q1', content: 'Then add tests', ts: 4 }],
    ...overrides,
  });
}

function composer(): HTMLElement {
  return screen.getByRole('textbox', { name: 'Message Echo' });
}

test('while an update holds the chat, its queue says so and offers no Send now, and a typed message no steer', async () => {
  const info = runningWithQueue({ heldForUpdate: true });
  mountThread(info, RUNNING);

  const queue = await screen.findByTestId('agent-thread-queue');
  expect(queue.textContent).toContain('Held until after the update');
  expect(queue.textContent).not.toContain('Queued — sends when this run finishes');
  const row = within(queue).getByTestId('agent-thread-queued');
  expect(within(row).queryByTestId('agent-thread-queued-send-now')).toBeNull();
  expect(within(row).getByTestId('agent-thread-queued-edit')).toBeTruthy();
  expect(within(row).getByTestId('agent-thread-queued-remove')).toBeTruthy();

  await typeDraft(info.threadId, 'Also fix the lexer');
  await waitFor(() => expect(screen.getByTestId('agent-thread-send')).toBeTruthy());
  expect(screen.queryByTestId('agent-thread-steer')).toBeNull();
});

test('without an update hold, the same running queue keeps its copy and Send now, and a typed message offers steer', async () => {
  const info = runningWithQueue({});
  mountThread(info, RUNNING);

  const queue = await screen.findByTestId('agent-thread-queue');
  expect(queue.textContent).toContain('Queued — sends when this run finishes');
  expect(queue.textContent).not.toContain('Held until after the update');
  expect(within(queue).getByTestId('agent-thread-queued-send-now')).toBeTruthy();

  await typeDraft(info.threadId, 'Also fix the lexer');
  await waitFor(() => expect(screen.getByTestId('agent-thread-steer')).toBeTruthy());
});

test('when the agent stops during an update hold, its queue says the messages were not sent', async () => {
  mountThread(
    echoThread({
      status: 'exited',
      heldForUpdate: true,
      queue: [{ id: 'q1', content: 'Then add tests', ts: 4 }],
    }),
    [{ kind: 'status', status: 'exited', ts: 1 }],
  );

  const heading = await screen.findByTestId('agent-thread-queue-heading');
  expect(heading.textContent).toBe('Not sent — the agent stopped. Edit or remove each message.');
});

test('messages held across a relaunch are taken once and land in the composer as one draft', async () => {
  const info = echoThread({ status: 'ready', heldAfterUpdate: 2 });
  mountThread(info, [{ kind: 'status', status: 'ready', ts: 1 }], true, (tree) => (
    <StrictMode>{tree}</StrictMode>
  ));

  const reqId = await nextFrame('held_take', 1);
  await receive({ op: 'info', info: { ...info, lastActivityAt: 2 } });
  const messages: QueuedMessage[] = [
    { id: 'q1', content: 'Check the parser first', ts: 2 },
    { id: 'q2', content: 'raw prompt with marker', shownAs: 'Then add tests', ts: 3 },
  ];
  await receive({ op: 'held_taken', reqId, threadId: info.threadId, messages });
  const { heldAfterUpdate: _taken, ...afterTake } = info;
  await receive({ op: 'info', info: afterTake });

  await waitFor(() =>
    expect(readThreadDraft(info.threadId)?.text).toBe('Check the parser first\n\nThen add tests'),
  );
  expect(composer().textContent).toContain('Check the parser first');
  expect(composer().textContent).toContain('Then add tests');
  expect(composer().textContent).not.toContain('raw prompt with marker');
  expect(framesOf('held_take')).toHaveLength(1);
  expect(framesOf('held_staged')).toEqual([{ op: 'held_staged', threadId: info.threadId, reqId }]);
});

test('a take the connection drops before answering is asked again once it reconnects', async () => {
  const info = echoThread({ status: 'ready', heldAfterUpdate: 1 });
  mountThread(info, [{ kind: 'status', status: 'ready', ts: 1 }]);
  await nextFrame('held_take', 1);

  await dropThreadSocket();
  await waitFor(() => openThreadSocket());

  const reqId = await nextFrame('held_take', 2);
  const messages: QueuedMessage[] = [{ id: 'q1', content: 'Check the parser first', ts: 2 }];
  await receive({ op: 'held_taken', reqId, threadId: info.threadId, messages });

  await waitFor(() => expect(readThreadDraft(info.threadId)?.text).toBe('Check the parser first'));
  expect(framesOf('held_staged')).toEqual([{ op: 'held_staged', threadId: info.threadId, reqId }]);
});

test('messages that arrive after their chat was closed stay with the server', async () => {
  const info = echoThread({ status: 'exited', archived: true, heldAfterUpdate: 1 });
  mountThread(info, [{ kind: 'status', status: 'exited', ts: 1 }]);
  const reqId = await nextFrame('held_take', 1);

  await act(async () => getAgentThreadClient().closeThread(info.threadId));
  const messages: QueuedMessage[] = [{ id: 'q1', content: 'Check the parser first', ts: 2 }];
  await receive({ op: 'held_taken', reqId, threadId: info.threadId, messages });

  expect(hasThreadDraft(info.threadId)).toBe(false);
  expect(framesOf('held_staged')).toEqual([]);
});

test('a chat with nothing held after an update never asks to take it', async () => {
  mountThread(echoThread({ status: 'ready' }), [{ kind: 'status', status: 'ready', ts: 1 }]);

  await screen.findByRole('textbox', { name: 'Message Echo' });
  expect(framesOf('held_take')).toEqual([]);
});
