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
import { KEYS_AT_REST_MS } from './AgentNoticeAnnouncer';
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
    const announcer = screen.getByTestId('agent-thread-warning-announcer');
    const spoken: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes) spoken.push(node.textContent ?? '');
    });
    observer.observe(announcer, { childList: true });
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
  const announcer = () => screen.getByTestId('agent-thread-warning-announcer');

  function OpenChat() {
    const chat = useAgentThread(threadId);
    return chat === null ? null : <ThreadView info={chat.info} />;
  }

  function recordAnnouncements(): string[] {
    const heard: string[] = [];
    const observer = new MutationObserver(() => {
      const text = announcer().textContent ?? '';
      if (text !== '') heard.push(text);
    });
    observer.observe(announcer(), { childList: true, characterData: true, subtree: true });
    onTestFinished(() => observer.disconnect());
    return heard;
  }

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
    expect(heard[2]).toBe('Codex replied');

    heard.length = 0;
    pushEvents([started, chunk('Second answer.', 'a2'), ended('end_turn')], 6);
    await waitFor(() => expect(heard).toEqual(['Codex replied']));
  });

  test('that the agent waits for approval, once for each request and with what it is about', async () => {
    render(<ThreadView info={openThread()} />);
    const heard = recordAnnouncements();

    pushEvents([started, asked('menu', 'Remove the old menu')], 0);
    pushEvent(asked('menu-again', 'Remove the old menu'), 2);
    pushEvent(warning(), 3);

    await waitFor(() => expect(heard.at(-1)).toMatch(/^Codex reported:/));
    expect(heard.slice(0, -1)).toEqual([
      'Waiting for your approval. Remove the old menu',
      'Waiting for your approval. Remove the old menu',
    ]);
  });

  describe('that the agent waits, only once the person has stopped typing', () => {
    const pressKey = () => fireEvent.keyDown(document.body, { key: 'a' });
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const almostAtRest = KEYS_AT_REST_MS - 50;

    beforeEach(() => {
      vi.useFakeTimers();
    });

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
      expect(heard).toEqual([expect.stringContaining('Codex reported:')]);

      await pass(KEYS_AT_REST_MS);
      expect(heard.slice(1)).toEqual(['Waiting for your approval. Remove the old menu']);
      pressKey();
      await pass(KEYS_AT_REST_MS * 3);
      expect(heard).toHaveLength(2);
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

      expect(heard).toEqual(['Waiting for your approval. Remove the old menu']);
    });
  });

  test('that a request from before the chat was opened still waits, but not one answered further on in its history', async () => {
    render(<ThreadView info={openThread({ lastSeq: 3, status: 'awaiting_permission' })} />);
    const heard = recordAnnouncements();

    pushEvents([started, asked('notes', 'Read the old notes')], 0);
    pushEvents([answered('notes'), asked('menu', 'Remove the old menu')], 2);
    pushEvent(warning(), 4);

    await waitFor(() => expect(heard.at(-1)).toMatch(/^Codex reported:/));
    expect(heard.slice(0, -1)).toEqual(['Waiting for your approval. Remove the old menu']);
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
    expect(heard.slice(0, -1)).toEqual(['Waiting for your approval. Remove the old menu']);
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

    await waitFor(() => expect(heard).not.toEqual([]));
    expect(heard).toEqual([expect.stringContaining('Codex reported:')]);
    expect(screen.getByTestId('agent-thread-permission-outcome')).toHaveTextContent('Not answered');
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
