import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { AgentThreadLaunchDetail } from '@/components/handoff/thread-launch-events';
import type { ChatLaunchRequest, ChatLaunchResult } from '@/lib/acp/chat-launch';
import { inAppEnabledKey } from '@/lib/acp/enabled-agents';
import type { ChatAgentRef } from '@/lib/acp/new-chat-draft';
import type { RegisteredAgent } from '@/lib/acp/registered-agents';

type CreateOptions = { readonly clickedAt?: number; readonly entryPoint?: string };

const createThread =
  vi.fn<
    (
      params: { readonly agent: { readonly id: string } },
      onCreated: ((info: ThreadInfo) => void) | undefined,
      options: CreateOptions,
    ) => Promise<ThreadInfo>
  >();
const client = {
  createThread,
  subscribe: () => () => {},
  getThread: () => null,
  host: undefined as string | undefined,
};
const signalIntent = vi.fn<(agent: { source: string; id: string }) => Promise<void>>();
const preloadThreadView = vi.fn<() => void>();
const toastError = vi.fn<(title: string) => void>();

vi.mock('@/lib/acp/thread-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/thread-client')>();
  return { ...actual, getAgentThreadClient: () => client };
});
vi.mock('@/components/acp/lazy-thread-view', () => ({ preloadThreadView }));
vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        if (notice.tone === 'error' && typeof notice.title === 'string') toastError(notice.title);
        return actual.toast.show(notice);
      },
    },
  };
});

const agents: {
  registered: RegisteredAgent[];
  overrides: Record<string, boolean>;
} = { registered: [], overrides: {} };

vi.mock('@/lib/acp/registered-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/registered-agents')>();
  return {
    ...actual,
    getRegisteredAgentOptions: () => agents.registered,
    getDefaultRegisteredAgent: () => null,
  };
});
vi.mock('@/lib/acp/enabled-agents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/acp/enabled-agents')>();
  return { ...actual, getEnabledOverrides: () => agents.overrides };
});

const CLAUDE: RegisteredAgent = { source: 'registry', id: 'claude-acp', name: 'Claude Agent' };
const OTHER: RegisteredAgent = { source: 'registry', id: 'other-acp', name: 'Other Agent' };

const { createChatLaunches, launchChat, prepareChatLaunch } = await import('@/lib/acp/chat-launch');
const { createThreadLaunchQueue } = await import('@/lib/acp/thread-launch-queue');
const { noteAgentHostAnswer } = await import('@/lib/acp/agent-host');
const { queryClient } = await import('@/lib/data/query-client');
const { toast } = await import('@/lib/toast');
const { DEVICE_SETTINGS_KEY } = await import('@/settings/root/device-settings');
const { ThreadAttachmentsUnavailableError, ThreadChannelUnavailableError, ThreadCreateError } =
  await import('@/lib/acp/thread-client');

let agentSeq = 0;
function nextAgent(): { source: 'registry'; id: string } {
  agentSeq += 1;
  return { source: 'registry', id: `chat-launch-agent-${agentSeq}` };
}

function chatFor(agentId: string, threadId: string): ThreadInfo {
  return {
    threadId,
    agent: { source: 'registry', id: agentId, name: 'Fixture Agent' },
  } as ThreadInfo;
}

function opensChat(threadId: string): void {
  createThread.mockImplementationOnce(async (params, onCreated) => {
    const info = chatFor(params.agent.id, threadId);
    onCreated?.(info);
    return info;
  });
}

beforeEach(() => {
  agents.registered = [];
  agents.overrides = {};
  createThread.mockReset();
  client.host = undefined;
  signalIntent.mockReset();
  signalIntent.mockResolvedValue(undefined);
  preloadThreadView.mockReset();
  toastError.mockReset();
});

describe('launchChat', () => {
  test('returns the chat it opened', async () => {
    opensChat('thread-opened');

    const launched = await launchChat({ agent: nextAgent(), entryPoint: 'thread-view' });

    expect(launched).toEqual({
      kind: 'started',
      chat: expect.objectContaining({ threadId: 'thread-opened' }),
    });
  });

  test('stamps a launch that brings no click stamp at the call, and passes its entry point', async () => {
    opensChat('thread-stamped');
    const before = performance.now();

    await launchChat({ agent: nextAgent(), entryPoint: 'seed' });

    const [, , options] = createThread.mock.calls[0] ?? [];
    expect(options?.entryPoint).toBe('seed');
    expect(options?.clickedAt).toBeGreaterThanOrEqual(before);
    expect(options?.clickedAt).toBeLessThanOrEqual(performance.now());
  });

  test('keeps the click stamp an entry took at the click', async () => {
    opensChat('thread-clicked');

    await launchChat({ agent: nextAgent(), entryPoint: 'empty-state', clickedAt: 12.5 });

    expect(createThread.mock.calls[0]?.[2]).toMatchObject({
      clickedAt: 12.5,
      entryPoint: 'empty-state',
    });
  });

  test('a second launch for the same agent while the first is open is deduped once, says so, and reports busy', async () => {
    const agent = nextAgent();
    const { promise: created, resolve: create } = Promise.withResolvers<ThreadInfo>();
    createThread.mockImplementationOnce(() => created);
    const onFailure = vi.fn();

    const first = launchChat({ agent, entryPoint: 'sessions' });
    const second = await launchChat({ agent, entryPoint: 'thread-view', onFailure });

    expect(second).toEqual({ kind: 'deduped' });
    expect(createThread).toHaveBeenCalledTimes(1);
    expect(onFailure).toHaveBeenCalledWith(
      'Already starting a chat with this agent — try again in a moment.',
      { kind: 'busy' },
    );
    expect(toastError.mock.calls).toEqual([
      ['Already starting a chat with this agent — try again in a moment.'],
    ]);
    create(chatFor(agent.id, 'thread-first'));
    expect(await first).toMatchObject({ kind: 'started' });
  });

  test('a deduped launch that shows no toasts reports busy and stays quiet', async () => {
    const agent = nextAgent();
    const { promise: created, resolve: create } = Promise.withResolvers<ThreadInfo>();
    createThread.mockImplementationOnce(() => created);
    const onFailure = vi.fn();

    const first = launchChat({ agent, entryPoint: 'sessions' });
    const second = await launchChat({
      agent,
      entryPoint: 'thread-view',
      toastOnFailure: false,
      onFailure,
    });

    expect(second).toEqual({ kind: 'deduped' });
    expect(onFailure).toHaveBeenCalledWith(expect.any(String), { kind: 'busy' });
    expect(toastError).not.toHaveBeenCalled();
    create(chatFor(agent.id, 'thread-quiet'));
    await first;
  });

  test('a refused launch returns why it failed', async () => {
    createThread.mockRejectedValueOnce(new ThreadCreateError('spawn-failed', 'the agent refused'));

    const launched = await launchChat({
      agent: nextAgent(),
      entryPoint: 'thread-view',
      toastOnFailure: false,
    });

    expect(launched).toEqual({
      kind: 'failed',
      failure: { kind: 'refused', message: 'the agent refused', installReason: null },
    });
  });
});

describe('prepareChatLaunch', () => {
  test('starts the agent early and loads the chat view', () => {
    const agent = nextAgent();

    prepareChatLaunch(agent, { signalIntent });

    expect(signalIntent).toHaveBeenCalledWith(agent);
    expect(preloadThreadView).toHaveBeenCalledTimes(1);
  });

  test('a refused early start is not an error for the composer', async () => {
    signalIntent.mockRejectedValueOnce(new Error('no channel'));

    expect(() => prepareChatLaunch(nextAgent(), { signalIntent })).not.toThrow();
    await Promise.resolve();
  });
});

function sentLaunch(
  prompt: string,
  agent: ChatAgentRef | null = { source: 'registry', id: 'acme-agent' },
): AgentThreadLaunchDetail {
  return { agent, prompt, documentPath: null, titleHint: null, attachments: null };
}

function servingHost() {
  const started: Array<{
    readonly request: ChatLaunchRequest;
    readonly settle: (outcome: ChatLaunchResult['kind']) => void;
  }> = [];
  return {
    started,
    prompts: () => started.map(({ request }) => request.prompt),
    host: {
      launch: (
        request: ChatLaunchRequest,
        onSettled: (outcome: ChatLaunchResult['kind']) => void,
      ) => {
        started.push({
          request,
          settle: onSettled,
        });
      },
      openAgentSettings: () => {},
    },
  };
}

describe('createChatLaunches', () => {
  const noSettings = () => createThreadLaunchQueue(() => undefined);

  test('keeps a chat until a host serves it', () => {
    const launches = createChatLaunches({ queue: noSettings() });
    launches.request(sentLaunch('waits for the panel'));
    expect(launches.waiting()?.prompt).toBe('waits for the panel');

    const { host, prompts } = servingHost();
    launches.serve(host);

    expect(prompts()).toEqual(['waits for the panel']);
    expect(launches.waiting()).toBeNull();
  });

  test('a chat that waits for an agent starts when the device setting shows one again', async () => {
    agents.registered = [CLAUDE];
    agents.overrides = { [inAppEnabledKey('registry', 'claude-acp')]: false };
    const launches = createChatLaunches({ queue: noSettings() });
    const { host, prompts } = servingHost();
    const stop = launches.serve(host);
    onTestFinished(() => {
      stop();
      queryClient.removeQueries({ queryKey: DEVICE_SETTINGS_KEY });
    });
    launches.request(sentLaunch('waits for the menus', null));

    agents.overrides = {};
    queryClient.setQueryData(['another-read'], {});
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(prompts()).toEqual([]);

    queryClient.setQueryData(DEVICE_SETTINGS_KEY, {});
    await vi.waitFor(() => expect(prompts()).toEqual(['waits for the menus']));
  });

  test('of the chats that wait for an agent, one whose sender no longer wants it is dropped without a word once an agent is turned on, and the next one starts', async () => {
    const launches = createChatLaunches({ queue: noSettings() });
    const { host, prompts } = servingHost();
    const stop = launches.serve(host);
    onTestFinished(() => {
      stop();
      queryClient.removeQueries({ queryKey: DEVICE_SETTINGS_KEY });
    });
    const heard: string[] = [];
    const sent = (prompt: string, wanted: boolean) => ({
      ...sentLaunch(prompt, null),
      parking: {
        parked: () => heard.push(`${prompt} waits`),
        resume: () => wanted,
      },
      onSettled: () => heard.push(`${prompt} settled`),
    });
    launches.request(sent('sent another way', false));
    launches.request(sent('still wanted', true));
    queryClient.setQueryData(DEVICE_SETTINGS_KEY, {});
    expect(prompts()).toEqual([]);

    agents.registered = [CLAUDE];
    queryClient.setQueryData(DEVICE_SETTINGS_KEY, { read: 'again' });

    await vi.waitFor(() => expect(prompts()).toEqual(['still wanted']));
    expect(heard).toEqual(['sent another way waits', 'still wanted waits']);
    expect(toastError).not.toHaveBeenCalled();
  });

  test('a chat that names no agent waits for the agent choices this computer is reading', async () => {
    agents.registered = [CLAUDE, OTHER];
    const read = Promise.withResolvers<object>();
    const reading = queryClient.fetchQuery({
      queryKey: DEVICE_SETTINGS_KEY,
      queryFn: () => read.promise,
    });
    const launches = createChatLaunches();
    const { host, started } = servingHost();
    const stop = launches.serve(host);
    onTestFinished(() => {
      stop();
      queryClient.removeQueries({ queryKey: DEVICE_SETTINGS_KEY });
    });

    launches.request(sentLaunch('waits for the choices', null));
    expect(started).toEqual([]);
    expect(launches.waiting()?.settingsPending).toBe(true);

    agents.overrides = { [inAppEnabledKey('registry', 'claude-acp')]: false };
    read.resolve({});
    await reading;

    await vi.waitFor(() =>
      expect(started.map(({ request }) => request.agent.id)).toEqual(['other-acp']),
    );
  });

  function agentChoicesNeverRead(): void {
    void queryClient
      .fetchQuery({ queryKey: DEVICE_SETTINGS_KEY, queryFn: () => new Promise(() => {}) })
      .catch(() => {});
    onTestFinished(() => queryClient.removeQueries({ queryKey: DEVICE_SETTINGS_KEY }));
  }

  test('a chat that names no agent starts after two seconds without the agent choices, and the log says so', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    agents.registered = [CLAUDE];
    agentChoicesNeverRead();
    const launches = createChatLaunches();
    const { host, prompts } = servingHost();
    onTestFinished(launches.serve(host));

    launches.request(sentLaunch('waits for the choices', null));
    await vi.advanceTimersByTimeAsync(1_999);
    expect(prompts()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(prompts()).toEqual(['waits for the choices']);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining('agent choices unread'),
    ]);
  });

  test('a chat that names no agent starts when the agent choices cannot be read, and the log says so', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    agents.registered = [CLAUDE];
    const read = Promise.withResolvers<object>();
    const reading = queryClient.fetchQuery({
      queryKey: DEVICE_SETTINGS_KEY,
      queryFn: () => read.promise,
      retry: false,
    });
    onTestFinished(() => queryClient.removeQueries({ queryKey: DEVICE_SETTINGS_KEY }));
    const launches = createChatLaunches();
    const { host, prompts } = servingHost();
    onTestFinished(launches.serve(host));

    launches.request(sentLaunch('waits for the choices', null));
    expect(prompts()).toEqual([]);
    read.reject(new Error('unreadable'));
    await expect(reading).rejects.toThrow('unreadable');

    await vi.waitFor(() => expect(prompts()).toEqual(['waits for the choices']));
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      expect.stringContaining('agent choices unread'),
    ]);
  });

  test('a panel that comes back starts the chats that still wait, and the ones asked for after that', () => {
    const launches = createChatLaunches({ queue: noSettings() });
    const before = servingHost();
    const stop = launches.serve(before.host);
    launches.request(sentLaunch('first'));
    launches.request(sentLaunch('second'));
    stop();
    launches.leave();
    const after = servingHost();
    onTestFinished(launches.serve(after.host));
    launches.comeBack();

    before.started[0]?.settle('started');
    launches.request(sentLaunch('third'));
    after.started[0]?.settle('started');

    expect(after.prompts()).toEqual(['second', 'third']);
    expect(createThread).not.toHaveBeenCalled();
  });

  test('after their panel was left, chats that find no agent are given back with a notice, but one the agent settings were opened for goes on waiting', () => {
    const NOT_SENT = "Your message wasn't sent. No agents enabled.";
    const outcomes: unknown[] = [];
    const sent = (prompt: string) => ({
      ...sentLaunch(prompt, null),
      onSettled: (started: boolean | 'forwarded', message?: string) =>
        outcomes.push([prompt, started, message]),
    });
    const launches = createChatLaunches({ queue: noSettings() });
    const { host } = servingHost();
    const openAgentSettings = vi.fn();
    const stop = launches.serve({ ...host, openAgentSettings });
    launches.request(sent('led to the settings'));
    expect(openAgentSettings).toHaveBeenCalledTimes(1);
    stop();
    launches.request(sent('second'));
    launches.request(sent('third'));
    expect(outcomes).toEqual([]);

    launches.leave();

    expect(outcomes).toEqual([
      ['second', false, NOT_SENT],
      ['third', false, NOT_SENT],
    ]);
    expect(toastError.mock.calls).toEqual([[NOT_SENT], [NOT_SENT]]);
    expect(launches.waiting()?.prompt).toBe('led to the settings');
  });

  function placeCannotBeReached() {
    client.host = 'home-of-an-unreadable-workspace';
    const openPlace = vi.fn(async () => null);
    vi.stubGlobal('window', { okDesktop: { agents: { openPlace } } });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    return openPlace;
  }

  test('a chat whose place cannot be reached any more is given back with a notice that does not blame the agent service, and the next one gets its turn', async () => {
    const NOT_SENT = 'Message not sent. Your draft was kept. Reconnect and try again.';
    const openPlace = placeCannotBeReached();
    createThread.mockRejectedValue(new ThreadChannelUnavailableError());
    const outcomes: unknown[] = [];
    const sent = (prompt: string) => ({
      ...sentLaunch(prompt),
      onSettled: (started: boolean | 'forwarded', message?: string) =>
        outcomes.push([prompt, started, message]),
    });
    const launches = createChatLaunches({ queue: noSettings() });
    launches.request(sent('first'));
    launches.request(sent('second'));

    launches.leave();

    await vi.waitFor(() =>
      expect(outcomes).toEqual([
        ['first', false, NOT_SENT],
        ['second', false, NOT_SENT],
      ]),
    );
    expect(openPlace).toHaveBeenCalledWith('home-of-an-unreadable-workspace');
    expect(toastError.mock.calls).toEqual([[NOT_SENT], [NOT_SENT]]);
  });

  test.each([
    {
      failure: 'its place cannot be reached',
      error: () => new ThreadChannelUnavailableError(),
      title: "Your message wasn't sent. Your text was kept. Attach the files again.",
    },
    {
      failure: 'the agent service refuses it',
      error: () => new ThreadCreateError('capacity', 'maximum of 8 agent threads', null),
      title:
        "Couldn't start the agent thread — please try again. Your text was kept. Attach the files again.",
    },
    {
      failure: 'the connection drops',
      error: () => new ThreadChannelUnavailableError('channel-dropped'),
      title:
        "The connection dropped before the chat started. Your text was kept. If the chat doesn't appear, attach the files again, then send.",
    },
    {
      failure: 'it was deleted in another window',
      error: () => new ThreadCreateError('unknown-thread', 'gone', null),
      title: 'This chat was deleted in another window. Your text was kept. Attach the files again.',
    },
    {
      failure: 'its files cannot be prepared',
      error: () => new ThreadAttachmentsUnavailableError(),
      title:
        'Attachments could not be prepared. Try again. Your text was kept. Attach the files again.',
    },
  ])(
    'a chat that could not start because $failure asks for its files again once their box has closed',
    async ({ error, title }) => {
      placeCannotBeReached();
      createThread.mockRejectedValue(error());
      const launches = createChatLaunches({ queue: noSettings() });
      launches.request({ ...sentLaunch('with a file'), filesLost: () => true });

      launches.leave();

      await vi.waitFor(() => expect(toastError.mock.calls).toEqual([[title]]));
    },
  );

  test('a chat that found no agent after its panel was left asks for its files again', () => {
    const launches = createChatLaunches({ queue: noSettings() });
    launches.request({ ...sentLaunch('with a file', null), filesLost: () => true });

    launches.leave();

    expect(toastError.mock.calls).toEqual([
      ["Your message wasn't sent. No agents enabled. Your text was kept. Attach the files again."],
    ]);
  });

  test.each([
    {
      failure: 'the agent service refuses it',
      error: () => new ThreadCreateError('capacity', 'maximum of 8 agent threads', null),
      hostAnswer: undefined,
      title: "Couldn't start the agent thread — please try again.",
      action: undefined,
    },
    {
      failure: 'the agent service did not start',
      error: () => new ThreadChannelUnavailableError(),
      hostAnswer: null,
      title: "The agent service didn't start. Retry, or restart the app.",
      action: 'retry',
    },
  ])(
    'a chat whose place cannot be reached keeps the usual notice when $failure',
    async ({ error, hostAnswer, title, action }) => {
      placeCannotBeReached();
      if (hostAnswer !== undefined) {
        noteAgentHostAnswer(hostAnswer);
        onTestFinished(() => noteAgentHostAnswer({ threadUrl: '', apiBase: '', token: '' }));
      }
      createThread.mockRejectedValue(error());
      const show = vi.spyOn(toast, 'show');
      onTestFinished(() => show.mockRestore());
      const settled = vi.fn();
      const launches = createChatLaunches({ queue: noSettings() });
      launches.request({ ...sentLaunch('first'), onSettled: settled });

      launches.leave();

      await vi.waitFor(() => expect(settled).toHaveBeenCalledTimes(1));
      expect(
        show.mock.calls.map(([notice]) => [
          notice.title,
          'actions' in notice ? notice.actions?.main.kind : undefined,
        ]),
      ).toEqual([[title, action]]);
    },
  );

  test('a host that stops serving starts nothing more', () => {
    const launches = createChatLaunches({ queue: noSettings() });
    const { host, prompts, started } = servingHost();
    const stop = launches.serve(host);
    launches.request(sentLaunch('first'));
    launches.request(sentLaunch('second'));

    stop();
    started[0]?.settle('started');

    expect(prompts()).toEqual(['first']);
  });
});
