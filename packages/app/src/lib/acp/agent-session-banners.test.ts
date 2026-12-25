import type {
  ThreadEvent,
  ThreadInfo,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { OkDesktopNotificationShowRequest } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, describe, expect, test } from 'vitest';
import {
  type AgentSessionBannerSink,
  agentSessionBannerSubject,
  startAgentSessionBanners,
} from './agent-session-banners';
import {
  ASKING_AGENT,
  CRASHING_AGENT,
  type RealAgentHost,
  startRealAgentHost,
} from './real-agent-host.test-helper';
import { AgentThreadClient } from './thread-client';

type BannerCall =
  | { readonly kind: 'show'; readonly subject: string; readonly content: unknown }
  | { readonly kind: 'withdraw'; readonly subject: string };

function recordingNotifications(): { calls: BannerCall[]; sink: AgentSessionBannerSink } {
  const calls: BannerCall[] = [];
  return {
    calls,
    sink: {
      show: async (request: OkDesktopNotificationShowRequest) => {
        calls.push({ kind: 'show', subject: request.subject, content: request.content });
      },
      withdraw: async (subject: string) => {
        calls.push({ kind: 'withdraw', subject });
      },
    },
  };
}

async function until(predicate: () => boolean, label: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function shown(threadId: string, state: string): BannerCall {
  return {
    kind: 'show',
    subject: agentSessionBannerSubject(threadId),
    content: { kind: 'agent-session', state, session: threadId },
  };
}

function withdrawn(threadId: string): BannerCall {
  return { kind: 'withdraw', subject: agentSessionBannerSubject(threadId) };
}

function callsFor(calls: readonly BannerCall[], threadId: string): BannerCall[] {
  return calls.filter(({ subject }) => subject === agentSessionBannerSubject(threadId));
}

function pendingRequestId(client: AgentThreadClient, threadId: string): string | null {
  const events = client.getThread(threadId)?.events ?? [];
  const resolved = new Set(
    events.flatMap((event) => (event.kind === 'permission_resolved' ? [event.requestId] : [])),
  );
  const open = events.find(
    (event) => event.kind === 'permission_request' && !resolved.has(event.requestId),
  );
  return open?.kind === 'permission_request' ? open.requestId : null;
}

function turnsEnded(client: AgentThreadClient, threadId: string): number {
  return (client.getThread(threadId)?.events ?? []).filter((event) => event.kind === 'turn_ended')
    .length;
}

let host: RealAgentHost | null = null;
const stops: Array<() => void> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) stop();
  await host?.close();
  host = null;
});

function watch(client: AgentThreadClient, isFocused = () => false): BannerCall[] {
  const { calls, sink } = recordingNotifications();
  stops.push(startAgentSessionBanners({ source: client, notifications: sink, isFocused }));
  return calls;
}

async function windowWatching(options: { permissionTimeoutMs?: number } = {}): Promise<{
  agentHost: RealAgentHost;
  client: AgentThreadClient;
  calls: BannerCall[];
}> {
  const agentHost = await startRealAgentHost({
    agents: [ASKING_AGENT, CRASHING_AGENT],
    brainSkillSourceDir: null,
    ...options,
  });
  host = agentHost;
  const client = agentHost.connect();
  return { agentHost, client, calls: watch(client) };
}

function startAskingSession(client: AgentThreadClient): Promise<{ threadId: string }> {
  return client.createThread({
    agent: { source: 'custom', id: ASKING_AGENT.id },
    prompt: 'please ask before writing the file',
  });
}

async function askingSession(client: AgentThreadClient): Promise<{ threadId: string }> {
  const info = await startAskingSession(client);
  await until(() => pendingRequestId(client, info.threadId) !== null, 'the permission request');
  return { threadId: info.threadId };
}

describe.skipIf(process.platform === 'win32')(
  'banners for the sessions of a real agent host',
  () => {
    test('a waiting agent raises "needs input" once, also across a reconnect, answering withdraws it, and the finished turn says so', async () => {
      const { agentHost, client, calls } = await windowWatching();
      const { threadId } = await askingSession(client);
      await until(() => calls.length === 1, 'the needs-input banner');

      const mark = agentHost.deliveredFrames.length;
      agentHost.dropConnections();
      void client.listThreads();
      await until(
        () =>
          agentHost.deliveredFrames
            .slice(mark)
            .some((frame) => frame.op === 'subscribed' && frame.threadId === threadId),
        'the window to resubscribe',
      );
      expect(calls).toEqual([shown(threadId, 'needs-input')]);

      const requestId = pendingRequestId(client, threadId);
      if (requestId === null) throw new Error('no pending request');
      client.respondPermission(threadId, requestId, { kind: 'selected', optionId: 'allow' });
      await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');
      expect(calls).toEqual([
        shown(threadId, 'needs-input'),
        withdrawn(threadId),
        shown(threadId, 'finished'),
      ]);
    }, 60_000);

    test('an unanswered request is replaced by a quiet "stopped waiting" that a reloaded window shows without raising anything and a new message clears', async () => {
      const { agentHost, client, calls } = await windowWatching({ permissionTimeoutMs: 300 });
      const { threadId } = await startAskingSession(client);
      await until(() => turnsEnded(client, threadId) === 1, 'the turn to end');
      const expired = [
        shown(threadId, 'needs-input'),
        shown(threadId, 'stopped-waiting'),
        shown(threadId, 'stopped-unanswered'),
      ];
      expect(calls).toEqual(expired);
      expect(client.getThreadStoppedWaiting(threadId)).toBe(true);

      const reloaded = agentHost.connect();
      const replayed = watch(reloaded);
      await until(
        () => reloaded.getThread(threadId)?.lastSeq === client.getThread(threadId)?.lastSeq,
        'the replay',
      );
      expect(reloaded.getThread(threadId)?.events.length).toBeGreaterThan(0);
      expect(replayed).toEqual([]);
      expect(reloaded.getThreadStoppedWaiting(threadId)).toBe(true);

      client.prompt(threadId, 'carry on without asking');
      await until(() => turnsEnded(client, threadId) === 2, 'the second turn to end');
      expect(calls).toEqual([...expired, shown(threadId, 'finished')]);
      expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
    }, 60_000);

    const personEnds: ReadonlyArray<{
      readonly name: string;
      readonly end: (client: AgentThreadClient, threadId: string) => void;
      readonly turns: number;
      readonly after: (threadId: string) => readonly BannerCall[];
    }> = [
      {
        name: 'cancels the turn',
        end: (client, threadId) => client.cancel(threadId),
        turns: 1,
        after: () => [],
      },
      {
        name: 'sends a new message',
        end: (client, threadId) => client.steer(threadId, 'carry on without asking'),
        turns: 2,
        after: (threadId) => [shown(threadId, 'finished')],
      },
    ];

    for (const { name, end, turns, after } of personEnds) {
      test(`when the person ${name}, the request's banner is withdrawn and the turn they ended raises nothing`, async () => {
        const { client, calls } = await windowWatching();
        const { threadId } = await askingSession(client);
        await until(() => calls.length === 1, 'the needs-input banner');
        end(client, threadId);
        await until(() => turnsEnded(client, threadId) === turns, 'the turns to end');

        expect(calls).toEqual([
          shown(threadId, 'needs-input'),
          withdrawn(threadId),
          ...after(threadId),
        ]);
        expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
      }, 60_000);
    }

    test('closing a waiting session, here or from another window, withdraws its banner and raises no failure', async () => {
      const { agentHost, client, calls } = await windowWatching();
      const closedHere = await askingSession(client);
      const closedElsewhere = await askingSession(client);
      await until(() => calls.length === 2, 'both needs-input banners');
      const elsewhere = agentHost.connect();
      await until(
        () => elsewhere.getThread(closedElsewhere.threadId) !== null,
        'the other window to see the session',
      );

      client.closeThread(closedHere.threadId);
      elsewhere.closeThread(closedElsewhere.threadId);

      for (const { threadId } of [closedHere, closedElsewhere]) {
        await until(
          () => client.getThread(threadId)?.info.archived === true,
          'the session to close',
        );
        expect(callsFor(calls, threadId)).toEqual([
          shown(threadId, 'needs-input'),
          withdrawn(threadId),
        ]);
      }
    }, 60_000);

    test('an agent that dies raises one "failed" banner, mid-turn or idle after it finished, and a reloaded window repeats neither', async () => {
      const { agentHost, client, calls } = await windowWatching();
      const agent = { source: 'custom', id: CRASHING_AGENT.id } as const;
      const midTurn = await client.createThread({ agent, prompt: 'do the work' });
      const idle = await client.createThread({ agent, prompt: 'exit after finishing' });
      const statusOf = ({ threadId }: ThreadInfo) => agentHost.manager.getInfo(threadId)?.status;
      await until(
        () => statusOf(midTurn) === 'error' && statusOf(idle) === 'exited' && calls.length >= 3,
        'both sessions to report their failure',
      );

      expect(callsFor(calls, midTurn.threadId)).toEqual([shown(midTurn.threadId, 'failed')]);
      expect(callsFor(calls, idle.threadId)).toEqual([
        shown(idle.threadId, 'finished'),
        shown(idle.threadId, 'failed'),
      ]);

      const reloaded = agentHost.connect();
      const replayed = watch(reloaded);
      for (const { threadId } of [midTurn, idle])
        await until(
          () => reloaded.getThread(threadId)?.lastSeq === client.getThread(threadId)?.lastSeq,
          'the replay',
        );
      expect(replayed).toEqual([]);
    }, 60_000);
  },
);

describe('banners for a session log', () => {
  const threadId = 'watched-session';
  const info: ThreadInfo = {
    threadId,
    agent: { source: 'custom', id: 'asking-agent', name: 'Asking agent' },
    title: 'Watched',
    status: 'running',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: -1,
  };

  function sessionLog(isFocused?: () => boolean) {
    const client = new AgentThreadClient();
    const receive = (frame: ThreadServerFrame) => client.receiveServerFrame(JSON.stringify(frame));
    receive({ op: 'subscribed', threadId, fromSeq: 0, info });
    const calls = watch(client, isFocused);
    let seq = 0;
    return {
      client,
      calls,
      receive,
      record: (...events: ThreadEvent[]) => {
        for (const event of events) receive({ op: 'event', threadId, seq: seq++, event });
      },
    };
  }

  const started: ThreadEvent = { kind: 'turn_started', ts: 1 };
  const ended = (stopReason: 'end_turn' | 'cancelled'): ThreadEvent => ({
    kind: 'turn_ended',
    stopReason,
    ts: 9,
  });
  const asks = (requestId: string): ThreadEvent => ({
    kind: 'permission_request',
    requestId,
    toolCall: { toolCallId: requestId, title: 'Write asked.txt', kind: 'edit' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    ts: 2,
  });
  const allowed = (requestId: string): ThreadEvent => ({
    kind: 'permission_resolved',
    requestId,
    optionId: 'allow',
    auto: false,
    ts: 3,
  });
  const dropped = (
    requestId: string,
    reason: 'timeout' | 'cancelled' | 'steered' | 'closed',
    auto = true,
  ): ThreadEvent => ({
    kind: 'permission_resolved',
    requestId,
    optionId: null,
    auto,
    reason,
    ts: 3,
  });

  test("a focused window raises nothing, and an expiry it is looking at withdraws the request's banner", () => {
    const { calls, record } = sessionLog(() => true);
    record(started, asks('r1'), dropped('r1', 'timeout'), ended('end_turn'));

    expect(calls).toEqual([withdrawn(threadId)]);
  });

  test('a request that arrived while the window was focused still says the agent stopped waiting once the person left', () => {
    let focused = true;
    const { calls, record } = sessionLog(() => focused);
    record(started, asks('r1'));
    focused = false;
    record(dropped('r1', 'timeout'), ended('end_turn'));

    expect(calls).toEqual([
      shown(threadId, 'stopped-waiting'),
      shown(threadId, 'stopped-unanswered'),
    ]);
  });

  test('with two requests open at once, the banner stays until both are answered', () => {
    const { calls, record } = sessionLog();
    record(started, asks('r1'), asks('r2'), allowed('r1'));
    expect(calls).toEqual([shown(threadId, 'needs-input')]);

    record(allowed('r2'), ended('end_turn'));
    expect(calls).toEqual([
      shown(threadId, 'needs-input'),
      withdrawn(threadId),
      shown(threadId, 'finished'),
    ]);
  });

  test('a working turn the person cancels raises nothing', () => {
    const { calls, record } = sessionLog();
    record(started, ended('cancelled'));

    expect(calls).toEqual([]);
  });

  test.each<{ after: string; events: ThreadEvent[]; last: BannerCall[] }>([
    {
      after: 'the next one is answered, the turn still says the agent stopped',
      events: [allowed('r2'), ended('end_turn')],
      last: [shown(threadId, 'stopped-unanswered')],
    },
    {
      after: 'the person dismisses only the next one, the turn still says the agent stopped',
      events: [dropped('r2', 'cancelled', false), ended('end_turn')],
      last: [shown(threadId, 'stopped-unanswered')],
    },
    {
      after: 'the person cancels the turn, the turn they ended raises nothing',
      events: [dropped('r2', 'cancelled'), ended('cancelled')],
      last: [],
    },
    {
      after: 'the person sends a new message, only the turn it starts says it finished',
      events: [
        dropped('r2', 'steered'),
        ended('cancelled'),
        { kind: 'user_message', content: 'carry on without asking', ts: 10 },
        started,
        ended('end_turn'),
      ],
      last: [shown(threadId, 'finished')],
    },
    {
      after: 'the person closes the session, the turn it ended raises nothing',
      events: [
        dropped('r2', 'closed'),
        ended('cancelled'),
        { kind: 'status', status: 'exited', detail: 'thread closed', ts: 10 },
      ],
      last: [],
    },
  ])('after one request expired and $after', ({ events, last }) => {
    const { client, calls, record } = sessionLog();
    record(started, asks('r1'), dropped('r1', 'timeout'), asks('r2'));
    expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
    record(...events);

    expect(calls).toEqual([
      shown(threadId, 'needs-input'),
      shown(threadId, 'stopped-waiting'),
      shown(threadId, 'needs-input'),
      withdrawn(threadId),
      ...last,
    ]);
    expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
  });

  test('a session that stopped waiting is no longer marked once it is closed, also when it is opened from history', () => {
    const { client, receive, record } = sessionLog();
    const events = [started, asks('r1'), dropped('r1', 'timeout'), ended('end_turn')];
    record(...events);
    expect(client.getThreadStoppedWaiting(threadId)).toBe(true);

    const closed: ThreadInfo = { ...info, archived: true, status: 'exited', lastSeq: 3 };
    receive({ op: 'info', info: closed });
    expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
    client.openArchivedThread(threadId);
    receive({ op: 'subscribed', threadId, fromSeq: 0, info: closed });
    receive({ op: 'events', threadId, fromSeq: 0, events });
    expect(client.getThread(threadId)?.events).toEqual(events);
    expect(client.getThreadStoppedWaiting(threadId)).toBe(false);
  });
});
