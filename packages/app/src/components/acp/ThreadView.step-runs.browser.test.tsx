import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import {
  applyTheme,
  parkPointerInCorner,
  THEMES,
} from '../../../tests/foundation/color-contrast.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { textMeasurement } from '../../../tests/foundation/theme-contrast.test-helper';
import { expectUnclippedFocus } from '../../../tests/foundation/unclipped-focus.test-helper';
import {
  connectThreads,
  echoThread,
  framesOf,
  leaveFocusOnNothing,
  mountThread,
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

function turnStarted(ts: number): ThreadEvent[] {
  return [
    { kind: 'user_message', content: 'Tidy the grid scripts', ts: ts - 1 },
    { kind: 'turn_started', ts },
  ];
}

function toolCall(
  toolCallId: string,
  kind: 'execute' | 'edit' | 'read',
  title: string,
  status: 'pending' | 'in_progress' | 'completed' | 'failed',
  ts: number,
): ThreadEvent {
  return {
    kind: 'session_update',
    update: { sessionUpdate: 'tool_call', toolCallId, title, kind, status },
    ts,
  };
}

function withOutput(event: ThreadEvent, text: string): ThreadEvent {
  if (event.kind !== 'session_update' || event.update.sessionUpdate !== 'tool_call') {
    throw new Error('Expected a tool call');
  }
  const content = [{ type: 'content' as const, content: { type: 'text' as const, text } }];
  return { ...event, update: { ...event.update, content } };
}

function settled(toolCallId: string, status: 'completed' | 'failed', ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: { sessionUpdate: 'tool_call_update', toolCallId, status },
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

function reply(text: string, ts: number): ThreadEvent {
  return {
    kind: 'session_update',
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    ts,
  };
}

function runToggle(): HTMLElement {
  return screen.getByTestId('agent-thread-step-run-toggle');
}

function runSteps(): HTMLElement[] {
  return [...screen.getByTestId('agent-thread-step-run-steps').children].filter(
    (node): node is HTMLElement => node instanceof HTMLElement,
  );
}

function toolTitles(container: HTMLElement): string[] {
  return within(container)
    .queryAllByTestId('agent-thread-tool-title')
    .map((title) => title.textContent ?? '');
}

function runLabels(): string[] {
  return screen
    .queryAllByTestId('agent-thread-step-run-label')
    .map((label) => label.textContent ?? '');
}

test('a run of mixed tool calls reads live while one runs, then counts each kind once all are done', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    toolCall('notes', 'edit', 'Edit notes.md', 'completed', NOW - 8_000),
    toolCall('lint', 'execute', 'pnpm lint', 'in_progress', NOW - 7_000),
  ];
  mountThread(info, events);

  expect(screen.queryAllByTestId('agent-thread-tool-call')).toEqual([]);
  expect(runLabels()).toEqual(['Running 2 commands and editing 1 file']);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [settled('lint', 'completed', NOW - 6_000)],
  });

  expect(runLabels()).toEqual(['Ran 2 commands and edited 1 file']);
  expect(
    within(screen.getByTestId('agent-thread-transcript'))
      .getAllByRole('button', { expanded: false })
      .map((button) => button.textContent),
  ).toContain('Ran 2 commands and edited 1 file');
});

function openTooltips(): string[] {
  return [
    ...document.querySelectorAll<HTMLElement>('[data-slot="tooltip-content"]:not([data-closed])'),
  ].map((popup) => popup.textContent ?? '');
}

describe('a label too long for its line', () => {
  withAppStylesheet();

  const label = 'Ran 1 command, edited 1 file, and read 1 file';

  test.for([
    { width: 240, via: 'hover', clipped: true },
    { width: 240, via: 'keyboard focus', clipped: true },
    { width: 640, via: 'hover', clipped: false },
    { width: 640, via: 'keyboard focus', clipped: false },
  ] as const)(
    'in a $width px chat, reaching the run line by $via shows its whole label in a tooltip only when the label is cut off',
    async ({ width, via, clipped }) => {
      await parkPointerInCorner(userEvent);
      const info = echoThread({ status: 'ready' });
      connectThreads([info]);
      getAgentThreadClient().receiveServerFrame(
        JSON.stringify({
          op: 'events',
          threadId: info.threadId,
          fromSeq: 0,
          events: [
            ...turnStarted(NOW - 10_000),
            toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
            toolCall('notes', 'edit', 'Edit notes.md', 'completed', NOW - 8_000),
            toolCall('readme', 'read', 'Read README.md', 'completed', NOW - 7_000),
          ],
        }),
      );
      renderThread(info.threadId, true, (tree) => <TooltipProvider>{tree}</TooltipProvider>, {
        width,
        height: 480,
      });

      const shown = screen.getByTestId('agent-thread-step-run-label');
      expect(runLabels()).toEqual([label]);
      expect(shown.scrollWidth > shown.clientWidth).toBe(clipped);
      expect(openTooltips()).toEqual([]);

      if (via === 'hover') {
        await act(() => userEvent.hover(runToggle()));
        expect(runToggle().matches(':hover')).toBe(true);
      } else {
        await userEvent.click(screen.getByRole('textbox'));
        await act(() => shiftTabTo(runToggle()));
        expect(runToggle().matches(':focus-visible')).toBe(true);
      }

      expect(openTooltips()).toEqual(clipped ? [label] : []);
      expect(runToggle()).toHaveAccessibleName(label);
    },
  );

  test('in a 240 px chat, a cut-off label leaves the failures in view, and opening the run shows it whole without a tooltip', async () => {
    const info = echoThread({ status: 'ready' });
    connectThreads([info]);
    getAgentThreadClient().receiveServerFrame(
      JSON.stringify({
        op: 'events',
        threadId: info.threadId,
        fromSeq: 0,
        events: [
          ...turnStarted(NOW - 10_000),
          toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
          toolCall('notes', 'edit', 'Edit notes.md', 'completed', NOW - 8_000),
          toolCall('readme', 'read', 'Read README.md', 'failed', NOW - 7_000),
        ],
      }),
    );
    renderThread(info.threadId, true, (tree) => <TooltipProvider>{tree}</TooltipProvider>, {
      width: 240,
      height: 480,
    });

    const shown = screen.getByTestId('agent-thread-step-run-label');
    expect(shown.scrollWidth > shown.clientWidth).toBe(true);
    const failed = screen.getByTestId('agent-thread-step-run-failed');
    expect(failed.textContent).toBe('1 failed');
    expect(failed.scrollWidth > failed.clientWidth).toBe(false);
    expect(runToggle().getBoundingClientRect().right).toBeLessThanOrEqual(
      screen.getByTestId('agent-thread-frame').getBoundingClientRect().right,
    );
    expect(failed.getBoundingClientRect().right).toBeLessThanOrEqual(
      runToggle().getBoundingClientRect().right,
    );

    await userEvent.click(runToggle());
    await expect.element(runToggle()).toHaveAttribute('aria-expanded', 'true');

    const opened = screen.getByTestId('agent-thread-step-run-label');
    expect(opened.textContent).toBe('Ran 1 command, edited 1 file, and tried to read 1 file');
    expect(opened.scrollWidth > opened.clientWidth).toBe(false);
    expect(opened.getBoundingClientRect().right).toBeLessThanOrEqual(
      runToggle().getBoundingClientRect().right,
    );
  });
});

test('the count follows calls as they join, rewritten in place rather than added to the transcript log', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'in_progress', NOW - 9_000),
    toolCall('lint', 'execute', 'pnpm lint', 'in_progress', NOW - 8_000),
  ];
  mountThread(info, events);
  const label = screen.getByTestId('agent-thread-step-run-label');
  expect(label.textContent).toBe('Running 2 commands');
  const log = label.closest('[role="log"]');
  if (log === null) throw new Error('Expected the summary line inside the transcript log');
  expect(log.getAttribute('aria-relevant')).toBe('additions');
  const added: Node[] = [];
  const rewritten: string[] = [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === 'childList') added.push(...record.addedNodes);
      else rewritten.push(record.target.textContent ?? '');
    }
  });
  observer.observe(log, { subtree: true, childList: true, characterData: true });
  onTestFinished(() => observer.disconnect());

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [toolCall('test', 'execute', 'pnpm test', 'in_progress', NOW - 7_000)],
  });

  expect(label.isConnected).toBe(true);
  expect(label.textContent).toBe('Running 3 commands');
  expect(rewritten).toContain('Running 3 commands');
  const working = screen.getByTestId('agent-thread-working');
  expect(added.filter((node) => !working.contains(node))).toEqual([]);
});

test('activating the line lists every step in order, each call closed, and activating it again hides them', async () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStarted(NOW - 10_000),
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'grid',
        title: 'bash ./scripts/run-grid.sh',
        kind: 'execute',
        status: 'failed',
        content: [{ type: 'content', content: { type: 'text', text: 'grid exploded' } }],
      },
      ts: NOW - 9_000,
    },
    thought('plan', 'The grid failed; check the lint output next.', NOW - 8_500),
    toolCall('lint', 'execute', 'pnpm lint', 'completed', NOW - 8_000),
    reply('Lint is clean, the grid needs a fix.', NOW - 7_000),
  ]);
  expect(screen.queryByTestId('agent-thread-step-run-steps')).toBeNull();

  await userEvent.click(runToggle());

  expect(runToggle().getAttribute('aria-expanded')).toBe('true');
  expect(runToggle().getAttribute('aria-controls')).toBe(
    screen.getByTestId('agent-thread-step-run-steps').id,
  );
  expect(
    runSteps().map((step) =>
      step.querySelector('[data-testid="agent-thread-thought-toggle"]') === null
        ? toolTitles(step)
        : ['thought'],
    ),
  ).toEqual([['bash ./scripts/run-grid.sh'], ['thought'], ['pnpm lint']]);
  expect(
    within(screen.getByTestId('agent-thread-step-run-steps'))
      .getAllByRole('button')
      .map((button) => button.getAttribute('aria-expanded')),
  ).toEqual(['false', 'false']);
  expect(screen.queryByText('grid exploded')).toBeNull();

  await userEvent.click(runToggle());

  expect(runToggle().getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByTestId('agent-thread-step-run-steps')).toBeNull();
  expect(screen.queryAllByTestId('agent-thread-tool-call')).toEqual([]);
});

test('a run stays expanded when further calls join it, and when they fail only the call you opened shows its error', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    withOutput(
      toolCall('lint', 'execute', 'pnpm lint', 'in_progress', NOW - 8_000),
      'lint exploded',
    ),
  ];
  mountThread(info, events);
  await userEvent.click(runToggle());
  await userEvent.click(screen.getByRole('button', { name: /^pnpm lint/ }));

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [
      withOutput(
        toolCall('test', 'execute', 'pnpm test', 'in_progress', NOW - 7_000),
        'test exploded',
      ),
    ],
  });

  expect(runToggle().getAttribute('aria-expanded')).toBe('true');
  expect(toolTitles(screen.getByTestId('agent-thread-step-run-steps'))).toEqual([
    'bash ./scripts/run-grid.sh',
    'pnpm lint',
    'pnpm test',
  ]);
  expect(screen.getByRole('button', { name: /^pnpm test.*running$/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  );

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length + 1,
    events: [settled('lint', 'failed', NOW - 6_000), settled('test', 'failed', NOW - 5_000)],
  });

  expect(screen.getByRole('button', { name: /^pnpm lint.*failed$/ })).toHaveAttribute(
    'aria-expanded',
    'true',
  );
  expect(screen.getByText('lint exploded').checkVisibility()).toBe(true);
  expect(screen.getByRole('button', { name: /^pnpm test.*failed$/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  expect(screen.queryByText('test exploded')).toBeNull();
});

test('the line is reached with Tab, toggles on Enter and on Space, and keeps focus', async () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    toolCall('lint', 'execute', 'pnpm lint', 'completed', NOW - 8_000),
  ]);
  screen.getByTestId('agent-thread-transcript').focus();
  const reached: Element[] = [];
  for (let press = 0; press < 8 && document.activeElement !== runToggle(); press += 1) {
    await userEvent.keyboard('{Tab}');
    if (document.activeElement !== null) reached.push(document.activeElement);
  }
  expect(reached).toContain(runToggle());

  await userEvent.keyboard('{Enter}');
  expect(runToggle().getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(runToggle());

  await userEvent.keyboard(' ');
  expect(runToggle().getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(runToggle());
});

const failedGrid: ThreadEvent = {
  kind: 'session_update',
  update: {
    sessionUpdate: 'tool_call',
    toolCallId: 'grid',
    title: 'bash ./scripts/run-grid.sh',
    kind: 'execute',
    status: 'failed',
    content: [{ type: 'content', content: { type: 'text', text: 'grid.sh: not found' } }],
  },
  ts: NOW - 9_000,
};

test.for([
  {
    step: 'the error of a lone failed call',
    first: failedGrid,
    control: () =>
      within(screen.getByTestId('agent-thread-tool-call')).getByRole('button', {
        name: 'Copy error',
      }),
  },
  {
    step: 'a lone thought',
    first: thought('plan', 'Plan the grid run', NOW - 9_000),
    control: () => screen.getByTestId('agent-thread-thought-toggle'),
  },
])(
  'a call that joins $step holding focus hands focus to the summary line',
  async ({ first, control }) => {
    const info = echoThread({ status: 'running' });
    const events = [...turnStarted(NOW - 10_000), first];
    mountThread(info, events);
    const step = control();
    step.focus();
    expect(document.activeElement).toBe(step);

    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: events.length,
      events: [toolCall('lint', 'execute', 'pnpm lint', 'in_progress', NOW - 8_000)],
    });

    expect(step.isConnected).toBe(false);
    expect(runToggle().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(runToggle());
  },
);

test('a thinking line that holds focus stays the same focused line when its first call joins', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStarted(NOW - 21_000),
    thought('first', 'Check the grid script.', NOW - 20_000),
    thought('second', 'Then the lint config.', NOW - 15_000),
  ];
  mountThread(info, events);
  const line = runToggle();
  expect(screen.queryAllByTestId('agent-thread-tool-call')).toEqual([]);
  expect(runLabels()).toEqual([expect.stringMatching(/^(Thinking|Thought for)/)]);
  line.focus();
  expect(document.activeElement).toBe(line);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [toolCall('lint', 'execute', 'pnpm lint', 'in_progress', NOW - 8_000)],
  });

  expect(runLabels()).toEqual(['Running 1 command']);
  expect(line.isConnected).toBe(true);
  expect(runToggle()).toBe(line);
  expect(line.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(line);
});

test('a call that joins a lone call while focus is elsewhere leaves focus where it is', async () => {
  const info = echoThread({ status: 'running' });
  const events = [...turnStarted(NOW - 10_000), failedGrid];
  mountThread(info, events);
  within(screen.getByTestId('agent-thread-tool-call'))
    .getByRole('button', { name: 'Copy error' })
    .focus();
  const composer = screen.getByRole('textbox');
  composer.focus();
  expect(document.activeElement).toBe(composer);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [toolCall('lint', 'execute', 'pnpm lint', 'in_progress', NOW - 8_000)],
  });

  expect(runLabels()).toEqual(['Running 1 command and tried to run 1 command']);
  expect(document.activeElement).toBe(composer);
});

test('a call that joins a lone call after focus left it for the composer, then for nothing, leaves nothing focused', async () => {
  const info = echoThread({ status: 'running' });
  const events = [...turnStarted(NOW - 10_000), failedGrid];
  mountThread(info, events);
  const copyError = within(screen.getByTestId('agent-thread-tool-call')).getByRole('button', {
    name: 'Copy error',
  });
  const composer = screen.getByRole('textbox');
  await userEvent.click(composer);
  await shiftTabTo(copyError);
  await userEvent.click(composer);
  await leaveFocusOnNothing();

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [toolCall('lint', 'execute', 'pnpm lint', 'in_progress', NOW - 8_000)],
  });

  expect(copyError.isConnected).toBe(false);
  expect(runLabels()).toEqual(['Running 1 command and tried to run 1 command']);
  expect(document.activeElement).toBe(document.body);
});

test('a finished run with a failed edit says so on the collapsed line and does not count the edit as done', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    toolCall('notes', 'edit', 'Edit notes.md', 'failed', NOW - 8_000),
    toolCall('lint', 'execute', 'pnpm lint', 'in_progress', NOW - 7_000),
  ];
  mountThread(info, events);

  expect(runLabels()).toEqual(['Running 2 commands and tried to edit 1 file']);
  expect(screen.getByTestId('agent-thread-step-run-failed').textContent).toBe('1 failed');

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [settled('lint', 'completed', NOW - 6_000)],
  });

  expect(runToggle().getAttribute('aria-expanded')).toBe('false');
  expect(runToggle().textContent).toBe('Ran 2 commands and tried to edit 1 file1 failed');
  expect(screen.getByTestId('agent-thread-step-run-failed').textContent).toBe('1 failed');
});

test('a finished run whose only call failed says what it tried, not what it did', () => {
  mountThread(echoThread({ status: 'ready' }), [
    ...turnStarted(NOW - 10_000),
    thought('plan', 'Write the grid notes first.', NOW - 9_500),
    toolCall('notes', 'edit', 'Edit notes.md', 'failed', NOW - 9_000),
  ]);

  expect(runToggle().textContent).toBe('Tried to edit 1 file1 failed');
  expect(runLabels()).toEqual(['Tried to edit 1 file']);
});

test('an agent message splits the calls around it, and a call alone keeps its own row', () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    toolCall('lint', 'execute', 'pnpm lint', 'completed', NOW - 8_000),
    reply('Both passed, now the docs.', NOW - 7_000),
    toolCall('docs', 'read', 'Read docs/grid.md', 'completed', NOW - 6_000),
  ]);

  expect(runLabels()).toEqual(['Ran 2 commands']);
  expect(toolTitles(screen.getByTestId('agent-thread-transcript'))).toEqual(['Read docs/grid.md']);
  const transcript = screen.getByTestId('agent-thread-transcript');
  const order = [
    screen.getByTestId('agent-thread-step-run'),
    screen.getByText('Both passed, now the docs.'),
    screen.getByTestId('agent-thread-tool-call'),
  ];
  expect(order.every((node) => transcript.contains(node))).toBe(true);
  expect(
    order.every(
      (node, index) =>
        index === 0 ||
        ((order[index - 1] as Node).compareDocumentPosition(node) &
          Node.DOCUMENT_POSITION_FOLLOWING) !==
          0,
    ),
  ).toBe(true);
});

test('a thought beside a lone call takes no row of its own and is reachable inside the line', async () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStarted(NOW - 10_000),
    thought('plan', 'Run the grid first.', NOW - 9_500),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    reply('The grid passed.', NOW - 8_000),
  ]);

  expect(runLabels()).toEqual(['Ran 1 command']);
  expect(screen.queryByTestId('agent-thread-thought-toggle')).toBeNull();

  await userEvent.click(runToggle());

  expect(screen.getByTestId('agent-thread-thought-toggle').textContent).toContain(
    'Run the grid first.',
  );
  expect(toolTitles(screen.getByTestId('agent-thread-step-run-steps'))).toEqual([
    'bash ./scripts/run-grid.sh',
  ]);
});

test('consecutive thoughts show as one thinking line that expands to each thought', async () => {
  mountThread(echoThread({ status: 'running' }), [
    ...turnStarted(NOW - 21_000),
    thought('first', 'Check the grid script.', NOW - 20_000),
    thought('second', 'Then the lint config.', NOW - 15_000),
    reply('Both look fine.', NOW - 8_000),
  ]);

  expect(screen.queryAllByTestId('agent-thread-thought-toggle')).toEqual([]);
  expect(runLabels()).toEqual(['Thought for 12s']);
  expect(runToggle().textContent).toContain('Then the lint config.');

  await userEvent.click(runToggle());

  expect(
    screen.getAllByTestId('agent-thread-thought-toggle').map((toggle) => toggle.textContent),
  ).toEqual(['Thought for 5sCheck the grid script.', 'Thought for 7sThen the lint config.']);
});

test('an unanswered permission and the call it waits on stay visible as their own rows, and rejoin the summary once you answer', async () => {
  const info = echoThread({ status: 'awaiting_permission' });
  const events: ThreadEvent[] = [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    toolCall('notes', 'read', 'Read notes.md', 'completed', NOW - 8_500),
    toolCall('lint', 'execute', 'pnpm lint', 'pending', NOW - 8_000),
    {
      kind: 'permission_request',
      requestId: 'approve-lint',
      toolCall: { toolCallId: 'lint' },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      ts: NOW - 7_000,
    },
  ];
  mountThread(info, events);

  expect(runLabels()).toEqual(['Ran 1 command and read 1 file']);
  const run = screen.getByTestId('agent-thread-step-run');
  const waiting = screen.getByTestId('agent-thread-tool-call');
  const prompt = screen.getByTestId('agent-thread-permission');
  expect(toolTitles(waiting)).toEqual(['pnpm lint']);
  expect(run.contains(waiting)).toBe(false);
  expect(run.contains(prompt)).toBe(false);

  await userEvent.click(within(prompt).getByRole('button', { name: 'Allow' }));

  expect(framesOf('permission_response')).toMatchObject([
    {
      threadId: info.threadId,
      requestId: 'approve-lint',
      outcome: { kind: 'selected', optionId: 'allow' },
    },
  ]);
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [
      {
        kind: 'permission_resolved',
        requestId: 'approve-lint',
        optionId: 'allow',
        auto: false,
        ts: NOW - 6_000,
      },
      settled('lint', 'completed', NOW - 5_000),
    ],
  });
  expect(runLabels()).toEqual(['Ran 2 commands and read 1 file']);
  expect(screen.queryByTestId('agent-thread-permission')).toBeNull();
  await vi.waitFor(() =>
    expect(screen.getByRole('textbox', { name: 'Message Echo' })).toHaveFocus(),
  );
});

test('Shift+Tab reaches an approval from the draft and Enter returns to that draft', async () => {
  const info = echoThread({ status: 'running' });
  const events = turnStarted(NOW - 10000);
  mountThread(info, events);
  await receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info });
  const box = screen.getByRole('textbox', { name: 'Message Echo' });
  await userEvent.click(box);
  await userEvent.keyboard('Not ready to send');
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [approvalAsked('lint', NOW - 7000)],
  });
  expect(box).toHaveFocus();
  const prompt = screen.getByTestId('agent-thread-permission');
  await expect
    .element(
      page.getByText('Echo waits for your approval: Permission required. Shift+Tab reaches it.'),
    )
    .toHaveAttribute('aria-live', 'assertive');
  for (let n = 0; n < 3 && !prompt.contains(document.activeElement); n++)
    await userEvent.tab({ shift: true });
  expect(prompt.contains(document.activeElement)).toBe(true);
  await userEvent.keyboard('{Enter}');
  expect(framesOf('permission_response')).toHaveLength(1);
  await vi.waitFor(() => expect(box).toHaveFocus());
  expect(box.textContent).toBe('Not ready to send');
});

function approvalAsked(toolCallId: string, ts: number): ThreadEvent {
  return {
    kind: 'permission_request',
    requestId: `approve-${toolCallId}`,
    toolCall: { toolCallId },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    ts,
  };
}

test.for([
  ['before the first word', '', 'Also look at the menus'],
  ['in the middle of a sentence', 'Also look ', 'at the menus'],
])(
  'a request for approval that arrives %s leaves the keyboard in the chat box',
  async ([, before, after]) => {
    const info = echoThread({ status: 'running' });
    const events = [
      ...turnStarted(NOW - 10_000),
      toolCall('lint', 'execute', 'pnpm lint', 'pending', NOW - 8_000),
    ];
    mountThread(info, events);
    const box = screen.getByRole('textbox', { name: 'Message Echo' });
    await userEvent.click(box);
    if (before !== '') await userEvent.keyboard(before);

    await receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: events.length,
      events: [approvalAsked('lint', NOW - 7_000)],
    });
    await userEvent.keyboard(after);

    expect(screen.getByTestId('agent-thread-permission')).toBeVisible();
    expect(box).toHaveFocus();
    expect(box.textContent).toBe('Also look at the menus');
  },
);

test('a summary line that holds focus when its last call asks for approval hands focus to the call that takes its place', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    toolCall('lint', 'execute', 'pnpm lint', 'pending', NOW - 8_000),
  ];
  mountThread(info, events);
  const line = runToggle();
  line.focus();
  expect(document.activeElement).toBe(line);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [approvalAsked('lint', NOW - 7_000)],
  });

  expect(line.isConnected).toBe(false);
  expect(screen.getByTestId('agent-thread-permission')).toBeVisible();
  const [inItsPlace] = screen.getAllByTestId('agent-thread-tool-call');
  expect(toolTitles(inItsPlace)).toEqual(['bash ./scripts/run-grid.sh']);
  expect(document.activeElement).toBe(inItsPlace);
});

test('a waiting call that holds focus when its approval expires hands focus to the summary line it joins', async () => {
  const info = echoThread({ status: 'awaiting_permission' });
  const events: ThreadEvent[] = [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    toolCall('notes', 'read', 'Read notes.md', 'completed', NOW - 8_500),
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'lint',
        title: 'pnpm lint',
        kind: 'execute',
        status: 'pending',
        content: [{ type: 'content', content: { type: 'text', text: 'lint the grid scripts' } }],
      },
      ts: NOW - 8_000,
    },
    approvalAsked('lint', NOW - 7_000),
  ];
  mountThread(info, events);
  const waiting = within(screen.getByTestId('agent-thread-tool-call')).getAllByRole('button')[0];
  waiting?.focus();
  expect(document.activeElement).toBe(waiting);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [
      {
        kind: 'permission_resolved',
        requestId: 'approve-lint',
        optionId: null,
        auto: true,
        ts: NOW,
      },
    ],
  });

  expect(waiting?.isConnected).toBe(false);
  expect(runLabels()).toEqual(['Ran 1 command, read 1 file, and tried to run 1 command']);
  expect(document.activeElement).toBe(runToggle());
});

test('an expanded run stays expanded when its first call leaves it to wait for approval', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'pending', NOW - 9_000),
    toolCall('notes', 'read', 'Read notes.md', 'completed', NOW - 8_500),
    toolCall('lint', 'execute', 'pnpm lint', 'completed', NOW - 8_000),
  ];
  mountThread(info, events);
  await userEvent.click(runToggle());
  expect(runToggle().getAttribute('aria-expanded')).toBe('true');

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [approvalAsked('grid', NOW - 7_000)],
  });

  expect(runToggle().getAttribute('aria-expanded')).toBe('true');
  expect(toolTitles(screen.getByTestId('agent-thread-step-run-steps'))).toEqual([
    'Read notes.md',
    'pnpm lint',
  ]);
});

test('a run closed while its first call waits for approval stays closed when that call rejoins it', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'pending', NOW - 9_000),
    toolCall('notes', 'read', 'Read notes.md', 'completed', NOW - 8_500),
    toolCall('lint', 'execute', 'pnpm lint', 'completed', NOW - 8_000),
  ];
  mountThread(info, events);
  await userEvent.click(runToggle());
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [approvalAsked('grid', NOW - 7_000)],
  });
  await userEvent.click(runToggle());
  expect(runToggle().getAttribute('aria-expanded')).toBe('false');
  expect(toolTitles(screen.getByTestId('agent-thread-tool-call'))).toEqual([
    'bash ./scripts/run-grid.sh',
  ]);

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length + 1,
    events: [
      {
        kind: 'permission_resolved',
        requestId: 'approve-grid',
        optionId: null,
        auto: true,
        ts: NOW,
      },
    ],
  });

  expect(screen.queryAllByTestId('agent-thread-tool-call')).toEqual([]);
  expect(runToggle().getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByTestId('agent-thread-step-run-steps')).toBeNull();
});

test('calls that joined an expanded run stay expanded when an earlier call leaves it to wait for approval', async () => {
  const info = echoThread({ status: 'running' });
  const events = [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    toolCall('lint', 'execute', 'pnpm lint', 'pending', NOW - 8_500),
  ];
  mountThread(info, events);
  await userEvent.click(runToggle());
  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length,
    events: [
      toolCall('notes', 'read', 'Read notes.md', 'completed', NOW - 8_000),
      toolCall('test', 'execute', 'pnpm test', 'completed', NOW - 7_500),
    ],
  });
  expect(runToggle().getAttribute('aria-expanded')).toBe('true');

  await receive({
    op: 'events',
    threadId: info.threadId,
    fromSeq: events.length + 2,
    events: [approvalAsked('lint', NOW - 7_000)],
  });

  expect(screen.getByTestId('agent-thread-permission')).toBeTruthy();
  expect(runToggle().getAttribute('aria-expanded')).toBe('true');
  expect(toolTitles(screen.getByTestId('agent-thread-step-run-steps'))).toEqual([
    'Read notes.md',
    'pnpm test',
  ]);
});

test('in an archived chat whose turn never ended, the calls left running read as tried or stopped, their terminals too', async () => {
  mountThread(echoThread({ status: 'exited', archived: true }), [
    ...turnStarted(NOW - 10_000),
    toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
    toolCall('lint', 'execute', 'pnpm lint', 'in_progress', NOW - 8_000),
    reply('Both ran, now the tests.', NOW - 7_000),
    {
      kind: 'terminal_created',
      terminalId: 't1',
      command: 'pnpm',
      args: ['test'],
      ts: NOW - 6_000,
    },
    {
      kind: 'session_update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'test',
        title: 'Run the tests',
        kind: 'execute',
        status: 'in_progress',
        content: [{ type: 'terminal', terminalId: 't1' }],
      },
      ts: NOW - 6_000,
    },
  ]);
  await act(async () => {});

  expect(runLabels()).toEqual(['Ran 1 command and tried to run 1 command']);
  const lone = screen.getByRole('button', { name: /^Run the tests/ });
  expect(lone).toHaveAccessibleName(/stopped$/);
  expect(screen.getByTestId('agent-thread-tool-stopped').checkVisibility()).toBe(true);
  expect(screen.queryByTestId('agent-thread-tool-spinner')).toBeNull();

  await userEvent.click(lone);

  expect(screen.getByTestId('agent-thread-terminal-stopped').checkVisibility()).toBe(true);
});

describe('focus ring', () => {
  withAppStylesheet();

  test('a running summary line shows its whole focus ring when reached from the keyboard', async () => {
    mountThread(echoThread({ status: 'running' }), [
      ...turnStarted(NOW - 10_000),
      toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 9_000),
      toolCall('lint', 'execute', 'pnpm lint', 'in_progress', NOW - 8_000),
    ]);
    await userEvent.click(screen.getByRole('textbox'));

    await expectUnclippedFocus(runToggle(), () => shiftTabTo(runToggle()));
  });

  test.for([
    {
      step: 'thought',
      event: thought('grid-plan', 'Check the grid scripts first.', NOW - 9_000),
      toggle: () => screen.getByTestId('agent-thread-thought-toggle'),
    },
    {
      step: 'tool call',
      event: {
        kind: 'session_update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'grid',
          title: 'bash ./scripts/run-grid.sh',
          kind: 'execute',
          status: 'completed',
          rawInput: { command: './scripts/run-grid.sh' },
        },
        ts: NOW - 9_000,
      } satisfies ThreadEvent,
      toggle: () =>
        within(screen.getByTestId('agent-thread-tool-call')).getByRole('button', {
          expanded: false,
        }),
    },
  ])(
    'a lone $step shows its whole focus ring when reached from the keyboard',
    async ({ event, toggle }) => {
      mountThread(echoThread({ status: 'running' }), [
        ...turnStarted(NOW - 10_000),
        event,
        reply('The grid passed.', NOW - 8_000),
      ]);
      await userEvent.click(screen.getByRole('textbox'));

      await expectUnclippedFocus(toggle(), () => shiftTabTo(toggle()));
    },
  );
});

describe('the file name after a step', () => {
  withAppStylesheet();

  test.for(THEMES)('is readable in the %s theme', (theme) => {
    applyTheme(theme);
    mountThread(echoThread({ status: 'running' }), [
      ...turnStarted(NOW - 10_000),
      {
        kind: 'session_update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'notes',
          title: 'Edit',
          kind: 'edit',
          status: 'completed',
          rawInput: { path: 'notes.md' },
        },
        ts: NOW - 9_000,
      },
      reply('Updated the notes.', NOW - 8_000),
    ]);

    const fileName = screen.getByTestId('agent-thread-tool-preview');
    expect(fileName).toHaveTextContent('notes.md');
    expect(textMeasurement(fileName).ratio).toBeGreaterThanOrEqual(4.5);
  });
});

describe('the small lines about waiting messages and unchanged text', () => {
  withAppStylesheet();

  test.for(THEMES)('are readable in the %s theme', async (theme) => {
    applyTheme(theme);
    const kept = Array.from({ length: 30 }, (_, line) => `line ${line}`).join('\n');
    mountThread(
      echoThread({
        status: 'running',
        queue: [{ id: 'held', content: 'Then add tests', ts: NOW, held: true }],
      }),
      [
        ...turnStarted(NOW - 10_000),
        {
          kind: 'session_update',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'notes',
            title: 'Edit',
            kind: 'edit',
            status: 'in_progress',
            content: [
              {
                type: 'diff',
                path: 'notes.md',
                oldText: `${kept}\nend`,
                newText: `${kept}\nEND`,
              },
            ],
          },
          ts: NOW - 9_000,
        },
      ],
    );
    await userEvent.click(
      within(screen.getByTestId('agent-thread-tool-call')).getAllByRole('button')[0],
    );

    for (const line of [
      screen.getByTestId('agent-thread-queue-heading'),
      within(screen.getByTestId('agent-thread-queued')).getByText('Held'),
      await screen.findByText(/unchanged lines/),
    ])
      expect.soft(textMeasurement(line).ratio, line.textContent).toBeGreaterThanOrEqual(4.5);
  });
});

function gapToInlineEnd(container: HTMLElement, element: Element): number {
  const box = container.getBoundingClientRect();
  const style = getComputedStyle(container);
  const rect = element.getBoundingClientRect();
  const left = box.left + container.clientLeft + Number.parseFloat(style.paddingLeft);
  const right =
    left +
    container.clientWidth -
    Number.parseFloat(style.paddingLeft) -
    Number.parseFloat(style.paddingRight);
  return style.direction === 'rtl' ? rect.left - left : right - rect.right;
}

function mirrored(glyph: Element): boolean {
  const style = getComputedStyle(glyph);
  const scaleX = style.scale === 'none' ? 1 : Number.parseFloat(style.scale);
  const turn = style.rotate === 'none' ? 0 : Number.parseFloat(style.rotate);
  const transformX = new DOMMatrixReadOnly(style.transform).a;
  return scaleX * Math.cos((turn * Math.PI) / 180) * transformX < 0;
}

function chevronOf(toggle: HTMLElement): SVGElement {
  const chevron = toggle.querySelector<SVGElement>('svg.lucide-chevron-right');
  if (chevron === null) throw new Error('no right-pointing chevron in the toggle');
  return chevron;
}

describe('reading direction', () => {
  withAppStylesheet();

  test.for([
    { dir: 'rtl', far: 'left', pointsAgainstDrawing: true },
    { dir: 'ltr', far: 'right', pointsAgainstDrawing: false },
  ] as const)(
    'in $dir text the summary line keeps its failed badge and chevron on the far $far side, and each new chevron points the reading way',
    ({ dir, pointsAgainstDrawing }) => {
      document.documentElement.dir = dir;
      onTestFinished(() => document.documentElement.removeAttribute('dir'));
      mountThread(echoThread({ status: 'running' }), [
        ...turnStarted(NOW - 40_000),
        toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 39_000),
        reply('The grid passed.', NOW - 38_000),
        { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW - 37_000 },
        ...turnStarted(NOW - 21_000),
        thought('first', 'Check the grid script.', NOW - 20_000),
        thought('second', 'Then the lint config.', NOW - 15_000),
        reply('Both look fine.', NOW - 12_000),
        toolCall('notes', 'edit', 'Edit notes.md', 'failed', NOW - 9_000),
        toolCall('lint', 'execute', 'pnpm lint', 'completed', NOW - 8_000),
      ]);

      const [thinking, run] = screen.getAllByTestId('agent-thread-step-run-toggle');
      if (thinking === undefined || run === undefined) throw new Error('expected two step runs');
      const endLine = screen.getByTestId('agent-thread-turn-end');
      expect(runLabels()).toEqual(['Thought for 8s', 'Ran 1 command and tried to edit 1 file']);
      expect(endLine.getAttribute('aria-expanded')).toBe('false');
      expect(getComputedStyle(run).direction).toBe(dir);
      expect(
        getComputedStyle(within(thinking).getByTestId('agent-thread-thought-preview')).direction,
      ).toBe('ltr');

      const label = within(run).getByTestId('agent-thread-step-run-label');
      const badge = within(run).getByTestId('agent-thread-step-run-failed');
      const chevron = chevronOf(run);
      expect(gapToInlineEnd(run, chevron)).toBeCloseTo(0, 0);
      expect(gapToInlineEnd(run, badge)).toBeGreaterThan(gapToInlineEnd(run, chevron));
      expect(gapToInlineEnd(run, label) - gapToInlineEnd(run, badge)).toBeGreaterThan(40);

      expect(
        [chevron, chevronOf(thinking), chevronOf(endLine)].map((glyph) => mirrored(glyph)),
      ).toEqual([pointsAgainstDrawing, pointsAgainstDrawing, pointsAgainstDrawing]);
    },
  );

  test.for([
    { dir: 'rtl', forward: -1 },
    { dir: 'ltr', forward: 1 },
  ] as const)(
    'in $dir text a tool row, its terminal and its collapsed parts follow the reading direction',
    async ({ dir, forward }) => {
      document.documentElement.dir = dir;
      onTestFinished(() => document.documentElement.removeAttribute('dir'));
      const device = createDeviceSettingsFixture();
      mountThread(
        echoThread({ status: 'running' }),
        [
          {
            kind: 'project_trust_consent_request',
            requestId: 'trust',
            agentName: 'Echo',
            brainId: 'brain',
            brainName: 'Notes',
            found: ['.mcp.json'],
            complete: true,
            ts: NOW - 11_000,
          },
          ...turnStarted(NOW - 10_000),
          {
            kind: 'session_update',
            update: {
              sessionUpdate: 'plan',
              entries: [{ content: 'Run the tests', status: 'pending', priority: 'medium' }],
            },
            ts: NOW - 9_500,
          },
          { kind: 'terminal_created', terminalId: 't1', command: 'ls', args: [], ts: NOW - 9_000 },
          { kind: 'terminal_exit', terminalId: 't1', exitCode: 0, signal: null, ts: NOW - 8_500 },
          {
            kind: 'session_update',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'list',
              title: 'List files',
              kind: 'execute',
              status: 'in_progress',
              rawInput: { cwd: '/notes' },
              content: [{ type: 'terminal', terminalId: 't1' }],
            },
            ts: NOW - 9_000,
          },
          settled('list', 'completed', NOW - 8_000),
        ],
        true,
        (tree) => <device.Wrapper>{tree}</device.Wrapper>,
      );

      const row = screen.getByRole('button', { name: /List files/ });
      expect(within(row).queryByTestId('agent-thread-tool-preview')).toBeNull();
      const status = within(row).getByTestId('agent-thread-tool-duration').parentElement;
      if (status === null) throw new Error('the duration has no status group');
      expect(gapToInlineEnd(row, status)).toBeCloseTo(0, 0);

      await userEvent.click(row);
      const exit = await screen.findByTestId('agent-thread-terminal-exit');
      const terminalStatus = exit.parentElement;
      const header = terminalStatus?.parentElement;
      if (!terminalStatus || !header) throw new Error('the exit badge has no header');
      expect(gapToInlineEnd(header, terminalStatus)).toBeCloseTo(0, 0);

      const files = await screen.findByTestId('agent-thread-project-trust-files');
      const collapsed = [
        screen.getByTestId('agent-thread-plan-toggle'),
        within(screen.getByTestId('agent-thread-tool-raw-input')).getByRole('button'),
        files,
      ];
      for (const toggle of collapsed) {
        const chevron = chevronOf(toggle);
        expect(linearTransform(chevron).transformPoint(new DOMPoint(1, 0, 0, 0)).x).toBeCloseTo(
          forward,
          5,
        );
      }

      await userEvent.click(files);
      const opened = chevronOf(files);
      await Promise.all(opened.getAnimations().map((animation) => animation.finished));
      const tip = linearTransform(opened).transformPoint(new DOMPoint(1, 0, 0, 0));
      expect(tip.x).toBeCloseTo(0, 5);
      expect(tip.y).toBeCloseTo(1, 5);
    },
  );

  test.for(['rtl', 'ltr'] as const)(
    'in %s text the opened end line points its chevron down and draws its guide from the inline start',
    async (dir) => {
      document.documentElement.dir = dir;
      onTestFinished(() => document.documentElement.removeAttribute('dir'));
      mountThread(echoThread({ status: 'running' }), [
        ...turnStarted(NOW - 40_000),
        thought('first', 'Check the grid script.', NOW - 39_000),
        toolCall('grid', 'execute', 'bash ./scripts/run-grid.sh', 'completed', NOW - 38_000),
        reply('The grid passed.', NOW - 37_000),
        { kind: 'turn_ended', stopReason: 'end_turn', ts: NOW - 36_000 },
      ]);

      const endLine = screen.getByTestId('agent-thread-turn-end');
      await userEvent.click(endLine);
      await vi.waitFor(() => expect(endLine.getAttribute('aria-expanded')).toBe('true'));
      const glyph = chevronOf(endLine);
      const icon = glyph.parentElement;
      if (icon === null) throw new Error('the chevron has no icon wrapper');
      await Promise.all(icon.getAnimations().map((animation) => animation.finished));

      const tip = pointingDirection(glyph, icon);
      expect(tip.y).toBeCloseTo(1, 5);
      expect(tip.x).toBeCloseTo(0, 5);

      const guide = document.querySelector('[data-slot=trace-collapsible-content-inner]');
      if (guide === null) throw new Error('the opened end line shows no guide');
      const style = getComputedStyle(guide);
      const [startEdge, endEdge] =
        dir === 'rtl'
          ? [style.borderRightWidth, style.borderLeftWidth]
          : [style.borderLeftWidth, style.borderRightWidth];
      expect([startEdge, endEdge]).toEqual(['1px', '0px']);
    },
  );
});

function linearTransform(element: Element): DOMMatrix {
  const style = getComputedStyle(element);
  const [scaleX = 1, scaleY = scaleX] =
    style.scale === 'none' ? [] : style.scale.split(' ').map(Number.parseFloat);
  const turn = style.rotate === 'none' ? 0 : Number.parseFloat(style.rotate);
  return new DOMMatrix()
    .rotateSelf(0, 0, turn)
    .scaleSelf(scaleX, scaleY)
    .multiplySelf(new DOMMatrix(style.transform));
}

function pointingDirection(glyph: Element, icon: Element): DOMPoint {
  const drawnTip = new DOMPoint(1, 0, 0, 0);
  return linearTransform(icon).transformPoint(linearTransform(glyph).transformPoint(drawnTip));
}
