import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { MIN_SPLIT_PANE_WIDTH } from '@/components/agents-split-layout';
import { getComposerDraft, setComposerDraftDoc } from '@/components/composer-draft-store';
import { composerDocOf } from '@/editor/composer-mention/composer-doc';
import { stepTallyOf, turnEndText } from '@/lib/acp/step-run-copy';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { dynamicActivate } from '@/lib/activate-locale';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { expectUnclippedFocus } from '../../../tests/foundation/unclipped-focus.test-helper';
import { AgentMarkdown } from './AgentMarkdown';
import {
  connectThreads,
  echoThread,
  leaveFocusOnNothing,
  mountThread,
  receive,
  renderThread,
  resetThreadView,
  shiftTabTo,
} from './thread-view-socket.test-helper';

vi.mock(import('./AgentMarkdown'), { spy: true });
vi.mock(import('@/lib/acp/step-run-copy'), { spy: true });

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

afterEach(resetThreadView);

const NOW = new Date('2026-12-17T12:00:00Z').getTime();

function turnStarted(content: string, ts: number): ThreadEvent[] {
  return [
    { kind: 'user_message', content, ts: ts - 1 },
    { kind: 'turn_started', ts },
  ];
}

function toolCall(
  toolCallId: string,
  kind: 'execute' | 'edit' | 'read',
  title: string,
  status: 'pending' | 'in_progress' | 'completed' | 'failed',
  ts: number,
  output?: string,
  rawInput?: Record<string, unknown>,
): ThreadEvent {
  return {
    kind: 'session_update',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId,
      title,
      kind,
      status,
      ...(output === undefined
        ? {}
        : { content: [{ type: 'content', content: { type: 'text', text: output } }] }),
      ...(rawInput === undefined ? {} : { rawInput }),
    },
    ts,
  };
}

function thought(messageId: string, text: string, ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: {
      sessionUpdate: 'agent_thought_chunk',
      messageId,
      content: { type: 'text', text },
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

function turnEnded(stopReason: 'end_turn' | 'cancelled', ts: number): ThreadEvent[] {
  return [
    { kind: 'turn_ended', stopReason, ts },
    { kind: 'status', status: 'ready', ts },
  ];
}

function workedTurn(ts: number): ThreadEvent[] {
  return [
    ...turnStarted('Tidy the grid scripts', ts),
    thought('plan', 'Start with the grid script.', ts + 1_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', ts + 2_000),
    toolCall('notes', 'edit', 'Edit notes.md', 'completed', ts + 3_000),
    reply('progress', 'The grid runs; tidying the notes next.', ts + 4_000),
    toolCall('lint', 'execute', 'pnpm lint', 'completed', ts + 6_000, 'No lint errors.'),
    reply('final', 'Done: the grid scripts are tidy.', ts + 7_000),
  ];
}

function endLine(): HTMLElement {
  return screen.getByTestId('agent-thread-turn-end');
}

async function unfoldTurn(): Promise<void> {
  await userEvent.click(endLine());
  await expect
    .element(page.getByTestId('agent-thread-turn-steps'))
    .toHaveAttribute('style', expect.stringContaining('--collapsible-panel-height: auto'));
}

function endLines(): HTMLElement[] {
  return screen.queryAllByTestId('agent-thread-turn-end');
}

function runLabels(): string[] {
  return screen
    .queryAllByTestId('agent-thread-step-run-label')
    .map((label) => label.textContent ?? '');
}

function toolTitles(): string[] {
  return screen.queryAllByTestId('agent-thread-tool-title').map((title) => title.textContent ?? '');
}

function inOrder(nodes: Node[]): boolean {
  return nodes.every(
    (node, index) =>
      index === 0 ||
      ((nodes[index - 1] as Node).compareDocumentPosition(node) &
        Node.DOCUMENT_POSITION_FOLLOWING) !==
        0,
  );
}

function replyNamed(text: string): HTMLElement {
  const match = screen
    .getAllByTestId('agent-thread-agent-message')
    .find((message) => message.textContent?.includes(text));
  if (match === undefined) throw new Error(`no agent reply shows "${text}"`);
  return match;
}

function stepRows(): HTMLElement[] {
  return [
    ...screen.queryAllByTestId('agent-thread-step-run'),
    ...screen.queryAllByTestId('agent-thread-tool-call'),
    ...screen.queryAllByTestId('agent-thread-thought-toggle'),
  ];
}

test('a completed turn folds its steps and progress updates behind its end line and keeps the final reply below it', () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...workedTurn(NOW - 60_000),
    ...turnEnded('end_turn', NOW - 50_000),
  ]);

  expect(stepRows()).toEqual([]);
  expect(screen.queryByText('The grid runs; tidying the notes next.')).toBeNull();
  expect(screen.getByText('Tidy the grid scripts').checkVisibility()).toBe(true);
  expect(screen.getByText('Done: the grid scripts are tidy.').checkVisibility()).toBe(true);
  expect(screen.getAllByTestId('agent-thread-turn-end')).toHaveLength(1);
  expect(
    inOrder([
      screen.getByText('Tidy the grid scripts'),
      endLine(),
      screen.getByText('Done: the grid scripts are tidy.'),
    ]),
  ).toBe(true);
  expect(endLine().textContent).toBe('Worked for 10s');
  expect(
    within(screen.getByTestId('agent-thread-transcript')).getByRole('button', {
      name: 'Worked for 10s',
      expanded: false,
    }),
  ).toBe(endLine());
});

test('activating a folded turn shows its steps in place, and activating it again hides them', async () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...workedTurn(NOW - 60_000),
    ...turnEnded('end_turn', NOW - 50_000),
  ]);

  await userEvent.click(endLine());

  expect(endLine().getAttribute('aria-expanded')).toBe('true');
  expect(runLabels()).toEqual(['Ran 1 command and edited 1 file']);
  expect(toolTitles()).toEqual(['pnpm lint']);
  expect(
    inOrder([
      screen.getByText('Tidy the grid scripts'),
      endLine(),
      screen.getByTestId('agent-thread-step-run'),
      screen.getByText('The grid runs; tidying the notes next.'),
      screen.getByTestId('agent-thread-tool-call'),
      screen.getByText('Done: the grid scripts are tidy.'),
    ]),
  ).toBe(true);

  await userEvent.click(endLine());

  expect(endLine().getAttribute('aria-expanded')).toBe('false');
  await expect.poll(stepRows).toEqual([]);
  expect(screen.queryByText('The grid runs; tidying the notes next.')).toBeNull();
  expect(screen.getByText('Done: the grid scripts are tidy.').checkVisibility()).toBe(true);
});

test.for([
  {
    turn: 'an interrupted turn',
    status: 'ready',
    ending: turnEnded('cancelled', NOW - 50_000),
    line: 'Interrupted after 10s',
  },
  {
    turn: 'a turn stopped because no window showed the chat',
    status: 'ready',
    ending: [
      {
        kind: 'turn_ended',
        stopReason: 'cancelled',
        unwatchedMs: 10 * 60_000,
        ts: NOW - 50_000,
      },
      { kind: 'status', status: 'ready', ts: NOW - 50_000 },
    ] satisfies ThreadEvent[],
    line: "Stopped because this chat wasn't open in any window for 10 minutes",
  },
  {
    turn: 'a failed turn',
    status: 'error',
    ending: [
      { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW - 50_000 },
      {
        kind: 'status',
        status: 'error',
        failure: { reason: 'prompt', agentMessage: 'the agent stopped' },
        ts: NOW - 49_950,
      },
    ] satisfies ThreadEvent[],
    line: 'Failed after 10s',
  },
] as const)(
  '$turn folds behind its own end line the same way',
  async ({ status, ending, line }) => {
    mountThread(echoThread({ status }), [...workedTurn(NOW - 60_000), ...ending]);

    expect(stepRows()).toEqual([]);
    expect(endLines().map((node) => node.textContent)).toEqual([line]);
    expect(screen.queryByText('The grid runs; tidying the notes next.')).toBeNull();
    expect(screen.getByText('Done: the grid scripts are tidy.').checkVisibility()).toBe(true);

    await userEvent.click(endLine());

    expect(endLine().getAttribute('aria-expanded')).toBe('true');
    expect(runLabels()).toEqual(['Ran 1 command and edited 1 file']);
    expect(toolTitles()).toEqual(['pnpm lint']);
  },
);

test('a failed turn keeps its failure notice in view while its steps are folded', () => {
  mountThread(echoThread({ status: 'error' }), [
    ...workedTurn(NOW - 60_000),
    { kind: 'turn_ended', stopReason: 'cancelled', ts: NOW - 50_000 },
    {
      kind: 'status',
      status: 'error',
      failure: { reason: 'prompt', agentMessage: 'the agent stopped' },
      ts: NOW - 49_950,
    },
  ]);

  expect(stepRows()).toEqual([]);
  expect(screen.getByTestId('agent-thread-notice').checkVisibility()).toBe(true);
  expect(endLine().getAttribute('aria-expanded')).toBe('false');
});

test('the turn in progress keeps its steps in view and folds only once it ends', async () => {
  const info = echoThread({ status: 'running' });
  const events = workedTurn(NOW - 60_000);
  mountThread(info, events);

  expect(runLabels()).toEqual(['Ran 1 command and edited 1 file']);
  expect(toolTitles()).toEqual(['pnpm lint']);
  expect(endLines()).toEqual([]);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: turnEnded('end_turn', NOW - 50_000),
  });

  expect(stepRows()).toEqual([]);
  expect(endLine().getAttribute('aria-expanded')).toBe('false');
  expect(replyNamed('Done: the grid scripts are tidy.').checkVisibility()).toBe(true);
});

test('a turn that only thought shows no thinking line once folded, and its thoughts come back unfolded', async () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...turnStarted('Which grid is faster?', NOW - 60_000),
    thought('first', 'Compare the two timings.', NOW - 59_000),
    thought('second', 'The small grid wins.', NOW - 55_000),
    reply('final', 'The small grid is faster.', NOW - 52_000),
    ...turnEnded('end_turn', NOW - 50_000),
  ]);

  expect(stepRows()).toEqual([]);
  expect(screen.getByText('The small grid is faster.').checkVisibility()).toBe(true);

  await userEvent.click(endLine());

  expect(runLabels()).toEqual(['Thought for 7s']);
});

test('an unanswered permission and the call it waits on stay in view with their ended turn folded', () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...turnStarted('Tidy the grid scripts', NOW - 60_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 59_000),
    toolCall('lint', 'execute', 'pnpm lint', 'pending', NOW - 58_000),
    {
      kind: 'permission_request',
      requestId: 'approve-lint',
      toolCall: { toolCallId: 'lint' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      ts: NOW - 57_000,
    },
    toolCall('notes', 'read', 'Read notes.md', 'completed', NOW - 56_000),
    ...turnEnded('cancelled', NOW - 50_000),
  ]);

  expect(toolTitles()).toEqual(['pnpm lint']);
  expect(stepRows()).toHaveLength(1);
  expect(endLine().getAttribute('aria-expanded')).toBe('false');
  const prompt = screen.getByTestId('agent-thread-permission');
  expect(prompt.checkVisibility()).toBe(true);
  expect(within(prompt).getByRole('button', { name: 'Allow' }).hasAttribute('disabled')).toBe(
    false,
  );
});

test('the end line is reached with Tab, toggles on Enter and on Space, and keeps focus', async () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...workedTurn(NOW - 60_000),
    ...turnEnded('end_turn', NOW - 50_000),
  ]);
  screen.getByTestId('agent-thread-transcript').focus();
  const reached: Element[] = [];
  for (let press = 0; press < 12 && document.activeElement !== endLine(); press += 1) {
    await userEvent.keyboard('{Tab}');
    if (document.activeElement !== null) reached.push(document.activeElement);
  }
  expect(reached).toContain(endLine());

  await userEvent.keyboard('{Enter}');
  expect(endLine().getAttribute('aria-expanded')).toBe('true');
  expect(runLabels()).toEqual(['Ran 1 command and edited 1 file']);
  expect(document.activeElement).toBe(endLine());

  await userEvent.keyboard(' ');
  expect(endLine().getAttribute('aria-expanded')).toBe('false');
  await expect.poll(stepRows).toEqual([]);
  expect(document.activeElement).toBe(endLine());
});

test('an ended turn with no steps keeps its end line as plain text', () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...turnStarted('Say hi', NOW - 60_000),
    reply('final', 'Hi!', NOW - 58_000),
    ...turnEnded('end_turn', NOW - 50_000),
  ]);

  expect(endLine().textContent).toBe('Worked for 10s');
  expect(endLine().closest('button')).toBeNull();
  expect(endLine().hasAttribute('aria-expanded')).toBe(false);
  expect(
    within(screen.getByTestId('agent-thread-transcript')).queryByRole('button', {
      name: 'Worked for 10s',
    }),
  ).toBeNull();
});

describe('failed calls on the end line', () => {
  withAppStylesheet();

  test.for([
    {
      where: 'inside a run',
      steps: [
        toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'failed', NOW - 58_000),
        toolCall('notes', 'edit', 'Edit notes.md', 'completed', NOW - 57_000),
      ],
    },
    {
      where: 'on its own',
      steps: [toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'failed', NOW - 58_000)],
    },
  ])(
    'a finished turn with a failed call $where says so on its end line folded and unfolded, and a turn without one does not',
    async ({ steps }) => {
      mountThread(echoThread({ status: 'ready' }), [
        ...turnStarted('Tidy the grid scripts', NOW - 60_000),
        ...steps,
        reply('first', 'The grid script failed.', NOW - 55_000),
        ...turnEnded('end_turn', NOW - 50_000),
        ...turnStarted('Now the lint config', NOW - 40_000),
        toolCall('config', 'read', 'Read .oxlintrc.json', 'completed', NOW - 39_000),
        reply('second', 'The lint config is fine.', NOW - 38_000),
        ...turnEnded('end_turn', NOW - 30_000),
      ]);
      const [failing, clean] = endLines();
      if (failing === undefined || clean === undefined) throw new Error('Expected two end lines');
      const failures = (line: HTMLElement) =>
        within(line).queryByTestId('agent-thread-turn-end-failed');

      expect(failing.getAttribute('aria-expanded')).toBe('false');
      expect(failing).toBe(
        screen.getByRole('button', { name: 'Worked for 10s 1 tool call failed', expanded: false }),
      );
      expect(failures(failing)?.textContent).toBe('1 tool call failed');
      expect(failures(failing)?.checkVisibility()).toBe(true);
      expect(failures(clean)).toBeNull();
      expect(clean.textContent).toBe('Worked for 10s');

      await userEvent.click(failing);

      expect(failing.getAttribute('aria-expanded')).toBe('true');
      expect(failing).toBe(
        screen.getByRole('button', { name: 'Worked for 10s 1 tool call failed', expanded: true }),
      );
      expect(failures(failing)?.textContent).toBe('1 tool call failed');
      expect(failures(failing)?.checkVisibility()).toBe(true);

      await userEvent.click(clean);

      expect(clean.getAttribute('aria-expanded')).toBe('true');
      expect(failures(clean)).toBeNull();
    },
  );

  test('in Russian at the narrowest split pane, the end line keeps its outcome whole and its failure count and chevron inside the pane', async () => {
    onTestFinished(() => dynamicActivate('en'));
    await dynamicActivate('ru');
    const info = echoThread({ status: 'ready' });
    connectThreads([info]);
    getAgentThreadClient().receiveServerFrame(
      JSON.stringify({
        op: 'events',
        threadId: info.threadId,
        fromSeq: 0,
        events: [
          ...turnStarted('Tidy the grid scripts', NOW - 60_000),
          toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'failed', NOW - 58_000),
          reply('first', 'The grid script failed.', NOW - 55_000),
          ...turnEnded('end_turn', NOW - 50_000),
        ],
      }),
    );
    renderThread(info.threadId, true, undefined, { height: 640, width: MIN_SPLIT_PANE_WIDTH });

    const line = endLine();
    const failures = within(line).getByTestId('agent-thread-turn-end-failed');
    const title = line.querySelector<HTMLElement>('[data-slot="trace-title"]');
    const chevron = line.querySelector<HTMLElement>('[data-slot="trace-icon"]');
    if (title === null || chevron === null) throw new Error('Expected a title and a chevron');
    const count = document.createTreeWalker(failures, NodeFilter.SHOW_TEXT).nextNode();
    if (count === null || count.parentElement === null) throw new Error('Expected count text');
    const digit = document.createRange();
    digit.setStart(count, 0);
    digit.setEnd(count, 1);
    const right = (node: Element | Range) => node.getBoundingClientRect().right;
    const pane = screen.getByTestId('agent-thread-frame');

    expect(failures.textContent).toBe('1 вызов инструмента завершился ошибкой');
    expect(title.textContent?.startsWith('Работал ')).toBe(true);
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
    expect(right(chevron)).toBeLessThanOrEqual(right(line) + 0.5);
    expect(right(failures)).toBeLessThanOrEqual(right(line) + 0.5);
    expect(right(line)).toBeLessThanOrEqual(right(pane) + 0.5);
    expect(right(chevron)).toBeLessThanOrEqual(right(pane) + 0.5);
    expect(right(failures)).toBeLessThanOrEqual(right(pane) + 0.5);
    expect(right(digit)).toBeLessThanOrEqual(right(count.parentElement) + 0.5);
  });

  test.for([
    ['en', 'completed'],
    ['en', 'failed'],
    ['ru', 'completed'],
    ['ru', 'failed'],
  ] as const)(
    'in %s at the narrowest split pane, the reason for an unwatched stop wraps and is whole, beside a step that %s',
    async ([locale, step]) => {
      onTestFinished(() => dynamicActivate('en'));
      await dynamicActivate(locale);
      const info = echoThread({ status: 'ready' });
      connectThreads([info]);
      getAgentThreadClient().receiveServerFrame(
        JSON.stringify({
          op: 'events',
          threadId: info.threadId,
          fromSeq: 0,
          events: [
            ...turnStarted('Tidy the grid scripts', NOW - 60_000),
            toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', step, NOW - 58_000),
            {
              kind: 'turn_ended',
              stopReason: 'cancelled',
              unwatchedMs: 10 * 60_000,
              ts: NOW - 50_000,
            },
            { kind: 'status', status: 'ready', ts: NOW - 50_000 },
          ],
        }),
      );
      renderThread(info.threadId, true, undefined, { height: 640, width: MIN_SPLIT_PANE_WIDTH });

      const line = endLine();
      const title = line.querySelector<HTMLElement>('[data-slot="trace-title"]');
      const chevron = line.querySelector<HTMLElement>('[data-slot="trace-icon"]');
      if (title === null || chevron === null) throw new Error('Expected a title and a chevron');
      const text = document.createRange();
      text.selectNodeContents(title);
      const shown = title.getBoundingClientRect();
      const needed = text.getBoundingClientRect();
      const pane = screen.getByTestId('agent-thread-frame').getBoundingClientRect();
      expect(text.getClientRects().length).toBeGreaterThan(1);
      expect(needed.right).toBeLessThanOrEqual(shown.right + 0.5);
      expect(needed.bottom).toBeLessThanOrEqual(shown.bottom + 0.5);
      expect(chevron.getBoundingClientRect().left).toBeGreaterThanOrEqual(shown.right);
      expect(chevron.getBoundingClientRect().right).toBeLessThanOrEqual(pane.right + 0.5);
      const failures = within(line).queryByTestId('agent-thread-turn-end-failed');
      expect(failures === null).toBe(step === 'completed');
      if (failures !== null) expect(failures.getBoundingClientRect().width).toBeGreaterThan(40);
    },
  );
});

test('each turn folds on its own, and a reopened chat shows every ended turn folded', async () => {
  const info = echoThread({ status: 'ready' });
  mountThread(info, [
    ...workedTurn(NOW - 60_000),
    ...turnEnded('end_turn', NOW - 50_000),
    ...turnStarted('Now the lint config', NOW - 40_000),
    toolCall('config', 'read', 'Read .oxlintrc.json', 'completed', NOW - 39_000),
    reply('second', 'The lint config is fine.', NOW - 38_000),
    ...turnEnded('end_turn', NOW - 30_000),
  ]);
  const [first, second] = endLines();
  if (first === undefined || second === undefined) throw new Error('Expected two end lines');

  await userEvent.click(first);

  expect(first.getAttribute('aria-expanded')).toBe('true');
  expect(second.getAttribute('aria-expanded')).toBe('false');
  expect(toolTitles()).toEqual(['pnpm lint']);

  cleanup();
  renderThread(info.threadId);

  expect(endLines().map((line) => line.getAttribute('aria-expanded'))).toEqual(['false', 'false']);
  expect(stepRows()).toEqual([]);
});

test.for([
  {
    step: 'a summary line',
    control: () => screen.getByTestId('agent-thread-step-run-toggle'),
  },
  {
    step: 'a lone call',
    control: () => within(screen.getByTestId('agent-thread-tool-call')).getAllByRole('button')[0],
  },
])('a turn that folds while focus is on $step hands focus to its end line', async ({ control }) => {
  const info = echoThread({ status: 'running' });
  const events = workedTurn(NOW - 60_000);
  mountThread(info, events);
  const runToggle = control();
  if (runToggle === undefined) throw new Error('Expected a control on the step');
  runToggle.focus();
  expect(document.activeElement).toBe(runToggle);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: turnEnded('end_turn', NOW - 50_000),
  });

  expect(runToggle.isConnected).toBe(false);
  expect(document.activeElement).toBe(endLine());
});

test('a turn that folds while focus is on a link in a progress update hands focus to its end line', async () => {
  const info = echoThread({ status: 'running' });
  const start = NOW - 60_000;
  const events = [
    ...turnStarted('Tidy the grid scripts', start),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', start + 2_000),
    reply('progress', 'The grid runs; see [the notes](https://example.com/notes).', start + 4_000),
    toolCall('lint', 'execute', 'pnpm lint', 'completed', start + 6_000, 'No lint errors.'),
    reply('final', 'Done: the grid scripts are tidy.', start + 7_000),
  ];
  mountThread(info, events);
  const link = screen.getByRole('link', { name: 'the notes' });
  link.focus();
  expect(document.activeElement).toBe(link);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: turnEnded('end_turn', NOW - 50_000),
  });

  expect(link.isConnected).toBe(false);
  expect(document.activeElement).toBe(endLine());
});

test.for([{ rest: 'the composer', leave: (composer: HTMLElement) => composer }])(
  'a turn that folds after focus left its steps for $rest leaves focus where it is',
  async ({ leave }) => {
    const info = echoThread({ status: 'running' });
    const events = workedTurn(NOW - 60_000);
    mountThread(info, events);
    screen.getByTestId('agent-thread-step-run-toggle').focus();
    const composer = screen.getByRole('textbox');
    composer.focus();
    const resting = leave(composer);
    expect(document.activeElement).toBe(resting);

    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: events.length,
      events: turnEnded('end_turn', NOW - 50_000),
    });

    expect(stepRows()).toEqual([]);
    expect(document.activeElement).toBe(resting);
  },
);

test('a turn that folds after focus left its steps for the composer, then for nothing, leaves nothing focused', async () => {
  const info = echoThread({ status: 'running' });
  const events = workedTurn(NOW - 60_000);
  mountThread(info, events);
  const composer = screen.getByRole('textbox');
  await userEvent.click(composer);
  await shiftTabTo(screen.getByTestId('agent-thread-step-run-toggle'));
  await userEvent.click(composer);
  expect(document.activeElement).toBe(composer);
  await leaveFocusOnNothing();

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: turnEnded('end_turn', NOW - 50_000),
  });

  expect(stepRows()).toEqual([]);
  expect(endLine().getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(document.body);
  expect(document.querySelector(':focus-visible')).toBeNull();
});

test('a turn that folds while the window is in the background has focus on its end line when the window returns', async () => {
  const info = echoThread({ status: 'running' });
  const events = workedTurn(NOW - 60_000);
  mountThread(info, events);
  await userEvent.click(screen.getByRole('textbox'));
  const runToggle = screen.getByTestId('agent-thread-step-run-toggle');
  await shiftTabTo(runToggle);
  onTestFinished(() => window.focus());
  window.parent.focus();
  await vi.waitFor(() => expect(document.hasFocus()).toBe(false));

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: turnEnded('end_turn', NOW - 50_000),
  });
  expect(runToggle.isConnected).toBe(false);
  window.focus();
  await vi.waitFor(() => expect(document.hasFocus()).toBe(true));

  expect(document.activeElement).toBe(endLine());
});

describe('disclosures opened inside a run', () => {
  withAppStylesheet();

  test('a tool card, its input, its full output and a thought opened inside a run stay open each time its turn unfolds or its run re-expands', async () => {
    const info = echoThread({ status: 'running' });
    const buildLog = Array.from({ length: 80 }, (_, line) => `Built page ${line + 1}.`).join('\n');
    const events = [
      ...turnStarted('Build the site', NOW - 60_000),
      thought('plan', 'Start with the build.\n\nThen check the notes.', NOW - 59_500),
      toolCall('build', 'execute', 'pnpm build', 'completed', NOW - 59_000, buildLog, {
        cwd: '/srv/site-root',
      }),
      toolCall('notes', 'edit', 'Edit notes.md', 'completed', NOW - 58_000),
      reply('final', 'The site is built.', NOW - 57_000),
    ];
    mountThread(info, events);
    const runToggle = () => screen.getByTestId('agent-thread-step-run-toggle');
    const buildCard = () => screen.getByRole('button', { name: /pnpm build/ });
    const thoughtToggle = () => screen.getByTestId('agent-thread-thought-toggle');
    const inputToggle = () =>
      within(screen.getByTestId('agent-thread-tool-raw-input')).getByRole('button', {
        name: 'Input',
      });
    const showAll = () => screen.getByTestId('agent-thread-tool-show-all');
    const expectOpenedSteps = () => {
      expect(runToggle().getAttribute('aria-expanded')).toBe('true');
      expect(buildCard().getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByText(/Built page 80\./).checkVisibility()).toBe(true);
      expect(thoughtToggle().getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByText('Then check the notes.').checkVisibility()).toBe(true);
      expect(inputToggle().getAttribute('aria-expanded')).toBe('true');
      expect(
        within(screen.getByTestId('agent-thread-tool-raw-input'))
          .getByText(/site-root/)
          .checkVisibility(),
      ).toBe(true);
      expect(showAll().getAttribute('aria-expanded')).toBe('true');
      expect(showAll().textContent).toBe('Show less');
      expect(screen.getByTestId('agent-thread-tool-body').getAttribute('data-capped')).toBeNull();
    };
    await userEvent.click(runToggle());
    await userEvent.click(thoughtToggle());
    await userEvent.click(buildCard());
    await expect
      .poll(() => screen.getByTestId('agent-thread-tool-body').getAttribute('data-capped'))
      .toBe('true');
    await userEvent.click(showAll());
    await userEvent.click(inputToggle());
    expectOpenedSteps();

    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: events.length,
      events: turnEnded('end_turn', NOW - 50_000),
    });
    expect(stepRows()).toEqual([]);

    await userEvent.click(endLine());
    expectOpenedSteps();

    await userEvent.click(endLine());
    await expect.poll(stepRows).toEqual([]);
    await unfoldTurn();
    expectOpenedSteps();

    await userEvent.click(runToggle());
    expect(screen.queryByRole('button', { name: /pnpm build/ })).toBeNull();
    await userEvent.click(runToggle());
    expectOpenedSteps();
  });

  test('Show less on a full output that stayed open when its run re-expanded keeps keyboard focus on the same toggle', async () => {
    const info = echoThread({ status: 'running' });
    const buildLog = Array.from({ length: 80 }, (_, line) => `Built page ${line + 1}.`).join('\n');
    const events = [
      ...turnStarted('Build the site', NOW - 60_000),
      toolCall('build', 'execute', 'pnpm build', 'completed', NOW - 59_000, buildLog),
      toolCall('notes', 'edit', 'Edit notes.md', 'completed', NOW - 58_000),
    ];
    mountThread(info, events);
    const runToggle = () => screen.getByTestId('agent-thread-step-run-toggle');
    const body = () => screen.getByTestId('agent-thread-tool-body');
    const showAll = () => screen.getByTestId('agent-thread-tool-show-all');
    await userEvent.click(runToggle());
    await userEvent.click(screen.getByRole('button', { name: /pnpm build/ }));
    await expect.poll(() => body().getAttribute('data-capped')).toBe('true');
    await userEvent.click(showAll());
    expect(showAll().textContent).toBe('Show less');

    await userEvent.click(runToggle());
    expect(screen.queryByRole('button', { name: /pnpm build/ })).toBeNull();
    await userEvent.click(runToggle());
    const toggle = showAll();
    expect(toggle.textContent).toBe('Show less');
    expect(body().getAttribute('data-capped')).toBeNull();

    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    await userEvent.keyboard('{Enter}');

    expect(toggle.isConnected).toBe(true);
    expect(document.activeElement).toBe(toggle);
    expect(toggle.textContent).toBe('Show all');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(body().getAttribute('data-capped')).toBe('true');
  });

  test('a tool card nobody toggled shows its body capped, its input closed and its thought closed when its turn unfolds', async () => {
    const info = echoThread({ status: 'running' });
    const buildLog = Array.from({ length: 80 }, (_, line) => `Built page ${line + 1}.`).join('\n');
    const events = [
      ...turnStarted('Build the site', NOW - 60_000),
      thought('plan', 'Start with the build.\n\nThen check the notes.', NOW - 59_500),
      toolCall('build', 'execute', 'pnpm build', 'failed', NOW - 59_000, buildLog, {
        cwd: '/srv/site-root',
      }),
      reply('final', 'The build failed.', NOW - 57_000),
      ...turnEnded('end_turn', NOW - 50_000),
    ];
    mountThread(info, events);

    await unfoldTurn();
    await userEvent.click(screen.getByTestId('agent-thread-step-run-toggle'));

    expect(screen.getByTestId('agent-thread-thought-toggle').getAttribute('aria-expanded')).toBe(
      'false',
    );
    expect(screen.queryByText('Then check the notes.')).toBeNull();
    expect(screen.getByRole('button', { name: /pnpm build/ }).getAttribute('aria-expanded')).toBe(
      'false',
    );
    await userEvent.click(screen.getByRole('button', { name: /pnpm build/ }));
    await expect
      .poll(() => screen.getByTestId('agent-thread-tool-body').getAttribute('data-capped'))
      .toBe('true');
    expect(screen.getByTestId('agent-thread-tool-show-all').textContent).toBe('Show all');
    expect(
      within(screen.getByTestId('agent-thread-tool-raw-input'))
        .getByRole('button', { name: 'Input' })
        .getAttribute('aria-expanded'),
    ).toBe('false');
  });
});

describe('focus ring', () => {
  withAppStylesheet();

  test('the end line shows its whole focus ring when reached from the keyboard', async () => {
    mountThread(echoThread({ status: 'ready' }), [
      ...workedTurn(NOW - 60_000),
      ...turnEnded('end_turn', NOW - 50_000),
    ]);
    await userEvent.click(screen.getByRole('textbox'));

    await expectUnclippedFocus(endLine(), () => shiftTabTo(endLine()));
  });
});

test('an unsent edit of a message sent mid-turn keeps its draft when the turn folds and comes back open when the turn unfolds', async () => {
  const info = echoThread({ status: 'running' });
  const events: ThreadEvent[] = [
    ...turnStarted('Build the site', NOW - 60_000),
    toolCall('build', 'execute', 'pnpm build', 'completed', NOW - 59_000),
    { kind: 'user_message', content: 'Also check the notes', ts: NOW - 58_500 },
    toolCall('notes', 'edit', 'Edit notes.md', 'completed', NOW - 58_000),
  ];
  mountThread(info, events);
  const steer = () => {
    const bubble = screen
      .getAllByTestId('agent-thread-user-message')
      .find((message) => message.textContent?.includes('Also check the notes'));
    if (bubble?.parentElement == null) throw new Error('mid-turn message not rendered');
    return bubble.parentElement;
  };
  const field = () =>
    within(screen.getByTestId('agent-thread-user-message-editor')).getByRole('textbox', {
      name: 'Edit and send again',
    });
  await userEvent.click(within(steer()).getByRole('button', { name: 'Edit and send again' }));
  await expect.poll(() => document.activeElement === field()).toBe(true);
  await userEvent.keyboard(' and the readme');
  await expect.poll(() => field().textContent).toBe('Also check the notes and the readme');

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: turnEnded('end_turn', NOW - 50_000),
  });
  expect(endLine().getAttribute('aria-expanded')).toBe('false');
  await userEvent.click(endLine());

  expect(field().textContent).toBe('Also check the notes and the readme');
});

test('moving a blank edit into a finished turn leaves the new chat draft alone', async () => {
  const original = getComposerDraft().doc;
  onTestFinished(() => setComposerDraftDoc(original));
  const saved = composerDocOf('Keep my other question');
  setComposerDraftDoc(saved);
  const info = echoThread({ status: 'running' });
  const events: ThreadEvent[] = [
    ...turnStarted('Build the site', NOW - 60_000),
    toolCall('build', 'execute', 'pnpm build', 'completed', NOW - 59_000),
    { kind: 'user_message', content: 'Also check the notes', ts: NOW - 58_500 },
  ];
  mountThread(info, events);
  await page.getByRole('button', { name: 'Edit and send again' }).last().click();
  const field = page.getByRole('textbox', { name: 'Edit and send again' });
  await expect.element(field).toHaveFocus();
  await field.fill(' ');
  expect(getComposerDraft().doc).toEqual(saved);
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [reply('final', 'Done', NOW - 51_000), ...turnEnded('end_turn', NOW - 50_000)],
  });
  expect(field.element().textContent).toBe(' ');
  expect(getComposerDraft().doc).toEqual(saved);
});

test.for([false, true])(
  'the folded turn counts a command that was never approved (expired: %s)',
  (expired) => {
    mountThread(echoThread({ status: 'ready' }), [
      ...turnStarted('Check notes', NOW - 10000),
      toolCall('check', 'execute', 'cat Notes.md', 'pending', NOW - 9000),
      {
        kind: 'permission_request',
        requestId: 'ask',
        toolCall: { toolCallId: 'check' },
        options: [{ optionId: 'no', name: 'Cancel', kind: 'reject_once' }],
        ts: NOW - 8000,
      },
      {
        kind: 'permission_resolved',
        requestId: 'ask',
        optionId: expired ? null : 'no',
        auto: expired,
        ts: NOW - 6000,
      },
      reply('final', 'No changes.', NOW - 1000),
      ...turnEnded('end_turn', NOW),
    ]);
    expect(endLine()).toHaveAttribute('aria-expanded', 'false');
    expect(endLine()).toHaveTextContent('Worked for 10s · tried to run 1 command');
  },
);

test('a new answer leaves the finished question, answer, steps and elapsed time alone', async () => {
  const info = echoThread({ status: 'ready' });
  const saved = [
    ...workedTurn(NOW - 60_000),
    ...turnEnded('end_turn', NOW - 50_000),
    ...turnStarted('Is there a connection?', NOW - 40_000),
    reply('plain', 'Take a ferry.', NOW - 39_000),
    ...turnEnded('end_turn', NOW - 38_000),
  ];
  const question = 'Tidy the grid scripts';
  const answer = 'Take a ferry.';
  const counts = () => ({
    question: vi.mocked(AgentMarkdown).mock.calls.filter(([props]) => props.text === question)
      .length,
    answer: vi.mocked(AgentMarkdown).mock.calls.filter(([props]) => props.text === answer).length,
    steps: vi.mocked(stepTallyOf).mock.calls.filter(([call]) => call.toolCallId === 'grid').length,
    plain: vi.mocked(turnEndText).mock.calls.filter(([turn]) => turn.startedAt === NOW - 40_000)
      .length,
    duration: vi.mocked(turnEndText).mock.calls.filter(([turn]) => turn.startedAt === NOW - 60_000)
      .length,
  });
  vi.mocked(AgentMarkdown).mockClear();
  vi.mocked(stepTallyOf).mockClear();
  vi.mocked(turnEndText).mockClear();
  mountThread(info, saved);
  const initial = counts();
  for (const count of Object.values(initial)) expect(count).toBeGreaterThan(0);
  const original = screen.getByText(question);
  const originalAnswer = screen.getByText(answer);
  const start = [...turnStarted('What changed?', NOW), reply('update', 'Two', NOW + 1)];
  await receive({ op: 'events', threadId: info.threadId, fromSeq: saved.length, events: start });
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: saved.length + start.length,
    events: [reply('update', ' routes.', NOW + 2)],
  });

  await expect.element(page.getByText('Two routes.')).toBeVisible();
  expect(screen.getByText(question)).toBe(original);
  expect(screen.getByText(answer)).toBe(originalAnswer);
  expect(counts()).toEqual(initial);
});
