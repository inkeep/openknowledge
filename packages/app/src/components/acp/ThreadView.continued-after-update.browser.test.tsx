import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import {
  connectThreads,
  echoThread,
  receive,
  renderThread,
  resetThreadView,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

afterEach(resetThreadView);

test('a chat continued after an update shows a neutral divider between the cut-off turn and the new output', async () => {
  const events: ThreadEvent[] = [
    { kind: 'status', status: 'ready', ts: 1 },
    { kind: 'user_message', content: 'Refactor the parser', ts: 2 },
    { kind: 'turn_started', ts: 3 },
    { kind: 'turn_ended', stopReason: 'cancelled', ts: 4 },
    { kind: 'continued_after_update', ts: 5 },
    { kind: 'turn_started', ts: 6 },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'read-1',
        title: 'Read parser.ts',
        kind: 'read',
        status: 'completed',
      },
      ts: 7,
    },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Picking the refactor back up' },
      },
      ts: 8,
    },
    { kind: 'turn_ended', stopReason: 'end_turn', ts: 9 },
  ];
  const info = echoThread({ archived: true, status: 'exited', lastSeq: events.length - 1 });
  connectThreads([info]);
  getAgentThreadClient().openArchivedThread(info.threadId);
  renderThread(info.threadId);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  await receive({ op: 'events', threadId: info.threadId, fromSeq: 0, events });

  const transcript = page.getByTestId('agent-thread-transcript');
  const divider = transcript.getByTestId('agent-thread-divider');
  await expect.element(divider).toHaveTextContent('Stopped for an update, then continued');
  await expect.element(divider).toBeVisible();
  await expect.element(transcript.getByText('Picking the refactor back up')).toBeVisible();
  expect(transcript.getByRole('note').elements()).toEqual([]);
  expect(transcript.getByText('Refactor the parser').elements()).toHaveLength(1);
  await page.screenshot({
    element: transcript,
    path: 'test-results/continued-after-update-divider.png',
  });
});
