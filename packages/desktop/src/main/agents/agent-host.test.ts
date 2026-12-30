import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  type AgentBrain,
  type AgentHostIncoming,
  type AgentHostOutgoing,
  BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS,
  mintTerminalSessionId,
} from '../../shared/agent-host.ts';
import {
  AGENT_HOST_REPLY_TIMEOUT_MS,
  type AgentHostChild,
  createAgentHost,
  forwardAgentHostOutput,
} from './agent-host.ts';
import { TERMINAL_FOLDER_TIMEOUT_MS } from './agent-host-requests.ts';
import { registrationBrain } from './window-agent-brain.ts';

function fakeChild(acknowledge = true) {
  const listeners: {
    message: ((m: AgentHostOutgoing) => void)[];
    exit: ((code: number) => void)[];
    spawn: (() => void)[];
  } = {
    message: [],
    exit: [],
    spawn: [],
  };
  const sent: AgentHostIncoming[] = [];
  const child: AgentHostChild = {
    on(event: 'message' | 'exit' | 'spawn', listener: never) {
      (listeners[event] as unknown[]).push(listener);
    },
    postMessage: (message) => {
      sent.push(message);
      if (acknowledge && message.type === 'register')
        for (const listener of listeners.message)
          listener({ type: 'registered', requestId: message.requestId });
    },
    kill: () => true,
  };
  return {
    child,
    sent,
    spawn: () => {
      for (const listener of listeners.spawn) listener();
    },
    ready: () => {
      for (const l of listeners.message)
        l({ type: 'ready', url: 'http://127.0.0.1:4000', token: 't' });
    },
    threadStarted: (key: string) => {
      for (const l of listeners.message) l({ type: 'thread-started', key });
    },
    chats: (chats: Extract<AgentHostOutgoing, { type: 'chats' }>['chats']) => {
      for (const l of listeners.message) l({ type: 'chats', chats });
    },
    answer: (message: AgentHostOutgoing) => {
      for (const l of listeners.message) l(message);
    },
    reply: (message: unknown) => {
      for (const l of listeners.message) l(message as AgentHostOutgoing);
    },
    exit: (code = 0) => {
      for (const l of listeners.exit) l(code);
    },
  };
}

const brain: AgentBrain = {
  key: 'projects/notes',
  workDir: '/w',
  stateDir: '/s',
  note: '',
  scratchNote: '',
  scratchWorkbench: false,
  cli: {
    command: 'open-knowledge-cloud',
    commandName: 'open-knowledge-cloud',
    pin: { OK_BRAIN: 'projects/notes' },
  },
  mcp: { command: 'ok', args: ['mcp'] },
};

function recordingLog() {
  const lines: { level: string; data: Record<string, unknown>; msg: string }[] = [];
  const at =
    (level: string) =>
    (data: Record<string, unknown>, msg: string): void => {
      lines.push({ level, data, msg });
    };
  return {
    lines,
    log: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') },
  };
}

describe('createAgentHost', () => {
  test('each folder refresh waits for its own registration and fails if the host exits first', async () => {
    const fake = fakeChild(false);
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    host.warm();
    fake.ready();
    const completed: string[] = [];
    const first = host.refreshBrainIfRunning(() => brain).then(() => completed.push('first'));
    const second = host
      .refreshBrainIfRunning(() => ({ ...brain, workDir: '/moved' }))
      .then(() => completed.push('second'));
    await vi.waitFor(() => expect(fake.sent).toHaveLength(2));
    expect(completed).toEqual([]);
    const [earlier, later] = fake.sent.filter((message) => message.type === 'register');
    fake.answer({ type: 'registered', requestId: earlier.requestId });
    await first;
    expect(completed).toEqual(['first']);
    expect(later.project.workDir).toBe('/moved');
    fake.exit(9);
    await expect(second).rejects.toThrow('exited with code 9');
  });

  test('an endpoint waits for its matching registration reply', async () => {
    const fake = fakeChild(false);
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    const endpoints: string[] = [];
    const pending = host.endpointFor(brain).then(({ threadUrl }) => endpoints.push(threadUrl));
    fake.ready();
    await setImmediate();
    const [registration] = fake.sent.filter((message) => message.type === 'register');
    expect(registration.type).toBe('register');
    fake.answer({ type: 'registered', requestId: registration.requestId + 1 });
    await setImmediate();
    try {
      expect(endpoints).toEqual([]);
    } finally {
      fake.answer({ type: 'registered', requestId: registration.requestId });
      await pending;
    }
    expect(endpoints).toEqual([
      'ws://127.0.0.1:4000/collab/thread?project=projects%2Fnotes&token=t',
    ]);
  });

  test('reports each thread the host starts, by brain', async () => {
    const fake = fakeChild();
    const started: string[] = [];
    const host = createAgentHost({
      fork: () => fake.child,
      onThreadStarted: (key) => started.push(key),
      log: recordingLog().log,
    });
    const endpoint = host.endpointFor({ ...brain, key: 'cloud:wine-id' });
    fake.ready();
    await endpoint;
    fake.threadStarted('cloud:wine-id');
    expect(started).toEqual(['cloud:wine-id']);
  });

  test('does not start the host, which hands its environment to the agents, before the login shell has answered', async () => {
    const fake = fakeChild();
    const shell = Promise.withResolvers<void>();
    const fork = vi.fn(() => fake.child);
    const catalog = { agents: [], stale: false, registryUnreachable: false, maxThreads: 8 };
    const host = createAgentHost({
      fork,
      environmentRead: () => shell.promise,
      fetchFrom: async () => Response.json(catalog),
      log: recordingLog().log,
    });

    host.warm();
    const endpoint = host.endpointFor(brain);
    const session = expect(
      host.terminalSession(brain, 'claude', mintTerminalSessionId()),
    ).rejects.toThrow('exited');
    host.update('wait', () => {});
    const listed = host.catalog();
    await Promise.resolve();
    expect(fork).not.toHaveBeenCalled();

    shell.resolve();
    await vi.waitFor(() => expect(fork).toHaveBeenCalledOnce());
    fake.ready();
    expect((await endpoint).token).toBe('t');
    expect(await listed).toEqual(catalog);
    fake.exit(1);
    await session;
    expect(updateRequests(fake.sent).map((m) => m.request)).toEqual(['wait']);
    expect(fork).toHaveBeenCalledOnce();
  });

  test('starts the host once, registers the brain and returns its thread address', async () => {
    const fake = fakeChild();
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return fake.child;
      },
      log: recordingLog().log,
    });
    const first = host.endpointFor(brain);
    fake.ready();
    expect(await first).toEqual({
      threadUrl: 'ws://127.0.0.1:4000/collab/thread?project=projects%2Fnotes&token=t',
      apiBase: 'http://127.0.0.1:4000',
      token: 't',
    });
    await host.endpointFor({ ...brain, key: 'projects/other' });
    expect(forks).toBe(1);
    expect(fake.sent.map((m) => m.type === 'register' && m.project.key)).toEqual([
      'projects/notes',
      'projects/other',
    ]);
  });

  test('an endpoint that times out before it spawns stops on spawn and yields only on exit', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const first = fakeChild();
    const next = fakeChild();
    const kill = vi.fn(() => true).mockReturnValueOnce(false);
    first.child.kill = kill;
    const fork = vi.fn(() => next.child).mockReturnValueOnce(first.child);
    const host = createAgentHost({ fork, log: recordingLog().log });
    const expired = expect(host.endpointFor(brain)).rejects.toThrow('in time');
    await vi.advanceTimersByTimeAsync(AGENT_HOST_REPLY_TIMEOUT_MS);
    await expired;
    expect(first.sent).toEqual([{ type: 'shutdown' }]);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(kill).toHaveBeenCalledOnce();
    first.spawn();
    expect(kill).toHaveBeenCalledTimes(2);
    let current = brain;
    const replacement = host.endpointFor(brain, () => current);
    current = { ...brain, workDir: '/moved' };
    first.ready();
    await setImmediate();
    expect(first.sent).toEqual([{ type: 'shutdown' }]);
    expect(fork).toHaveBeenCalledOnce();
    first.exit();
    await setImmediate();
    next.ready();
    await expect(replacement).resolves.toMatchObject({ token: 't' });
    expect(next.sent).toMatchObject([{ type: 'register', project: { workDir: '/moved' } }]);
  });

  test('a late exit prompts another endpoint lookup after the first wait expired', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const first = fakeChild();
    const next = fakeChild();
    const fork = vi.fn(() => next.child).mockReturnValueOnce(first.child);
    const stopped = vi.fn();
    const host = createAgentHost({ fork, onStopped: stopped, log: recordingLog().log });
    const endpoint = host.endpointFor(brain);
    first.ready();
    await endpoint;
    host.stop();
    expect(stopped).toHaveBeenCalledOnce();
    const retry = expect(host.endpointFor(brain)).rejects.toThrow('did not exit in time');
    await vi.advanceTimersByTimeAsync(AGENT_HOST_REPLY_TIMEOUT_MS);
    await retry;
    expect(fork).toHaveBeenCalledOnce();
    first.exit();
    expect(stopped).toHaveBeenCalledTimes(2);
    const recovered = host.endpointFor(brain);
    next.ready();
    await expect(recovered).resolves.toMatchObject({ token: 't' });
    expect(fork).toHaveBeenCalledTimes(2);
  });

  test('rapid exits after registration stop automatic forks until the cooldown ends', async ({
    onTestFinished,
  }) => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const children = Array.from({ length: 4 }, () => fakeChild());
    let forks = 0;
    const stopped = vi.fn();
    const host = createAgentHost({
      fork: () => children[forks++].child,
      onStopped: stopped,
      log: recordingLog().log,
    });
    for (const child of children.slice(0, 3)) {
      const endpoint = host.endpointFor(brain);
      child.ready();
      await endpoint;
      child.exit(1);
    }
    expect(stopped).toHaveBeenCalledTimes(3);
    host.warm();
    expect(forks).toBe(3);
    await expect(host.endpointFor(brain)).rejects.toThrow('repeatedly');
    expect(forks).toBe(3);
    await vi.advanceTimersByTimeAsync(15_000);
    const recovered = host.endpointFor(brain);
    children[3].ready();
    await expect(recovered).resolves.toMatchObject({ token: 't' });
    expect(forks).toBe(4);
  });

  test('starts a new host after the old one exits', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const queue = [first, second];
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return (queue.shift() ?? second).child;
      },
      log: recordingLog().log,
    });
    const firstEndpoint = host.endpointFor(brain);
    first.ready();
    await firstEndpoint;
    first.exit();
    const secondEndpoint = host.endpointFor(brain);
    second.ready();
    await secondEndpoint;
    expect(forks).toBe(2);
  });

  test('a host that exits withdraws the chats it reported, so a replacement with no chats leaves none live', async () => {
    const first = fakeChild();
    const reports: (readonly unknown[])[] = [];
    const lists: (readonly unknown[] | null)[] = [];
    const stopped = vi.fn();
    const host = createAgentHost({
      fork: () => first.child,
      onStopped: stopped,
      onChats: (chats) => reports.push(chats),
      onChatList: (chats) => lists.push(chats),
      log: recordingLog().log,
    });
    const endpoint = host.endpointFor(brain);
    first.ready();
    await endpoint;
    first.chats([
      {
        threadId: 'thread-1',
        title: 'Draft the launch note',
        agentId: 'claude',
        agentName: 'Claude',
        brain: { kind: 'folder', projectId: 'notes' },
        state: 'needs-you',
        lastActivityAt: 1,
      },
    ]);
    first.answer({ type: 'chat-list', chats: [] });
    first.exit(1);
    expect(reports.at(-1)).toEqual([]);
    expect(lists).toEqual([[], null]);
    expect(stopped).toHaveBeenCalledOnce();
  });

  test("a host warmed while the window's brain is still being looked up has started, and the request after the lookup uses it", async () => {
    const fake = fakeChild();
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return fake.child;
      },
      log: recordingLog().log,
    });
    const lookup = Promise.withResolvers<AgentBrain>();
    host.warm();
    expect(forks).toBe(1);
    lookup.resolve(brain);
    const endpoint = host.endpointFor(await lookup.promise);
    fake.ready();
    expect(await endpoint).toMatchObject({ apiBase: 'http://127.0.0.1:4000' });
    expect(forks).toBe(1);
    expect(fake.sent).toEqual([
      { type: 'register', requestId: expect.any(Number), project: brain },
    ]);
  });

  test('warming and endpoint requests that overlap start one host and every request gets its endpoint', async () => {
    const fake = fakeChild();
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return fake.child;
      },
      log: recordingLog().log,
    });
    const first = host.endpointFor(brain);
    host.warm();
    const second = host.endpointFor({ ...brain, key: 'projects/other' });
    host.warm();
    expect(forks).toBe(1);
    fake.ready();
    expect((await first)?.threadUrl).toContain('project=projects%2Fnotes');
    expect((await second)?.threadUrl).toContain('project=projects%2Fother');
    expect(forks).toBe(1);
  });

  test('a host that fails to start while warming is reported in the log like a failed request, and a later request starts it', async () => {
    const fake = fakeChild();
    const failure = new Error('spawn EACCES');
    let forks = 0;
    const { log, lines } = recordingLog();
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        if (forks <= 2) throw failure;
        return fake.child;
      },
      log,
    });
    expect(() => host.warm()).not.toThrow();
    expect(lines).toEqual([
      expect.objectContaining({ level: 'warn', data: expect.objectContaining({ err: failure }) }),
    ]);
    await expect(host.endpointFor(brain)).rejects.toBe(failure);
    const endpoint = host.endpointFor(brain);
    fake.ready();
    expect(await endpoint).toMatchObject({ apiBase: 'http://127.0.0.1:4000' });
    expect(forks).toBe(3);
  });

  test('a host that exits before it is ready fails the requests waiting on it, and the next request starts a new host', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const queue = [first, second];
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return (queue.shift() ?? second).child;
      },
      log: recordingLog().log,
    });
    const waiting = host.endpointFor(brain);
    const alsoWaiting = host.endpointFor({ ...brain, key: 'projects/other' });
    first.exit(1);
    await expect(waiting).rejects.toThrow('exited with code 1');
    await expect(alsoWaiting).rejects.toThrow('exited with code 1');
    expect(first.sent).toEqual([]);
    const next = host.endpointFor(brain);
    second.ready();
    expect(await next).toMatchObject({ apiBase: 'http://127.0.0.1:4000' });
    expect(forks).toBe(2);
  });

  test('a warmed host that exits before it is ready, with nothing waiting on it, is reported in the log with its exit code, and a later request starts a new host', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const queue = [first, second];
    let forks = 0;
    const { log, lines } = recordingLog();
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return (queue.shift() ?? second).child;
      },
      log,
    });
    host.warm();
    first.exit(3);
    expect(lines).toEqual([
      expect.objectContaining({ level: 'warn', data: expect.objectContaining({ code: 3 }) }),
    ]);
    const next = host.endpointFor(brain);
    second.ready();
    expect(await next).toMatchObject({ apiBase: 'http://127.0.0.1:4000' });
    expect(forks).toBe(2);
  });
});

describe("a Cloud brain the window's agent panel keeps after the window leaves it", () => {
  const held: AgentBrain = { ...brain, key: 'cloud:held-id', workDir: '/held-folder' };

  test('a chat in it reaches the host registered at that brain’s own folder while no window shows it', async () => {
    const fake = fakeChild();
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    const endpoint = host.endpointFor(
      held,
      registrationBrain(
        () => held,
        () => null,
        'held',
      ),
    );
    fake.ready();
    await expect(endpoint).resolves.toMatchObject({ token: 't' });
    expect(fake.sent).toEqual([expect.objectContaining({ type: 'register', project: held })]);
  });

  test('a window showing it again lends the brain’s current folder to the registration', async () => {
    const fake = fakeChild();
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    const shownAgain: AgentBrain = { ...held, workDir: '/moved-folder' };
    const endpoint = host.endpointFor(
      held,
      registrationBrain(
        () => held,
        () => shownAgain,
        'held',
      ),
    );
    fake.ready();
    await expect(endpoint).resolves.toMatchObject({ token: 't' });
    expect(fake.sent).toMatchObject([{ type: 'register', project: { workDir: '/moved-folder' } }]);
  });

  test('a folder moved while the previous host stops is the one the next host registers', async () => {
    const first = fakeChild();
    const next = fakeChild();
    const fork = vi.fn(() => next.child).mockReturnValueOnce(first.child);
    const host = createAgentHost({ fork, log: recordingLog().log });
    let current = held;
    const endpoint = () =>
      host.endpointFor(
        held,
        registrationBrain(
          () => current,
          () => null,
          'held',
        ),
      );
    const before = endpoint();
    first.ready();
    await before;
    host.stop();
    const after = endpoint();
    current = { ...held, workDir: '/moved-folder' };
    first.exit();
    await setImmediate();
    next.ready();
    await expect(after).resolves.toMatchObject({ token: 't' });
    expect(next.sent).toMatchObject([{ type: 'register', project: { workDir: '/moved-folder' } }]);
  });

  test('the brain shown in the window still refuses an endpoint once no window shows it', async () => {
    const fake = fakeChild();
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    const endpoint = host.endpointFor(
      held,
      registrationBrain(
        () => held,
        () => null,
        'shown',
      ),
    );
    fake.ready();
    await expect(endpoint).rejects.toThrow('The window changed before registration.');
    expect(fake.sent).toEqual([]);
  });
});

describe('the agent catalog read in the main process', () => {
  test('answers the catalog with no brain registered, and the answer carries no host address or token', async () => {
    const fake = fakeChild();
    const asked: { url: string; authorization: string | null }[] = [];
    const catalog = {
      agents: [
        {
          source: 'registry',
          id: 'claude-acp',
          name: 'Claude Agent',
          version: '1.0.0',
          description: null,
          license: null,
          iconUrl: null,
          website: null,
          supported: true,
          featured: true,
          harness: null,
          heldBackByNpm: null,
        },
      ],
      stale: false,
      registryUnreachable: false,
      maxThreads: 8,
    };
    const host = createAgentHost({
      fork: () => fake.child,
      fetchFrom: async (input, init) => {
        asked.push({
          url: String(input),
          authorization: new Headers(init?.headers).get('authorization'),
        });
        return Response.json(catalog);
      },
      log: recordingLog().log,
    });

    const answer = host.catalog();
    fake.ready();

    expect(await answer).toEqual(catalog);
    expect(asked.map(({ url }) => url)).toEqual([
      expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/v1\/local\/agents\/catalog$/),
    ]);
    expect(asked[0]?.authorization).toBe('Bearer t');
    expect(fake.sent).toEqual([]);
    expect(JSON.stringify(await answer)).not.toMatch(/127\.0\.0\.1|token/);
  });

  test('a refused catalog read fails instead of answering an empty list', async () => {
    const fake = fakeChild();
    const host = createAgentHost({
      fork: () => fake.child,
      fetchFrom: async () =>
        Response.json(
          { code: 'SERVICE_UNAVAILABLE', message: 'Agent registry unreachable.' },
          { status: 503 },
        ),
      log: recordingLog().log,
    });

    const answer = host.catalog();
    fake.ready();

    await expect(answer).rejects.toThrow('Agent registry unreachable.');
  });

  test('a host that never becomes ready, or never answers, fails the catalog read at the bound', async () => {
    vi.useFakeTimers();
    try {
      const silent = createAgentHost({ fork: () => fakeChild().child, log: recordingLog().log });
      const neverReady = expect(silent.catalog()).rejects.toThrow('did not answer in time');
      await vi.advanceTimersByTimeAsync(AGENT_HOST_REPLY_TIMEOUT_MS);
      await neverReady;

      const fake = fakeChild();
      let aborted = false;
      const stalled = createAgentHost({
        fork: () => fake.child,
        fetchFrom: (_target, init) =>
          new Promise<Response>(() => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
            });
          }),
        log: recordingLog().log,
      });
      const neverAnswers = expect(stalled.catalog()).rejects.toThrow('did not answer in time');
      fake.ready();
      await vi.advanceTimersByTimeAsync(AGENT_HOST_REPLY_TIMEOUT_MS);
      await neverAnswers;
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a host that exits before it is ready fails the catalog read with its exit code instead of the timeout, and the next read starts a new host', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const first = fakeChild();
    const second = fakeChild();
    const queue = [first, second];
    let forks = 0;
    const catalog = { agents: [], stale: false, registryUnreachable: false, maxThreads: 8 };
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return (queue.shift() ?? second).child;
      },
      fetchFrom: async () => Response.json(catalog),
      log: recordingLog().log,
    });

    const failed = expect(host.catalog()).rejects.toThrow('exited with code 1');
    first.exit(1);
    await vi.advanceTimersByTimeAsync(AGENT_HOST_REPLY_TIMEOUT_MS);
    await failed;

    const next = host.catalog();
    second.ready();
    expect(await next).toEqual(catalog);
    expect(forks).toBe(2);
  });
});

describe('forwardAgentHostOutput', () => {
  test("writes the host's log lines into the desktop log at their own level", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const { lines, log } = recordingLog();
    const done = forwardAgentHostOutput({ stdout, stderr }, log);
    stdout.write(
      `${JSON.stringify({ level: 30, time: 1, pid: 7, hostname: 'h', name: 'agent-host', threadId: 't1', msToReady: 812, msg: '[acp-threads] agent ready' })}\n`,
    );
    stdout.write(
      `${JSON.stringify({ level: 40, time: 2, pid: 7, msg: 'project skill snapshot failed', reason: 'read-failed' })}\n`,
    );
    stdout.write(`${JSON.stringify({ level: 50, time: 3, pid: 7, msg: 'boom' })}\n`);
    stdout.write('not json\n');
    stderr.write('Error: spawn ENOENT\n');
    stdout.end();
    stderr.end();
    await done;
    expect(lines).toEqual([
      {
        level: 'info',
        data: { threadId: 't1', msToReady: 812, hostLogger: 'agent-host', hostPid: 7 },
        msg: '[acp-threads] agent ready',
      },
      {
        level: 'warn',
        data: { reason: 'read-failed', hostPid: 7 },
        msg: 'project skill snapshot failed',
      },
      { level: 'error', data: { hostPid: 7 }, msg: 'boom' },
      { level: 'info', data: { stream: 'stdout' }, msg: 'not json' },
      { level: 'warn', data: { stream: 'stderr' }, msg: 'Error: spawn ENOENT' },
    ]);
  });

  test('forwarded records drop fields the desktop logger owns, keep error objects intact and scrub secrets', async () => {
    const stdout = new PassThrough();
    const { lines, log } = recordingLog();
    const done = forwardAgentHostOutput({ stdout }, log);
    const err = { type: 'TypeError', message: 'bad', stack: 'TypeError: bad' };
    stdout.write(
      `${JSON.stringify({ level: 50, pid: 7, subsystem: 'x', runtime: 'y', trace_id: 'z', err, msg: 'failed' })}\n`,
    );
    stdout.write('Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n');
    stdout.write(`${'a'.repeat(20_000)}\n`);
    stdout.end();
    await done;
    expect(lines[0]).toEqual({ level: 'error', data: { hostErr: err, hostPid: 7 }, msg: 'failed' });
    expect(lines[1]?.msg).not.toContain('sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(lines[2]?.msg.length).toBeLessThanOrEqual(8192);
  });

  test('a structured record larger than the cap keeps its level, message and attribution', async () => {
    const stdout = new PassThrough();
    const { lines, log } = recordingLog();
    const done = forwardAgentHostOutput({ stdout }, log);
    const key = `sk-proj-${'k'.repeat(24)}`;
    const err = {
      type: 'Error',
      message: 'spawn failed',
      stack: `Error: spawn failed\n${key}\n${'    at frame\n'.repeat(2_000)}`,
    };
    stdout.write(
      `${JSON.stringify({ level: 50, pid: 7, name: 'acp-threads', err, msg: 'agent spawn failed' })}\n`,
    );
    stdout.end();
    await done;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'error',
      msg: 'agent spawn failed',
      data: { hostLogger: 'acp-threads', hostPid: 7 },
    });
    const forwarded = String(lines[0]?.data.hostFields);
    expect(forwarded.length).toBeLessThanOrEqual(8192);
    expect(forwarded).toContain('spawn failed');
    expect(forwarded).not.toContain(key);
  });

  test('a structured record with an oversized message is forwarded with the message capped', async () => {
    const stdout = new PassThrough();
    const { lines, log } = recordingLog();
    const done = forwardAgentHostOutput({ stdout }, log);
    stdout.write(`${JSON.stringify({ level: 40, pid: 7, msg: 'm'.repeat(20_000) })}\n`);
    stdout.end();
    await done;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'warn', data: { hostPid: 7 } });
    expect(lines[0]?.msg.length).toBeLessThanOrEqual(8192);
  });

  test('a failing output stream is logged and still settles', async () => {
    const stdout = new PassThrough();
    const { lines, log } = recordingLog();
    const done = forwardAgentHostOutput({ stdout }, log);
    stdout.destroy(new Error('EPIPE'));
    await done;
    expect(lines).toContainEqual(
      expect.objectContaining({ level: 'warn', msg: '[agent-host] output stream failed' }),
    );
  });

  test('a log call that throws does not stop forwarding', async () => {
    const stdout = new PassThrough();
    const { lines, log } = recordingLog();
    let calls = 0;
    const done = forwardAgentHostOutput(
      {
        stdout,
      },
      {
        ...log,
        info: (data, msg) => {
          calls += 1;
          if (calls === 1) throw new Error('sink closed');
          log.info(data, msg);
        },
      },
    );
    stdout.write('first\nsecond\n');
    stdout.end();
    await done;
    expect(lines).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: '[agent-host] output line could not be forwarded',
      }),
      { level: 'info', data: { stream: 'stdout' }, msg: 'second' },
    ]);
  });

  test('a host started without piped output forwards nothing', async () => {
    const { lines, log } = recordingLog();
    await forwardAgentHostOutput({ stdout: null, stderr: undefined }, log);
    expect(lines).toEqual([]);
  });
});

function terminalFolderRequests(sent: readonly AgentHostIncoming[]) {
  return sent.filter(
    (message): message is Extract<AgentHostIncoming, { type: 'prepare-terminal-session' }> =>
      message.type === 'prepare-terminal-session',
  );
}

describe('a terminal session folder the main process names, prepared by the agent host', () => {
  test('a request with no host running starts the host, hands it the brain, CLI and session, and answers with the folder it prepared', async () => {
    const fake = fakeChild();
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return fake.child;
      },
      log: recordingLog().log,
    });
    const wineBrain = { ...brain, key: 'cloud:wine-id', stateDir: '/s/wine' };
    const sessionId = mintTerminalSessionId();

    const folder = host.terminalSession(wineBrain, 'codex', sessionId);
    expect(forks).toBe(1);
    fake.ready();
    await vi.waitFor(() => expect(terminalFolderRequests(fake.sent)).toHaveLength(1));
    const [request] = terminalFolderRequests(fake.sent);
    expect(request).toMatchObject({ project: wineBrain, cli: 'codex', sessionId });
    fake.answer({
      type: 'terminal-folder',
      requestId: request?.requestId ?? -1,
      folder: `/s/wine/terminal-sessions/${sessionId}/scratch`,
    });

    expect(await folder).toBe(`/s/wine/terminal-sessions/${sessionId}/scratch`);
    expect(forks).toBe(1);
  });

  test('two sessions answered in the opposite order each get their own folder', async () => {
    const fake = fakeChild();
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    const wineId = mintTerminalSessionId();
    const beerId = mintTerminalSessionId();
    const wine = host.terminalSession({ ...brain, key: 'cloud:wine-id' }, 'claude', wineId);
    const beer = host.terminalSession({ ...brain, key: 'cloud:wine-id' }, 'claude', beerId);
    fake.ready();
    await vi.waitFor(() => expect(terminalFolderRequests(fake.sent)).toHaveLength(2));
    const requests = terminalFolderRequests(fake.sent);
    const idFor = (sessionId: string) =>
      requests.find((request) => request.sessionId === sessionId)?.requestId ?? -1;

    fake.answer({ type: 'terminal-folder', requestId: idFor(beerId), folder: '/beer' });
    fake.answer({ type: 'terminal-folder', requestId: idFor(wineId), folder: '/wine' });

    expect(await Promise.all([wine, beer])).toEqual(['/wine', '/beer']);
  });

  test('a folder the host could not prepare fails the request with the reason the host gave', async () => {
    const fake = fakeChild();
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    const folder = host.terminalSession(brain, 'claude', mintTerminalSessionId());
    fake.ready();
    await vi.waitFor(() => expect(terminalFolderRequests(fake.sent)).toHaveLength(1));

    fake.answer({
      type: 'terminal-folder-failed',
      requestId: terminalFolderRequests(fake.sent)[0]?.requestId ?? -1,
      reason: "EACCES: permission denied, mkdir '/s/terminal-sessions'",
    });

    await expect(folder).rejects.toThrow('EACCES');
  });

  test('a host that exits before or after it is ready, without answering, fails the request, and the next request starts a new host', async () => {
    const first = fakeChild();
    const second = fakeChild();
    const third = fakeChild();
    const queue = [first, second, third];
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return (queue.shift() ?? third).child;
      },
      log: recordingLog().log,
    });

    const beforeReady = host.terminalSession(brain, 'claude', mintTerminalSessionId());
    first.exit(1);
    await expect(beforeReady).rejects.toThrow('exited with code 1');
    expect(terminalFolderRequests(first.sent)).toEqual([]);

    const afterReady = host.terminalSession(brain, 'claude', mintTerminalSessionId());
    second.ready();
    await vi.waitFor(() => expect(terminalFolderRequests(second.sent)).toHaveLength(1));
    second.exit(9);
    await expect(afterReady).rejects.toThrow('exited with code 9');

    const next = host.terminalSession(brain, 'claude', mintTerminalSessionId());
    third.ready();
    await vi.waitFor(() => expect(terminalFolderRequests(third.sent)).toHaveLength(1));
    third.answer({
      type: 'terminal-folder',
      requestId: terminalFolderRequests(third.sent)[0]?.requestId ?? -1,
      folder: '/s/terminal-sessions/next/scratch',
    });
    expect(await next).toBe('/s/terminal-sessions/next/scratch');
    expect(forks).toBe(3);
  });

  test('a host that never becomes ready, or never answers, fails the request at the bound, and one that answers after its own skill read gave up is still heard', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    expect(TERMINAL_FOLDER_TIMEOUT_MS).toBeGreaterThan(BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS);

    const silent = createAgentHost({ fork: () => fakeChild().child, log: recordingLog().log });
    const neverReady = expect(
      silent.terminalSession(brain, 'claude', mintTerminalSessionId()),
    ).rejects.toThrow('did not prepare the terminal folder in time');
    await vi.advanceTimersByTimeAsync(TERMINAL_FOLDER_TIMEOUT_MS);
    await neverReady;

    const mute = fakeChild();
    const stalled = createAgentHost({ fork: () => mute.child, log: recordingLog().log });
    const neverAnswers = expect(
      stalled.terminalSession(brain, 'claude', mintTerminalSessionId()),
    ).rejects.toThrow('did not prepare the terminal folder in time');
    mute.ready();
    await vi.advanceTimersByTimeAsync(TERMINAL_FOLDER_TIMEOUT_MS);
    await neverAnswers;

    const slow = fakeChild();
    const fallingBack = createAgentHost({ fork: () => slow.child, log: recordingLog().log });
    const folder = fallingBack.terminalSession(brain, 'claude', mintTerminalSessionId());
    slow.ready();
    await vi.advanceTimersByTimeAsync(BRAIN_SKILL_SNAPSHOT_TIMEOUT_MS);
    slow.answer({
      type: 'terminal-folder',
      requestId: terminalFolderRequests(slow.sent)[0]?.requestId ?? -1,
      folder: '/s/terminal-sessions/slow/scratch',
    });
    expect(await folder).toBe('/s/terminal-sessions/slow/scratch');
  });
});

function updateRequests(sent: readonly AgentHostIncoming[]) {
  return sent.filter(
    (m): m is Extract<AgentHostIncoming, { type: 'update' }> => m.type === 'update',
  );
}

const workingChat = {
  threadId: 'thread-1',
  brain: { kind: 'folder', projectId: 'notes' },
  title: 'Refactor the parser',
  why: 'working',
} as const;

describe('the update hold request to the agent host', () => {
  test('with no host running, the request reports the host gone at once and starts no host', () => {
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return fakeChild().child;
      },
      log: recordingLog().log,
    });
    const reports: unknown[] = [];
    host.update('wait', (report) => reports.push(report));
    expect(reports).toEqual([{ kind: 'host-gone' }]);
    expect(forks).toBe(0);
  });

  test('a request reaches the running host with a new epoch, and only replies to the latest request are heard', async () => {
    const fake = fakeChild();
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    const endpoint = host.endpointFor(brain);
    fake.ready();
    await endpoint;
    const first: unknown[] = [];
    const second: unknown[] = [];
    host.update('wait', (report) => first.push(report));
    host.update('stop', (report) => second.push(report));
    await expect.poll(() => updateRequests(fake.sent).length).toBe(2);
    const [wait, stop] = updateRequests(fake.sent);
    expect([wait?.request, stop?.request]).toEqual(['wait', 'stop']);
    expect(stop?.epoch).not.toBe(wait?.epoch);

    fake.reply({
      type: 'update-hold',
      epoch: wait?.epoch,
      hold: { kind: 'waiting', chats: [workingChat] },
    });
    fake.reply({
      type: 'update-hold',
      epoch: stop?.epoch,
      hold: { kind: 'stopping', stopBy: 15_000 },
    });
    fake.reply({ type: 'update-hold', epoch: stop?.epoch, hold: { kind: 'ready' } });
    expect(first).toEqual([]);
    expect(second).toEqual([{ kind: 'stopping', stopBy: 15_000 }, { kind: 'ready' }]);
  });

  test('a request made while the host is starting reaches it once it is ready', async () => {
    const fake = fakeChild();
    const host = createAgentHost({ fork: () => fake.child, log: recordingLog().log });
    host.warm();
    const reports: unknown[] = [];
    host.update('wait', (report) => reports.push(report));
    await Promise.resolve();
    expect(updateRequests(fake.sent)).toEqual([]);
    fake.ready();
    await expect.poll(() => updateRequests(fake.sent).map((m) => m.request)).toEqual(['wait']);
    const epoch = updateRequests(fake.sent)[0]?.epoch;
    fake.reply({ type: 'update-hold', epoch, hold: { kind: 'waiting', chats: [workingChat] } });
    expect(reports).toEqual([{ kind: 'waiting', chats: [workingChat] }]);
  });

  test('a host that exits while a request is open reports the host gone, and a later request starts no host', async () => {
    const fake = fakeChild();
    let forks = 0;
    const host = createAgentHost({
      fork: () => {
        forks += 1;
        return fake.child;
      },
      log: recordingLog().log,
    });
    const endpoint = host.endpointFor(brain);
    fake.ready();
    await endpoint;
    const reports: unknown[] = [];
    host.update('stop', (report) => reports.push(report));
    fake.exit(1);
    expect(reports).toEqual([{ kind: 'host-gone' }]);
    const later: unknown[] = [];
    host.update('release', (report) => later.push(report));
    expect(later).toEqual([{ kind: 'host-gone' }]);
    expect(forks).toBe(1);
  });
});
