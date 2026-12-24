import type {
  ThreadClientFrame,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, test } from 'vitest';
import { closeThreadAndDelete } from '../stress/hidden-chat-transport.test-helper';

test('a thread is deleted only once the roster shows it archived', async () => {
  const threadId = 'thread-under-test';
  const roster = (...threads: { threadId: string; archived: boolean }[]) =>
    ({ op: 'threads', threads }) as unknown as ThreadServerFrame;
  const archivedLast = roster({ threadId, archived: true });
  const rosters = [
    roster({ threadId, archived: false }),
    roster({ threadId, archived: false }),
    archivedLast,
    roster(),
  ];
  const received: ThreadServerFrame[] = [];
  const exchange: Array<ThreadClientFrame | ThreadServerFrame> = [];

  await closeThreadAndDelete(
    threadId,
    (frame) => {
      const next = rosters.shift();
      if (next === undefined) throw new Error('The helper asked for more rosters than expected');
      received.push(next);
      exchange.push(frame, next);
    },
    async (matches, fromIndex) => {
      const frame = received.slice(fromIndex).find(matches);
      if (frame === undefined) throw new Error('The roster replies ended before the awaited one');
      return frame;
    },
    () => received.length,
    async () => undefined,
  );

  const deleted = exchange.findIndex(({ op }) => op === 'delete');
  expect(exchange[deleted - 1]).toBe(archivedLast);
});
