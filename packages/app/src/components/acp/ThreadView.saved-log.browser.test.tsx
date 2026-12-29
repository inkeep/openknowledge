import { act, screen } from '@testing-library/react';
import { afterEach, assert, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { formatSentAt } from './sent-at';
import {
  echoThread,
  mountThread,
  receive,
  resetThreadView,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(async () => {
  resetThreadView();
  await act(() => dynamicActivate('en'));
});

const BROKE_AT = Date.UTC(2026, 10, 3, 14, 30);

test.each([380, 1200])('stacked notices line up with the message box in a %ipx pane', (width) => {
  mountThread(
    echoThread({
      savedLog: { state: 'not-saving', reason: 'disk-full', since: BROKE_AT },
      newChatSettingsStale: [{ kind: 'context-window' }],
    }),
  );
  page.getByTestId('agent-thread-frame').element().style.width = `${width}px`;
  const box = page.getByTestId('agent-thread-composer-region').element().lastElementChild;
  assert.isNotNull(box);
  const { left, right } = box.getBoundingClientRect();
  for (const id of ['agent-thread-saved-log', 'agent-thread-new-chat-stale']) {
    const notice = page.getByTestId(id).element().getBoundingClientRect();
    expect.soft([notice.left, notice.right], id).toEqual([left, right]);
  }
});

test('a chat whose saved history stops taking writes says so, from when, and what keeps the rest saved', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info);
  await screen.findByRole('textbox', { name: 'Message Echo' });
  expect(screen.queryByTestId('agent-thread-saved-log')).toBeNull();

  await receive({
    op: 'info',
    info: { ...info, savedLog: { state: 'not-saving', reason: 'disk-full', since: BROKE_AT } },
  });

  const notice = await screen.findByTestId('agent-thread-saved-log');
  expect(notice.closest('[role="status"]')).toBe(
    screen.getByTestId('agent-thread-saved-log-region'),
  );
  expect(screen.getByTestId('agent-thread-saved-log-title').textContent).toBe(
    "This chat isn't being saved",
  );
  const detail = screen.getByTestId('agent-thread-saved-log-detail').textContent;
  expect(detail).toContain('The disk ran out of space.');
  expect(detail).toContain(`Messages since ${formatSentAt(BROKE_AT, Date.now(), 'en')}`);
  expect(detail).toContain('free up disk space and start a new chat');
});

test('an archived chat whose history has a gap says part of it was not saved', async () => {
  const info = echoThread({
    status: 'exited',
    archived: true,
    savedLog: { state: 'incomplete', reason: 'not-writable', since: BROKE_AT },
  });
  mountThread(info, [{ kind: 'user_message', content: 'kept', ts: 1 }]);

  await screen.findByTestId('agent-thread-saved-log');
  expect(screen.getByTestId('agent-thread-saved-log-title').textContent).toBe(
    "Part of this chat wasn't saved",
  );
  expect(screen.getByTestId('agent-thread-saved-log-detail').textContent).toContain(
    "OpenKnowledge couldn't write to its chat history folder.",
  );
});

test('a saved history failure with a reason this app does not know still explains itself', async () => {
  const info = echoThread({
    status: 'ready',
    savedLog: { state: 'not-saving', reason: 'quota-exceeded' as 'write-failed', since: BROKE_AT },
  });
  mountThread(info);

  await screen.findByTestId('agent-thread-saved-log');
  expect(screen.getByTestId('agent-thread-saved-log-detail').textContent).toContain(
    'Writing to the chat history failed.',
  );
});

test('the notice follows a language switch without a new report from the server', async () => {
  const info = echoThread({
    status: 'ready',
    savedLog: { state: 'not-saving', reason: 'disk-full', since: BROKE_AT },
  });
  mountThread(info);
  const title = await screen.findByTestId('agent-thread-saved-log-title');
  expect(title.textContent).toBe("This chat isn't being saved");

  await act(() => dynamicActivate('es'));

  expect(screen.getByTestId('agent-thread-saved-log-title').textContent).toBe(
    'Este chat no se está guardando',
  );
});

test('a chat continued after an update shows a neutral divider between the cut-off turn and the new output', async () => {
  mountThread(echoThread({ archived: true, status: 'exited', lastSeq: 6 }), [
    { kind: 'user_message', content: 'Refactor the parser', ts: 2 },
    { kind: 'turn_started', ts: 3 },
    { kind: 'turn_ended', stopReason: 'cancelled', ts: 4 },
    { kind: 'continued_after_update', ts: 5 },
    { kind: 'turn_started', ts: 6 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Picking the refactor back up' },
      },
      ts: 7,
    },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 8 },
  ]);

  const divider = await screen.findByTestId('agent-thread-divider');
  expect(divider.checkVisibility()).toBe(true);
  expect(divider.textContent).toBe('Stopped for an update, then continued');
  const [before, after] = [
    screen.getByText('Refactor the parser'),
    await screen.findByText('Picking the refactor back up'),
  ];
  expect(before.compareDocumentPosition(divider)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(divider.compareDocumentPosition(after)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(screen.queryAllByRole('note')).toEqual([]);
});

test('an agent that started over after a sign-in says so between the old messages and its new answer', async () => {
  const says = (text: string, ts: number) => ({
    kind: 'session_update' as const,
    update: {
      sessionUpdate: 'agent_message_chunk' as const,
      content: { type: 'text' as const, text },
    },
    ts,
  });
  mountThread(echoThread({ archived: true, status: 'exited', lastSeq: 12 }), [
    { kind: 'user_message', content: 'Translate the first chapter', ts: 1 },
    { kind: 'turn_started', ts: 2 },
    says('The first chapter is done', 3),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 4 },
    { kind: 'user_message', content: 'Now the same for the second', ts: 5 },
    { kind: 'turn_started', ts: 6 },
    { kind: 'turn_ended', stopReason: 'cancelled', ts: 7 },
    {
      kind: 'status',
      status: 'auth_required',
      failure: { reason: 'auth-required', agentMessage: 'Sign in' },
      ts: 8,
    },
    { kind: 'status', status: 'ready', ts: 9 },
    { kind: 'agent_started_over', ts: 10 },
    { kind: 'user_message', content: 'Now the same for the second', resendOfSeq: 4, ts: 11 },
    { kind: 'turn_started', ts: 12 },
    says('The same as what?', 13),
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 14 },
  ]);

  const line = await screen.findByTestId('agent-thread-divider');
  expect(line.textContent).toBe("The agent started over and doesn't have the earlier messages");
  const [before, after] = [
    await screen.findByText('The first chapter is done'),
    await screen.findByText('The same as what?'),
  ];
  expect(before.compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(line.compareDocumentPosition(after)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
});
