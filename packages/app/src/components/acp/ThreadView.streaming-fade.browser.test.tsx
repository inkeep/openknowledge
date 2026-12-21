import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import {
  allowMotion,
  FADE,
  fadesOn,
  holdFades,
  shownOpacity,
  untilSolid,
} from './streamed-word-probes.test-helper';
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

withAppStylesheet();

beforeEach(allowMotion);

afterEach(resetThreadView);

const asked = (content: string): ThreadEvent => ({ kind: 'user_message', content, ts: 1 });
const turnStarted: ThreadEvent = { kind: 'turn_started', ts: 2 };
const turnEnded: ThreadEvent = { kind: 'turn_ended', stopReason: 'end_turn', ts: 9 };

function replyChunk(text: string): ThreadEvent {
  return {
    kind: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    ts: 3,
  };
}

function thoughtChunk(text: string): ThreadEvent {
  return {
    kind: 'session_update',
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } },
    ts: 3,
  };
}

function openThread(opening: ThreadEvent[]) {
  const info = echoThread({ lastSeq: opening.length - 1 });
  connectThreads([info]);
  const client = getAgentThreadClient();
  client.receiveServerFrame(
    JSON.stringify({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info }),
  );
  client.receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: info.threadId, fromSeq: 0, events: opening }),
  );
  renderThread(info.threadId);
  let nextSeq = opening.length;
  return {
    async arrive(...events: ThreadEvent[]): Promise<void> {
      const fromSeq = nextSeq;
      nextSeq += events.length;
      await receive({ op: 'events', threadId: info.threadId, fromSeq, events });
    },
  };
}

const reply = (index = 0) => page.getByTestId('agent-thread-agent-message').nth(index).element();

test('an agent reply fades in the words of each new chunk while its turn runs', async () => {
  const thread = openThread([asked('Plan the week'), turnStarted, replyChunk('Alpha beta')]);
  await untilSolid(reply(), ['Alpha', 'beta']);

  await holdFades();
  await thread.arrive(replyChunk(' gamma delta'));

  expect(fadesOn(reply(), 'gamma')).toEqual([FADE]);
  expect(shownOpacity(reply(), 'Alpha')).toBe(1);
  await untilSolid(reply(), ['gamma', 'delta']);
});

test('an agent reply whose turn had ended when the chat opened shows at full opacity, with no fade', async () => {
  const thread = openThread([
    asked('Plan the week'),
    turnStarted,
    replyChunk('Earlier answer words'),
    turnEnded,
  ]);

  for (const word of ['Earlier', 'answer', 'words']) {
    expect(fadesOn(reply(), word), word).toEqual([]);
    expect(shownOpacity(reply(), word), word).toBe(1);
  }

  await holdFades();
  await thread.arrive(asked('And next week?'), turnStarted, replyChunk('Fresh reply words'));

  expect(fadesOn(reply(1), 'Fresh')).toEqual([FADE]);
  expect(fadesOn(reply(), 'Earlier')).toEqual([]);
});

test('an open thought block that is the last item of a running turn shows new thinking without a fade', async () => {
  const thread = openThread([
    asked('Plan the week'),
    turnStarted,
    thoughtChunk('Weighing options'),
  ]);
  const thought = page.getByTestId('agent-thread-thought');
  await thought.getByTestId('agent-thread-thought-toggle').click();
  await expect.element(thought.getByText('Weighing options')).toBeVisible();

  await holdFades();
  await thread.arrive(thoughtChunk(' carefully now'));

  for (const word of ['carefully', 'now']) {
    expect(fadesOn(thought.element(), word), word).toEqual([]);
    expect(shownOpacity(thought.element(), word), word).toBe(1);
  }
});
