import type { SessionUpdate, ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import axe from 'axe-core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import {
  connectThreads,
  echoThread,
  renderThread,
  resetThreadView,
  threadRoot,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
}));

withAppStylesheet();

afterEach(resetThreadView);

const LONG_PATH = `/Users/sam/${'Handbook'.repeat(12)}/config.toml`;

const chunk = (text: string, ts: number, messageId?: string): ThreadEvent => ({
  kind: 'session_update',
  update: {
    sessionUpdate: 'agent_message_chunk',
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: 'text', text },
  } as SessionUpdate,
  ts,
});

function showWarnings(): void {
  const info = echoThread({ agent: { id: 'codex-acp', source: 'registry', name: 'Codex' } });
  connectThreads([info]);
  const events: ThreadEvent[] = [
    { kind: 'user_message', content: 'Check the skills', ts: 1 },
    chunk('Warning: Skill descriptions were shortened to fit the budget.\n\n', 2),
    chunk('The skills are all still loaded.', 3, 'answer'),
    chunk(`Config warning: Ignored 1 entry.\n\n- ${LONG_PATH}\n\n`, 4),
  ];
  getAgentThreadClient().receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: info.threadId, fromSeq: 0, events }),
  );
  renderThread(info.threadId);
}

const cards = page.getByTestId('agent-thread-agent-notice');

const overflow = (element: Element): number =>
  Math.max(element.scrollWidth - element.clientWidth, element.scrollHeight - element.clientHeight);

test('a chat with warnings adds no tab stop and has no serious or critical accessibility violation', async () => {
  showWarnings();
  await expect.element(cards).toHaveLength(2);
  const tabStops = cards
    .elements()
    .flatMap((card) => [card, ...card.querySelectorAll<HTMLElement>('*')])
    .filter((element) => element.tabIndex >= 0);
  expect(tabStops).toEqual([]);
  const scan = () =>
    axe.run(threadRoot(), {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
    });
  const blocking = async () =>
    (await scan()).violations
      .filter(({ impact }) => impact === 'serious' || impact === 'critical')
      .map(({ id }) => id);

  const unnamed = document.createElement('img');
  unnamed.src = 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E';
  cards.nth(0).element().append(unnamed);
  expect(await blocking()).toEqual(['image-alt']);
  unnamed.remove();

  expect(await blocking()).toEqual([]);
});

test('in a 320 px window a warning keeps its text size, wraps a long path instead of scrolling sideways, and keeps its edge in forced colors', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
  showWarnings();
  const card = cards.nth(1);
  await expect.element(card).toMatchTextContent(LONG_PATH);
  const textSizes = () =>
    [card.element(), ...card.element().children].map((part) => getComputedStyle(part).fontSize);
  const inAWideWindow = textSizes();
  expect(card.element().getBoundingClientRect().width).toBeGreaterThan(320);

  await page.viewport(320, 640);
  Object.assign(page.getByTestId('agent-thread-frame').element().style, {
    width: '320px',
    height: '640px',
  });
  expect(card.element().getBoundingClientRect().width).toBeLessThanOrEqual(320);
  expect(textSizes()).toEqual(inAWideWindow);
  const transcript = page.getByTestId('agent-thread-transcript').element();
  for (const part of [card.element(), ...card.element().children]) {
    expect(overflow(part)).toBeLessThanOrEqual(0);
  }
  expect(transcript.scrollWidth - transcript.clientWidth).toBeLessThanOrEqual(0);

  await emulateForcedColors('light');

  const { borderTopColor, borderTopStyle, borderTopWidth, backgroundColor } = getComputedStyle(
    card.element(),
  );
  expect(borderTopStyle).toBe('solid');
  expect(Number.parseFloat(borderTopWidth)).toBeGreaterThan(0);
  expect(borderTopColor).not.toBe(backgroundColor);
});
