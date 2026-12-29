import { expect, test } from 'vitest';
import { PreviewReplay } from './preview-replay.ts';

function replay(prompt: string, reply: string) {
  const history = new PreviewReplay();
  history.remember([
    { kind: 'user_message', content: 'question', ts: 1 },
    {
      kind: 'session_update',
      preview: true,
      ts: 2,
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'saved',
        content: { type: 'text', text: 'hello' },
      },
    },
  ]);
  history.read({
    sessionUpdate: 'user_message',
    messageId: 'u',
    content: [{ type: 'text', text: prompt }],
  });
  history.read({ sessionUpdate: 'agent_message', messageId: 'changed', content: [] });
  history.read({
    sessionUpdate: 'agent_message_chunk',
    messageId: 'changed',
    content: { type: 'text', text: reply },
  });
  return history;
}

test('different replay IDs do not duplicate answers or erase a longer local answer', () => {
  expect(replay('question', 'hello').complete()).toEqual([]);
  expect(replay('question', 'he').complete()).toEqual([]);
  expect(replay('question', 'other answer').complete()).toEqual([]);
  const repeated = replay('question', 'hello');
  repeated.remember([{ kind: 'user_message', content: 'question', ts: 3 }]);
  expect(repeated.complete()).toEqual([]);
  expect(replay('different', 'hello world').complete()).toEqual([]);
  const history = replay('question', 'hello world');
  expect(history.complete()).toMatchObject([
    { messageId: 'saved', content: { text: 'hello world' }, _meta: { replaceMessage: true } },
  ]);
  expect(
    history.live({
      sessionUpdate: 'agent_message_chunk',
      messageId: 'changed',
      content: { type: 'text', text: '!' },
    }),
  ).toMatchObject({ messageId: 'saved' });
});
