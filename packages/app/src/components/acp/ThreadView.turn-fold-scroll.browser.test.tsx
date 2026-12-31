import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { screen, within } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import {
  connectThreads,
  echoThread,
  leaveFocusOnNothing,
  receive,
  renderThread,
  resetThreadView,
  shiftTabTo,
} from './thread-view-socket.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

afterEach(resetThreadView);

const NOW = new Date('2026-12-17T12:00:00Z').getTime();
const CHAT_PANEL = { height: 720, width: 400 };
const QUIET_FRAMES = 3;
const MAX_SETTLE_FRAMES = 120;

function userMessage(content: string, ts: number): ThreadEvent {
  return { kind: 'user_message', content, ts };
}

function toolCall(
  toolCallId: string,
  title: string,
  ts: number,
  status: 'completed' | 'pending' = 'completed',
  output?: string,
): ThreadEvent {
  return {
    kind: 'session_update',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title,
      kind: 'read',
      status,
      ...(output === undefined
        ? {}
        : { content: [{ type: 'content', content: { type: 'text', text: output } }] }),
    },
    ts,
  };
}

function reply(messageId: string, text: string, ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } },
    ts,
  };
}

function finishedTurn(prompt: string, body: ThreadEvent[], ts: number): ThreadEvent[] {
  return [
    userMessage(prompt, ts),
    { kind: 'turn_started', ts: ts + 1 },
    ...body,
    { kind: 'turn_ended', stopReason: 'end_turn', ts: ts + 60_000 },
    { kind: 'status', status: 'ready', ts: ts + 60_000 },
  ];
}

function lonePairs(prefix: string, count: number, ts: number): ThreadEvent[] {
  return Array.from({ length: count }, (_, index) => [
    toolCall(`${prefix}-read-${index}`, `Read ${prefix}-notes-${index}.md`, ts + index * 2_000),
    reply(
      `${prefix}-note-${index}`,
      `Checked ${prefix} note ${index}.`,
      ts + index * 2_000 + 1_000,
    ),
  ]).flat();
}

function liveThread(
  history: ThreadEvent[],
  panel = CHAT_PANEL,
): (events: ThreadEvent[]) => Promise<void> {
  const info = echoThread({ status: 'ready' });
  connectThreads([info]);
  const client = getAgentThreadClient();
  client.receiveServerFrame(
    JSON.stringify({
      op: 'subscribed',
      threadId: info.threadId,
      fromSeq: 0,
      info: { ...info, lastSeq: history.length - 1 },
    }),
  );
  client.receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: info.threadId, fromSeq: 0, events: history }),
  );
  renderThread(info.threadId, true, undefined, panel);
  let seq = history.length;
  return async (events) => {
    await receive({ op: 'events', threadId: info.threadId, fromSeq: seq, events });
    seq += events.length;
  };
}

function transcript(): HTMLElement {
  return screen.getByTestId('agent-thread-transcript');
}

function userMessageNamed(content: string): HTMLElement {
  const match = screen
    .getAllByTestId('agent-thread-user-message')
    .find((message) => message.textContent?.includes(content));
  if (match === undefined) throw new Error(`no user message reading "${content}"`);
  return match;
}

function firstTurnEndLine(): HTMLElement {
  const [line] = screen.getAllByTestId('agent-thread-turn-end');
  if (line === undefined) throw new Error('no turn end line');
  return line;
}

function offsetInTranscript(element: HTMLElement): { top: number; bottom: number; height: number } {
  const viewport = transcript().getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return {
    top: box.top - viewport.top,
    bottom: box.bottom - viewport.top,
    height: viewport.height,
  };
}

function nextAnimationFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function settle(target: () => HTMLElement): Promise<void> {
  let previous = '';
  let quiet = 0;
  for (let frame = 0; frame < MAX_SETTLE_FRAMES; frame += 1) {
    await nextAnimationFrame();
    const current = `${transcript().scrollTop}:${target().getBoundingClientRect().top}`;
    const scrollsByItself = transcript().hasAttribute('data-autoscrolling');
    quiet = current === previous && !scrollsByItself ? quiet + 1 : 0;
    previous = current;
    if (quiet >= QUIET_FRAMES) return;
  }
  throw new Error(`the transcript kept scrolling for ${MAX_SETTLE_FRAMES} frames`);
}

async function wheelAndSettle(deltaY: number, target: () => HTMLElement): Promise<void> {
  const from = transcript().scrollTop;
  await userEvent.wheel(transcript(), { delta: { y: deltaY } });
  for (let frame = 0; Math.sign(transcript().scrollTop - from) !== Math.sign(deltaY); frame += 1) {
    if (frame >= MAX_SETTLE_FRAMES) {
      throw new Error(
        `the transcript did not move with a ${deltaY} px wheel in ${MAX_SETTLE_FRAMES} frames`,
      );
    }
    await nextAnimationFrame();
  }
  await settle(target);
}

function expectInsideTranscript(element: HTMLElement, moment: string): void {
  const { top, bottom, height } = offsetInTranscript(element);
  const where = `${moment}, it spans ${Math.round(top)} to ${Math.round(bottom)} px of a ${Math.round(height)} px transcript`;
  expect(top, where).toBeGreaterThanOrEqual(0);
  expect(bottom, where).toBeLessThanOrEqual(height);
}

async function activate(element: HTMLElement, via: 'pointer' | 'keyboard'): Promise<void> {
  if (via === 'pointer') {
    await userEvent.click(element);
    return;
  }
  element.focus();
  await userEvent.keyboard('{Enter}');
}

test.for([{ steps: 0 }, { steps: 1 }, { steps: 3 }, { steps: 6 }])(
  'a queued message drained at a turn end lands where a sent message lands (folded steps: $steps)',
  async ({ steps }) => {
    const start = NOW - 3_600_000;
    const deliver = liveThread(
      finishedTurn('Check every note', lonePairs('first', 2, start + 10), start),
    );
    await deliver(
      finishedTurn('Tidy the notes', lonePairs('tidy', 2, start + 200_010), start + 200_000),
    );
    await settle(() => userMessageNamed('Tidy the notes'));

    const sentAt = start + 600_000;
    await deliver([
      userMessage('Second', sentAt),
      { kind: 'turn_started', ts: sentAt + 1 },
      { kind: 'status', status: 'running', ts: sentAt + 1 },
    ]);
    await settle(() => userMessageNamed('Second'));
    const sentOffset = offsetInTranscript(userMessageNamed('Second')).top;

    await deliver([
      reply('second-start', 'Looking at the second batch.', sentAt + 10),
      ...lonePairs('second', steps, sentAt + 20),
    ]);
    await settle(() => userMessageNamed('Second'));

    const drainedAt = sentAt + 60_000;
    await deliver([
      { kind: 'turn_ended', stopReason: 'end_turn', ts: drainedAt },
      userMessage('Third', drainedAt + 1),
      { kind: 'turn_started', ts: drainedAt + 2 },
      { kind: 'status', status: 'running', ts: drainedAt + 2 },
    ]);
    await settle(() => userMessageNamed('Third'));

    const drainedOffset = offsetInTranscript(userMessageNamed('Third')).top;
    expect(
      Math.abs(drainedOffset - sentOffset),
      `the drained message sits ${Math.round(drainedOffset)} px from the transcript top; a sent message sat at ${Math.round(sentOffset)} px`,
    ).toBeLessThanOrEqual(2);
  },
);

async function sendAfterEarlierTurns(): Promise<{
  deliver: (events: ThreadEvent[]) => Promise<void>;
  sentAt: number;
}> {
  const start = NOW - 3_600_000;
  const deliver = liveThread([
    ...finishedTurn('Check every note', lonePairs('first', 6, start + 10), start),
    ...finishedTurn('Tidy the notes', lonePairs('tidy', 6, start + 200_010), start + 200_000),
  ]);
  await settle(() => userMessageNamed('Tidy the notes'));
  const sentAt = start + 600_000;
  await deliver([
    userMessage('Second', sentAt),
    { kind: 'turn_started', ts: sentAt + 1 },
    { kind: 'status', status: 'running', ts: sentAt + 1 },
  ]);
  await settle(() => userMessageNamed('Second'));
  return { deliver, sentAt };
}

test.for([{ steps: 0 }, { steps: 2 }])(
  'a turn ending in a chat opened with earlier turns keeps its message in view (steps: $steps)',
  async ({ steps }) => {
    const { deliver, sentAt } = await sendAfterEarlierTurns();
    await deliver([
      reply('second-start', 'Looking at the second batch.', sentAt + 10),
      ...lonePairs('second', steps, sentAt + 20),
    ]);
    await settle(() => userMessageNamed('Second'));
    expectInsideTranscript(userMessageNamed('Second'), 'The sent message while its turn runs');

    await deliver([
      { kind: 'turn_ended', stopReason: 'end_turn', ts: sentAt + 60_000 },
      { kind: 'status', status: 'ready', ts: sentAt + 60_000 },
    ]);
    await settle(() => userMessageNamed('Second'));
    expect(screen.getAllByTestId('agent-thread-turn-end')).toHaveLength(3);
    expectInsideTranscript(userMessageNamed('Second'), 'The sent message after its turn ended');
  },
);

test('a permission prompt opened and answered mid-turn keeps the turn message in view', async () => {
  const { deliver, sentAt } = await sendAfterEarlierTurns();
  await deliver([
    reply('second-start', 'Running the linter first.', sentAt + 10),
    toolCall('lint', 'Run the linter', sentAt + 20, 'pending'),
    {
      kind: 'permission_request',
      requestId: 'approve-lint',
      toolCall: { toolCallId: 'lint' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      ts: sentAt + 30,
    },
  ]);
  await settle(() => userMessageNamed('Second'));
  expectInsideTranscript(userMessageNamed('Second'), 'The sent message once the prompt shows');

  await deliver([{ kind: 'status', status: 'awaiting_permission', ts: sentAt + 31 }]);
  await settle(() => userMessageNamed('Second'));
  expect(screen.getByTestId('agent-thread-awaiting-permission')).toBeTruthy();
  expectInsideTranscript(userMessageNamed('Second'), 'The sent message while the prompt waits');

  await deliver([
    {
      kind: 'permission_resolved',
      requestId: 'approve-lint',
      optionId: 'allow',
      auto: false,
      ts: sentAt + 40,
    },
    { kind: 'status', status: 'running', ts: sentAt + 40 },
  ]);
  await settle(() => userMessageNamed('Second'));
  expect(screen.getByTestId('agent-thread-working')).toBeTruthy();
  expectInsideTranscript(
    userMessageNamed('Second'),
    'The sent message after the prompt is answered',
  );
});

test.for([
  { focus: 'stays on a step of the turn', leftFirst: false },
  { focus: 'left a step for the composer, then for nothing', leftFirst: true },
])(
  'a reader scrolled up to an earlier turn keeps their place when focus $focus and the turn folds',
  async ({ leftFirst }) => {
    onTestFinished(() => commands.parkPointerOutsideViewport());
    const start = NOW - 3_600_000;
    const deliver = liveThread(
      ['Check every note', 'Tidy the notes', 'Sort the notes', 'File the notes'].flatMap(
        (prompt, turn) =>
          finishedTurn(
            prompt,
            lonePairs(`turn${turn}`, 6, start + turn * 200_000 + 10),
            start + turn * 200_000,
          ),
      ),
    );
    const sentAt = start + 1_000_000;
    await deliver([
      userMessage('Read the three logs', sentAt),
      { kind: 'turn_started', ts: sentAt + 1 },
      { kind: 'status', status: 'running', ts: sentAt + 1 },
      reply('logs-start', 'Reading the three logs now.', sentAt + 10),
      toolCall('build-log', 'Read build.log', sentAt + 20),
      toolCall('test-log', 'Read test.log', sentAt + 30),
      toolCall('lint-log', 'Read lint.log', sentAt + 40),
    ]);
    await settle(transcript);
    const composer = screen.getByRole('textbox');
    await userEvent.click(composer);
    const runToggle = screen.getByTestId('agent-thread-step-run-toggle');
    await shiftTabTo(runToggle);
    if (leftFirst) {
      await userEvent.click(composer);
      await leaveFocusOnNothing();
    }

    await wheelAndSettle(-(transcript().scrollTop - 100), transcript);
    const scrolledTo = transcript().scrollTop;
    expect(scrolledTo).toBeLessThan(200);
    expect(offsetInTranscript(runToggle).top).toBeGreaterThan(offsetInTranscript(runToggle).height);
    expect(document.activeElement).toBe(leftFirst ? document.body : runToggle);

    await deliver([
      reply('logs-end', 'The test log shows one failing case.', sentAt + 50),
      { kind: 'turn_ended', stopReason: 'end_turn', ts: sentAt + 60_000 },
      { kind: 'status', status: 'ready', ts: sentAt + 60_000 },
    ]);
    await settle(transcript);

    expect(runToggle.isConnected).toBe(false);
    expect(document.activeElement).toBe(
      leftFirst ? document.body : screen.getAllByTestId('agent-thread-turn-end').at(-1),
    );
    expect(
      Math.abs(transcript().scrollTop - scrolledTo),
      `the transcript moved from ${scrolledTo} px to ${transcript().scrollTop} px`,
    ).toBeLessThanOrEqual(2);
  },
);

const PLACES = { top: 0.05, middle: 0.5, bottom: 0.85 } as const;

function replies(prefix: string, count: number, ts: number): ThreadEvent[] {
  return Array.from({ length: count }, (_, index) =>
    reply(`${prefix}-${index}`, `The ${prefix} point ${index} for the notes.`, ts + index),
  );
}

function foldableEndLine(): HTMLElement {
  return screen.getByRole('button', { name: /^Worked for/ });
}

async function expectStillAt(
  line: HTMLElement,
  top: number,
  moment: string,
  name = 'end line',
): Promise<void> {
  await settle(() => line);
  const now = offsetInTranscript(line).top;
  expect(
    Math.abs(now - top),
    `${moment}, the ${name} moved from ${Math.round(top)} px to ${Math.round(now)} px`,
  ).toBeLessThanOrEqual(2);
}

function expectStepsBelow(line: HTMLElement, prompt: string, promptTop: number): void {
  const firstStep = screen.getAllByTestId('agent-thread-tool-call').at(0);
  if (firstStep === undefined) throw new Error('the unfolded turn shows no step');
  expect(offsetInTranscript(firstStep).top).toBeGreaterThanOrEqual(
    offsetInTranscript(line).bottom - 1,
  );
  expect(
    Math.abs(offsetInTranscript(userMessageNamed(prompt)).top - promptTop),
    'the prompt above the end line stays where it was',
  ).toBeLessThanOrEqual(2);
}

test.for([
  { size: 'short', where: 'top', via: 'pointer' },
  { size: 'short', where: 'middle', via: 'keyboard' },
  { size: 'short', where: 'bottom', via: 'pointer' },
  { size: 'tall', where: 'top', via: 'keyboard' },
  { size: 'tall', where: 'middle', via: 'pointer' },
  { size: 'tall', where: 'bottom', via: 'keyboard' },
] as const)(
  'a $size earlier turn unfolded and folded by $via keeps its end line still at the $where of the transcript',
  async ({ size, where, via }) => {
    onTestFinished(() => commands.parkPointerOutsideViewport());
    const start = NOW - 3_600_000;
    const deliver = liveThread([
      ...finishedTurn('Say hello', replies('hello', 12, start + 10), start),
      ...finishedTurn(
        'Check every note',
        lonePairs('first', size === 'tall' ? 30 : 6, start + 100_010),
        start + 100_000,
      ),
    ]);
    await deliver(
      finishedTurn('Summarise the notes', replies('summary', 20, start + 300_010), start + 300_000),
    );
    await settle(foldableEndLine);
    await deliver(
      finishedTurn(
        'Thanks',
        [reply('thanks', 'You are welcome.', start + 500_010)],
        start + 500_000,
      ),
    );
    await settle(foldableEndLine);

    await wheelAndSettle(-100, foldableEndLine);
    const placed = offsetInTranscript(foldableEndLine());
    transcript().scrollTop += placed.top - placed.height * PLACES[where];
    await settle(foldableEndLine);
    const line = foldableEndLine();
    const before = offsetInTranscript(line);
    expect(
      Math.abs(before.top - before.height * PLACES[where]),
      `the end line starts at ${Math.round(before.top)} px of a ${Math.round(before.height)} px transcript`,
    ).toBeLessThanOrEqual(2);
    expect(line.getAttribute('aria-expanded')).toBe('false');
    const promptTop = offsetInTranscript(userMessageNamed('Check every note')).top;

    await activate(line, via);
    expect(line.getAttribute('aria-expanded')).toBe('true');
    await expectStillAt(line, before.top, 'After unfolding');
    expectStepsBelow(line, 'Check every note', promptTop);
    if (via === 'keyboard') expect(document.activeElement).toBe(line);

    await activate(line, via);
    expect(line.getAttribute('aria-expanded')).toBe('false');
    await expectStillAt(line, before.top, 'After folding again');
    await expect.poll(() => screen.queryAllByTestId('agent-thread-tool-call')).toHaveLength(0);
  },
);

test.for([{ via: 'pointer' as const }, { via: 'keyboard' as const }])(
  'the turn that just ended, unfolded and folded by $via without scrolling, keeps its end line still',
  async ({ via }) => {
    onTestFinished(() => commands.parkPointerOutsideViewport());
    const start = NOW - 3_600_000;
    const deliver = liveThread(finishedTurn('Say hello', replies('hello', 12, start + 10), start));
    await settle(transcript);
    const sentAt = start + 600_000;
    await deliver([
      userMessage('Check every note', sentAt),
      { kind: 'turn_started', ts: sentAt + 1 },
      { kind: 'status', status: 'running', ts: sentAt + 1 },
      ...lonePairs('first', 6, sentAt + 10),
    ]);
    await settle(() => userMessageNamed('Check every note'));
    await deliver([
      { kind: 'turn_ended', stopReason: 'end_turn', ts: sentAt + 60_000 },
      { kind: 'status', status: 'ready', ts: sentAt + 60_000 },
    ]);
    await settle(foldableEndLine);
    const line = foldableEndLine();
    if (via === 'keyboard') {
      await userEvent.click(screen.getByRole('textbox'));
      await shiftTabTo(line);
      await settle(() => line);
    }
    const before = offsetInTranscript(line);
    expectInsideTranscript(line, 'The end line once its turn folds');
    const promptTop = offsetInTranscript(userMessageNamed('Check every note')).top;
    const press = async () => {
      if (via === 'pointer') await userEvent.click(line);
      else await userEvent.keyboard('{Enter}');
    };

    await press();
    expect(line.getAttribute('aria-expanded')).toBe('true');
    await expectStillAt(line, before.top, 'After unfolding');
    expectStepsBelow(line, 'Check every note', promptTop);

    await press();
    expect(line.getAttribute('aria-expanded')).toBe('false');
    await expect.poll(() => screen.queryAllByTestId('agent-thread-turn-steps')).toHaveLength(0);
    await expectStillAt(line, before.top, 'After folding again');
  },
);

function logBatches(count: number, ts: number): ThreadEvent[] {
  return Array.from({ length: count }, (_, batch) => {
    const at = ts + batch * 10_000;
    return [
      reply(`scan-${batch}`, `Scanning log batch ${batch}.`, at),
      toolCall(`index-${batch}`, `Read batch-${batch}/index.md`, at + 1_000),
      toolCall(`head-${batch}`, `Read batch-${batch}/head.md`, at + 2_000),
      reply(`found-${batch}`, `Batch ${batch} has one warning.`, at + 3_000),
      toolCall(
        `warning-${batch}`,
        `Read batch-${batch}/warning.md`,
        at + 4_000,
        'completed',
        `Warning ${batch}: the disk is almost full.\nFree space: 2%.\nOldest file: batch-${batch}.log`,
      ),
    ];
  }).flat();
}

function batchControl(control: 'run line' | 'tool card', batch: number): HTMLElement {
  if (control === 'run line') {
    const toggle = screen.getAllByTestId('agent-thread-step-run-toggle')[batch];
    if (toggle === undefined) throw new Error(`no run line for batch ${batch}`);
    return toggle;
  }
  const header = screen
    .getAllByTestId('agent-thread-tool-call')
    [batch]?.querySelector<HTMLElement>('button[aria-expanded]');
  if (header === null || header === undefined) throw new Error(`no tool card for batch ${batch}`);
  return header;
}

test.for([{ control: 'run line' as const }, { control: 'tool card' as const }])(
  'an earlier $control in a long last turn, reached by Tab with no wheel input, stays still as Enter opens and closes it',
  async ({ control }) => {
    onTestFinished(() => commands.parkPointerOutsideViewport());
    const start = NOW - 3_600_000;
    const sentAt = start + 600_000;
    liveThread([
      ...finishedTurn('Say hello', replies('hello', 6, start + 10), start),
      userMessage('Check every log', sentAt),
      { kind: 'turn_started', ts: sentAt + 1 },
      { kind: 'status', status: 'running', ts: sentAt + 1 },
      ...logBatches(6, sentAt + 10),
    ]);
    await settle(transcript);
    const prompt = offsetInTranscript(userMessageNamed('Check every log'));
    expect(prompt.top, 'the sent message is pinned near the top').toBeLessThan(
      prompt.height * 0.25,
    );
    expect(
      offsetInTranscript(batchControl(control, 5)).top,
      'the last turn runs past the bottom of the transcript',
    ).toBeGreaterThan(prompt.height);

    await userEvent.click(screen.getByRole('textbox'));
    const target = batchControl(control, 2);
    await shiftTabTo(target);
    await settle(() => target);
    expectInsideTranscript(target, `The ${control} once Tab reaches it`);
    expect(target.getAttribute('aria-expanded')).toBe('false');
    const before = offsetInTranscript(target).top;

    await userEvent.keyboard('{Enter}');
    expect(target.getAttribute('aria-expanded')).toBe('true');
    await expectStillAt(target, before, 'After opening', control);
    expect(document.activeElement).toBe(target);

    await userEvent.keyboard('{Enter}');
    expect(target.getAttribute('aria-expanded')).toBe('false');
    await expectStillAt(target, before, 'After closing', control);
    expect(document.activeElement).toBe(target);
  },
);

function buildLog(lines: number): string {
  return Array.from(
    { length: lines },
    (_, index) => `step ${index}: compiled module-${index}.ts`,
  ).join('\n');
}

test.for([
  { toggled: 'no card', lines: 6, earlier: 0 },
  { toggled: 'a card that stays inside the transcript', lines: 6, earlier: 0 },
  { toggled: 'a card that opens past the bottom of the transcript', lines: 60, earlier: 8 },
])(
  'a reader at the end of a live turn who opened and closed $toggled by pointer still sees the reply as it grows',
  async ({ toggled, lines, earlier }) => {
    onTestFinished(() => commands.parkPointerOutsideViewport());
    const sentAt = NOW - 600_000;
    const deliver = liveThread([
      userMessage('Check the build log', sentAt),
      { kind: 'turn_started', ts: sentAt + 1 },
      { kind: 'status', status: 'running', ts: sentAt + 1 },
      ...replies('scan', earlier, sentAt + 2),
      toolCall('build-log', 'Read build.log', sentAt + 1_000, 'completed', buildLog(lines)),
    ]);
    await settle(transcript);
    expect(
      transcript().scrollHeight,
      'the live turn fits inside the transcript before the reply grows',
    ).toBeLessThanOrEqual(transcript().clientHeight);
    if (toggled !== 'no card') {
      const card = screen.getByTestId('agent-thread-tool-call');
      const header = card.querySelector<HTMLElement>('button[aria-expanded]');
      if (header === null) throw new Error('the build log card has no header toggle');
      await userEvent.click(header);
      expect(header.getAttribute('aria-expanded')).toBe('true');
      await settle(() => header);
      const opened = offsetInTranscript(card);
      expect(
        opened.bottom <= opened.height,
        'whether the opened card ends inside the transcript',
      ).toBe(earlier === 0);
      await userEvent.click(header);
      expect(header.getAttribute('aria-expanded')).toBe('false');
      await settle(() => header);
      expectInsideTranscript(card, 'The closed card');
    }

    await deliver(replies('build', 30, sentAt + 2_000));
    const latest = () => {
      const match = screen
        .getAllByTestId('agent-thread-agent-message')
        .find((message) => message.textContent?.includes('The build point 29 for the notes.'));
      if (match === undefined) throw new Error('the latest reply is not shown');
      return match;
    };
    await settle(latest);

    expect(
      transcript().scrollHeight,
      'the reply grew past the bottom of the transcript',
    ).toBeGreaterThan(transcript().clientHeight * 1.5);
    expectInsideTranscript(latest(), 'The latest reply once the reply grows');
  },
);

test('a tool card opened and closed under a just-sent message, with room left below, keeps its header still', async () => {
  onTestFinished(() => commands.parkPointerOutsideViewport());
  const { deliver, sentAt } = await sendAfterEarlierTurns();
  await deliver([
    reply('second-start', 'Reading the build log.', sentAt + 10),
    toolCall('build-log', 'Read build.log', sentAt + 20, 'completed', buildLog(4)),
  ]);
  await settle(() => userMessageNamed('Second'));
  const card = screen.getByTestId('agent-thread-tool-call');
  const header = card.querySelector<HTMLElement>('button[aria-expanded]');
  if (header === null) throw new Error('the build log card has no header toggle');
  const prompt = offsetInTranscript(userMessageNamed('Second'));
  expect(prompt.top, 'the sent message is pinned near the top').toBeLessThan(prompt.height * 0.25);
  expect(transcript().scrollTop, 'earlier turns sit above the sent message').toBeGreaterThan(0);
  const before = offsetInTranscript(header).top;

  await userEvent.click(header);
  expect(header.getAttribute('aria-expanded')).toBe('true');
  await expectStillAt(header, before, 'After opening', 'card header');
  expect(
    offsetInTranscript(card).bottom,
    'the opened card still leaves room below it',
  ).toBeLessThan(prompt.height * 0.75);

  await userEvent.click(header);
  expect(header.getAttribute('aria-expanded')).toBe('false');
  await expectStillAt(header, before, 'After closing', 'card header');
});

test.for([{ via: 'pointer' as const }, { via: 'keyboard' as const }])(
  'Show less pressed by $via at the end of an output taller than the transcript keeps the card and its toggle in view',
  async ({ via }) => {
    onTestFinished(() => commands.parkPointerOutsideViewport());
    const start = NOW - 3_600_000;
    const sentAt = start + 600_000;
    liveThread([
      ...finishedTurn('Say hello', replies('hello', 6, start + 10), start),
      userMessage('Check the build log', sentAt),
      { kind: 'turn_started', ts: sentAt + 1 },
      { kind: 'status', status: 'running', ts: sentAt + 1 },
      toolCall('build-log', 'Read build.log', sentAt + 10, 'completed', buildLog(240)),
      ...replies('build', 4, sentAt + 2_000),
    ]);
    await settle(transcript);
    const card = screen.getByTestId('agent-thread-tool-call');
    const header = card.querySelector<HTMLElement>('button[aria-expanded]');
    if (header === null) throw new Error('the build log card has no header toggle');
    await userEvent.click(header);
    const toggle = await vi.waitFor(() => within(card).getByTestId('agent-thread-tool-show-all'));
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    await settle(() => toggle);
    expect(
      card.getBoundingClientRect().height,
      'the opened output is taller than the transcript',
    ).toBeGreaterThan(transcript().clientHeight * 2);

    await wheelAndSettle(-100, () => toggle);
    const placed = offsetInTranscript(toggle);
    transcript().scrollTop += placed.top - placed.height * PLACES.bottom;
    await settle(() => toggle);
    const before = offsetInTranscript(toggle).top;
    expect(
      Math.abs(before - placed.height * PLACES.bottom),
      `Show less starts at ${Math.round(before)} px`,
    ).toBeLessThanOrEqual(2);
    expect(toggle.textContent).toBe('Show less');

    await activate(toggle, via);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('Show all');
    await expectStillAt(toggle, before, 'After Show less', 'Show all toggle');
    expectInsideTranscript(card, 'The collapsed card');
    if (via === 'keyboard') expect(document.activeElement).toBe(toggle);
  },
);

test('a message sent into a turn stays in view after the turn ends, with the steps on each side folded under its one end line', async () => {
  onTestFinished(() => commands.parkPointerOutsideViewport());
  const start = NOW - 3_600_000;
  liveThread(
    finishedTurn(
      'Check every note',
      [
        toolCall('before-read', 'Read before-steer.md', start + 10),
        userMessage('Only the tidy notes', start + 20),
        toolCall('after-read', 'Read after-steer.md', start + 30),
        reply('done', 'Done with the tidy notes.', start + 40),
      ],
      start,
    ),
  );
  await settle(() => userMessageNamed('Only the tidy notes'));

  expect(screen.getAllByTestId('agent-thread-turn-end')).toHaveLength(1);
  expect(firstTurnEndLine().getAttribute('aria-expanded')).toBe('false');
  expectInsideTranscript(userMessageNamed('Only the tidy notes'), 'The steer in the folded turn');
  expect(screen.queryByText(/before-steer\.md/)).toBeNull();
  expect(screen.queryByText(/after-steer\.md/)).toBeNull();

  await activate(firstTurnEndLine(), 'pointer');
  await settle(() => userMessageNamed('Only the tidy notes'));

  const before = screen.getByText(/before-steer\.md/);
  const after = screen.getByText(/after-steer\.md/);
  const steer = userMessageNamed('Only the tidy notes');
  expect(before.compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(steer.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test('reopening a long running turn whose latest instruction is a steer lands on the steer', async () => {
  const start = NOW - 3_600_000;
  const sentAt = start + 600_000;
  liveThread([
    ...finishedTurn('Check every note', lonePairs('first', 2, start + 10), start),
    userMessage('Second', sentAt),
    { kind: 'turn_started', ts: sentAt + 1 },
    { kind: 'status', status: 'running', ts: sentAt + 1 },
    ...lonePairs('second', 16, sentAt + 10),
    userMessage('Only the tidy notes', sentAt + 40_000),
    ...lonePairs('steered', 2, sentAt + 41_000),
  ]);
  await settle(() => userMessageNamed('Only the tidy notes'));

  expectInsideTranscript(userMessageNamed('Only the tidy notes'), 'The steer on reopening');
});

test('text selected a little upward and then far down keeps the message it started in', async () => {
  liveThread(
    Array.from({ length: 60 }, (_, turn) => {
      const ts = NOW + turn * 120_000;
      return finishedTurn(
        `Question ${turn}`,
        [reply(`a-${turn}`, `First ${turn}`, ts), reply(`b-${turn}`, `Second ${turn}`, ts)],
        ts,
      );
    }).flat(),
  );
  const question = await screen.findByText('Question 20');
  const start = screen.getByText('First 20');
  await settle(transcript);
  await wheelAndSettle(-600, transcript);
  start.scrollIntoView({ block: 'center' });
  await settle(() => start);

  const viewport = transcript().getBoundingClientRect();
  const { left, top, height } = start.getBoundingClientRect();
  const above = question.getBoundingClientRect();
  onTestFinished(() => commands.mouse(['up']));
  await commands.mouse([
    { to: { x: left + 10, y: top + height / 2 } },
    'down',
    { to: { x: above.left + 10, y: above.top + above.height / 2 } },
    { to: { x: left + 1, y: viewport.bottom - 5 } },
  ]);
  await wheelAndSettle(5 * viewport.height, () => start);
  await commands.mouse([{ to: { x: left + 2, y: viewport.bottom - 5 } }, 'up']);

  expect(offsetInTranscript(start).bottom).toBeLessThan(-3 * viewport.height);
  const selected = window.getSelection()?.toString();
  expect(selected).toContain('Question 21');
  expect(selected).toMatch(/^\w*t 20\n/);
});

function distanceToEnd(): number {
  const { scrollHeight, scrollTop, clientHeight } = transcript();
  return scrollHeight - scrollTop - clientHeight;
}

async function askInPanel(height: number) {
  const start = NOW - 3_600_000;
  const deliver = liveThread(
    finishedTurn('Check every note', lonePairs('first', 3, start + 10), start),
    { ...CHAT_PANEL, height },
  );
  await settle(() => userMessageNamed('Check every note'));
  const sentAt = start + 600_000;
  await deliver([
    userMessage('Now tell me what you found', sentAt),
    { kind: 'turn_started', ts: sentAt + 1 },
    { kind: 'status', status: 'running', ts: sentAt + 1 },
  ]);
  await settle(() => userMessageNamed('Now tell me what you found'));
  const answer = async (from: number, to: number) => {
    for (let line = from; line <= to; line += 1) {
      const finding = `Finding ${line} of the review.`;
      await deliver([reply('findings', `${finding}\n\n`, sentAt + 10 + line)]);
      await expect.element(page.getByText(finding)).toBeInTheDocument();
      await settle(transcript);
    }
  };
  return { answer };
}

test.for([{ height: 300 }, { height: 720 }])(
  'an answer longer than a $height px chat stays in sight while it grows',
  async ({ height }) => {
    const { answer } = await askInPanel(height);
    await answer(1, 24);
    expect(transcript().scrollHeight).toBeGreaterThan(transcript().clientHeight * 1.5);
    expect(distanceToEnd()).toBeLessThanOrEqual(1);
    expect(transcript().textContent).toContain('Finding 24 of the review.');
  },
);

test('scrolling up in a low chat stops following the answer', async () => {
  const { answer } = await askInPanel(300);
  await answer(1, 12);
  await wheelAndSettle(-200, transcript);
  const readingAt = transcript().scrollTop;
  await answer(13, 24);
  expect(transcript().scrollTop).toBe(readingAt);
  expect(distanceToEnd()).toBeGreaterThan(200);
});

test('a question that goes out while its chat is hidden is still at the top when the chat is shown', async () => {
  const start = NOW - 3_600_000;
  const deliver = liveThread(
    finishedTurn('Check every note', lonePairs('first', 3, start + 10), start),
  );
  await settle(() => userMessageNamed('Check every note'));
  const tab = document.querySelector<HTMLElement>('[data-agent-thread-root]')?.parentElement;
  if (tab == null) throw new Error('no thread view is mounted');
  tab.style.display = 'none';
  await deliver([
    userMessage('Now the queued one', start + 600_000),
    { kind: 'turn_started', ts: start + 600_001 },
    ...lonePairs('second', 12, start + 600_010),
  ]);
  await nextAnimationFrame();
  await nextAnimationFrame();
  tab.style.removeProperty('display');
  await settle(() => userMessageNamed('Now the queued one'));
  expectInsideTranscript(userMessageNamed('Now the queued one'), 'once shown');
});
