import type {
  SessionUpdate,
  ThreadEvent,
  ThreadInfo,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { getAgentThreadClient, useAgentThread } from '@/lib/acp/thread-client';
import fixture from '../../../../../test-support/fixtures/codex-legacy-warning-envelopes.json';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import { KEYS_AT_REST_MS } from './chat-speech';
import { ThreadView } from './ThreadView';

const SOCKET_URL = 'ws://localhost:5173/collab/thread';

function agentNamed(name = 'codexRegistry'): ThreadInfo['agent'] {
  const agent = Object.entries(fixture.agents).find(([key]) => key === name)?.[1];
  if (!agent || (agent.source !== 'registry' && agent.source !== 'custom'))
    throw new Error(`Invalid agent fixture: ${name}`);
  return { ...agent, source: agent.source };
}

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static last: FakeSocket | null = null;

  readyState: number = FakeSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];

  readonly url: string;
  constructor(url: string) {
    this.url = url;
    FakeSocket.last = this;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.();
  }

  openFromServer(): void {
    this.readyState = FakeSocket.OPEN;
    this.onopen?.();
  }

  deliver(frame: ThreadServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

let socket: FakeSocket;
let threadId: string;
let threadCounter = 0;

beforeEach(() => {
  window.focus();
  vi.stubGlobal('WebSocket', FakeSocket);
  FakeSocket.last = null;
  act(() => {
    getAgentThreadClient().setUrl(SOCKET_URL);
  });
  if (FakeSocket.last === null) throw new Error('the client did not open a socket');
  socket = FakeSocket.last;
  act(() => {
    socket.openFromServer();
  });
});

afterEach(() => {
  cleanup();
  act(() => {
    getAgentThreadClient().setUrl(null);
  });
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function openThread(overrides?: Omit<Partial<ThreadInfo>, 'threadId'>): ThreadInfo {
  threadCounter += 1;
  threadId = `composed-${threadCounter}`;
  const info: ThreadInfo = {
    agent: agentNamed(),
    title: 'Composed thread',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 2,
    lastSeq: -1,
    archived: false,
    ...overrides,
    threadId,
  };
  act(() => {
    socket.deliver({ op: 'subscribed', threadId, fromSeq: 0, info });
  });
  return info;
}

function pushEvent(event: ThreadEvent, seq: number): void {
  act(() => {
    socket.deliver({ op: 'event', threadId, seq, event });
  });
}

function pushEvents(events: readonly ThreadEvent[], fromSeq: number): void {
  act(() => {
    socket.deliver({ op: 'events', threadId, fromSeq, events: [...events] });
  });
}

const asUpdate = (value: unknown): SessionUpdate => value as SessionUpdate;

let eventTs = 0;
function su(update: unknown): ThreadEvent {
  eventTs += 1;
  return { kind: 'session_update', update: asUpdate(structuredClone(update)), ts: eventTs };
}

function chunk(text: string, messageId?: string): ThreadEvent {
  return su({
    sessionUpdate: 'agent_message_chunk',
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: 'text', text },
  });
}

const ROW_TESTIDS = [
  'agent-thread-agent-notice',
  'agent-thread-agent-message',
  'agent-thread-user-message',
  'agent-thread-thought',
  'agent-thread-notice',
  'agent-thread-tool-call',
  'agent-thread-step-run',
] as const;

function transcriptRows(): [string, string][] {
  const transcript = screen.getByTestId('agent-thread-transcript');
  const selector = ROW_TESTIDS.map((id) => `[data-testid="${id}"]`).join(',');
  return [...transcript.querySelectorAll<HTMLElement>(selector)].map((row) => [
    row.dataset.testid ?? '',
    row.textContent ?? '',
  ]);
}

const noticeCards = (): HTMLElement[] => screen.queryAllByTestId('agent-thread-agent-notice');

describe('composed Pi bridge status and consent', () => {
  const bridgePath = '/opened-project/.pi/extensions/open-knowledge.ts';
  const canonicalCwd = '/real-project';
  const request: ThreadEvent = {
    kind: 'pi_bridge_consent_request',
    requestId: 'pi-request',
    agentName: 'Pi',
    cwd: canonicalCwd,
    bridgePath,
    ts: 1,
  };

  test.each([false, true])(
    'an unavailable project names the folder and preserves its remedy, after consent: %s',
    (afterConsent) => {
      render(<ThreadView info={openThread()} />);
      const detail = 'Restore /opened-project or its link target, then retry';
      const events: ThreadEvent[] = afterConsent
        ? [
            request,
            {
              kind: 'pi_bridge_consent_resolved',
              requestId: 'pi-request',
              decision: 'granted',
              ts: 2,
            },
          ]
        : [];
      events.push({
        kind: 'pi_bridge_status',
        ...(afterConsent ? { requestId: 'pi-request' } : {}),
        state: 'project-path-unavailable',
        bridgePath,
        detail,
        ts: 3,
      });
      pushEvents(events, 0);

      const cards = screen.getAllByTestId('agent-thread-pi-bridge');
      expect(cards).toHaveLength(1);
      expect(cards[0].textContent).toContain(
        'OpenKnowledge tools are unavailable because the brain folder is missing, inaccessible, or has changed. Check its location and permissions, then retry.',
      );
      expect(cards[0].textContent).toContain(detail);
      expect(cards[0].textContent).not.toContain('something is already at');
      expect(within(cards[0]).queryByRole('button', { name: 'Approve' })).toBeNull();
    },
  );

  test('consent displays the canonical trust key beside the opened bridge path', async () => {
    render(<ThreadView info={openThread()} />);
    pushEvent(request, 0);

    const card = screen.getByTestId('agent-thread-pi-bridge');
    expect(card.textContent).toContain(`extension to ${bridgePath}`);
    expect(card.textContent).toContain(`It also marks ${canonicalCwd} as trusted`);
    await userEvent.click(within(card).getByRole('button', { name: 'Approve' }));
    expect(socket.sent.map((frame) => JSON.parse(frame))).toContainEqual({
      op: 'pi_bridge_consent_response',
      threadId,
      requestId: 'pi-request',
      outcome: { kind: 'granted' },
    });
  });

  test('consent renders quoted and escaped extension names literally', () => {
    render(<ThreadView info={openThread()} />);
    pushEvent(
      {
        ...request,
        otherExtensions: [
          '"helper.ts. No other extensions are present.ts"',
          '"hidden\\u200b.ts"',
          '"prettier.ts, tailwind.ts, eslint.ts"',
          '"quoted\\"name.ts"',
          '"safe\\u202e.ts"',
        ],
      },
      0,
    );

    const card = screen.getByTestId('agent-thread-pi-bridge');
    expect(card.textContent).toContain(
      'same trust would let Pi run: "helper.ts. No other extensions are present.ts", "hidden\\u200b.ts", "prettier.ts, tailwind.ts, eslint.ts", "quoted\\"name.ts", "safe\\u202e.ts".',
    );
  });
});

describe('composed transcript: a Codex warning becomes a warning card', () => {
  test('a warning off the socket draws one warning card and no reply', () => {
    const { update } = fixture.candidates[0];
    render(<ThreadView info={openThread()} />);

    pushEvent(su(update), 0);

    const cards = noticeCards();
    expect(cards).toHaveLength(1);
    const card = cards[0];
    expect(card).toBe(screen.getByRole('note'));
    expect(card.textContent).toContain('Warning');
    expect(card.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(card.textContent).toContain(update.content.text.trim());
    expect(screen.queryByTestId('agent-thread-agent-message')).toBeNull();
  });

  test('the same words from another agent stay its reply', () => {
    const { update } = fixture.candidates[0];
    render(<ThreadView info={openThread({ agent: agentNamed('claudeRegistry') })} />);

    pushEvent(su(update), 0);

    expect(screen.getByTestId('agent-thread-agent-message').textContent).toContain(
      update.content.text.trim(),
    );
    expect(noticeCards()).toHaveLength(0);
    expect(screen.queryAllByRole('note')).toHaveLength(0);
  });

  test('a config warning keeps its detail paragraphs inside the one card', () => {
    const detailed = fixture.candidates.find((c) => c.name === 'config-warning-with-details');
    if (detailed === undefined) throw new Error('fixture lost its detailed config warning');
    render(<ThreadView info={openThread()} />);

    pushEvent(su(detailed.update), 0);

    expect(noticeCards()).toHaveLength(1);
    const card = noticeCards()[0];
    expect(card.textContent).toContain('Ignored 2 invalid entries in config.toml.');
    const bullets = within(card).getAllByRole('listitem');
    expect(bullets.map((bullet) => bullet.textContent)).toEqual([
      'model_reasoning_effort: expected one of low, medium, high',
      'sandbox_mode: unknown value full-access',
    ]);
  });

  test('a warning body renders producer markdown, so its links and fences are real controls', () => {
    render(<ThreadView info={openThread()} />);

    pushEvent(
      chunk('Warning: see https://example.com/docs for the fix.\n\n```toml\nmode = 1\n```\n\n'),
      0,
    );

    const card = noticeCards()[0];
    expect(card).toBe(screen.getByRole('note'));
    expect(within(card).getByRole('link').getAttribute('href')).toBe('https://example.com/docs');
    expect(within(card).getAllByRole('button').length).toBeGreaterThan(0);
  });
});

describe('composed transcript: delivery shape does not change what is drawn', () => {
  function sourceEvents(): ThreadEvent[] {
    return [
      { kind: 'user_message', content: 'check the skills', ts: 1 },
      su(fixture.neighbors.contextCompacted.update),
      su(fixture.candidates[0].update),
      chunk('Looking into it.', 'm1'),
      su(fixture.candidates[2].update),
      chunk('All set.', 'm2'),
    ];
  }

  async function drawnWith(
    rowCount: number,
    deliver: (events: ThreadEvent[]) => void | Promise<void>,
    retainedThrough = -1,
  ): Promise<[string, string][]> {
    render(<ThreadView info={openThread({ lastSeq: retainedThrough })} />);
    await deliver(sourceEvents());
    await waitFor(() => expect(transcriptRows()).toHaveLength(rowCount));
    const rows = transcriptRows();
    cleanup();
    return rows;
  }

  test('live, one-shot, batched, and replayed delivery draw the same transcript', async () => {
    const live = await drawnWith(6, async (events) => {
      for (const [index, event] of events.entries()) {
        pushEvent(event, index);
        await waitFor(() => expect(transcriptRows()).toHaveLength(index + 1));
      }
    });
    const oneShot = await drawnWith(6, (events) => pushEvents(events, 0));
    const batched = await drawnWith(6, (events) => {
      pushEvents(events.slice(0, 2), 0);
      pushEvents(events.slice(2, 4), 2);
      pushEvents(events.slice(4), 4);
    });
    const replayed = await drawnWith(
      6,
      (events) => {
        pushEvents(events.slice(0, 3), 0);
        pushEvents(events.slice(3), 3);
      },
      sourceEvents().length - 1,
    );

    expect(live.map(([id]) => id)).toEqual([
      'agent-thread-user-message',
      'agent-thread-agent-message',
      'agent-thread-agent-notice',
      'agent-thread-agent-message',
      'agent-thread-agent-notice',
      'agent-thread-agent-message',
    ]);
    expect(oneShot).toEqual(live);
    expect(batched).toEqual(live);
    expect(replayed).toEqual(live);
  });

  test('warnings replayed in several frames draw their cards in silence, and the next live one is the first announced', async () => {
    const [shortened, live, summaryOnly] = fixture.candidates;
    render(<ThreadView info={openThread({ lastSeq: 1 })} />);
    const announcer = screen.getByTestId('chat-announcements');
    const spoken: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes) spoken.push(node.textContent ?? '');
    });
    observer.observe(announcer, { childList: true, subtree: true });
    onTestFinished(() => observer.disconnect());

    pushEvents([su(shortened.update)], 0);
    pushEvents([su(summaryOnly.update)], 1);
    await waitFor(() => expect(noticeCards()).toHaveLength(2));

    pushEvent(su(live.update), 2);
    await waitFor(() => expect(noticeCards()).toHaveLength(3));
    const announcement = `Codex reported: ${live.update.content.text.trim().split('\n')[0]}`;
    await waitFor(() => expect(announcer.textContent).toBe(announcement));
    expect(spoken.filter((text) => text !== '')).toEqual([announcement]);
  });
});

describe('composed transcript: a screen reader hears that the agent answered', () => {
  const started: ThreadEvent = { kind: 'turn_started', ts: 1 };
  const ended = (stopReason: 'end_turn' | 'cancelled'): ThreadEvent => ({
    kind: 'turn_ended',
    stopReason,
    ts: 9,
  });
  const asked = (requestId: string, title: string): ThreadEvent => ({
    kind: 'permission_request',
    requestId,
    toolCall: { toolCallId: requestId, title },
    options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }],
    ts: 2,
  });
  const answered = (requestId: string): ThreadEvent => ({
    kind: 'permission_resolved',
    requestId,
    optionId: 'yes',
    auto: false,
    ts: 3,
  });
  const warning = () => su(fixture.candidates[0].update);
  const announcer = () => within(screen.getByTestId('chat-announcements')).getByRole('status');

  function OpenChat() {
    const chat = useAgentThread(threadId);
    return chat === null ? null : <ThreadView info={chat.info} />;
  }

  function recordAnnouncements(): string[] {
    const heard: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (
          record.target instanceof Element &&
          record.target.matches('[role="status"], [aria-live="assertive"]') &&
          record.target.textContent
        )
          heard.push(record.target.textContent);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    onTestFinished(() => observer.disconnect());

    return heard;
  }

  const command = (toolCallId: string) =>
    su({
      sessionUpdate: 'tool_call',
      toolCallId,
      title: 'List files',
      kind: 'execute',
      status: 'completed',
    });
  const startedCommand: ThreadEvent = {
    kind: 'terminal_created',
    terminalId: 'send',
    command: 'send',
    args: [],
    ts: 2,
  };
  const promptFailed = (agentMessage: string): ThreadEvent => ({
    kind: 'status',
    status: 'error',
    failure: { reason: 'prompt', agentMessage },
    ts: 10,
  });

  async function framesPass(): Promise<void> {
    await act(async () => {
      for (let frame = 0; frame < 4; frame += 1)
        await new Promise((resolve) => requestAnimationFrame(resolve));
    });
  }

  function focusOutside(): HTMLElement {
    const outside = document.createElement('button');
    document.body.append(outside);
    onTestFinished(() => outside.remove());
    outside.focus();
    return outside;
  }

  function fakeSpeechClock(): void {
    vi.useFakeTimers({
      toFake: [
        'setTimeout',
        'clearTimeout',
        'performance',
        'requestAnimationFrame',
        'cancelAnimationFrame',
      ],
    });
  }

  test('each identical reply fills a fresh empty status only when complete', async () => {
    render(<ThreadView info={openThread()} />);
    const composer = screen.getByTestId('agent-thread-composer');
    composer.focus();
    expect(composer).toHaveFocus();
    const message = 'Codex replied. All set. Both lists match.';
    const used = new Set<HTMLElement>();
    const heard = recordAnnouncements();
    for (const seq of [0, 4]) {
      pushEvents([started, chunk('All set. ', 'a')], seq);
      await framesPass();
      pushEvent(chunk('Both lists match.', 'a'), seq + 2);
      await framesPass();
      const empty = screen.getAllByRole('status').filter((node) => node.textContent === '');
      expect(screen.queryAllByText(message).every((node) => used.has(node))).toBe(true);
      pushEvent(ended('end_turn'), seq + 3);
      const spoken = await waitFor(() => {
        const region = empty.find((node) => node.textContent === message);
        if (region === undefined)
          throw new Error('Missing completed reply in a pre-existing status');
        return region;
      });
      expect(used.has(spoken)).toBe(false);
      used.add(spoken);
      expect(screen.getByRole('log')).toHaveAttribute('aria-live', 'off');
    }
    expect(heard).toEqual([message, message]);
  });

  test('away from the chat only the newest first sentence is announced after typing, once across redraws', async () => {
    fakeSpeechClock();
    const info = openThread();
    const view = render(<ThreadView info={info} />);
    const outside = focusOutside();
    const heard = recordAnnouncements();
    fireEvent.keyDown(outside, { key: 'a' });
    pushEvents([started, chunk('First answer.', 'a1'), ended('end_turn')], 0);
    await act(() => vi.advanceTimersByTimeAsync(600));
    fireEvent.keyDown(outside, { key: 'b' });
    pushEvents([started, chunk('**Done.** More here.', 'a2'), ended('end_turn')], 3);
    await act(() => vi.advanceTimersByTimeAsync(999));
    expect(heard).toEqual([]);
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(heard).toEqual(['Codex replied. Done.']);
    view.unmount();
    render(<ThreadView info={info} />);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(heard).toEqual(['Codex replied. Done.']);
  });

  test('a finished step run and its message are heard in the chat, and a turn without an answer finishes with its own steps', async () => {
    render(<ThreadView info={openThread()} />);
    const composer = screen.getByTestId('agent-thread-composer');
    composer.focus();
    expect(composer).toHaveFocus();
    const heard = recordAnnouncements();
    pushEvents([started, command('a'), command('b'), chunk('I found **two** lists.', 'a1')], 0);
    pushEvent(command('c'), 4);
    await waitFor(() => expect(heard).toEqual(['Ran 2 commands. I found two lists.']));
    pushEvents([chunk('Both lists match.', 'a2'), ended('end_turn')], 5);
    await waitFor(() => expect(heard.at(-1)).toBe('Codex replied. Both lists match.'));
    pushEvents([started, command('d'), ended('end_turn')], 7);
    await waitFor(() => expect(heard.at(-1)).toBe('Codex finished. Ran 1 command'));
    pushEvents(
      [
        started,
        { ...ended('cancelled'), ts: 12001 },
        { kind: 'status', status: 'ready', ts: 12002 },
      ],
      10,
    );
    await waitFor(() => expect(heard.at(-1)).toBe('Interrupted after 12 seconds'));
    expect(heard).toHaveLength(4);
  });

  test.for(['in the chat', 'elsewhere'])(
    'an answer the agent follows with one more step is still heard, with focus %s',
    async (place) => {
      render(<ThreadView info={openThread()} />);
      if (place === 'elsewhere') focusOutside();
      else screen.getByTestId('agent-thread-composer').focus();
      const heard = recordAnnouncements();
      pushEvents(
        [started, chunk('All set. Both lists match.', 'a'), command('a'), ended('end_turn')],
        0,
      );
      await waitFor(() =>
        expect(heard).toEqual([
          place === 'elsewhere'
            ? 'Codex replied. All set.'
            : 'Codex replied. All set. Both lists match.',
        ]),
      );
    },
  );

  test('a message already heard is not read again when a step ends its turn', async () => {
    render(<ThreadView info={openThread()} />);
    screen.getByTestId('agent-thread-composer').focus();
    const heard = recordAnnouncements();
    pushEvents([started, chunk('All set.', 'a'), command('a')], 0);
    await waitFor(() => expect(heard).toEqual(['All set.']));
    pushEvent(ended('end_turn'), 3);
    await waitFor(() => expect(heard).toEqual(['All set.', 'Codex finished. Ran 1 command']));
  });

  test('a reply that waits for typing elsewhere is kept when a queued message starts the next turn', async () => {
    fakeSpeechClock();
    render(<ThreadView info={openThread()} />);
    const heard = recordAnnouncements();
    fireEvent.keyDown(focusOutside(), { key: 'a' });
    pushEvents(
      [
        started,
        chunk('First answer.', 'a1'),
        ended('end_turn'),
        started,
        chunk('Looking.', 'a2'),
        command('a'),
      ],
      0,
    );
    await act(() => vi.advanceTimersByTimeAsync(KEYS_AT_REST_MS * 2));
    expect(heard).toEqual(['Codex replied. First answer.']);
  });

  test('a warning right after a message is heard once the message is', async () => {
    render(<ThreadView info={openThread()} />);
    screen.getByTestId('agent-thread-composer').focus();
    const heard = recordAnnouncements();
    pushEvents([started, chunk('Looking.', 'a'), warning()], 0);
    await waitFor(() =>
      expect(heard).toEqual(['Looking.', expect.stringContaining('Codex reported:')]),
    );
  });

  test('news that piled up around a failed message is all heard, in the order it came', async () => {
    fakeSpeechClock();
    render(<ThreadView info={openThread()} />);
    const heard = recordAnnouncements();
    fireEvent.keyDown(focusOutside(), { key: 'a' });
    pushEvents(
      [
        warning(),
        promptFailed('Rate limit reached'),
        started,
        chunk('It worked this time.', 'a'),
        ended('end_turn'),
        promptFailed('Usage limit reached'),
      ],
      0,
    );
    await act(() => vi.advanceTimersByTimeAsync(KEYS_AT_REST_MS * 2));
    expect(heard).toEqual([
      expect.stringContaining('Codex reported:'),
      "Your message didn't reach Codex. Rate limit reached",
      'Codex replied. It worked this time.',
      "Your message didn't reach Codex. Usage limit reached",
    ]);
  });

  test('a reply and a failed message that wait for typing are heard before the crash that followed them', async () => {
    fakeSpeechClock();
    openThread();
    render(<OpenChat />);
    const heard = recordAnnouncements();
    fireEvent.keyDown(focusOutside(), { key: 'a' });
    pushEvents(
      [
        started,
        chunk('All set.', 'a'),
        ended('end_turn'),
        promptFailed('Rate limit reached'),
        started,
        ended('cancelled'),
        { kind: 'status', status: 'ready', ts: 10 },
        {
          kind: 'status',
          status: 'exited',
          failure: {
            reason: 'exited',
            exit: { exitCode: 134, signal: null, cause: 'out-of-memory' },
          },
          ts: 10,
        },
      ],
      0,
    );
    await act(() => vi.advanceTimersByTimeAsync(KEYS_AT_REST_MS * 2));
    expect(heard).toEqual([
      'Codex replied. All set.',
      "Your message didn't reach Codex. Rate limit reached",
      expect.stringMatching(/^Codex stopped unexpectedly\. .*memory/),
    ]);
  });

  test.for<{ after: string; output: ThreadEvent[]; followUp?: true; exited?: true }>([
    { after: 'a finished step', output: [command('a')] },
    { after: 'a step recorded before a follow-up', output: [command('a')], followUp: true },
    { after: 'a reply', output: [chunk('I found the list.')] },
    {
      after: 'an unfinished step',
      output: [
        su({
          sessionUpdate: 'tool_call',
          toolCallId: 'b',
          title: 'Update the list',
          kind: 'edit',
          status: 'in_progress',
        }),
      ],
    },
    {
      after: 'a thought',
      output: [
        su({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'I should check the list.' },
        }),
      ],
    },
    {
      after: 'an approved request',
      output: [
        asked('edit', 'Update the list'),
        { kind: 'permission_resolved', requestId: 'edit', optionId: 'yes', auto: false, ts: 2 },
      ],
    },
    {
      after: 'a started command',
      output: [startedCommand],
    },
    {
      after: 'a plan',
      output: [
        su({
          sessionUpdate: 'plan',
          entries: [{ content: 'Update the list', priority: 'medium', status: 'completed' }],
        }),
      ],
    },
    { after: 'a reply followed by a crash', output: [chunk('I found the list.')], exited: true },
  ])(
    'a failure after $after shows and announces what to check before resending',
    async ({ output, followUp, exited }) => {
      render(<ThreadView info={openThread()} />);
      const heard = recordAnnouncements();
      const events: ThreadEvent[] = [
        { kind: 'user_message', content: 'Update the list and send it.', ts: 1 },
        started,
        ...output,
      ];
      if (followUp) events.push({ kind: 'user_message', content: 'Include the dates.', ts: 2 });
      events.push(ended('cancelled'));
      pushEvents(events, 0);
      let seq = events.length;
      if (exited) pushEvent({ kind: 'status', status: 'exited', detail: 'gone', ts: 9 }, seq++);
      const reason = exited ? 'Connection closed' : 'Usage limit reached';
      pushEvent(promptFailed(reason), seq);
      const stopped = exited ? 'Codex stopped unexpectedly.' : 'Codex stopped before finishing.';
      const headline = `${stopped} Check what it did before you send this message again.`;
      expect(within(screen.getByTestId('agent-thread-notice')).getByText(headline)).toBeVisible();
      await waitFor(() => expect(heard).toEqual([`${headline} ${reason}`]));
    },
  );

  test('work on an earlier message does not count for the next one', async () => {
    render(<ThreadView info={openThread()} />);
    const heard = recordAnnouncements();
    pushEvents(
      [
        started,
        command('a'),
        startedCommand,
        ended('end_turn'),
        { kind: 'user_message', content: 'Now send it.', ts: 2 },
        started,
        ended('cancelled'),
        promptFailed('Usage limit reached'),
      ],
      0,
    );
    const notice = within(screen.getByTestId('agent-thread-notice'));
    expect(notice.getByText("Your message didn't reach Codex.")).toBeVisible();
    await waitFor(() =>
      expect(heard.at(-1)).toBe("Your message didn't reach Codex. Usage limit reached"),
    );
  });

  test('an agent that dies mid-turn is heard to stop, not to miss a message or be interrupted', async () => {
    render(<ThreadView info={openThread()} />);
    screen.getByTestId('agent-thread-composer').focus();
    const heard = recordAnnouncements();
    pushEvents(
      [started, ended('cancelled'), { kind: 'status', status: 'exited', detail: 'gone', ts: 9 }],
      0,
    );
    await framesPass();
    pushEvent(promptFailed('Connection closed'), 3);
    await waitFor(() => expect(heard).toEqual(['Codex stopped unexpectedly. Connection closed']));
  });

  test.for([
    ['focus', 'visibilitychange'],
    ['visibilitychange', 'focus'],
  ] as const)(
    'a reply waits until the window is both visible and focused and has drawn again: %s, then %s',
    async (order) => {
      render(<ThreadView info={openThread()} />);
      const heard = recordAnnouncements();
      let visible = false;
      const visibility = vi
        .spyOn(document, 'visibilityState', 'get')
        .mockImplementation(() => (visible ? 'visible' : 'hidden'));
      onTestFinished(() => {
        visibility.mockRestore();
        window.focus();
      });
      window.parent.focus();
      await vi.waitFor(() => expect(document.hasFocus()).toBe(false));
      pushEvents([started, chunk('Done.', 'a'), ended('end_turn')], 0);
      const heardOnceInFront: string[][] = [];
      (order[1] === 'focus' ? window : document).addEventListener(
        order[1],
        () => queueMicrotask(() => heardOnceInFront.push([...heard])),
        { once: true },
      );

      for (const [index, signal] of order.entries()) {
        if (signal === 'focus') {
          window.focus();
          await vi.waitFor(() => expect(document.hasFocus()).toBe(true));
        } else {
          visible = true;
          document.dispatchEvent(new Event('visibilitychange'));
        }
        if (index === 0) {
          await framesPass();
          expect(heard).toEqual([]);
        }
      }
      await waitFor(() => expect(heard).toEqual(['Codex replied. Done.']));
      expect(heardOnceInFront).toEqual([[]]);
      window.dispatchEvent(new Event('focus'));
      await framesPass();
      expect(heard).toHaveLength(1);
    },
  );

  test('a reply completed offline waits for the whole replay and the foreground, then comes once', async () => {
    const info = openThread({ lastSeq: 2 });
    render(<ThreadView info={info} />);
    const heard = recordAnnouncements();
    pushEvents([started, chunk('History.', 'old'), ended('end_turn'), started], 0);
    const dropped = socket;
    act(() => dropped.close());
    await waitFor(() => expect(FakeSocket.last).not.toBe(dropped), { timeout: 5_000 });
    if (FakeSocket.last === null) throw new Error('the client did not reconnect');
    socket = FakeSocket.last;
    act(() => {
      socket.openFromServer();
      socket.deliver({ op: 'subscribed', threadId, fromSeq: 4, info: { ...info, lastSeq: 6 } });
    });
    pushEvents([chunk('Back online.', 'missed'), ended('end_turn')], 4);
    expect(heard).toEqual([]);
    onTestFinished(() => window.focus());
    window.parent.focus();
    await vi.waitFor(() => expect(document.hasFocus()).toBe(false));
    pushEvent({ kind: 'status', status: 'ready', ts: 10 }, 6);
    await act(async () => {});
    expect(heard).toEqual([]);
    window.focus();
    await waitFor(() => expect(heard).toEqual(['Codex replied. Back online.']));
    pushEvent(warning(), 7);
    await waitFor(() => expect(heard.at(-1)).toMatch(/^Codex reported:/));
    expect(heard).toHaveLength(2);
  });

  test('a hidden chat gives its title without exposing its messages, requests or failure details', async () => {
    const info = openThread();
    render(
      <div hidden>
        <ThreadView info={info} active={false} />
      </div>,
    );
    const heard = recordAnnouncements();
    pushEvents([started, chunk('Private answer.', 'reply'), ended('end_turn')], 0);
    await waitFor(() => expect(heard).toEqual(['Composed thread: Codex replied']));
    pushEvents(
      [started, asked('request', 'Private request'), asked('another', 'Another private request')],
      3,
    );
    await waitFor(() => expect(heard.at(-1)).toBe('Composed thread: Codex waits for you'));
    await framesPass();
    pushEvents(
      [
        answered('request'),
        answered('another'),
        {
          kind: 'status',
          status: 'error',
          failure: { reason: 'prompt', agentMessage: 'Rate limit reached' },
          ts: 7,
        },
      ],
      6,
    );
    await waitFor(() => expect(heard.at(-1)).toBe('Composed thread: Codex stopped with an error'));
    expect(heard).toHaveLength(3);
  });

  test('a question interrupts, then a failed message says what went wrong on screen', async () => {
    openThread();
    render(<OpenChat />);
    const heard = recordAnnouncements();
    pushEvents(
      [
        started,
        {
          kind: 'elicitation_request',
          requestId: 'which',
          message: 'Which list?',
          fields: [],
          ts: 2,
        },
      ],
      0,
    );
    await waitFor(() => expect(heard).toEqual(['Codex asks: Which list?']));
    expect(screen.getByText(heard[0])).toHaveAttribute('aria-live', 'assertive');
    pushEvents(
      [
        { kind: 'elicitation_resolved', requestId: 'which', action: 'decline', auto: false, ts: 3 },
        {
          kind: 'status',
          status: 'error',
          failure: { reason: 'prompt', agentMessage: 'Rate limit reached' },
          ts: 4,
        },
      ],
      2,
    );
    await waitFor(() =>
      expect(heard.at(-1)).toBe(
        'Codex stopped before finishing. Check what it did before you send this message again. Rate limit reached',
      ),
    );
    expect(
      within(screen.getByTestId('agent-thread-notice')).getByText('Rate limit reached'),
    ).toBeVisible();
    expect(heard).toHaveLength(2);
  });

  test('once for each turn that ends while the chat is open, after its warnings in the order they came', async () => {
    render(<ThreadView info={openThread()} />);
    expect(announcer()).toHaveAttribute('role', 'status');
    expect(announcer()).toHaveAttribute('aria-live', 'polite');
    expect(announcer()).toBeEmptyDOMElement();
    const heard = recordAnnouncements();

    pushEvents([started, warning(), su(fixture.candidates[1].update)], 0);
    pushEvent(chunk('First answer.', 'a1'), 3);
    pushEvent(ended('end_turn'), 4);
    pushEvent(chunk(' More.', 'a1'), 5);
    await waitFor(() => expect(heard).toHaveLength(3), { timeout: 5_000 });
    expect(heard[0]).toMatch(/^Codex reported: Warning: Skill descriptions were shortened/);
    expect(heard[1]).toBe(
      'Codex reported: Config warning: Ignored 2 invalid entries in config.toml.',
    );
    expect(heard[2]).toBe('Codex replied. First answer.');

    heard.length = 0;
    pushEvents([started, chunk('Second answer.', 'a2'), ended('end_turn')], 6);
    await waitFor(() => expect(heard).toEqual(['Codex replied. Second answer.']));
  });

  test('that the agent waits for approval, in one piece for requests that come together', async () => {
    render(<ThreadView info={openThread()} />);
    const heard = recordAnnouncements();

    pushEvents([started, asked('menu', 'Remove the old menu')], 0);
    pushEvent(asked('menu-again', 'Remove the old menu'), 2);
    pushEvent(warning(), 3);

    await waitFor(() => expect(heard.at(-1)).toMatch(/^Codex reported:/));
    expect(heard.slice(0, -1)).toEqual([
      'Codex waits for your approval: Remove the old menu. Codex waits for your approval: Remove the old menu.',
    ]);
  });

  describe('that the agent waits, only once the person has stopped typing', () => {
    const pressKey = () => fireEvent.keyDown(document.body, { key: 'a' });
    const pass = (ms: number) =>
      act(async () => {
        vi.advanceTimersByTime(ms);
      });
    const almostAtRest = KEYS_AT_REST_MS - 50;

    beforeEach(fakeSpeechClock);

    test('a request that comes while they type is said once, after the pause', async () => {
      render(<ThreadView info={openThread()} />);
      const heard = recordAnnouncements();

      pressKey();
      pushEvents([started, asked('menu', 'Remove the old menu')], 0);
      await pass(almostAtRest);
      expect(heard).toEqual([]);
      pressKey();
      pushEvent(warning(), 2);
      await pass(almostAtRest);
      pushEvent(chunk('Still looking.', 'a1'), 3);
      expect(heard).toEqual([]);

      await pass(KEYS_AT_REST_MS);
      expect(heard).toEqual([
        'Codex waits for your approval: Remove the old menu.',
        expect.stringContaining('Codex reported:'),
      ]);
      pressKey();
      await pass(KEYS_AT_REST_MS * 3);
      expect(heard).toHaveLength(2);
      await pass(60000);
      expect(heard.slice(2)).toEqual(['Codex waits for your approval: Remove the old menu.']);
      await pass(60000);
      expect(heard).toHaveLength(3);
    });

    test('a request answered before the pause is not said', async () => {
      render(<ThreadView info={openThread()} />);
      const heard = recordAnnouncements();

      pressKey();
      pushEvents([started, asked('menu', 'Remove the old menu')], 0);
      await pass(almostAtRest);
      pushEvents([answered('menu'), warning()], 2);
      await pass(KEYS_AT_REST_MS * 3);

      expect(heard).toEqual([expect.stringContaining('Codex reported:')]);
    });

    test('a request that comes when their keys are at rest is said at once', async () => {
      render(<ThreadView info={openThread()} />);
      const heard = recordAnnouncements();
      pressKey();
      await pass(KEYS_AT_REST_MS);

      pushEvents([started, asked('menu', 'Remove the old menu')], 0);
      await pass(KEYS_AT_REST_MS / 2);

      expect(heard).toEqual(['Codex waits for your approval: Remove the old menu.']);
      expect(screen.getByText(heard[0])).toHaveAttribute('aria-live', 'assertive');
    });

    test('requests a moment apart are said and repeated together, and a later one on its own', async () => {
      render(<ThreadView info={openThread()} />);
      const heard = recordAnnouncements();
      const together =
        'Codex waits for your approval: Remove the old menu. Codex waits for your approval: Clear the cache.';
      const later = 'Codex waits for your approval: Rename the page.';

      pushEvents([started, asked('menu', 'Remove the old menu')], 0);
      await pass(40);
      pushEvent(asked('cache', 'Clear the cache'), 2);
      await pass(500);
      expect(heard).toEqual([together]);

      pushEvent(asked('page', 'Rename the page'), 3);
      await pass(500);
      expect(heard).toEqual([together, later]);

      await pass(61_000);
      expect(heard).toEqual([together, later, together, later]);
      await pass(120_000);
      expect(heard).toHaveLength(4);
    });
  });

  test('that a request from before the chat was opened still waits, but not one answered further on in its history', async () => {
    render(<ThreadView info={openThread({ lastSeq: 3, status: 'awaiting_permission' })} />);
    const heard = recordAnnouncements();

    pushEvents([started, asked('notes', 'Read the old notes')], 0);
    pushEvents([answered('notes'), asked('menu', 'Remove the old menu')], 2);
    pushEvent(warning(), 4);

    await waitFor(() => expect(heard.at(-1)).toMatch(/^Codex reported:/));
    expect(heard.slice(0, -1)).toEqual(['Codex waits for your approval: Remove the old menu.']);
  });

  test('that a request from while the connection was down still waits, but not one answered by then', async () => {
    const info = openThread();
    render(<ThreadView info={info} />);
    const heard = recordAnnouncements();
    pushEvent(started, 0);

    const dropped = socket;
    act(() => dropped.close());
    await waitFor(() => expect(FakeSocket.last).not.toBe(dropped), { timeout: 5_000 });
    if (FakeSocket.last === null) throw new Error('the client did not reconnect');
    socket = FakeSocket.last;
    act(() => {
      socket.openFromServer();
      socket.deliver({ op: 'subscribed', threadId, fromSeq: 1, info: { ...info, lastSeq: 3 } });
    });
    pushEvents(
      [
        asked('notes', 'Read the old notes'),
        answered('notes'),
        asked('menu', 'Remove the old menu'),
      ],
      1,
    );
    pushEvent(warning(), 4);

    await waitFor(() => expect(heard.at(-1)).toMatch(/^Codex reported:/));
    expect(heard.slice(0, -1)).toEqual(['Codex waits for your approval: Remove the old menu.']);
  });

  test('not that an agent which has stopped still waits', async () => {
    render(<ThreadView info={openThread({ lastSeq: 1, status: 'exited' })} />);
    const heard = recordAnnouncements();

    pushEvents([started, asked('menu', 'Remove the old menu')], 0);
    pushEvent(warning(), 2);

    await waitFor(() => expect(heard).not.toEqual([]));
    expect(heard).toEqual([expect.stringContaining('Codex reported:')]);
  });

  test('not that a request still waits which was left behind when the agent ended, once the chat goes on', async () => {
    const before = openThread({ archived: true, status: 'exited', lastSeq: 1 });
    render(<OpenChat />);
    const heard = recordAnnouncements();
    pushEvents([started, asked('menu', 'Remove the old menu')], 0);

    pushEvent(ended('cancelled'), 2);
    act(() => {
      socket.deliver({
        op: 'info',
        info: { ...before, archived: false, status: 'spawning', lastSeq: 3 },
      });
    });
    pushEvent({ kind: 'status', status: 'spawning', ts: 10 }, 3);
    pushEvent(warning(), 4);

    await waitFor(() => expect(heard.at(-1)).toMatch(/^Codex reported:/));
    expect(heard).toEqual(['Starting Codex…', expect.stringContaining('Codex reported:')]);
    expect(screen.getByTestId('agent-thread-permission-outcome')).toHaveTextContent('Not answered');
  });

  test.for([
    ['closing the chat', 1],
    ['the server going away', 0],
  ] as const)(
    'an old turn cut off by %s is not heard as interrupted when the chat is resumed',
    async ([, lastSeq]) => {
      render(<ThreadView info={openThread({ lastSeq })} />);
      screen.getByTestId('agent-thread-composer').focus();
      const heard = recordAnnouncements();
      pushEvents([started, ended('cancelled')].slice(0, lastSeq + 1), 0);
      const resumed: ThreadEvent[] = [
        ...(lastSeq === 0 ? [ended('cancelled')] : []),
        { kind: 'user_message', content: 'go on', ts: 10 },
        { kind: 'status', status: 'spawning', ts: 11 },
        { kind: 'status', status: 'ready', ts: 12 },
      ];
      pushEvents(resumed, lastSeq + 1);
      await framesPass();
      pushEvents(
        [started, chunk('All set.', 'a'), ended('end_turn')],
        lastSeq + 1 + resumed.length,
      );
      await waitFor(() => expect(heard).toContain('Codex replied. All set.'));
      expect(heard).toEqual(['Codex replied. All set.']);
    },
  );

  test('a turn stopped because the chat was open in no window gives that reason', async () => {
    render(<ThreadView info={openThread()} />);
    screen.getByTestId('agent-thread-composer').focus();
    const heard = recordAnnouncements();
    pushEvents(
      [
        started,
        { kind: 'turn_ended', stopReason: 'cancelled', unwatchedMs: 600_000, ts: 840_001 },
        { kind: 'status', status: 'ready', ts: 840_002 },
      ],
      0,
    );
    await waitFor(() => expect(heard).toHaveLength(1));
    expect(heard).toEqual(["Stopped because this chat wasn't open in any window for 10 minutes"]);
  });

  test('not for a turn that was stopped, nor for one read back from history', async () => {
    render(<ThreadView info={openThread({ lastSeq: 2 })} />);
    const heard = recordAnnouncements();

    pushEvents([started, chunk('Old answer.', 'a1'), ended('end_turn')], 0);
    pushEvents([started, chunk('Cut short', 'a2'), ended('cancelled')], 3);
    pushEvent(warning(), 6);

    await waitFor(() => expect(heard).not.toEqual([]));
    expect(heard).toEqual([expect.stringContaining('Codex reported:')]);
  });
});

describe('composed transcript: existing rows keep their behaviour', () => {
  test('a startup failure still offers Retry, and the warning card carries none of it', async () => {
    render(<ThreadView info={openThread({ status: 'error' })} />);

    pushEvents(
      [
        su(fixture.candidates[0].update),
        {
          kind: 'status',
          status: 'error',
          ts: 2,
          failure: { reason: 'connect', agentMessage: 'initialize failed' },
        },
      ],
      0,
    );

    const failure = screen.getByTestId('agent-thread-notice');
    const retry = screen.getByTestId('agent-thread-retry');
    expect(failure.contains(retry)).toBe(true);
    expect(noticeCards()[0].contains(retry)).toBe(false);
    expect(within(noticeCards()[0]).queryAllByRole('button')).toHaveLength(0);

    await act(async () => {
      await userEvent.click(retry);
    });

    expect(socket.sent.map((frame) => JSON.parse(frame).op)).toContain('retry');
  });

  test('a failed prompt still offers Edit and resend, which adds it to what you had typed', async () => {
    render(<ThreadView info={openThread({ status: 'ready' })} />);

    pushEvents(
      [
        { kind: 'user_message', content: 'summarise the skills', ts: 1 },
        su(fixture.candidates[0].update),
        {
          kind: 'status',
          status: 'error',
          ts: 3,
          failure: { reason: 'prompt', agentMessage: 'the turn failed' },
        },
      ],
      0,
    );

    const composer = screen.getByTestId('agent-thread-composer');
    await userEvent.click(composer);
    await userEvent.keyboard('In one line.');
    const restore = screen.getByTestId('agent-thread-restore');
    expect(restore.textContent).toContain('Edit and resend');

    await act(async () => {
      await userEvent.click(restore);
    });

    expect(composer.textContent).toMatch(/^In one line\.\s*summarise the skills$/);
  });

  test('replies and a thought folded with its tool call keep their rows alongside a warning', () => {
    render(<ThreadView info={openThread()} />);

    pushEvents(
      [
        { kind: 'user_message', content: 'run the tests', ts: 1 },
        su({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Checking the suite.' },
        }),
        su({
          sessionUpdate: 'tool_call',
          toolCallId: 'call-1',
          title: 'Run tests',
          kind: 'execute',
          status: 'completed',
        }),
        su(fixture.candidates[0].update),
        chunk('Everything passes.', 'm1'),
      ],
      0,
    );

    expect(transcriptRows().map(([id]) => id)).toEqual([
      'agent-thread-user-message',
      'agent-thread-step-run',
      'agent-thread-agent-notice',
      'agent-thread-agent-message',
    ]);
    expect(screen.getByTestId('agent-thread-step-run').textContent).toContain('Ran 1 command');
    expect(screen.getByTestId('agent-thread-agent-message').textContent).toContain(
      'Everything passes.',
    );
  });

  test('a warning mid-turn does not end the turn', () => {
    render(<ThreadView info={openThread({ status: 'running' })} />);

    pushEvents(
      [
        { kind: 'user_message', content: 'check the skills', ts: 1 },
        { kind: 'turn_started', ts: 2 },
        su(fixture.candidates[0].update),
      ],
      0,
    );

    expect(noticeCards()).toHaveLength(1);
    expect(screen.getByTestId('agent-thread-working')).not.toBeNull();

    pushEvent({ kind: 'turn_ended', stopReason: 'end_turn', ts: 4 }, 3);

    expect(screen.queryByTestId('agent-thread-working')).toBeNull();
    expect(noticeCards()).toHaveLength(1);
  });
});
