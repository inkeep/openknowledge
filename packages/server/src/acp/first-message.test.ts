import { expect, onTestFinished, test, vi } from 'vitest';
import { getLogger } from '../logger.ts';
import {
  FirstMessages,
  type FirstMessageThread,
  type OpeningMessage,
  PAGE_TEXT_STAYS_CURRENT_MS,
} from './first-message.ts';

const shownPage = { path: 'price.md', version: '1', text: 'Mara decides by 14 January.' };

function dispatchedAfter(waitMs: number): OpeningMessage | undefined {
  vi.useFakeTimers({ toFake: ['performance'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const dispatch = vi.fn<(t: FirstMessageThread, message: OpeningMessage, seq: number) => void>();
  const messages = new FirstMessages<FirstMessageThread>({
    showBeforeReady: () => 0,
    echo: () => 0,
    noteSent: () => {},
    dispatch,
    forgetTitleHint: () => {},
    showStatus: () => {},
    log: getLogger('first-message-test'),
  });
  const thread = { info: { threadId: 'thread', agent: { id: 'agent' } } };
  const arrivedAt = performance.now();
  vi.advanceTimersByTime(waitMs / 2);
  messages.showAtLaunch(thread, { content: 'Until when?', shownPage, arrivedAt });
  vi.advanceTimersByTime(waitMs / 2);
  messages.send(thread);
  return dispatch.mock.calls[0]?.[1];
}

test('a first message that had to wait for its agent goes without the page text, which may be old by then', () => {
  expect(dispatchedAfter(PAGE_TEXT_STAYS_CURRENT_MS)).toMatchObject({
    content: 'Until when?',
    shownPage,
  });
  expect(dispatchedAfter(PAGE_TEXT_STAYS_CURRENT_MS + 2)?.shownPage).toEqual({
    path: 'price.md',
    version: '1',
  });
});
