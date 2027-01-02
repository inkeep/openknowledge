import { setImmediate } from 'node:timers/promises';
import {
  parseThreadClientFrame,
  type ThreadClientFrame,
  type ThreadInfo,
  type ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { AgentChatHost } from '@/comments/open-agent-chat';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { clearBrainScopeLeaving, markBrainScopeLeaving, switchBrainScope } from '@/lib/brain-scope';
import { toast, toastId } from '@/lib/toast';
import { AGENT_CHAT_OPEN_BREADCRUMB, chatOpenTimings } from './chat-open-timing';
import { RECONNECT_MAX_MS } from './thread-channel-machine';
import {
  AgentThreadClient,
  bindAgentThreadAddress,
  getAgentThreadClient,
  holdAgentThreadClient,
  type PromptReceipt,
  ThreadAttachmentsUnavailableError,
  ThreadChannelUnavailableError,
  ThreadCreateError,
  ThreadResumeError,
} from './thread-client';
import { dropFirstMessage, holdFirstMessage, isFirstMessageHeld } from './unsent-first-message';

class FakeSocket {
  static OPEN = 1;
  static sockets: FakeSocket[] = [];
  readonly url: string;
  readyState = 0;
  readonly sent: ThreadClientFrame[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.sockets.push(this);
  }
  send(raw: string): void {
    const frame = parseThreadClientFrame(raw);
    if (frame !== null) this.sent.push(frame);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  receive(frame: ThreadServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const clients: AgentThreadClient[] = [];
const PLACE_A = 'place-a' as AgentChatHost;
const PLACE_B = 'place-b' as AgentChatHost;

function newClient(host?: AgentChatHost): AgentThreadClient {
  const client = new AgentThreadClient(undefined, host);
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.setUrl(null);
  FakeSocket.sockets = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const info: ThreadInfo = {
  threadId: 't1',
  agent: { id: 'echo', name: 'Echo', source: 'custom' },
  title: 'Chat',
  status: 'auth_required',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
  modes: null,
  configOptions: null,
};

function latestSocket(): FakeSocket {
  const socket = FakeSocket.sockets.at(-1);
  if (socket === undefined) throw new Error('no socket was opened');
  return socket;
}

function connectedClient(
  capabilities?: {
    sendAcknowledgements?: true;
    maxFrameBytes?: number;
    submissionScope?: string;
    repeatRefusedAfterDelete?: true;
    earlyStart?: true;
  },
  threads: ThreadInfo[] = [info],
) {
  vi.stubGlobal('WebSocket', FakeSocket);
  const client = newClient();
  client.setUrl('ws://project-a/collab/thread');
  const socket = latestSocket();
  socket.open();
  socket.receive({
    op: 'threads',
    threads,
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...capabilities },
  });
  return { client, socket };
}

test('a resumed replacement chat keeps running when its brain goes into the background', async () => {
  const { client } = connectedClient();
  client.retireEndpoint();
  client.showAt('ws://replacement/collab/thread');
  const socket = latestSocket();
  socket.open();
  const archived: ThreadInfo = { ...info, status: 'exited', archived: true, resumable: true };
  socket.receive({ op: 'threads', threads: [archived] });
  expect(client.getOpenTabs()).toEqual([archived]);

  const resumed = client.resumeThread(info.threadId, 'continue');
  await flush();
  const request = socket.sent.find((frame) => frame.op === 'resume') ?? expect.unreachable();
  const live: ThreadInfo = { ...archived, status: 'running', archived: false };
  socket.receive({ op: 'resumed', reqId: request.reqId, info: live });
  await resumed;
  client.keepWhileUnfinished();

  expect(socket.sent).not.toContainEqual({ op: 'close', threadId: info.threadId });
  expect(socket.readyState).toBe(FakeSocket.OPEN);
  expect(client.getThread(info.threadId)?.info).toEqual(live);
});

describe('a chat closed in another window', () => {
  const events = Array.from({ length: 8 }, (_, seq) => ({
    kind: 'user_message' as const,
    content: `message ${seq}`,
    ts: seq + 1,
  }));
  const { threadId } = info;
  const closed: ThreadInfo = { ...info, archived: true, status: 'exited', lastSeq: 7 };
  const eventsFrom = (fromSeq: number, end?: number): ThreadServerFrame => ({
    op: 'events',
    threadId,
    fromSeq,
    events: events.slice(fromSeq, end),
  });
  const answerSubscribe = (socket: FakeSocket, sinceSeq: number, thread: ThreadInfo): void => {
    expect(socket.sent.at(-1)).toEqual({ op: 'subscribe', threadId, sinceSeq });
    socket.receive({ op: 'subscribed', threadId, fromSeq: sinceSeq, info: thread });
    socket.receive(eventsFrom(sinceSeq));
  };

  test('while this one was disconnected opens with its whole history', async () => {
    const { client, socket } = connectedClient();
    socket.receive(eventsFrom(0, 6));

    vi.useFakeTimers();
    socket.drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS);
    const back = latestSocket();
    back.open();
    back.receive({ op: 'threads', threads: [closed] });
    answerSubscribe(back, 6, closed);

    client.openArchivedThread(threadId);
    answerSubscribe(back, 0, closed);
    expect(client.getThread(threadId)?.events).toEqual(events);
  });

  test.each([
    { from: 'its list', listed: [info] },
    { from: 'starting it', listed: [] },
  ])(
    'and resumed there shows its whole history in a window that had it from $from',
    async ({ listed }) => {
      const { client, socket } = connectedClient(undefined, listed);
      if (listed.length === 0) {
        const created = client.createThread({ agent: { source: 'custom', id: 'echo' } });
        await flush();
        const request = socket.sent.find((frame) => frame.op === 'create') ?? expect.unreachable();
        socket.receive({ op: 'created', reqId: request.reqId, info });
        await created;
      }
      socket.receive({ op: 'subscribed', threadId, fromSeq: 0, info });
      socket.receive(eventsFrom(0, 6));
      socket.receive({ op: 'info', info: closed });
      socket.sent.length = 0;

      const resumed: ThreadInfo = { ...info, status: 'running', lastSeq: 7 };
      socket.receive({ op: 'info', info: resumed });
      socket.receive(eventsFrom(6, 7));
      socket.receive(eventsFrom(7));
      expect(socket.sent).toHaveLength(1);
      answerSubscribe(socket, 0, resumed);
      expect(client.getThread(threadId)?.events).toEqual(events);
    },
  );

  const resumedElsewhere = () => {
    vi.useFakeTimers();
    const shown = vi.spyOn(toast, 'show').mockImplementation(() => toastId('unread-history'));
    onTestFinished(() => shown.mockRestore());
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const { client, socket } = connectedClient();
    bindAgentThreadAddress(client, 'ws://project-a/collab/thread');
    socket.receive({ op: 'subscribed', threadId, fromSeq: 0, info });
    socket.receive(eventsFrom(0, 6));
    socket.receive({ op: 'info', info: closed });
    socket.sent.length = 0;
    const resumed: ThreadInfo = { ...info, status: 'running', lastSeq: 7 };
    socket.receive({ op: 'info', info: resumed });
    const failToRead = (moment: string, sinceSeq = 0) => {
      expect(socket.sent.at(-1)).toEqual({ op: 'subscribe', threadId, sinceSeq });
      if (moment === 'after the answer')
        socket.receive({ op: 'subscribed', threadId, fromSeq: sinceSeq, info: resumed });
      socket.receive({ op: 'error', code: 'internal', message: 'internal error', threadId });
    };
    return { client, socket, shown, resumed, failToRead };
  };

  test.for(['before the answer', 'after the answer'])(
    'and resumed there is asked for once more when reading its history fails %s',
    async (moment) => {
      const { client, socket, shown, resumed, failToRead } = resumedElsewhere();
      failToRead(moment);
      expect(socket.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(socket.sent).toHaveLength(2);
      answerSubscribe(socket, 0, resumed);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(client.getThread(threadId)?.events).toEqual(events);
      expect(socket.sent).toHaveLength(2);

      socket.receive({ op: 'info', info: closed });
      socket.receive({ op: 'info', info: resumed });
      failToRead(moment);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(socket.sent).toHaveLength(4);
      answerSubscribe(socket, 0, resumed);
      expect(client.getThread(threadId)?.events).toEqual(events);
      expect(shown).not.toHaveBeenCalled();
    },
  );

  test.for(['before the answer', 'after the answer'])(
    'and resumed there says so when reading its history fails twice %s, and is not asked for again',
    async (moment) => {
      const { socket, shown, failToRead } = resumedElsewhere();
      failToRead(moment);
      await vi.advanceTimersByTimeAsync(5_000);
      failToRead(moment);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(socket.sent).toHaveLength(2);
      expect(shown).toHaveBeenCalledTimes(1);
      expect(shown).toHaveBeenCalledWith(
        expect.objectContaining({
          title:
            "Chat history could not be loaded. Close this chat's tab, then open the chat again from Chat history.",
        }),
      );
    },
  );

  test('and resumed there is asked for once more in a later read that fails, after a repeat that read nothing', async () => {
    const { client, socket, shown, resumed, failToRead } = resumedElsewhere();
    failToRead('before the answer');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.sent).toHaveLength(2);
    socket.receive({
      op: 'subscribed',
      threadId,
      fromSeq: 0,
      info: { ...resumed, lastSeq: -1 },
    });

    socket.receive({ op: 'info', info: closed });
    socket.receive({ op: 'info', info: resumed });
    expect(socket.sent).toHaveLength(3);
    failToRead('after the answer');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.sent).toHaveLength(4);
    answerSubscribe(socket, 0, resumed);
    expect(client.getThread(threadId)?.events).toEqual(events);
    expect(shown).not.toHaveBeenCalled();
  });

  test('and one read to its end is asked for once more only when the read after a reconnect fails', async () => {
    vi.useFakeTimers();
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const running: ThreadInfo = { ...info, lastSeq: 7 };
    const { client, socket } = connectedClient();
    socket.receive({ op: 'subscribed', threadId, fromSeq: 0, info: running });
    socket.receive(eventsFrom(0));
    const subscribes = (of: FakeSocket) => of.sent.filter((frame) => frame.op === 'subscribe');
    const asked = subscribes(socket).length;
    const failure = { op: 'error', code: 'internal', message: 'internal error', threadId } as const;
    socket.receive(failure);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(subscribes(socket)).toHaveLength(asked);

    socket.drop();
    await vi.advanceTimersByTimeAsync(RECONNECT_MAX_MS);
    const back = latestSocket();
    back.open();
    back.receive({ op: 'threads', threads: [running] });
    expect(subscribes(back)).toEqual([{ op: 'subscribe', threadId, sinceSeq: 8 }]);
    back.receive(failure);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(subscribes(back)).toHaveLength(2);
    expect(client.getThread(threadId)?.events).toEqual(events);
  });

  test('and resumed there is not asked for again when an error beside its answer was not about it', async () => {
    const { client, socket, shown, resumed, failToRead } = resumedElsewhere();
    failToRead('before the answer');
    answerSubscribe(socket, 0, resumed);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.sent).toHaveLength(1);
    expect(client.getThread(threadId)?.events).toEqual(events);
    expect(shown).not.toHaveBeenCalled();
  });
});

test('deleting a saved chat during host replacement keeps its history and unsent message', () => {
  const { client, socket } = connectedClient();
  const saved: ThreadInfo = { ...info, archived: true, status: 'exited' };
  socket.receive({ op: 'threads', threads: [saved] });
  holdFirstMessage(saved.threadId, { content: 'Still here' });
  onTestFinished(() => dropFirstMessage(saved.threadId));
  client.retireEndpoint();
  expect(client.getThreads()).toEqual([saved]);
  expect(isFirstMessageHeld(saved.threadId)).toBe(true);

  client.deleteThread(saved.threadId);
  expect(client.getThreads()).toEqual([saved]);
  expect(isFirstMessageHeld(saved.threadId)).toBe(true);
});

test('a failed replacement lookup disconnects without clearing the tabs needed on retry', () => {
  const { client } = connectedClient();
  client.retireEndpoint();
  expect(client.getConnectionStatus()).toBe('connecting');
  client.showAt(null);
  expect(client.getConnectionStatus()).toBe('closed');
  expect(client.getOpenTabs()).toEqual([info]);

  client.showAt('ws://replacement/collab/thread');
  const replacement = latestSocket();
  replacement.open();
  const saved: ThreadInfo = { ...info, archived: true, status: 'exited' };
  replacement.receive({ op: 'threads', threads: [saved] });
  expect(client.getConnectionStatus()).toBe('open');
  expect(client.getOpenTabs()).toEqual([saved]);
  expect(replacement.sent).toContainEqual({
    op: 'subscribe',
    threadId: info.threadId,
    sinceSeq: 0,
  });
});

const RECONNECT_WAIT_STEP_MS = 100;
const RECONNECT_WAIT_LIMIT_MS = RECONNECT_MAX_MS + RECONNECT_WAIT_STEP_MS;

async function msUntilNextSocket(): Promise<number> {
  const before = FakeSocket.sockets.length;
  for (
    let waited = RECONNECT_WAIT_STEP_MS;
    waited <= RECONNECT_WAIT_LIMIT_MS;
    waited += RECONNECT_WAIT_STEP_MS
  ) {
    await vi.advanceTimersByTimeAsync(RECONNECT_WAIT_STEP_MS);
    if (FakeSocket.sockets.length > before) return waited;
  }
  throw new Error(`no reconnect within ${RECONNECT_WAIT_LIMIT_MS}ms`);
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
}

type Outcome =
  | { kind: 'pending' }
  | { kind: 'resolved'; value: unknown }
  | { kind: 'rejected'; error: unknown };

function track(promise: Promise<unknown>): () => Outcome {
  let outcome: Outcome = { kind: 'pending' };
  promise.then(
    (value) => {
      outcome = { kind: 'resolved', value };
    },
    (error: unknown) => {
      outcome = { kind: 'rejected', error };
    },
  );
  return () => outcome;
}

describe('a reopening chat that is given up after the host made it', () => {
  test('replacing an unsent preview asks for another preview, never a regular thread', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient();
    const source: ThreadInfo = { ...info, acpPreview: 'v2' };
    const pending = client.createDraftReplacement(
      source,
      undefined,
      () => true,
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    const create = socket.sent.find((frame) => frame.op === 'create') ?? expect.unreachable();
    expect(create.acpPreview).toBe(true);
    socket.receive({
      op: 'created',
      reqId: create.reqId,
      info: { ...source, threadId: 'preview-replacement', status: 'ready', createdAt: 2 },
    });
    await expect(pending).resolves.toMatchObject({ acpPreview: 'v2' });
  });

  async function madeReplacement() {
    vi.useFakeTimers();
    const { client, socket } = connectedClient();
    const replacement = client.createDraftReplacement(
      info,
      undefined,
      () => true,
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    const create = socket.sent.find((frame) => frame.op === 'create') ?? expect.unreachable();
    const made: ThreadInfo = { ...info, threadId: 'replacement', status: 'ready', createdAt: 2 };
    socket.receive({ op: 'created', reqId: create.reqId, info: made });
    await replacement;
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toEqual([info.threadId]);
    return { client, socket, made };
  }

  function reconcile(socket: FakeSocket, made: ThreadInfo, client: AgentThreadClient): void {
    socket.receive({ op: 'threads', threads: [info, made] });
    expect(socket.sent).toContainEqual({ op: 'close', threadId: made.threadId });
    expect(client.getThreads().map((thread) => thread.threadId)).toEqual([info.threadId]);
    const archived: ThreadInfo = { ...made, archived: true, status: 'exited' };
    socket.receive({ op: 'threads', threads: [info, archived] });
    expect(client.getThreads()).toEqual([info, archived]);
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toEqual([info.threadId]);
  }

  test('is closed again on the next roster when its close could not be sent, and shows in history once archived', async () => {
    const { client, socket, made } = await madeReplacement();
    socket.drop();
    client.closeThread(made.threadId);
    expect(socket.sent).not.toContainEqual({ op: 'close', threadId: made.threadId });
    await msUntilNextSocket();
    const back = latestSocket();
    back.open();
    reconcile(back, made, client);
  });

  test('is closed when its brain opens again after the window left it before the close', async () => {
    const { client, socket, made } = await madeReplacement();
    client.setUrl(null);
    client.abandonDraftReplacement(made.threadId);
    expect(socket.sent).not.toContainEqual({ op: 'close', threadId: made.threadId });
    client.showAt('ws://project-a/collab/thread');
    const back = latestSocket();
    back.open();
    reconcile(back, made, client);
  });

  test('is asked to close once per connection while the host still lists it during its shutdown', async () => {
    const { client, socket, made } = await madeReplacement();
    const closes = (on: FakeSocket) =>
      on.sent.filter((frame) => frame.op === 'close' && frame.threadId === made.threadId);
    client.closeThread(made.threadId);
    for (let roster = 0; roster < 3; roster += 1)
      socket.receive({ op: 'threads', threads: [info, made] });
    expect(closes(socket)).toHaveLength(1);
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toEqual([info.threadId]);

    socket.drop();
    await msUntilNextSocket();
    const back = latestSocket();
    back.open();
    for (let roster = 0; roster < 3; roster += 1)
      back.receive({ op: 'threads', threads: [info, made] });
    expect(closes(back)).toHaveLength(1);
    reconcile(back, made, client);
    expect(closes(back)).toHaveLength(1);
  });
});

const WAITING_REQUESTS = [
  [
    'a new chat',
    (client: AgentThreadClient) => client.createThread({ agent: { source: 'custom', id: 'echo' } }),
    'create',
  ],
  ['a resume', (client: AgentThreadClient) => client.resumeThread('t1'), 'resume'],
  ['a retry', (client: AgentThreadClient) => client.retryThread('t1'), 'retry'],
  [
    'a sign-in',
    (client: AgentThreadClient) => client.authenticateThread('t1', 'device'),
    'authenticate',
  ],
  [
    'a sign-in terminal launch',
    (client: AgentThreadClient) => client.terminalAuthLaunch('t1', 'device'),
    'terminal_auth_launch',
  ],
] as const;

describe('a new chat whose connection drops before the answer, on a host that answers a repeated create with the first chat', () => {
  const ANSWERS_REPEATS = {
    submissionScope: 'host-instance-a',
    repeatRefusedAfterDelete: true,
  } as const;

  function newChat(
    client: AgentThreadClient,
    options?: Parameters<AgentThreadClient['createThread']>[2],
  ): Promise<ThreadInfo> {
    return client.createThread(
      { agent: { source: 'custom', id: 'echo' }, prompt: 'summarize the notes' },
      undefined,
      options,
    );
  }

  function createFrames(socket: FakeSocket): Extract<ThreadClientFrame, { op: 'create' }>[] {
    return socket.sent.filter(
      (frame): frame is Extract<ThreadClientFrame, { op: 'create' }> => frame.op === 'create',
    );
  }

  type HostCapabilities = {
    sendAcknowledgements?: true;
    submissionScope?: string;
    repeatRefusedAfterDelete?: true;
    maxFrameBytes?: number;
  };

  function hostReopens(socketsOpenedSoFar = 2): FakeSocket {
    expect(FakeSocket.sockets, 'sockets opened after the drop').toHaveLength(socketsOpenedSoFar);
    const socket = latestSocket();
    socket.open();
    return socket;
  }

  function rosterArrives(socket: FakeSocket, capabilities?: HostCapabilities): void {
    socket.receive({
      op: 'threads',
      threads: [info],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...capabilities },
    });
  }

  function hostComesBack(capabilities?: HostCapabilities, socketsOpenedSoFar = 2): FakeSocket {
    const socket = hostReopens(socketsOpenedSoFar);
    rosterArrives(socket, capabilities);
    return socket;
  }

  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  function expectNamedADrop(settled: Outcome): void {
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect(settled.error).toBeInstanceOf(ThreadChannelUnavailableError);
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-dropped');
  }

  test('is sent again with the same submission id and the same claim once the host is back, and resolves with the chat the host answers', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const claim = vi.fn(() => false).mockReturnValueOnce(true);
    const outcome = track(newChat(client, { claim }));
    await flush();
    const [first] = createFrames(socket);
    expect(first?.submissionId).toBeTypeOf('string');

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    expect(createFrames(back)).toEqual([]);
    expect(outcome().kind).toBe('pending');
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    const again = createFrames(back);
    expect(again).toHaveLength(1);
    expect(again[0]?.reqId).not.toBe(first?.reqId);
    expect(again[0]).toEqual({ ...first, reqId: again[0]?.reqId });
    expect(again[0]?.prompt).toBe('summarize the notes');
    expect(outcome().kind).toBe('pending');
    back.receive({
      op: 'created',
      reqId: again[0]?.reqId ?? '',
      info: { ...info, threadId: 'made-once' },
    });
    await flush();
    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: 'made-once' } });
  });

  test.each([
    ['is sent again after a wait of minutes', 4 * 60_000, 1],
    [
      'is named a drop, once the connection is back, when a repeat is no longer safe',
      6 * 60_000,
      0,
    ],
  ])('with its box open already, it %s', async (_ending, outage, repeats) => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    vi.useFakeTimers();
    const outcome = track(newChat(client, { waitsForConnection: true }));
    await flush();
    socket.drop();
    await vi.advanceTimersByTimeAsync(outage);
    expect(outcome().kind).toBe('pending');
    const back = latestSocket();
    back.open();
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();
    expect(createFrames(back)).toHaveLength(repeats);
    if (repeats === 0) expectNamedADrop(outcome());
    else expect(outcome().kind).toBe('pending');
  });

  test('new chats carry different submission ids, also from two windows', async () => {
    const oneWindow = connectedClient(ANSWERS_REPEATS);
    const otherWindow = connectedClient(ANSWERS_REPEATS);
    track(newChat(oneWindow.client));
    track(newChat(oneWindow.client));
    track(newChat(otherWindow.client));
    await flush();

    const ids = [...createFrames(oneWindow.socket), ...createFrames(otherWindow.socket)].map(
      (frame) => frame.submissionId,
    );
    expect(ids).toHaveLength(3);
    for (const id of ids) expect(id).toMatch(UUID);
    expect(new Set(ids).size).toBe(3);
  });

  test('is not sent again when the host that comes back does not answer repeats, and is named a drop', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostComesBack();
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is not sent again when another host instance comes back in its place, and is named a drop', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostComesBack({ ...ANSWERS_REPEATS, submissionScope: 'host-instance-b' });
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is not sent to another brain that the window moved to while it waited', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    client.setUrl('ws://project-b/collab/thread');
    const otherBrain = hostComesBack(ANSWERS_REPEATS, 3);
    await flush();

    expect(otherBrain.url).toBe('ws://project-b/collab/thread');
    expect(createFrames(otherBrain)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is not sent again once the launch is no longer wanted', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    let wanted = true;
    const outcome = track(newChat(client, { stillWanted: () => wanted }));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    expect(outcome().kind).toBe('pending');
    wanted = false;
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('ends at once when the brain that started it is left before the new socket opens', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const brain = new AbortController();
    const outcome = track(newChat(client, { repeatSignal: brain.signal }));
    await flush();

    socket.drop();
    await flush();
    expect(latestSocket().readyState).toBe(0);
    expect(outcome().kind).toBe('pending');
    brain.abort();
    await flush();

    expectNamedADrop(outcome());
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    expect(createFrames(back)).toEqual([]);
  });

  test('is not sent again once the brain that started it was left', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const brain = new AbortController();
    const outcome = track(newChat(client, { repeatSignal: brain.signal }));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    expect(outcome().kind).toBe('pending');
    brain.abort();
    await flush();
    expectNamedADrop(outcome());
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toEqual([]);
  });

  const ACCOUNT = {
    server: parseCloudServer('https://cloud.example') ?? expect.unreachable('it parses'),
    accountId: 'account-1',
  } as const;
  const HOME_A = { host: 'cloud', account: ACCOUNT, workspaceId: 'workspace-a' } as const;
  const HOME_B = { host: 'cloud', account: ACCOUNT, workspaceId: 'workspace-b' } as const;

  function homeClientWithADroppedCreate() {
    onTestFinished(_resetAppliedWindowView);
    vi.stubGlobal('WebSocket', FakeSocket);
    noteAppliedReport({ kind: 'home', place: HOME_A });
    const client = getAgentThreadClient(null);
    clients.push(client);
    client.setUrl('ws://home-a/collab/thread');
    const socket = latestSocket();
    socket.open();
    rosterArrives(socket, ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    return { socket, outcome };
  }

  test('is not sent again from the client of a Home that the window left while the host came back', async () => {
    const { socket, outcome } = homeClientWithADroppedCreate();
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    expect(outcome().kind).toBe('pending');
    noteAppliedReport({ kind: 'home', place: HOME_B });
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is sent again from the client of a Home while the window shows the Settings of that same workspace', async () => {
    const { socket, outcome } = homeClientWithADroppedCreate();
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    noteAppliedReport({ kind: 'other', place: HOME_A, settings: true });
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toHaveLength(1);
    expect(outcome().kind).toBe('pending');
  });

  test('is not sent again from the client of a Home while the window shows the Settings of another workspace of the same account', async () => {
    const { socket, outcome } = homeClientWithADroppedCreate();
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    noteAppliedReport({ kind: 'other', place: HOME_B, settings: true });
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is not sent again once another page of the app took the place of the one that started it', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const working: ThreadInfo = { ...info, threadId: 'still-working', status: 'running' };
    socket.receive({
      op: 'threads',
      threads: [working],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    expect(outcome().kind).toBe('pending');
    client.keepWhileUnfinished();
    back.receive({
      op: 'threads',
      threads: [working],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('ends at once as a drop on a host that can start a second chat after a delete', async () => {
    const olderHost = { submissionScope: 'host-instance-a' };
    const { client, socket } = connectedClient(olderHost);
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();

    expectNamedADrop(outcome());
    expect(FakeSocket.sockets.flatMap(createFrames)).toHaveLength(1);
  });

  test('is not sent again when the first send is older than the time for which a repeat is safe', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    const back = hostComesBack(ANSWERS_REPEATS);
    await vi.advanceTimersByTimeAsync(0);

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is not sent again when only the steady clock says that the first send is too old', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const steadyNow = performance.now();
    const steadyClock = vi.spyOn(performance, 'now').mockReturnValue(steadyNow + 5 * 60_000 + 1);
    onTestFinished(() => steadyClock.mockRestore());
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('keeps the outcome of the first send and the hold on its attachments when the app itself refuses the second one', async () => {
    const attachmentRequests: string[] = [];
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: async (request: { kind: string }) => {
            attachmentRequests.push(request.kind);
            return { ok: true, kind: request.kind, draftId: crypto.randomUUID() };
          },
        },
      },
    });
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await vi.waitFor(() => expect(createFrames(socket)).toHaveLength(1));

    socket.drop();
    await flush();
    const back = hostComesBack({ ...ANSWERS_REPEATS, maxFrameBytes: 4200 });
    await vi.waitFor(() => expectNamedADrop(outcome()));

    expect(createFrames(back)).toEqual([]);
    expect(attachmentRequests).toEqual(['create', 'retain']);
  });

  test('keeps the outcome of the first send when the second socket closes for a frame that was too large', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    expect(createFrames(back)).toHaveLength(1);
    back.drop(1009);
    await flush();
    await flush();

    expectNamedADrop(outcome());
  });

  test('ends with the refusal that the host sends for the repeat', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    const [again] = createFrames(back);
    back.receive({
      op: 'error',
      code: 'unknown-thread',
      message: 'the chat this create made was deleted',
      reqId: again?.reqId ?? '',
    });
    await flush();
    await flush();

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect(settled.error).toBeInstanceOf(ThreadCreateError);
    expect((settled.error as ThreadCreateError).code).toBe('unknown-thread');
    expect(back.sent.at(-1)).toEqual({ op: 'list' });
  });

  test('ends as a drop, not as a message that was not sent, when the host does not answer the repeat in time', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);

    socket.drop();
    await vi.advanceTimersByTimeAsync(0);
    const back = hostComesBack(ANSWERS_REPEATS);
    await vi.advanceTimersByTimeAsync(0);
    expect(createFrames(back)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);

    expectNamedADrop(outcome());
  });

  test('is sent again one time only: a second drop ends the launch, and the next socket gets no create', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);

    socket.drop();
    await vi.advanceTimersByTimeAsync(0);
    const back = hostComesBack(ANSWERS_REPEATS);
    await vi.advanceTimersByTimeAsync(0);
    expect(createFrames(back)).toHaveLength(1);
    back.drop();
    await vi.advanceTimersByTimeAsync(0);
    expectNamedADrop(outcome());
    await msUntilNextSocket();
    const third = hostComesBack(ANSWERS_REPEATS, 3);
    await vi.advanceTimersByTimeAsync(0);

    expect(createFrames(third)).toEqual([]);
  });

  test('opens the chat as a tab when the host answers the repeat with a chat that another window closed', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    const [again] = createFrames(back);
    back.receive({
      op: 'created',
      reqId: again?.reqId ?? '',
      info: { ...info, threadId: 'closed-elsewhere', archived: true },
    });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: 'closed-elsewhere' } });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toContain('closed-elsewhere');
    expect(
      back.sent.filter(
        (frame) => frame.op === 'subscribe' && frame.threadId === 'closed-elsewhere',
      ),
    ).toEqual([]);
  });

  test('sends no history request for an archived answer that the reconnect showed as archived', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    back.receive({
      op: 'threads',
      threads: [info, { ...info, threadId: 'archived-at-reconnect', archived: true }],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();
    const [again] = createFrames(back);
    back.receive({
      op: 'created',
      reqId: again?.reqId ?? '',
      info: { ...info, threadId: 'archived-at-reconnect', archived: true },
    });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved' });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toContain('archived-at-reconnect');
    expect(
      back.sent.filter(
        (frame) => frame.op === 'subscribe' && frame.threadId === 'archived-at-reconnect',
      ),
    ).toEqual([]);
  });

  test('asks for the history of an archived answer that the reconnect showed as a live chat', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    back.receive({
      op: 'threads',
      threads: [info, { ...info, threadId: 'live-then-closed' }],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();
    const [again] = createFrames(back);
    back.receive({
      op: 'created',
      reqId: again?.reqId ?? '',
      info: { ...info, threadId: 'live-then-closed', archived: true },
    });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: 'live-then-closed' } });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toContain('live-then-closed');
    const history = { op: 'subscribe', threadId: 'live-then-closed', sinceSeq: 0 };
    expect(
      back.sent.filter(
        (frame) => frame.op === 'subscribe' && frame.threadId === 'live-then-closed',
      ),
    ).toEqual([history, history]);
  });

  test('still takes the answer to the repeat after the host refuses a frame without a request id', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warned.mockRestore());
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    const [again] = createFrames(back);
    back.receive({ op: 'error', code: 'bad-frame', message: 'unrecognized frame' });
    await flush();
    await flush();
    expect(outcome().kind).toBe('pending');
    back.receive({
      op: 'created',
      reqId: again?.reqId ?? '',
      info: { ...info, threadId: 'answered-after-the-error' },
    });
    await flush();

    expect(outcome()).toMatchObject({
      kind: 'resolved',
      value: { threadId: 'answered-after-the-error' },
    });
  });

  test('names a stop, not a second drop, in the log when the window changes host while the repeat waits', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warned.mockRestore());
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    expect(createFrames(back)).toHaveLength(1);
    client.setUrl('ws://project-b/collab/thread');
    await flush();
    await flush();

    expectNamedADrop(outcome());
    expect(warned).toHaveBeenCalledWith(
      '[agent-threads] repeated create has no answer from the host',
      { kind: 'stopped' },
    );
  });

  test('sends no second history request for an archived answer whose history the host already replays', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    back.receive({
      op: 'threads',
      threads: [info, { ...info, threadId: 'closed-before-the-replay' }],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();
    const [again] = createFrames(back);
    const closed = { ...info, threadId: 'closed-before-the-replay', archived: true, lastSeq: 0 };
    back.receive({ op: 'subscribed', threadId: closed.threadId, fromSeq: 0, info: closed });
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: closed });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: closed.threadId } });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toContain(closed.threadId);
    expect(
      back.sent.filter((frame) => frame.op === 'subscribe' && frame.threadId === closed.threadId),
    ).toEqual([{ op: 'subscribe', threadId: closed.threadId, sinceSeq: 0 }]);
  });

  test('asks for the history of an archived answer that a roster showed as closed when the sender came back to the client', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    const live = { ...info, threadId: 'closed-while-away', lastSeq: 3 };
    const capabilities = {
      pathOnly: true,
      maxFrameBytes: 1024 * 1024,
      ...ANSWERS_REPEATS,
    } as const;
    back.receive({ op: 'threads', threads: [info, live], attachmentCapabilities: capabilities });
    await flush();
    const [again] = createFrames(back);
    client.keepWhileUnfinished();
    client.showAt('ws://project-a/collab/thread');
    const closed = { ...live, archived: true };
    back.receive({ op: 'threads', threads: [info, closed], attachmentCapabilities: capabilities });
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: closed });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: closed.threadId } });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toContain(closed.threadId);
    const history = { op: 'subscribe', threadId: closed.threadId, sinceSeq: 0 };
    expect(
      back.sent.filter((frame) => frame.op === 'subscribe' && frame.threadId === closed.threadId),
    ).toEqual([history, history]);
  });

  test('keeps the guess for a message that went out before a repeat that the app itself refuses', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    const message = track(client.promptAndConfirm(info.threadId, 'a message on the new socket'));
    await flush();
    rosterArrives(back, { ...ANSWERS_REPEATS, sendAcknowledgements: true, maxFrameBytes: 4200 });
    await vi.waitFor(() => expectNamedADrop(outcome()));
    expect(createFrames(back)).toEqual([]);
    expect(back.sent.filter((frame) => frame.op === 'prompt')).toHaveLength(1);
    expect(message().kind).toBe('pending');
    back.receive({ op: 'error', code: 'bad-frame', message: 'unrecognized frame' });
    await flush();

    expect(message()).toMatchObject({ kind: 'resolved', value: { kind: 'refused' } });
  });

  test('leaves the tab closed when the sender closed that chat while the repeat waited', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    back.receive({
      op: 'threads',
      threads: [info, { ...info, threadId: 'closed-here-too' }],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();
    const [again] = createFrames(back);
    client.closeThread('closed-here-too');
    back.receive({
      op: 'created',
      reqId: again?.reqId ?? '',
      info: { ...info, threadId: 'closed-here-too', archived: true },
    });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: 'closed-here-too' } });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).not.toContain('closed-here-too');
  });

  const REOPENING_DRAFT = '33333333-3333-4333-8333-333333333333';

  function reopeningChatDropped(
    client: AgentThreadClient,
    socket: FakeSocket,
    source = info,
    draftId: string | null = REOPENING_DRAFT,
  ) {
    const outcome = track(
      client.createDraftReplacement(
        source,
        draftId ?? undefined,
        () => true,
        new AbortController().signal,
      ),
    );
    return (async () => {
      await flush();
      expect(createFrames(socket)).toHaveLength(1);
      socket.drop();
      await flush();
      return { outcome, back: hostReopens() };
    })();
  }

  const made: ThreadInfo = {
    ...info,
    threadId: 'made-once',
    attachmentDraftId: REOPENING_DRAFT,
    status: 'ready',
    createdAt: 2,
  };
  const commentChat: ThreadInfo = {
    ...info,
    threadId: 'comment-elsewhere',
    commentThreadId: 'comment-1',
    status: 'ready',
    createdAt: 3,
  };
  const otherAgentChat: ThreadInfo = {
    ...info,
    threadId: 'other-agent',
    agent: { id: 'other', name: 'Other', source: 'custom' },
    status: 'ready',
    createdAt: 4,
  };
  const otherDraftChat: ThreadInfo = {
    ...info,
    threadId: 'other-draft',
    attachmentDraftId: 'draft-elsewhere',
    status: 'ready',
    createdAt: 5,
  };
  const ids = (threads: readonly ThreadInfo[]) => threads.map((thread) => thread.threadId);

  test('keeps only the reopening chat that the reconnect lists before the repeated answer out of the tabs and lists', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const { outcome, back } = await reopeningChatDropped(client, socket);
    const roster: ThreadServerFrame = {
      op: 'threads',
      threads: [info, made, commentChat, otherAgentChat, otherDraftChat],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    };
    back.receive(roster);
    await flush();
    const unrelated = [commentChat.threadId, otherAgentChat.threadId, otherDraftChat.threadId];
    expect(ids(client.getOpenTabs())).toEqual([info.threadId, ...unrelated]);
    expect(ids(client.getThreads())).toEqual([info.threadId, ...unrelated]);
    expect(ids(await client.listThreads())).toEqual([info.threadId, ...unrelated]);
    const refreshed = client.refreshThreads();
    await flush();
    back.receive(roster);
    expect(ids(await refreshed)).toEqual([info.threadId, ...unrelated]);
    expect(outcome().kind).toBe('pending');

    const [again] = createFrames(back);
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: made });
    await flush();
    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: made.threadId } });
    expect(ids(client.getOpenTabs())).toEqual([info.threadId, ...unrelated]);

    client.replaceDraftTab(info, made);
    expect(client.getOpenTabs()).toEqual([
      { ...made, recoveredFrom: info.threadId },
      commentChat,
      otherAgentChat,
      otherDraftChat,
    ]);
  });

  test("keeps another window's matching comment chat listed for comment routing while a repeat with no draft ID waits", async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const source: ThreadInfo = { ...info, commentThreadId: 'comment-1' };
    const { outcome, back } = await reopeningChatDropped(client, socket, source, null);
    const otherWindow: ThreadInfo = { ...source, threadId: 'other-window', createdAt: 3 };
    const reopened: ThreadInfo = { ...source, threadId: 'reopened', status: 'ready', createdAt: 4 };
    const roster: ThreadServerFrame = {
      op: 'threads',
      threads: [info, otherWindow, reopened],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    };
    back.receive(roster);
    await flush();

    const waiting = [info.threadId, otherWindow.threadId, reopened.threadId];
    expect(ids(await client.listThreads())).toEqual(waiting);
    const refreshed = client.refreshThreads();
    await flush();
    back.receive(roster);
    expect(ids(await refreshed)).toEqual(waiting);
    expect(outcome().kind).toBe('pending');

    const [again] = createFrames(back);
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: reopened });
    await flush();
    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: reopened.threadId } });
    expect(ids(await client.listThreads())).toEqual([info.threadId, otherWindow.threadId]);
  });

  test('keeps a reopening chat with no draft ID out of the tabs until its repeat answers, while every chat stays listed', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const { outcome, back } = await reopeningChatDropped(client, socket, info, null);
    const otherWindow: ThreadInfo = { ...info, threadId: 'other-window', createdAt: 3 };
    const reopened: ThreadInfo = { ...info, threadId: 'reopened', status: 'ready', createdAt: 6 };
    back.receive({
      op: 'threads',
      threads: [info, otherWindow, otherAgentChat, otherDraftChat, reopened],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();

    expect(ids(client.getOpenTabs())).toEqual([
      info.threadId,
      otherAgentChat.threadId,
      otherDraftChat.threadId,
    ]);
    expect(ids(await client.listThreads())).toEqual([
      info.threadId,
      otherWindow.threadId,
      otherAgentChat.threadId,
      otherDraftChat.threadId,
      reopened.threadId,
    ]);
    expect(outcome().kind).toBe('pending');

    const [again] = createFrames(back);
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: reopened });
    await flush();
    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: reopened.threadId } });
    expect(ids(client.getOpenTabs())).toEqual([
      info.threadId,
      otherWindow.threadId,
      otherAgentChat.threadId,
      otherDraftChat.threadId,
    ]);

    client.replaceDraftTab(info, reopened);
    expect(ids(client.getOpenTabs())).toEqual([
      otherWindow.threadId,
      otherAgentChat.threadId,
      otherDraftChat.threadId,
      reopened.threadId,
    ]);
  });

  test('shows a chat this window starts during the repeat once its own answer comes', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const { outcome, back } = await reopeningChatDropped(client, socket);
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();
    const regular = track(newChat(client));
    await flush();
    const [repeat, ordinary] = createFrames(back);
    const started: ThreadInfo = {
      ...info,
      threadId: 'started-here',
      status: 'ready',
      createdAt: 5,
    };
    back.receive({
      op: 'threads',
      threads: [info, made, started],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    back.receive({ op: 'created', reqId: ordinary?.reqId ?? '', info: started });
    await flush();

    expect(regular()).toMatchObject({ kind: 'resolved', value: { threadId: started.threadId } });
    expect(outcome().kind).toBe('pending');
    expect(repeat?.reqId).not.toBe(ordinary?.reqId);
    expect(ids(client.getOpenTabs())).toEqual([info.threadId, started.threadId]);
  });

  test('releases the reopening chat and keeps unrelated chats listed when the host refuses the repeat', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const { outcome, back } = await reopeningChatDropped(client, socket);
    back.receive({
      op: 'threads',
      threads: [info, made, otherAgentChat],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();
    expect(ids(client.getOpenTabs())).toEqual([info.threadId, otherAgentChat.threadId]);

    const [again] = createFrames(back);
    back.receive({
      op: 'error',
      code: 'unknown-thread',
      message: 'the chat this create made was deleted',
      reqId: again?.reqId ?? '',
    });
    await flush();
    await flush();

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect((settled.error as ThreadCreateError).code).toBe('unknown-thread');
    expect(ids(client.getOpenTabs())).toEqual([
      info.threadId,
      made.threadId,
      otherAgentChat.threadId,
    ]);
    expect(back.sent.at(-1)).toEqual({ op: 'list' });
    back.receive({
      op: 'threads',
      threads: [info, otherAgentChat],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    expect(ids(client.getOpenTabs())).toEqual([info.threadId, otherAgentChat.threadId]);
    expect(ids(client.getThreads())).toEqual([info.threadId, otherAgentChat.threadId]);
  });

  test('reports the time of the first send, not of the repeat, as the time of the request', async () => {
    vi.useFakeTimers();
    const tracked = vi.spyOn(chatOpenTimings, 'track');
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const requestedAt = performance.now();
    track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);

    socket.drop();
    await vi.advanceTimersByTimeAsync(3_000);
    const back = hostComesBack(ANSWERS_REPEATS);
    await vi.advanceTimersByTimeAsync(0);
    const [again] = createFrames(back);
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: { ...info, threadId: 'late' } });
    await vi.advanceTimersByTimeAsync(0);

    const [, timing] = tracked.mock.calls.at(-1) ?? [];
    expect(timing).toMatchObject({ requestedAt, sentAt: requestedAt });
    expect(performance.now() - requestedAt).toBe(3_000);
    tracked.mockRestore();
  });

  test('sends the time since the click with its create frame, and none for a chat with no click', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const clickedAt = performance.now();
    await vi.advanceTimersByTimeAsync(250);

    track(newChat(client, { clickedAt }));
    await vi.advanceTimersByTimeAsync(0);
    track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);

    const [clicked, unclicked] = createFrames(socket);
    expect(clicked?.clickLead).toEqual({ msToCreateCall: 250, msToCreateFrame: 250 });
    expect(unclicked).toBeDefined();
    expect(unclicked).not.toHaveProperty('clickLead');
  });

  test('sent again after a drop counts the wait for the host in its lead, and the breadcrumb keeps the first send', async () => {
    vi.useFakeTimers();
    const breadcrumbs = vi.spyOn(console, 'info').mockImplementation(() => {});
    onTestFinished(() => breadcrumbs.mockRestore());
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const clickedAt = performance.now();
    await vi.advanceTimersByTimeAsync(250);
    track(newChat(client, { clickedAt }));
    await vi.advanceTimersByTimeAsync(0);

    socket.drop();
    await vi.advanceTimersByTimeAsync(3_000);
    const back = hostComesBack(ANSWERS_REPEATS);
    await vi.advanceTimersByTimeAsync(0);
    const [again] = createFrames(back);
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: { ...info, threadId: 'late' } });
    await vi.advanceTimersByTimeAsync(0);
    chatOpenTimings.markPainted('late');

    expect(again?.clickLead).toEqual({ msToCreateCall: 250, msToCreateFrame: 3_250 });
    const opened = breadcrumbs.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes(AGENT_CHAT_OPEN_BREADCRUMB))
      .map((line): unknown => JSON.parse(line));
    expect(opened).toEqual([
      expect.objectContaining({ threadId: 'late', msFromClickToRequest: 250 }),
    ]);
  });

  test('is named a drop when the host does not come back within the wait', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await vi.advanceTimersByTimeAsync(16_000);

    expect(FakeSocket.sockets.flatMap(createFrames)).toHaveLength(1);
    expectNamedADrop(outcome());
  });
});

test('opening a saved chat and resuming it each report the wait since their click, and the resume tells the host that time', async () => {
  vi.useFakeTimers();
  const breadcrumbs = vi.spyOn(console, 'info').mockImplementation(() => {});
  onTestFinished(() => breadcrumbs.mockRestore());
  const { client, socket } = connectedClient();
  const saved: ThreadInfo = { ...info, archived: true, status: 'exited', resumable: true };
  socket.receive({ op: 'threads', threads: [saved] });

  client.openArchivedThread(saved.threadId, performance.now());
  await vi.advanceTimersByTimeAsync(100);
  socket.receive({ op: 'subscribed', threadId: saved.threadId, fromSeq: 0, info: saved });
  chatOpenTimings.markPainted(saved.threadId);

  const clickedAt = performance.now();
  await vi.advanceTimersByTimeAsync(50);
  void client.resumeThread(saved.threadId, 'continue', undefined, clickedAt);
  await vi.advanceTimersByTimeAsync(0);
  const resume = socket.sent.find((frame) => frame.op === 'resume') ?? expect.unreachable();
  expect(resume.clickLead).toEqual({ msToCreateCall: 50, msToCreateFrame: 50 });
  await vi.advanceTimersByTimeAsync(200);
  const live: ThreadInfo = { ...saved, archived: false, status: 'ready' };
  socket.receive({ op: 'resumed', reqId: resume.reqId, info: live });
  await vi.advanceTimersByTimeAsync(0);

  expect(
    breadcrumbs.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes(AGENT_CHAT_OPEN_BREADCRUMB))
      .map((line): unknown => JSON.parse(line)),
  ).toEqual([
    expect.objectContaining({ entryPoint: 'saved-chat', msFromClickToSettled: 100 }),
    expect.objectContaining({ entryPoint: 'resume', msFromClickToSettled: 250 }),
  ]);
});

test.each([
  {
    request: 'a message',
    op: 'prompt',
    start: (client: AgentThreadClient, claim: () => boolean): Promise<unknown> =>
      client.promptAndConfirm('t1', 'hello', undefined, undefined, undefined, claim),
  },
  {
    request: 'a new chat',
    op: 'create',
    start: (client: AgentThreadClient, claim: () => boolean): Promise<unknown> =>
      client.createThread({ agent: { source: 'custom', id: 'echo' } }, undefined, { claim }),
  },
])(
  '$request is claimed when it is about to leave, not while it waits for the host, and stays here when somebody else has it',
  async ({ op, start }) => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const socket = latestSocket();
    const claim = vi.fn(() => false);
    track(start(client, claim));
    await flush();
    expect(claim).not.toHaveBeenCalled();

    socket.open();
    await flush();
    expect(claim).not.toHaveBeenCalled();

    socket.receive({ op: 'threads', threads: [info] });
    await vi.waitFor(() => expect(claim).toHaveBeenCalledTimes(1));
    expect(socket.sent.map((frame) => frame.op)).not.toContain(op);

    claim.mockReturnValue(true);
    track(start(client, claim));
    await vi.waitFor(() => expect(socket.sent.map((frame) => frame.op)).toContain(op));
  },
);

describe('requests waiting on a connection that drops', () => {
  test.each(WAITING_REQUESTS)(
    '%s ends at once with the drop named, instead of waiting out its timeout',
    async (_name, start, op) => {
      const { client, socket } = connectedClient();
      const outcome = track(start(client));
      await flush();
      expect(socket.sent.map((frame) => frame.op)).toContain(op);

      socket.drop();
      await flush();

      const settled = outcome();
      expect(settled.kind).toBe('rejected');
      if (settled.kind !== 'rejected') return;
      expect(settled.error).toBeInstanceOf(ThreadChannelUnavailableError);
      expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-dropped');
    },
  );

  test('a queued-message edit waiting on the drop reads as unconfirmed', async () => {
    const { client, socket } = connectedClient();
    const outcome = track(client.editQueued('t1', 'q1', 'edited'));
    await flush();
    socket.drop();
    await flush();
    expect(outcome()).toEqual({ kind: 'resolved', value: 'unconfirmed' });
  });

  test('a message waiting for its confirmation reads as unconfirmed', async () => {
    const { client, socket } = connectedClient({ sendAcknowledgements: true });
    const receipt = client.promptAndConfirm('t1', 'hello');
    await flush();
    socket.drop();
    expect(await receipt).toEqual({ kind: 'unconfirmed' } satisfies PromptReceipt);
  });

  test('a channel that never opens is named unavailable, not a drop', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const outcome = track(client.retryThread('t1'));
    await vi.advanceTimersByTimeAsync(8_000);
    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-unavailable');
  });

  test('a new chat that went out before the brain changed is named a drop, since it may have started', async () => {
    const { client, socket } = connectedClient();
    const outcome = track(client.createThread({ agent: { source: 'custom', id: 'echo' } }));
    await flush();
    expect(socket.sent.map((frame) => frame.op)).toContain('create');

    client.setUrl('ws://project-b/collab/thread');
    await flush();

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect(settled.error).toBeInstanceOf(ThreadChannelUnavailableError);
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-dropped');
  });

  test('a new chat stopped before it went out is named unavailable, not a drop', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const socket = latestSocket();
    const outcome = track(client.createThread({ agent: { source: 'custom', id: 'echo' } }));

    client.setUrl(null);
    await vi.advanceTimersByTimeAsync(8_000);

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-unavailable');
    expect(socket.sent.map((frame) => frame.op)).not.toContain('create');
  });

  test('a request still waiting when the brain changes is named unavailable, not a drop', async () => {
    const { client, socket } = connectedClient();
    const outcome = track(client.resumeThread('t1'));
    await flush();
    expect(socket.sent.map((frame) => frame.op)).toContain('resume');

    client.setUrl('ws://project-b/collab/thread');
    await flush();
    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-unavailable');
  });
});

test('a closed chat that the host reopened as the connection dropped is followed on the next connection', async () => {
  vi.useFakeTimers();
  const { client, socket } = connectedClient();
  const closed: ThreadInfo = { ...info, status: 'exited', archived: true, resumable: true };
  socket.receive({ op: 'threads', threads: [closed] });
  const resumed = track(client.resumeThread(closed.threadId, 'hello'));
  await vi.advanceTimersByTimeAsync(0);
  expect(socket.sent.map((frame) => frame.op)).toContain('resume');
  socket.drop();
  await msUntilNextSocket();
  expect(resumed().kind).toBe('rejected');

  const back = latestSocket();
  back.open();
  const reopened: ThreadInfo = { ...info, status: 'running' };
  for (let roster = 0; roster < 2; roster += 1)
    back.receive({ op: 'threads', threads: [reopened] });

  expect(back.sent.filter((frame) => frame.op === 'subscribe')).toEqual([
    { op: 'subscribe', threadId: closed.threadId, sinceSeq: 0 },
  ]);
});

test('resuming a chat this connection followed until the host closed it asks for its history again', async () => {
  const { client, socket } = connectedClient();
  expect(socket.sent).toContainEqual({ op: 'subscribe', threadId: info.threadId, sinceSeq: 0 });
  socket.receive({
    op: 'info',
    info: { ...info, status: 'exited', archived: true, resumable: true },
  });
  const sentBefore = socket.sent.length;

  void client.resumeThread(info.threadId, 'hello').catch(() => {});
  await flush();

  expect(socket.sent.slice(sentBefore).map((frame) => frame.op)).toEqual(['unsubscribe', 'resume']);
});

test.each([
  { was: 'was not open in', open: false },
  { was: 'was open in', open: true },
])(
  'a closed chat that $was this window shows its reopening and, when that fails, is as open as before',
  async ({ open }) => {
    const closed: ThreadInfo = {
      ...info,
      status: 'exited',
      archived: true,
      resumable: true,
      lastSeq: 0,
    };
    const { client, socket } = connectedClient(undefined, [closed]);
    const history: ThreadServerFrame = {
      op: 'events',
      threadId: closed.threadId,
      fromSeq: 0,
      events: [{ kind: 'user_message', content: 'earlier', ts: 1 }],
    };
    if (open) {
      client.openArchivedThread(closed.threadId);
      socket.receive({ op: 'subscribed', threadId: closed.threadId, fromSeq: 0, info: closed });
      socket.receive(history);
    }
    const outcome = client.resumeThread(closed.threadId, 'go on').catch((error: unknown) => error);
    await flush();
    const request = socket.sent.find((frame) => frame.op === 'resume') ?? expect.unreachable();

    const reopening: ThreadInfo = { ...info, status: 'spawning' };
    if (open) socket.receive({ op: 'info', info: reopening });
    else {
      socket.receive({ op: 'subscribed', threadId: info.threadId, fromSeq: 0, info: reopening });
      socket.receive(history);
    }
    socket.receive({
      op: 'events',
      threadId: info.threadId,
      fromSeq: 1,
      events: [{ kind: 'user_message', content: 'go on', ts: 2 }],
    });
    expect(client.getOpenTabs()).toEqual([expect.objectContaining({ threadId: info.threadId })]);
    expect(client.getThread(info.threadId)?.events).toMatchObject([
      { content: 'earlier' },
      { content: 'go on' },
    ]);

    socket.receive({ op: 'info', info: closed });
    socket.receive({
      op: 'error',
      code: 'spawn-failed',
      message: 'the agent could not start',
      reqId: request.reqId,
      threadId: info.threadId,
    });
    expect(await outcome).toBeInstanceOf(ThreadResumeError);
    expect(client.getOpenTabs()).toHaveLength(open ? 1 : 0);
  },
);

describe('a socket closed because a frame was too large', () => {
  test('refuses the waiting new chat and resume with the too-large message, not as a drop, without marking the new chat too large, since the close names no request', async () => {
    const { client, socket } = connectedClient();
    const created = track(client.createThread({ agent: { source: 'custom', id: 'echo' } }));
    const resumed = track(client.resumeThread('t1'));
    await flush();
    expect(socket.sent.map((frame) => frame.op)).toEqual(
      expect.arrayContaining(['create', 'resume']),
    );

    socket.drop(1009);
    await flush();

    const tooLarge =
      'Message too large. Your draft was kept. Remove some content or attachments and try again.';
    for (const [outcome, kind] of [
      [created(), ThreadCreateError],
      [resumed(), ThreadResumeError],
    ] as const) {
      expect(outcome.kind).toBe('rejected');
      if (outcome.kind !== 'rejected') continue;
      expect(outcome.error).toBeInstanceOf(kind);
      expect(outcome.error).toMatchObject({ code: 'bad-frame', message: tooLarge });
    }
    const createRefusal = created();
    if (createRefusal.kind !== 'rejected') throw new Error('the new chat was not refused');
    expect(createRefusal.error).toMatchObject({ tooLarge: false, correlated: false });
  });
});

describe('a draft larger than the agent host takes', () => {
  test('is refused before it leaves, marked too large, as a new chat and as a message', async () => {
    const { client, socket } = connectedClient({ maxFrameBytes: 5_000 });
    const long = 'x'.repeat(2_000);

    const created = client.createThread({ agent: { source: 'custom', id: 'echo' }, prompt: long });

    await expect(created).rejects.toBeInstanceOf(ThreadCreateError);
    await expect(created).rejects.toMatchObject({
      code: 'bad-frame',
      tooLarge: true,
      correlated: true,
    });
    expect(await client.promptAndConfirm('t1', long)).toMatchObject({
      kind: 'refused',
      code: 'bad-frame',
      tooLarge: true,
    });
    expect(socket.sent.map((frame) => frame.op)).not.toContain('create');
    expect(socket.sent.map((frame) => frame.op)).not.toContain('prompt');
  });

  test('a refusal the agent host names keeps no too-large mark', async () => {
    const { client, socket } = connectedClient({ sendAcknowledgements: true });
    const receipt = client.promptAndConfirm('t1', 'hello');
    await flush();
    const sent = socket.sent.find((frame) => frame.op === 'prompt');
    if (sent?.op !== 'prompt') throw new Error('no prompt went out');

    socket.receive({
      op: 'error',
      code: 'bad-frame',
      reqId: sent.reqId,
      message: 'unrecognized frame',
    });

    expect(await receipt).toEqual({
      kind: 'refused',
      code: 'bad-frame',
      reason: null,
      message: 'unrecognized frame',
    } satisfies PromptReceipt);
  });
});

describe('a message waiting for its confirmation when the brain changes', () => {
  test("is unconfirmed, never accepted on the next brain's roster", async () => {
    const { client, socket } = connectedClient();
    const receipt = client.promptAndConfirm('t1', 'hello');
    await flush();
    expect(socket.sent.map((frame) => frame.op)).toContain('prompt');

    client.setUrl('ws://project-b/collab/thread');
    const next = latestSocket();
    next.open();
    next.receive({ op: 'threads', threads: [] });

    expect(await receipt).toEqual({ kind: 'unconfirmed' } satisfies PromptReceipt);
  });
});

describe('connection status', () => {
  test('a socket that cannot even be built reads as closed while it waits to retry, then retries', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal(
      'WebSocket',
      class extends FakeSocket {
        constructor(url: string) {
          attempts += 1;
          if (attempts === 1) throw new Error('blocked');
          super(url);
        }
      },
    );
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    expect(client.getConnectionStatus()).toBe('closed');
    await vi.advanceTimersByTimeAsync(500);
    expect(attempts).toBe(2);
    expect(client.getConnectionStatus()).toBe('connecting');
  });

  test('reconnects back off from half a second, doubling to fifteen, and start over after an open', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    latestSocket().open();
    const waits: number[] = [];
    for (let round = 0; round < 7; round += 1) {
      latestSocket().drop();
      waits.push(await msUntilNextSocket());
    }
    expect(waits).toEqual([500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000]);

    latestSocket().open();
    const before = FakeSocket.sockets.length;
    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.sockets.length).toBe(before + 1);
  });

  test('a client whose brain was cleared after a drop never reconnects', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    latestSocket().open();
    latestSocket().drop();
    client.setUrl(null);
    await expect(msUntilNextSocket()).rejects.toThrow(/no reconnect within/);
    expect(client.getConnectionStatus()).toBe('idle');
  });

  test('a first socket that never opens is retried after half a second, then a second', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(499);
    expect(FakeSocket.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.sockets).toHaveLength(2);

    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSocket.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.sockets).toHaveLength(3);
  });
});

const readyThread: ThreadInfo = { ...info, status: 'ready' };

function clientWithSettledRoster(capabilities?: { sendAcknowledgements?: true }) {
  vi.stubGlobal('WebSocket', FakeSocket);
  const client = newClient();
  client.setUrl('ws://project-a/collab/thread');
  const socket = latestSocket();
  socket.open();
  socket.receive({
    op: 'threads',
    threads: [readyThread],
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...capabilities },
  });
  return { client, socket };
}

function sentReqId(socket: FakeSocket, op: ThreadClientFrame['op']): string {
  const frame = socket.sent.find((sent) => sent.op === op);
  if (frame === undefined || !('reqId' in frame) || frame.reqId === undefined) {
    throw new Error(`no ${op} frame was sent`);
  }
  return frame.reqId;
}

describe('confirming messages across chats', () => {
  const threads = [readyThread, { ...readyThread, threadId: 't2' }];
  const modern = { sendAcknowledgements: true } as const;
  const legacyRoster = { op: 'threads', threads } as const;

  test('a roster after an ambiguous bad frame cannot accept a legacy draft', async () => {
    const { client, socket } = connectedClient(undefined, threads);
    const restart = client.retryThread('t1');
    await setImmediate();
    const other = client.promptAndConfirm('t2', 'keep');
    await setImmediate();
    expect(socket.sent.slice(-2)).toMatchObject([{ op: 'prompt', threadId: 't2' }, { op: 'list' }]);
    socket.receive({ op: 'error', code: 'bad-frame', message: 'unrecognized frame' });
    socket.receive(legacyRoster);
    expect(await other).toEqual({ kind: 'unconfirmed' });
    socket.receive({ op: 'retried', reqId: sentReqId(socket, 'retry'), info: readyThread });
    await restart;
  });

  test('a draft refused locally cannot make an earlier send ambiguous', async () => {
    const { client, socket } = connectedClient({ ...modern, maxFrameBytes: 5000 }, threads);
    const first = client.promptAndConfirm('t1', 'first');
    await setImmediate();
    expect(await client.promptAndConfirm('t2', 'x'.repeat(2000))).toMatchObject({
      kind: 'refused',
      tooLarge: true,
    });
    expect(socket.sent.filter((frame) => frame.op === 'prompt')).toHaveLength(1);
    socket.receive({ op: 'error', code: 'bad-frame', message: 'invalid draft' });
    expect(await first).toMatchObject({ kind: 'refused', message: 'invalid draft' });
  });

  test('messages submitted during the handshake need separate roster barriers on a legacy host', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const socket = latestSocket();
    socket.open();
    const first = client.promptAndConfirm('t1', 'first');
    const other = client.steerAndConfirm('t2', 'second');
    await setImmediate();
    expect(socket.sent).toEqual([{ op: 'list' }]);
    socket.receive(legacyRoster);
    await setImmediate();
    expect(socket.sent.slice(-2)).toMatchObject([{ op: 'prompt', threadId: 't1' }, { op: 'list' }]);
    socket.receive(legacyRoster);
    expect(await first).toEqual({ kind: 'accepted' });
    await setImmediate();
    expect(socket.sent.slice(-2)).toMatchObject([{ op: 'steer', threadId: 't2' }, { op: 'list' }]);
    socket.receive(legacyRoster);
    expect(await other).toEqual({ kind: 'accepted' });
  });

  test('a retry started before connection holds back only its own chat after the handshake', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const socket = latestSocket();
    const retry = client.retryThread('t1');
    socket.open();
    socket.receive({
      op: 'threads',
      threads,
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...modern },
    });
    const same = client.promptAndConfirm('t1', 'after restart');
    const other = client.steerAndConfirm('t2', 'independent');
    await setImmediate();
    expect(socket.sent.slice(-2)).toMatchObject([
      { op: 'retry', threadId: 't1' },
      { op: 'steer', threadId: 't2' },
    ]);
    socket.receive({ op: 'message_accepted', reqId: sentReqId(socket, 'steer') });
    expect(await other).toEqual({ kind: 'accepted' });
    expect(socket.sent.some((frame) => frame.op === 'prompt')).toBe(false);
    socket.receive({ op: 'retried', reqId: sentReqId(socket, 'retry'), info: readyThread });
    await retry;
    await setImmediate();
    socket.receive({ op: 'message_accepted', reqId: sentReqId(socket, 'prompt') });
    expect(await same).toEqual({ kind: 'accepted' });
  });

  test('a cold message behind a restart lets a ready chat pass and drains it before a downgrade', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const socket = latestSocket();
    const retry = client.retryThread('t1');
    const same = client.promptAndConfirm('t1', 'after restart');
    socket.open();
    socket.receive({
      op: 'threads',
      threads,
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...modern },
    });
    const other = client.steerAndConfirm('t2', 'independent');
    await setImmediate();
    const reqId = sentReqId(socket, 'steer');
    socket.receive(legacyRoster);
    socket.receive({ op: 'retried', reqId: sentReqId(socket, 'retry'), info: readyThread });
    await retry;
    await setImmediate();
    expect(socket.sent.some((frame) => frame.op === 'prompt')).toBe(false);
    socket.receive({ op: 'message_accepted', reqId });
    expect(await other).toEqual({ kind: 'accepted' });
    await setImmediate();
    expect(socket.sent.slice(-2)).toMatchObject([{ op: 'prompt', threadId: 't1' }, { op: 'list' }]);
    socket.receive(legacyRoster);
    expect(await same).toEqual({ kind: 'accepted' });
  });

  test('a steer can be refused before another chat answers, without overtaking a retry in its own chat', async () => {
    const { client, socket } = connectedClient(modern, threads);
    const first = client.promptAndConfirm('t1', 'first');
    const retry = track(client.retryThread('t1'));
    const next = client.promptAndConfirm('t1', 'repeat', undefined, undefined, 7);
    const other = client.steerAndConfirm('t2', 'instead');
    await setImmediate();
    expect(socket.sent.slice(-2).map((frame) => frame.op)).toEqual(['prompt', 'steer']);
    const reqId = sentReqId(socket, 'prompt');
    socket.receive({
      op: 'error',
      reqId: sentReqId(socket, 'steer'),
      code: 'not-ready',
      message: 'busy',
    });
    expect(await other).toMatchObject({ kind: 'refused', message: 'busy' });
    expect(socket.sent.some((frame) => frame.op === 'retry')).toBe(false);
    socket.receive({ op: 'message_accepted', reqId });
    expect(await first).toEqual({ kind: 'accepted' });
    await setImmediate();
    expect(socket.sent.at(-1)?.op).toBe('retry');
    socket.receive({
      op: 'error',
      reqId: sentReqId(socket, 'retry'),
      code: 'not-ready',
      message: 'offline',
    });
    await setImmediate();
    expect(retry().kind).toBe('rejected');
    const last = socket.sent.at(-1);
    expect(last).toMatchObject({ op: 'prompt', threadId: 't1', resendOfSeq: 7 });
    if (last?.op !== 'prompt') throw new Error('missing resend');
    socket.receive({ op: 'message_accepted', reqId: last.reqId });
    expect(await next).toEqual({ kind: 'accepted' });
  });

  test('a downgrade drains all named requests before the first serial roster barrier', async () => {
    const { client, socket } = connectedClient(modern, threads);
    const first = client.promptAndConfirm('t1', 'first');
    const second = client.steerAndConfirm('t2', 'second');
    const queued = client.steerAndConfirm('t1', 'already queued');
    await setImmediate();
    socket.receive(legacyRoster);
    const legacy = client.promptAndConfirm('t2', 'third');
    const last = client.steerAndConfirm('t1', 'fourth');
    socket.receive({ op: 'message_accepted', reqId: sentReqId(socket, 'steer') });
    expect(await second).toEqual({ kind: 'accepted' });
    await setImmediate();
    expect(socket.sent.at(-1)?.op).toBe('steer');
    socket.receive({ op: 'message_accepted', reqId: sentReqId(socket, 'prompt') });
    expect(await first).toEqual({ kind: 'accepted' });
    expect(await queued).toEqual({ kind: 'not-sent' });
    await setImmediate();
    expect(socket.sent.slice(-2)).toMatchObject([
      { op: 'prompt', content: 'third' },
      { op: 'list' },
    ]);
    socket.receive(legacyRoster);
    expect(await legacy).toEqual({ kind: 'accepted' });
    await setImmediate();
    expect(socket.sent.slice(-2)).toMatchObject([
      { op: 'steer', content: 'fourth' },
      { op: 'list' },
    ]);
    socket.receive(legacyRoster);
    expect(await last).toEqual({ kind: 'accepted' });
  });

  test('a timeout releases only its chat and a late receipt cannot accept the next draft', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { client, socket } = connectedClient(modern, threads);
    const first = client.promptAndConfirm('t1', 'first');
    const next = track(client.steerAndConfirm('t1', 'next'));
    const second = client.promptAndConfirm('t2', 'second');
    await setImmediate();
    const prompts = socket.sent.filter((frame) => frame.op === 'prompt');
    expect(prompts.map((frame) => frame.threadId)).toEqual(['t1', 't2']);
    const [a, b] = prompts;
    if (!a || !b) throw new Error('missing prompts');
    socket.receive({ op: 'message_accepted', reqId: b.reqId });
    expect(await second).toEqual({ kind: 'accepted' });
    await vi.advanceTimersByTimeAsync(8000);
    expect(await first).toEqual({ kind: 'unconfirmed' });
    const reqId = sentReqId(socket, 'steer');
    socket.receive({ op: 'message_accepted', reqId: a.reqId });
    await setImmediate();
    expect(next().kind).toBe('pending');
    socket.receive({ op: 'message_accepted', reqId });
    await setImmediate();
    expect(next()).toEqual({ kind: 'resolved', value: { kind: 'accepted' } });
  });

  test.each([true, false])(
    'unkeyed errors cannot pick a draft after overlap (first answered: %s)',
    async (answered) => {
      const { client, socket } = connectedClient(modern, threads);
      const first = client.promptAndConfirm('t1', 'first');
      const second = client.steerAndConfirm('t2', 'second');
      const other = track(second);
      const queued = answered ? null : client.steerAndConfirm('t1', 'queued');
      await setImmediate();
      expect(socket.sent.at(-1)?.op).toBe('steer');
      if (answered) socket.receive({ op: 'message_accepted', reqId: sentReqId(socket, 'prompt') });
      socket.receive({ op: 'error', code: 'bad-frame', message: 'unrecognized frame' });
      await setImmediate();
      expect(other().kind).toBe('pending');
      socket.drop(1009);
      expect(await first).toEqual({ kind: answered ? 'accepted' : 'unconfirmed' });
      if (queued !== null) expect(await queued).toEqual({ kind: 'not-sent' });
      expect(await second).toEqual({ kind: 'unconfirmed' });
      const fresh = client.promptAndConfirm('t2', 'new');
      await setImmediate();
      const back = latestSocket();
      back.open();
      back.receive(legacyRoster);
      await setImmediate();
      expect(back.sent.slice(-2)).toMatchObject([{ op: 'prompt', content: 'new' }, { op: 'list' }]);
      back.receive(legacyRoster);
      expect(await fresh).toEqual({ kind: 'accepted' });
    },
  );
});

const TURN_REQUESTS = [
  {
    name: 'a new chat',
    op: 'create',
    start: (client: AgentThreadClient) =>
      client.createThread({ agent: { source: 'custom', id: 'echo' }, prompt: 'hello' }),
    answer: (reqId: string): ThreadServerFrame[] => [
      { op: 'created', reqId, info: { ...readyThread, threadId: 't2', status: 'running' } },
    ],
    settledThreads: [readyThread, { ...readyThread, threadId: 't2' }],
  },
  {
    name: 'a resume',
    op: 'resume',
    start: (client: AgentThreadClient) => client.resumeThread('t1', 'hello'),
    answer: (reqId: string): ThreadServerFrame[] => [
      { op: 'resumed', reqId, info: { ...readyThread, status: 'running' } },
    ],
    settledThreads: [readyThread],
  },
  {
    name: 'a retry',
    op: 'retry',
    start: (client: AgentThreadClient) => client.retryThread('t1'),
    answer: (reqId: string): ThreadServerFrame[] => [
      { op: 'retried', reqId, info: { ...readyThread, status: 'running' } },
    ],
    settledThreads: [readyThread],
  },
  {
    name: 'a message',
    op: 'prompt',
    start: (client: AgentThreadClient) => client.promptAndConfirm('t1', 'hello'),
    answer: (reqId: string): ThreadServerFrame[] => [
      { op: 'info', info: { ...readyThread, status: 'running' } },
      { op: 'message_accepted', reqId },
    ],
    settledThreads: [readyThread],
  },
] as const;

describe('a client the window leaves while a request that starts a turn waits for its answer', () => {
  test.each(TURN_REQUESTS)(
    'with $name waiting, keeps its connection until the turn settles, then lets go',
    async ({ op, start, answer, settledThreads }) => {
      const { client, socket } = clientWithSettledRoster({ sendAcknowledgements: true });
      const outcome = track(start(client));
      await flush();
      const reqId = sentReqId(socket, op);

      client.keepWhileUnfinished();
      expect(socket.readyState).toBe(FakeSocket.OPEN);

      for (const frame of answer(reqId)) socket.receive(frame);
      await flush();
      expect(outcome().kind).toBe('resolved');
      expect(socket.readyState).toBe(FakeSocket.OPEN);

      const listsBefore = socket.sent.filter((frame) => frame.op === 'list').length;
      const running = answer(reqId).flatMap((frame) => ('info' in frame ? [frame.info] : []));
      for (const turn of running)
        socket.receive({ op: 'info', info: { ...turn, status: 'ready' } });
      expect(socket.sent.filter((frame) => frame.op === 'list').length).toBeGreaterThan(
        listsBefore,
      );
      expect(socket.readyState).toBe(FakeSocket.OPEN);

      socket.receive({ op: 'threads', threads: [...settledThreads] });
      expect(socket.readyState).not.toBe(FakeSocket.OPEN);
    },
  );

  test.each(TURN_REQUESTS)(
    'with $name that reaches its deadline unanswered, lets go once the host roster shows nothing running',
    async ({ op, start }) => {
      vi.useFakeTimers();
      const { client, socket } = clientWithSettledRoster({ sendAcknowledgements: true });
      const outcome = track(start(client));
      await flush();
      sentReqId(socket, op);

      client.keepWhileUnfinished();
      expect(socket.readyState).toBe(FakeSocket.OPEN);

      const listsBefore = socket.sent.filter((frame) => frame.op === 'list').length;
      await vi.runOnlyPendingTimersAsync();
      expect(outcome().kind).not.toBe('pending');
      expect(socket.sent.filter((frame) => frame.op === 'list').length).toBeGreaterThan(
        listsBefore,
      );
      expect(socket.readyState).toBe(FakeSocket.OPEN);

      socket.receive({ op: 'threads', threads: [readyThread] });
      expect(socket.readyState).not.toBe(FakeSocket.OPEN);
    },
  );

  test('with a new chat the host refuses, lets go once the host roster shows nothing running', async () => {
    const { client, socket } = clientWithSettledRoster();
    const outcome = track(
      client.createThread({ agent: { source: 'custom', id: 'echo' }, prompt: 'hello' }),
    );
    await flush();
    const reqId = sentReqId(socket, 'create');

    client.keepWhileUnfinished();
    expect(socket.readyState).toBe(FakeSocket.OPEN);

    socket.receive({ op: 'error', code: 'install-failed', message: 'no agent', reqId });
    await flush();
    const ended = outcome();
    expect(ended.kind).toBe('rejected');
    if (ended.kind === 'rejected') expect(ended.error).toBeInstanceOf(ThreadCreateError);
    expect(socket.sent.at(-1)?.op).toBe('list');
    expect(socket.readyState).toBe(FakeSocket.OPEN);

    socket.receive({ op: 'threads', threads: [readyThread] });
    expect(socket.readyState).not.toBe(FakeSocket.OPEN);
  });

  test('with a message waiting, does not send the message queued behind it', async () => {
    const { client, socket } = clientWithSettledRoster({ sendAcknowledgements: true });
    const first = track(client.promptAndConfirm('t1', 'first question'));
    const queued = track(client.promptAndConfirm('t1', 'follow-up written before leaving'));
    await flush();
    const reqId = sentReqId(socket, 'prompt');

    client.keepWhileUnfinished();
    expect(socket.readyState).toBe(FakeSocket.OPEN);
    socket.receive({ op: 'message_accepted', reqId });
    await flush();

    expect(first()).toEqual({ kind: 'resolved', value: { kind: 'accepted' } });
    expect(queued()).toEqual({ kind: 'resolved', value: { kind: 'not-sent' } });
    expect(socket.sent.flatMap((frame) => (frame.op === 'prompt' ? [frame.content] : []))).toEqual([
      'first question',
    ]);
  });

  test('with a message waiting for its connection to open, does not send it once the window leaves', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const socket = latestSocket();
    socket.open();
    const running: ThreadInfo = { ...info, threadId: 't2', status: 'running' };
    const roster: ThreadServerFrame = {
      op: 'threads',
      threads: [readyThread, running],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    };
    socket.receive(roster);
    socket.drop();
    const queued = track(client.promptAndConfirm('t1', 'written before leaving'));
    await flush();
    const next = latestSocket();
    expect(next).not.toBe(socket);

    client.keepWhileUnfinished();
    expect(client.getThreadScope()).toBe('ws://project-a/collab/thread');
    next.open();
    next.receive(roster);
    await flush();

    expect(queued()).toEqual({ kind: 'resolved', value: { kind: 'not-sent' } });
    expect(next.sent.map((frame) => frame.op)).not.toContain('prompt');
  });

  test('with a message waiting for its connection to open, does not send it once the brain scope ends before a new binder mounts', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    switchBrainScope({ brainPath: '/brain-a' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const socket = latestSocket();
    socket.open();
    const running: ThreadInfo = { ...info, threadId: 't2', status: 'running' };
    const roster: ThreadServerFrame = {
      op: 'threads',
      threads: [readyThread, running],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    };
    socket.receive(roster);
    socket.drop();
    const queued = track(client.promptAndConfirm('t1', 'written before scope ends'));
    await flush();
    const next = latestSocket();
    expect(next).not.toBe(socket);

    markBrainScopeLeaving();
    switchBrainScope({ brainPath: null });
    next.open();
    next.receive(roster);
    await flush();

    expect(queued()).toEqual({ kind: 'resolved', value: { kind: 'not-sent' } });
    expect(next.sent.map((frame) => frame.op)).not.toContain('prompt');
  });

  test("with a message waiting for its connection to open in a chat the window's agent panel keeps, still sends it after the window switches brains", async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    switchBrainScope({ brainPath: '/brain-a' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const client = newClient();
    onTestFinished(holdAgentThreadClient(client));
    client.setUrl('ws://project-a/collab/thread');
    const socket = latestSocket();
    socket.open();
    const running: ThreadInfo = { ...info, threadId: 't2', status: 'running' };
    const roster: ThreadServerFrame = {
      op: 'threads',
      threads: [readyThread, running],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
    };
    socket.receive(roster);
    socket.drop();
    void client.promptAndConfirm('t1', 'written before the switch');
    await flush();
    const next = latestSocket();
    expect(next).not.toBe(socket);

    markBrainScopeLeaving();
    switchBrainScope({ brainPath: '/brain-b' });
    next.open();
    next.receive(roster);
    await flush();

    expect(next.sent.flatMap((frame) => (frame.op === 'prompt' ? [frame.content] : []))).toEqual([
      'written before the switch',
    ]);
  });

  test('with a navigation withdrawn via Back, keeps the earlier queued prompt cancelled while permitting fresh prompts', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    switchBrainScope({ brainPath: '/brain-a' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const socket = latestSocket();
    socket.open();
    const running: ThreadInfo = { ...info, threadId: 't2', status: 'running' };
    const roster: ThreadServerFrame = {
      op: 'threads',
      threads: [readyThread, running],
      attachmentCapabilities: {
        pathOnly: true,
        maxFrameBytes: 1024 * 1024,
        sendAcknowledgements: true,
      },
    };
    socket.receive(roster);
    socket.drop();
    const stale = track(client.promptAndConfirm('t1', 'before navigation'));
    await flush();
    const next = latestSocket();

    markBrainScopeLeaving();
    clearBrainScopeLeaving();
    next.open();
    next.receive(roster);
    await flush();

    expect(stale()).toEqual({ kind: 'resolved', value: { kind: 'not-sent' } });
    expect(next.sent.map((frame) => frame.op)).not.toContain('prompt');

    const fresh = track(client.promptAndConfirm('t1', 'after returning'));
    await flush();
    const reqId = sentReqId(next, 'prompt');
    next.receive({ op: 'message_accepted', reqId });
    await flush();

    expect(fresh()).toEqual({ kind: 'resolved', value: { kind: 'accepted' } });
    expect(next.sent.flatMap((frame) => (frame.op === 'prompt' ? [frame.content] : []))).toEqual([
      'after returning',
    ]);
  });

  test('a prompt enqueued while leaving does not dispatch after Back clears leaving', async () => {
    switchBrainScope({ brainPath: '/brain-a' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const { client, socket } = clientWithSettledRoster({ sendAcknowledgements: true });
    const first = track(client.promptAndConfirm('t1', 'first'));
    await flush();
    const reqId = sentReqId(socket, 'prompt');

    markBrainScopeLeaving();
    const duringLeave = track(client.promptAndConfirm('t1', 'enqueued while leaving'));
    clearBrainScopeLeaving();
    socket.receive({ op: 'message_accepted', reqId });
    await flush();

    expect(first()).toEqual({ kind: 'resolved', value: { kind: 'accepted' } });
    expect(duringLeave()).toEqual({ kind: 'resolved', value: { kind: 'not-sent' } });
    expect(socket.sent.flatMap((frame) => (frame.op === 'prompt' ? [frame.content] : []))).toEqual([
      'first',
    ]);
  });
});

describe('a new chat that waits for its connection, attachment folder and settings', () => {
  const AGENT = { source: 'custom', id: 'echo' } as const;
  const DRAFT_ID = '22222222-2222-4222-8222-222222222222';
  const ROSTER: ThreadServerFrame = {
    op: 'threads',
    threads: [],
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
  };

  type FolderRequest = {
    readonly kind: string;
    readonly draftId?: string;
    readonly deliveryId?: string;
  };

  function desktopFolders(answer: (request: FolderRequest) => Promise<unknown>): FolderRequest[] {
    const requests: FolderRequest[] = [];
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: (request: FolderRequest) => {
            requests.push(request);
            return answer(request);
          },
        },
      },
    });
    return requests;
  }

  function folderMade(request: FolderRequest): Promise<unknown> {
    return Promise.resolve(
      request.kind === 'create'
        ? { ok: true, kind: 'create', draftId: DRAFT_ID, directory: '/tmp/draft' }
        : { ok: true, kind: request.kind },
    );
  }

  function holdRefused(request: FolderRequest): Promise<unknown> {
    return request.kind === 'retain'
      ? Promise.resolve({ ok: false, reason: 'storage-failed' })
      : folderMade(request);
  }

  function createFramesOf(socket: FakeSocket): ThreadClientFrame[] {
    return socket.sent.filter((frame) => frame.op === 'create');
  }

  function unopenedClient(): { client: AgentThreadClient; socket: FakeSocket } {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    return { client, socket: latestSocket() };
  }

  test('starts its socket while its attachment folder is still being made', async () => {
    const folder = Promise.withResolvers<unknown>();
    desktopFolders((request) => (request.kind === 'create' ? folder.promise : folderMade(request)));
    const { client, socket } = connectedClient();
    socket.drop();
    await flush();
    const socketsBefore = FakeSocket.sockets.length;

    void client.createThread({ agent: AGENT, prompt: 'hello' }).catch(() => {});
    await flush();

    expect(FakeSocket.sockets).toHaveLength(socketsBefore + 1);
    folder.resolve({ ok: true, kind: 'create', draftId: DRAFT_ID, directory: '/tmp/draft' });
    const reconnected = latestSocket();
    reconnected.open();
    reconnected.receive(ROSTER);
    await vi.waitFor(() => expect(createFramesOf(reconnected)).toHaveLength(1));
    expect(createFramesOf(reconnected)[0]).toMatchObject({ attachmentDraftId: DRAFT_ID });
  });

  test('rides out a socket drop after a ready start while its attachment folder is still being made', async () => {
    const folder = Promise.withResolvers<unknown>();
    desktopFolders((request) => (request.kind === 'create' ? folder.promise : folderMade(request)));
    const { client, socket } = connectedClient();
    const outcome = track(client.createThread({ agent: AGENT, prompt: 'hello' }));
    await flush();
    const socketsBefore = FakeSocket.sockets.length;

    socket.drop();
    await flush();
    folder.resolve({ ok: true, kind: 'create', draftId: DRAFT_ID, directory: '/tmp/draft' });
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(socketsBefore + 1));
    const reconnected = latestSocket();
    reconnected.open();
    reconnected.receive(ROSTER);

    await vi.waitFor(() => expect(createFramesOf(reconnected)).toHaveLength(1));
    expect(createFramesOf(reconnected)[0]).toMatchObject({ attachmentDraftId: DRAFT_ID });
    expect(outcome().kind).toBe('pending');
  });

  test('holds its attachment folder while the host still answers the handshake, and sends create once both are done', async () => {
    const requests = desktopFolders(folderMade);
    const { client, socket } = unopenedClient();
    socket.open();

    void client.createThread({ agent: AGENT, prompt: 'hello' }).catch(() => {});

    await vi.waitFor(() => expect(requests.map(({ kind }) => kind)).toEqual(['create', 'retain']));
    expect(createFramesOf(socket)).toEqual([]);
    socket.receive(ROSTER);
    await vi.waitFor(() => expect(createFramesOf(socket)).toHaveLength(1));
    expect(createFramesOf(socket)[0]).toMatchObject({ attachmentDraftId: DRAFT_ID });
  });

  test('lets go of the folder it held when the host never answers, and ends with the channel unavailable', async () => {
    vi.useFakeTimers();
    const requests = desktopFolders(folderMade);
    const { client } = unopenedClient();
    const outcome = track(client.createThread({ agent: AGENT, prompt: 'hello' }));

    await vi.advanceTimersByTimeAsync(8_000);

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-unavailable');
    await vi.waitFor(() =>
      expect(requests.map(({ kind }) => kind)).toEqual(['create', 'retain', 'release']),
    );
    expect(requests[2]).toMatchObject({ draftId: DRAFT_ID, deliveryId: requests[1]?.deliveryId });
  });

  test('a chosen folder that cannot be held ends it as attachments unavailable, with no create sent', async () => {
    desktopFolders(holdRefused);
    const { client, socket } = connectedClient();
    const outcome = track(
      client.createThread({ agent: AGENT, prompt: 'hello', attachmentDraftId: DRAFT_ID }),
    );

    await vi.waitFor(() => expect(outcome().kind).toBe('rejected'));

    const settled = outcome();
    if (settled.kind !== 'rejected') return;
    expect(settled.error).toBeInstanceOf(ThreadAttachmentsUnavailableError);
    expect(createFramesOf(socket)).toEqual([]);
  });

  test('a chosen folder that cannot be held on a channel that never opens ends it as the channel unavailable', async () => {
    vi.useFakeTimers();
    desktopFolders(holdRefused);
    const { client } = unopenedClient();
    const outcome = track(
      client.createThread({ agent: AGENT, prompt: 'hello', attachmentDraftId: DRAFT_ID }),
    );

    await vi.advanceTimersByTimeAsync(8_000);

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect(settled.error).toBeInstanceOf(ThreadChannelUnavailableError);
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-unavailable');
  });

  test('leaves in the same task when the channel is ready, it needs no folder and its settings are known', () => {
    const { client, socket } = connectedClient();

    void client
      .createThread({ agent: AGENT, prompt: 'hello', newChatSettings: { configOptions: {} } })
      .catch(() => {});

    expect(createFramesOf(socket)).toHaveLength(1);
  });
});

describe('an intent to start a chat', () => {
  const AGENT = { source: 'custom', id: 'echo' } as const;

  function intentFrames(socket: FakeSocket): ThreadClientFrame[] {
    return socket.sent.filter((frame) => frame.op === 'intent' || frame.op === 'intent_withdraw');
  }

  test('reaches a host that announces early starts', async () => {
    const { client, socket } = connectedClient({ earlyStart: true });

    await client.signalIntent(AGENT);

    expect(intentFrames(socket)).toEqual([{ op: 'intent', agent: AGENT }]);
  });

  test('is not sent to a host that does not announce early starts', async () => {
    const { client, socket } = connectedClient();

    await client.signalIntent(AGENT);
    client.closeThread('t1');

    expect(socket.sent.at(-1)?.op).toBe('close');
    expect(intentFrames(socket)).toEqual([]);
  });

  test('is withdrawn when the window leaves the brain', async () => {
    const { client, socket } = connectedClient({ earlyStart: true });
    await client.signalIntent(AGENT);

    client.keepWhileUnfinished();

    expect(intentFrames(socket).map((frame) => frame.op)).toEqual(['intent', 'intent_withdraw']);
  });

  test('goes out before a create that starts while it is still on its way, and that create uses its attachment folder', async () => {
    const draftId = '11111111-1111-4111-8111-111111111111';
    const folder = Promise.withResolvers<unknown>();
    const requests: string[] = [];
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: (request: { kind: string }) => {
            requests.push(request.kind);
            return request.kind === 'create'
              ? folder.promise
              : Promise.resolve({ ok: true, kind: request.kind });
          },
        },
      },
    });
    const { client, socket } = connectedClient({ earlyStart: true });

    const signalled = client.signalIntent(AGENT);
    void client.createThread({ agent: AGENT, prompt: 'hello' }).catch(() => {});
    await flush();
    expect(socket.sent.filter((frame) => frame.op === 'create')).toEqual([]);

    folder.resolve({ ok: true, kind: 'create', draftId, directory: '/tmp/draft' });
    await signalled;
    await vi.waitFor(() =>
      expect(socket.sent.filter((frame) => frame.op === 'create')).toHaveLength(1),
    );

    expect(
      socket.sent
        .filter((frame) => frame.op === 'intent' || frame.op === 'create')
        .map((frame) => [frame.op, 'attachmentDraftId' in frame ? frame.attachmentDraftId : null]),
    ).toEqual([
      ['intent', draftId],
      ['create', draftId],
    ]);
    expect(requests.filter((kind) => kind === 'create')).toHaveLength(1);
  });

  test('is sent again when the same agent is signalled after a withdraw that came while the first was on its way', async () => {
    const folder = Promise.withResolvers<void>();
    let folders = 0;
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: async (request: { kind: string }) => {
            if (request.kind !== 'create') return { ok: true, kind: request.kind };
            folders += 1;
            const draftId = `${folders}1111111-1111-4111-8111-111111111111`;
            await folder.promise;
            return { ok: true, kind: 'create', draftId, directory: '/tmp/draft' };
          },
        },
      },
    });
    const { client, socket } = connectedClient({ earlyStart: true });

    const first = client.signalIntent(AGENT);
    await flush();
    client.withdrawIntent();
    const second = client.signalIntent(AGENT);
    folder.resolve();
    await Promise.all([first, second]);

    expect(intentFrames(socket)).toEqual([
      { op: 'intent', agent: AGENT, attachmentDraftId: '21111111-1111-4111-8111-111111111111' },
    ]);
  });

  function desktopFolders() {
    const requests: Array<{ kind: string; draftId?: string }> = [];
    let made = 0;
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: async (request: { kind: string; draftId?: string }) => {
            requests.push(request);
            if (request.kind !== 'create') return { ok: true, kind: request.kind };
            made += 1;
            const draftId = `${made}1111111-1111-4111-8111-111111111111`;
            return { ok: true, kind: 'create', draftId, directory: '/tmp/draft' };
          },
        },
      },
    });
    return requests;
  }

  test('keeps one attachment folder for a repeated signal, and discards it at a withdraw', async () => {
    const requests = desktopFolders();
    const { client, socket } = connectedClient({ earlyStart: true });

    await client.signalIntent(AGENT);
    await client.signalIntent(AGENT);
    expect(intentFrames(socket)).toEqual([
      { op: 'intent', agent: AGENT, attachmentDraftId: '11111111-1111-4111-8111-111111111111' },
      { op: 'intent', agent: AGENT, attachmentDraftId: '11111111-1111-4111-8111-111111111111' },
    ]);

    client.withdrawIntent();
    await vi.waitFor(() =>
      expect(requests).toEqual([
        { kind: 'create' },
        { kind: 'discard', draftId: '11111111-1111-4111-8111-111111111111' },
      ]),
    );
  });

  test('makes a new attachment folder for a signal that comes 12 hours after the first, before the desktop sweep can remove the old one', async () => {
    const requests = desktopFolders();
    const { client, socket } = connectedClient({ earlyStart: true });
    const now = vi.spyOn(Date, 'now');
    onTestFinished(() => now.mockRestore());
    const start = Date.now();
    now.mockReturnValue(start);

    await client.signalIntent(AGENT);
    now.mockReturnValue(start + 12 * 60 * 60 * 1000 - 1);
    await client.signalIntent(AGENT);

    expect(intentFrames(socket).at(-1)).toEqual({
      op: 'intent',
      agent: AGENT,
      attachmentDraftId: '11111111-1111-4111-8111-111111111111',
    });
    expect(requests).toEqual([{ kind: 'create' }]);

    now.mockReturnValue(start + 12 * 60 * 60 * 1000);
    await client.signalIntent(AGENT);

    expect(intentFrames(socket).at(-1)).toEqual({
      op: 'intent',
      agent: AGENT,
      attachmentDraftId: '21111111-1111-4111-8111-111111111111',
    });
    await vi.waitFor(() =>
      expect(requests).toContainEqual({
        kind: 'discard',
        draftId: '11111111-1111-4111-8111-111111111111',
      }),
    );
  });

  test('does not hold a create while the channel is down', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    void client.signalIntent(AGENT).catch(() => {});
    const failure = vi.fn();
    void client.createThread({ agent: AGENT, prompt: 'hello' }).catch(failure);

    await vi.advanceTimersByTimeAsync(8_000);

    expect(failure).toHaveBeenCalledTimes(1);
  });

  test('is sent again after the focus when the new-chat settings change, when another agent is picked, and to a host that comes back, but not once a chat takes that agent', async () => {
    const other = { source: 'custom', id: 'other' } as const;
    const { client, socket } = connectedClient({ earlyStart: true });

    await client.signalIntent(AGENT);
    client.newChat.follow(AGENT, 'defaults');
    client.newChat.follow(AGENT, 'plan mode');
    await vi.waitFor(() => expect(intentFrames(socket)).toHaveLength(2));
    client.newChat.follow(other, 'plan mode');
    await vi.waitFor(() => expect(intentFrames(socket)).toHaveLength(3));

    expect(intentFrames(socket)).toEqual([
      { op: 'intent', agent: AGENT },
      { op: 'intent', agent: AGENT },
      { op: 'intent', agent: other },
    ]);

    const back = hostComesBackAnnouncingEarlyStarts(client, socket);
    await vi.waitFor(() => expect(intentFrames(back)).toEqual([{ op: 'intent', agent: other }]));

    void client.createThread({ agent: other, prompt: 'hello' }).catch(() => {});
    await vi.waitFor(() =>
      expect(back.sent.filter((frame) => frame.op === 'create')).toHaveLength(1),
    );
    client.newChat.follow(other, 'accept edits');
    await flush();
    expect(intentFrames(back)).toHaveLength(1);
  });

  function hostComesBackAnnouncingEarlyStarts(
    client: AgentThreadClient,
    dropped: FakeSocket,
  ): FakeSocket {
    dropped.drop();
    void client.listThreads();
    const back = latestSocket();
    expect(back).not.toBe(dropped);
    back.open();
    back.receive({
      op: 'threads',
      threads: [info],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, earlyStart: true },
    });
    return back;
  }

  async function focusOlderThanTheEarlyStartLifetime() {
    const { client, socket } = connectedClient({ earlyStart: true });
    const now = vi.spyOn(Date, 'now');
    onTestFinished(() => now.mockRestore());
    const start = Date.now();
    now.mockReturnValue(start);
    client.newChat.follow(AGENT, 'defaults');
    await client.signalIntent(AGENT);
    now.mockReturnValue(start + 5 * 60 * 1000);
    return { client, socket };
  }

  test('is not sent again for a settings change once the focus is older than the early start lifetime', async () => {
    const { client, socket } = await focusOlderThanTheEarlyStartLifetime();

    client.newChat.follow(AGENT, 'plan mode');
    await flush();

    expect(intentFrames(socket)).toEqual([{ op: 'intent', agent: AGENT }]);
  });

  test('is not sent again to a host that comes back once the focus is older than the early start lifetime, until the next focus', async () => {
    const { client, socket } = await focusOlderThanTheEarlyStartLifetime();

    const back = hostComesBackAnnouncingEarlyStarts(client, socket);
    await flush();
    expect(intentFrames(back)).toEqual([]);

    await client.signalIntent(AGENT);
    expect(intentFrames(back)).toEqual([{ op: 'intent', agent: AGENT }]);
  });

  test('is withdrawn when an agent outside the app is picked, also once the focus is older than the early start lifetime', async () => {
    const { client, socket } = await focusOlderThanTheEarlyStartLifetime();

    client.newChat.follow(null, null);

    expect(intentFrames(socket).map((frame) => frame.op)).toEqual(['intent', 'intent_withdraw']);
  });

  test('a create for another agent does not wait for an intent on its way, and that intent is not sent after it', async () => {
    const folder = Promise.withResolvers<void>();
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: async (request: { kind: string }) => {
            if (request.kind !== 'create') return { ok: true, kind: request.kind };
            await folder.promise;
            return {
              ok: true,
              kind: 'create',
              draftId: '11111111-1111-4111-8111-111111111111',
              directory: '/tmp/draft',
            };
          },
        },
      },
    });
    const { client, socket } = connectedClient({ earlyStart: true });
    const OTHER = { source: 'custom', id: 'other' } as const;

    const signalled = client.signalIntent(AGENT);
    void client.createThread({ agent: OTHER, prompt: 'hello' }).catch(() => {});
    folder.resolve();
    await signalled;
    await vi.waitFor(() =>
      expect(socket.sent.filter((frame) => frame.op === 'create')).toHaveLength(1),
    );

    expect(intentFrames(socket)).toEqual([]);
  });

  test('is not withdrawn by a window that sent none', () => {
    const { client, socket } = connectedClient({ earlyStart: true });

    client.keepWhileUnfinished();

    expect(intentFrames(socket)).toEqual([]);
  });
});

describe('a client the window holds while another place is shown', () => {
  const A_URL = 'ws://project-a/collab/thread';
  const B_URL = 'ws://project-b/collab/thread';
  const DRAFT_ID = '11111111-1111-4111-8111-111111111111';

  type AttachmentRequest = { kind: string; threadId?: string; host?: string };

  function attachmentRequests(): AttachmentRequest[] {
    const requests: AttachmentRequest[] = [];
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: async (request: AttachmentRequest, host?: string) => {
            requests.push(host === undefined ? request : { ...request, host });
            return { ok: true, kind: request.kind };
          },
        },
      },
    });
    return requests;
  }

  function placeAShownThenB(threads: ThreadInfo[]) {
    vi.stubGlobal('WebSocket', FakeSocket);
    const a = newClient(PLACE_A);
    const b = newClient(PLACE_B);
    onTestFinished(holdAgentThreadClient(a));
    bindAgentThreadAddress(a, A_URL);
    const socketA = latestSocket();
    socketA.open();
    socketA.receive({ op: 'threads', threads });
    const showB = () => {
      bindAgentThreadAddress(b, B_URL);
      latestSocket().open();
    };
    const showA = () => bindAgentThreadAddress(a, A_URL);
    return { a, socketA, showB, showA };
  }

  const second: ThreadInfo = { ...readyThread, threadId: 't2' };

  test("cleans up a deleted chat's attachments under its own place while another place is shown", async () => {
    const requests = attachmentRequests();
    const { a, socketA, showB } = placeAShownThenB([readyThread, second]);

    a.deleteThread('t2');
    showB();
    socketA.receive({ op: 'threads', threads: [readyThread] });
    await flush();
    expect(requests.filter((request) => request.kind === 'delete-thread')).toEqual([
      { kind: 'delete-thread', threadId: 't2', host: PLACE_A },
      { kind: 'delete-thread', threadId: 'unsent:t2', host: PLACE_A },
    ]);
  });

  test("associates a chat's attachments under its own place while another place is shown", async () => {
    const requests = attachmentRequests();
    const { socketA, showB } = placeAShownThenB([readyThread]);
    const withFiles: ThreadInfo = { ...second, attachmentDraftId: DRAFT_ID };

    showB();
    socketA.receive({ op: 'threads', threads: [readyThread, withFiles] });
    await flush();
    expect(requests.filter((request) => request.kind === 'associate')).toEqual([
      { kind: 'associate', draftId: DRAFT_ID, threadId: 't2', host: PLACE_A },
    ]);
  });

  test("keeps a chat's attachment association until a place the window let go is shown again", async () => {
    const requests = attachmentRequests();
    vi.stubGlobal('WebSocket', FakeSocket);
    const a = newClient(PLACE_A);
    const b = newClient(PLACE_B);
    bindAgentThreadAddress(a, A_URL);
    const socketA = latestSocket();
    socketA.open();
    socketA.receive({ op: 'threads', threads: [{ ...readyThread, status: 'running' }] });
    bindAgentThreadAddress(b, B_URL);
    latestSocket().open();
    const withFiles: ThreadInfo = { ...second, attachmentDraftId: DRAFT_ID };

    socketA.receive({ op: 'threads', threads: [{ ...readyThread, status: 'running' }, withFiles] });
    await flush();
    expect(requests.filter((request) => request.kind === 'associate')).toEqual([]);

    bindAgentThreadAddress(a, A_URL);
    socketA.receive({ op: 'threads', threads: [readyThread, withFiles] });
    await flush();
    expect(requests.filter((request) => request.kind === 'associate')).toEqual([
      { kind: 'associate', draftId: DRAFT_ID, threadId: 't2' },
    ]);
  });

  test("logs no association warning for a listed chat's expired attachments once a place the window let go is shown again", async () => {
    const associations: string[] = [];
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: async (request: { kind: string; draftId?: string }) => {
            if (request.kind !== 'associate') return { ok: true, kind: request.kind };
            associations.push(request.draftId ?? '');
            return { ok: false, reason: 'cancelled' };
          },
        },
      },
    });
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    vi.stubGlobal('WebSocket', FakeSocket);
    const a = newClient(PLACE_A);
    const b = newClient(PLACE_B);
    bindAgentThreadAddress(a, A_URL);
    const socketA = latestSocket();
    socketA.open();
    socketA.receive({ op: 'threads', threads: [{ ...readyThread, status: 'running' }] });
    bindAgentThreadAddress(b, B_URL);
    latestSocket().open();
    const withFiles: ThreadInfo = { ...second, attachmentDraftId: DRAFT_ID };

    socketA.receive({ op: 'threads', threads: [{ ...readyThread, status: 'running' }, withFiles] });
    await flush();
    expect(associations).toEqual([]);
    bindAgentThreadAddress(a, A_URL);
    socketA.receive({ op: 'threads', threads: [readyThread, withFiles] });
    await flush();

    expect(associations).toEqual([DRAFT_ID]);
    const warnings = logged.mock.calls.map((call) => String(call[0]));
    expect(warnings.filter((line) => line.startsWith('[chat-attachments]'))).toEqual([]);
  });

  test('shows no refusal toasts while another place is shown', async () => {
    const shown = vi.spyOn(toast, 'show').mockImplementation(() => toastId('held-client-test'));
    onTestFinished(() => shown.mockRestore());
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const { a, socketA, showB } = placeAShownThenB([{ ...readyThread, status: 'running' }]);

    showB();
    a.prompt('t1', 'use annual pricing');
    const prompt = socketA.sent.find((frame) => frame.op === 'prompt');
    socketA.receive({
      op: 'error',
      code: 'internal',
      message: 'x',
      reqId: prompt !== undefined && 'reqId' in prompt ? prompt.reqId : '',
    });
    void a.setMode('t1', 'plan');
    const configure = socketA.sent.at(-1);
    socketA.receive({
      op: 'error',
      code: 'not-ready',
      message: 'not saved',
      reqId: configure !== undefined && 'reqId' in configure ? configure.reqId : '',
      threadId: 't1',
    });
    await flush();

    expect(prompt?.op).toBe('prompt');
    expect(configure?.op).toBe('set_mode');
    expect(shown).not.toHaveBeenCalled();
  });

  test('a roster that archives its open chat and lists a new one never shows its listeners zero open chats', () => {
    const { a, socketA, showB } = placeAShownThenB([readyThread]);
    showB();
    const seen: string[][] = [];
    onTestFinished(a.subscribe(() => seen.push(a.getOpenTabs().map((tab) => tab.threadId))));

    socketA.receive({ op: 'threads', threads: [{ ...readyThread, archived: true }, second] });

    expect(a.getOpenTabs().map((tab) => tab.threadId)).toEqual(['t2']);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.filter((tabs) => tabs.length === 0)).toEqual([]);
  });

  test('brings back a chat its brain refuses to delete, and says so once', async () => {
    const shown = vi.spyOn(toast, 'show').mockImplementation(() => toastId('refused-delete-test'));
    onTestFinished(() => shown.mockRestore());
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const closed: ThreadInfo = { ...second, archived: true, status: 'exited' };
    const { a, socketA, showB } = placeAShownThenB([readyThread, closed]);
    const refuse = () =>
      socketA.receive({
        op: 'error',
        code: 'not-ready',
        message: 'a resume is in progress',
        threadId: closed.threadId,
      });

    expect(a.deleteThread(closed.threadId)).toBe(true);
    expect(a.getThread(closed.threadId)).toBeNull();
    refuse();
    expect(a.getThread(closed.threadId)?.info).toEqual(closed);
    const said = [
      [{ title: "Couldn't delete the chat. Try again.", tone: 'error', scope: 'brain' }],
    ];
    expect(shown.mock.calls).toEqual(said);

    const reportedByCaller = expect(a.deleteThreadAndConfirm(closed.threadId)).rejects.toThrow(
      'refused',
    );
    await flush();
    refuse();
    await reportedByCaller;
    expect(a.getThread(closed.threadId)?.info).toEqual(closed);
    expect(shown.mock.calls).toEqual(said);

    a.deleteThread(closed.threadId);
    showB();
    refuse();
    expect(a.getThread(closed.threadId)?.info).toEqual(closed);
    expect(shown.mock.calls).toEqual(said);
  });

  test('toasts a refusal of the chat the window displays while another place is shown, and of no other chat', async () => {
    const shown = vi.spyOn(toast, 'show').mockImplementation(() => toastId('held-client-test'));
    onTestFinished(() => shown.mockRestore());
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const { a, socketA, showB } = placeAShownThenB([readyThread, second]);

    showB();
    a.displayAside('t1');
    for (const threadId of ['t2', 't1']) {
      void a.setMode(threadId, 'plan');
      const configure = socketA.sent.at(-1);
      socketA.receive({
        op: 'error',
        code: 'not-ready',
        message: `${threadId} not saved`,
        reqId: configure !== undefined && 'reqId' in configure ? configure.reqId : '',
        threadId,
      });
    }
    await flush();

    expect(shown.mock.calls.map(([options]) => options.title)).toEqual([
      'Setting not changed: t1 not saved',
    ]);
  });

  test('asks for the roster again when its place is shown at the address it kept', () => {
    const { a, socketA, showB, showA } = placeAShownThenB([readyThread]);

    showB();
    showA();
    expect(socketA.readyState).toBe(FakeSocket.OPEN);
    expect(socketA.sent.at(-1)).toEqual({ op: 'list' });

    socketA.receive({ op: 'threads', threads: [readyThread, second] });
    expect(a.getOpenTabs().map((tab) => tab.threadId)).toEqual(['t1', 't2']);
  });
});

describe('refusals for the client of a Home', () => {
  const ACCOUNT = {
    server: parseCloudServer('https://cloud.example') ?? expect.unreachable('it parses'),
    accountId: 'account-1',
  } as const;
  const HOME_A = { host: 'cloud', account: ACCOUNT, workspaceId: 'workspace-a' } as const;
  const HOME_B = { host: 'cloud', account: ACCOUNT, workspaceId: 'workspace-b' } as const;

  test.each([
    ['shows them while the window still shows that Home', HOME_A, 3],
    ['shows none once the window shows another Home, before that Home binds', HOME_B, 0],
  ] as const)('%s', async (_name, shownHome, toasts) => {
    onTestFinished(_resetAppliedWindowView);
    const shown = vi.spyOn(toast, 'show').mockImplementation(() => toastId('home-refusal-test'));
    onTestFinished(() => shown.mockRestore());
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    vi.stubGlobal('WebSocket', FakeSocket);
    noteAppliedReport({ kind: 'home', place: HOME_A });
    const client = getAgentThreadClient(null);
    clients.push(client);
    client.setUrl('ws://home-a/collab/thread');
    const socket = latestSocket();
    socket.open();
    const past: ThreadInfo = { ...readyThread, threadId: 'past', archived: true };
    socket.receive({ op: 'threads', threads: [{ ...readyThread, status: 'running' }, past] });
    client.prompt('t1', 'use annual pricing');
    const prompt = socket.sent.find((frame) => frame.op === 'prompt');
    void client.setMode('t1', 'plan');
    const configure = socket.sent.at(-1);
    client.openArchivedThread('past');

    noteAppliedReport({ kind: 'home', place: shownHome });
    socket.receive({
      op: 'error',
      code: 'internal',
      message: 'x',
      reqId: prompt !== undefined && 'reqId' in prompt ? prompt.reqId : '',
    });
    socket.receive({
      op: 'error',
      code: 'not-ready',
      message: 'not saved',
      reqId: configure !== undefined && 'reqId' in configure ? configure.reqId : '',
      threadId: 't1',
    });
    socket.receive({ op: 'error', code: 'internal', message: 'gone', threadId: 'past' });
    await flush();

    expect(prompt?.op).toBe('prompt');
    expect(configure?.op).toBe('set_mode');
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toEqual(['t1']);
    expect(shown).toHaveBeenCalledTimes(toasts);
  });
});

describe('a change another brain asks for', () => {
  const closed: ThreadInfo = {
    ...info,
    threadId: 'closed',
    status: 'exited',
    archived: true,
  };
  const live: ThreadInfo = { ...info, status: 'ready', lastSeq: 0 };

  function clientWith(thread: ThreadInfo) {
    const { client, socket } = connectedClient();
    socket.receive({ op: 'threads', threads: [thread] });
    return { client, socket };
  }

  const subscribedTo = (thread: ThreadInfo): ThreadServerFrame => ({
    op: 'subscribed',
    threadId: thread.threadId,
    fromSeq: 0,
    info: thread,
  });

  const refusalOf = (code: 'unknown-thread' | 'not-ready' | 'internal'): ThreadServerFrame => ({
    op: 'error',
    code,
    message: 'refused',
    threadId: closed.threadId,
  });

  const sentOps = (socket: FakeSocket, op: ThreadClientFrame['op']) =>
    socket.sent.filter((frame) => frame.op === op);

  test('is confirmed when the brain answers a name that changes nothing', async () => {
    const { client, socket } = clientWith(closed);
    const renamed = client.renameThreadAndConfirm(closed.threadId, `${closed.title} `);
    await flush();
    expect(socket.sent.at(-1)).toEqual({
      op: 'rename',
      threadId: closed.threadId,
      title: closed.title,
    });
    socket.receive({ op: 'info', info: closed });
    expect(await renamed).toEqual({ kind: 'confirmed', title: closed.title });
  });

  test('is refused as soon as the brain refuses the name, and not known after an internal error', async () => {
    vi.useFakeTimers();
    const answeredAt = Date.now();
    const { client, socket } = clientWith(closed);
    const refused = client.renameThreadAndConfirm(closed.threadId, 'New name');
    await flush();
    socket.receive(refusalOf('not-ready'));
    expect(await refused).toMatchObject({ kind: 'refused' });
    const broken = client.renameThreadAndConfirm(closed.threadId, 'New name');
    await flush();
    socket.receive(refusalOf('internal'));
    expect(await broken).toEqual({ kind: 'unknown' });
    expect(Date.now()).toBe(answeredAt);
  });

  test('answers two names for one chat each with its own', async () => {
    const { client, socket } = clientWith(closed);
    const first = client.renameThreadAndConfirm(closed.threadId, 'B');
    const second = client.renameThreadAndConfirm(closed.threadId, 'A');
    await flush();
    expect(sentOps(socket, 'rename')).toHaveLength(1);
    socket.receive({ op: 'info', info: { ...closed, title: 'B' } });
    expect(await first).toEqual({ kind: 'confirmed', title: 'B' });
    await flush();
    socket.receive({ op: 'info', info: { ...closed, title: 'A' } });
    expect(await second).toEqual({ kind: 'confirmed', title: 'A' });
  });

  test('asks for a fresh list before it renames a chat another window started, and refuses one the fresh list lacks', async () => {
    const { client, socket } = clientWith(info);
    const elsewhere: ThreadInfo = { ...closed, threadId: 'elsewhere' };
    const lists = sentOps(socket, 'list').length;
    const renamed = client.renameThreadAndConfirm(elsewhere.threadId, 'New name');
    await flush();
    expect(sentOps(socket, 'list')).toHaveLength(lists + 1);
    socket.receive({ op: 'threads', threads: [info, elsewhere] });
    await flush();
    socket.receive({ op: 'info', info: { ...elsewhere, title: 'New name' } });
    expect(await renamed).toEqual({ kind: 'confirmed', title: 'New name' });

    const gone = client.renameThreadAndConfirm('gone', 'New name');
    await flush();
    socket.receive({ op: 'threads', threads: [info, elsewhere] });
    expect(await gone).toMatchObject({ kind: 'refused' });
    expect(sentOps(socket, 'rename')).toHaveLength(1);
  });

  test('takes no name from an answer to a question asked before the rename', async () => {
    const { client, socket } = clientWith(live);
    const renamed = client.renameThreadAndConfirm(live.threadId, 'New name');
    await flush();
    expect(sentOps(socket, 'rename')).toEqual([]);
    socket.receive(subscribedTo(live));
    await flush();
    expect(sentOps(socket, 'rename')).toHaveLength(1);
    socket.receive(subscribedTo({ ...live, title: 'New name' }));
    expect(await renamed).toEqual({ kind: 'confirmed', title: 'New name' });
  });

  test('is sent once the brain says it could not open the chat, without waiting for the connection to reset', async () => {
    const { client, socket } = clientWith(live);
    const renamed = client.renameThreadAndConfirm(live.threadId, 'New name');
    await flush();
    expect(sentOps(socket, 'rename')).toEqual([]);
    socket.receive({ ...refusalOf('internal'), threadId: live.threadId } as ThreadServerFrame);
    await flush();
    expect(sentOps(socket, 'rename')).toHaveLength(1);
    socket.receive(subscribedTo({ ...live, title: 'New name' }));
    expect(await renamed).toEqual({ kind: 'confirmed', title: 'New name' });
  });

  test('a refused name leaves a deletion sent after it to its own answer', async () => {
    const { client, socket } = clientWith(closed);
    const renamed = client.renameThreadAndConfirm(closed.threadId, 'New name');
    await flush();
    const deleted = client.deleteThreadAndConfirm(closed.threadId);
    await flush();
    expect(sentOps(socket, 'delete')).toHaveLength(1);
    socket.receive(refusalOf('not-ready'));
    expect(await renamed).toMatchObject({ kind: 'refused' });
    expect([...client.getDeletedThreadIds()]).toEqual([closed.threadId]);
    socket.receive({ op: 'threads', threads: [] });
    await deleted;
  });

  test('is not known when the connection drops after the name was sent', async () => {
    vi.useFakeTimers();
    const { client, socket } = clientWith(live);
    socket.receive(subscribedTo(live));
    const renamed = client.renameThreadAndConfirm(live.threadId, 'New name');
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOps(socket, 'rename')).toHaveLength(1);
    socket.drop();
    await vi.advanceTimersByTimeAsync(5_000);
    const back = latestSocket();
    expect(back).not.toBe(socket);
    back.open();
    back.receive({ op: 'threads', threads: [live] });
    back.receive(subscribedTo(live));
    expect(await renamed).toEqual({ kind: 'unknown' });
  });

  test('is not known when no answer to the name comes', async () => {
    vi.useFakeTimers();
    const { client } = clientWith(closed);
    const renamed = client.renameThreadAndConfirm(closed.threadId, 'New name');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await renamed).toEqual({ kind: 'unknown' });
  });

  test('deletes a chat another window started without needing it in the list first', async () => {
    const { client, socket } = clientWith(info);
    const deleted = client.deleteThreadAndConfirm('elsewhere');
    await flush();
    expect(socket.sent.at(-1)).toEqual({ op: 'delete', threadId: 'elsewhere' });
    socket.receive({ op: 'threads', threads: [info] });
    await deleted;
  });

  test('brings a chat back when the brain refuses to delete it', async () => {
    const { client, socket } = clientWith(closed);
    const deleted = client.deleteThreadAndConfirm(closed.threadId);
    const outcome = expect(deleted).rejects.toThrow('refused');
    await flush();
    expect(client.getThreads()).toEqual([]);
    expect([...client.getDeletedThreadIds()]).toEqual([closed.threadId]);
    socket.receive(refusalOf('not-ready'));
    await outcome;
    expect(client.getThreads()).toEqual([closed]);
    expect(client.getOpenTabs()).toEqual([]);
    expect([...client.getDeletedThreadIds()]).toEqual([]);
  });

  test('waits for the list of the agent host that replaces the one being asked', async () => {
    const { client } = clientWith(closed);
    client.retireEndpoint();
    const deleted = client.deleteThreadAndConfirm(closed.threadId);
    await flush();
    client.showAt('ws://replacement/collab/thread');
    const socket = latestSocket();
    socket.open();
    await flush();
    expect(socket.sent.filter(({ op }) => op === 'delete')).toEqual([]);
    socket.receive({ op: 'threads', threads: [closed] });
    await flush();
    expect(socket.sent.at(-1)).toEqual({ op: 'delete', threadId: closed.threadId });
    socket.receive({ op: 'threads', threads: [] });
    await deleted;
  });
});
