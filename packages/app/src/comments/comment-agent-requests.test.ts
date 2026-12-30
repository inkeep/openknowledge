import type { ThreadErrorCode, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type CommentMessage,
  type CommentThread,
  commentAgentMentionToken,
} from '@inkeep/openknowledge-core/comments-api';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import {
  type AgentThreadClient,
  bindAgentThreadAddress,
  getAgentThreadClient,
  ThreadChannelUnavailableError,
  ThreadCreateError,
  ThreadResumeError,
} from '@/lib/acp/thread-client';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import {
  bindPageAccount,
  endPageAccountSession,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { toast } from '@/lib/toast';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { claimCommentAgentLaunch, listCommentAgentLaunches } from './comment-agent-launches';
import { startRequestedCommentAgents, takeRequestBrain } from './comment-agent-requests';
import { readCommentThread } from './v1-client';

vi.mock(import('./v1-client'), { spy: true });
vi.mock('@/components/acp/lazy-thread-view', () => ({ preloadThreadView: () => {} }));

const CODEX = commentAgentMentionToken('codex-acp');
const CLAUDE = commentAgentMentionToken('claude-acp');
const LOCAL_BRAIN = '3f0b7c1e-2a4d-4e8b-9c6f-5d1a2b3c4e5f';
const NEXT_LOCAL_BRAIN = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

let threads = 0;

function message(threadId: string, n: number, author: string, body: string): CommentMessage {
  return {
    brainId: FIXTURE_BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    id: `${threadId}-message-${n}`,
    threadId,
    createdBy: { id: `principal-${author}`, name: author, image: null, email: '' },
    actor: null,
    body,
    resolvedDocuments: [],
    resolvedMentions: [],
    createdAt: new Date(n).toISOString(),
    updatedAt: null,
  };
}

function threadOf(...written: readonly (readonly [author: string, body: string])[]): CommentThread {
  threads += 1;
  const id = `thread-${threads}`;
  return {
    brainId: FIXTURE_BRAIN_ID,
    id,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    path: 'pricing/plans.md',
    target: { kind: 'text', quote: 'ten dollars', prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: { id: 'principal-Dana', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
    passage: null,
    messages: written.map(([author, body], index) => message(id, index + 1, author, body)),
  };
}

function withReply(
  thread: CommentThread,
  author: string,
  body: string,
  overrides: Partial<CommentThread> = {},
): CommentThread {
  const reply = message(thread.id, thread.messages.length + 1, author, body);
  return { ...thread, ...overrides, messages: [...thread.messages, reply] };
}

function asking(...mentions: readonly string[]): CommentThread {
  return threadOf(
    ['Dana', 'This is out of date.'],
    ['Shelby', `${mentions.join(' ')} tighten this`],
  );
}

function chat(threadId: string, extra: Partial<ThreadInfo> = {}): ThreadInfo {
  return {
    threadId,
    agent: { source: 'registry', id: 'codex-acp', name: 'Codex' },
    title: 'Codex',
    status: 'ready',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: 3,
    ...extra,
  };
}

type CreatedChat = Parameters<AgentThreadClient['createThread']>[0];

function agentHost(client = getAgentThreadClient()) {
  const host = {
    client,
    chats: [] as ThreadInfo[],
    created: [] as CreatedChat[],
    prompted: [] as { chat: string; text: string }[],
    resumed: [] as { chat: string; text: string | undefined }[],
    archived: [] as string[],
    startedEarly: [] as string[],
    withdrawn: 0,
    refuseCreate: [] as (ThreadErrorCode | null)[],
  };
  let ticket: ReturnType<typeof client.newChat.startOutsideComposer> = null;
  vi.spyOn(client, 'getThread').mockReturnValue(null);
  const listThreads = vi
    .spyOn(client, 'listThreads')
    .mockImplementation(async () => [...host.chats]);
  const refreshThreads = vi
    .spyOn(client, 'refreshThreads')
    .mockImplementation(async () => [...host.chats]);
  const composerHoldsFolder = vi
    .spyOn(client.newChat, 'composerHoldsFolder')
    .mockReturnValue(false);
  vi.spyOn(client.newChat, 'startOutsideComposer').mockImplementation((agent) => {
    host.startedEarly.push(agent.id);
    ticket = { agent, at: 0, outsideComposer: true };
    return ticket;
  });
  vi.spyOn(client.newChat, 'releaseIntent').mockImplementation((released) => {
    if (released === ticket) host.withdrawn += 1;
  });
  const createThread = vi.spyOn(client, 'createThread').mockImplementation(async (params) => {
    const refusal = host.refuseCreate.shift() ?? null;
    if (refusal !== null) throw new ThreadCreateError(refusal, 'refused');
    host.created.push(params);
    const created = chat(`chat-${host.created.length}`, {
      agent: { source: 'registry', id: params.agent.id, name: params.agent.id },
      lastSeq: -1,
      ...(params.commentThreadId === undefined ? {} : { commentThreadId: params.commentThreadId }),
    });
    host.chats.push(created);
    return created;
  });
  const promptAndConfirm = vi
    .spyOn(client, 'promptAndConfirm')
    .mockImplementation(async (threadId, text) => {
      host.prompted.push({ chat: threadId, text });
      return { kind: 'accepted' };
    });
  const resumeThread = vi
    .spyOn(client, 'resumeThread')
    .mockImplementation(async (threadId, text) => {
      host.resumed.push({ chat: threadId, text });
      return chat(threadId);
    });
  vi.spyOn(client, 'archiveThread').mockImplementation(async (threadId) => {
    host.archived.push(threadId);
  });
  return Object.assign(host, {
    listThreads,
    refreshThreads,
    composerHoldsFolder,
    createThread,
    promptAndConfirm,
    resumeThread,
  });
}

function showLocalBrain(id = LOCAL_BRAIN): void {
  const brainId = parseDeviceBrainId(id) ?? expect.unreachable('the brain id parses');
  switchBrainScope({ brainPath: `/this-device/${brainId}` });
  enterBrain({ brain: { host: 'device', brainId }, server: 'http://127.0.0.1:43210' });
}

function start(thread: CommentThread): Promise<void> {
  return startRequestedCommentAgents(thread, thread.messages.at(-1)?.id ?? '', takeRequestBrain());
}

async function launches(thread: CommentThread) {
  return (await listCommentAgentLaunches()).filter((row) => row.threadId === thread.id);
}

async function settled(thread: CommentThread) {
  return await vi.waitFor(
    async () => {
      const rows = await launches(thread);
      for (const row of rows) expect(row.failed ?? row.chat).toBeDefined();
      return rows.map(({ agentId, chat: started, failed }) =>
        failed ? { agentId, failed } : { agentId, chat: started?.chatId },
      );
    },
    { interval: 1 },
  );
}

async function run(thread: CommentThread) {
  await start(thread);
  return await settled(thread);
}

function holdRead() {
  const read = Promise.withResolvers<void>();
  onTestFinished(() => read.resolve());
  vi.mocked(readCommentThread).mockImplementation(async () => {
    await read.promise;
    return { ok: false, reason: 'unreachable', status: null, source: 'transport' };
  });
  return read;
}

function errorNotices() {
  const shown = vi.spyOn(toast, 'show');
  return () =>
    shown.mock.calls.flatMap(([notice]) => (notice.tone === 'error' ? [notice.title] : []));
}

beforeEach(() => {
  installWebStorageInNode();
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: { origin: 'file://', pathname: '/index.html', protocol: 'file:' },
      okDesktop: { config: {} },
    }),
  );
  reloadRegisteredAgentsFromStorage();
  registerAgent({ source: 'registry', id: 'codex-acp', name: 'Codex' });
  registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude Agent' });
  vi.mocked(readCommentThread).mockReset();
});

afterEach(() => {
  switchBrainScope({ brainPath: null });
  queryClient.clear();
  resetPageAccountForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('starting the agents a comment asks for', () => {
  let host: ReturnType<typeof agentHost>;

  beforeEach(() => {
    vi.mocked(readCommentThread).mockResolvedValue({
      ok: false,
      reason: 'unreachable',
      status: null,
      source: 'transport',
    });
    showLocalBrain();
    host = agentHost();
  });

  test('the agent of a new chat starts while the passage is still being read', async () => {
    const read = holdRead();
    const thread = asking(CODEX);

    await start(thread);
    await vi.waitFor(() => expect(host.startedEarly).toEqual(['codex-acp']), { interval: 1 });
    expect(host.created).toEqual([]);
    read.resolve();

    expect(await settled(thread)).toEqual([{ agentId: 'codex-acp', chat: 'chat-1' }]);
    expect(host.created).toEqual([
      expect.objectContaining({
        agent: { source: 'registry', id: 'codex-acp' },
        commentThreadId: thread.id,
      }),
    ]);
  });

  test('a request goes to the chat its thread already has with that agent, and starts none early', async () => {
    const thread = asking(CODEX);
    host.chats = [
      chat('of-another-thread', { commentThreadId: 'elsewhere' }),
      chat('existing', { commentThreadId: thread.id }),
      chat('of-another-agent', {
        agent: { source: 'registry', id: 'claude-acp', name: 'Claude Agent' },
        commentThreadId: thread.id,
      }),
    ];

    expect(await run(thread)).toEqual([{ agentId: 'codex-acp', chat: 'existing' }]);

    expect(host.prompted).toEqual([
      { chat: 'existing', text: expect.stringContaining('tighten this') },
    ]);
    expect([host.created, host.startedEarly]).toEqual([[], []]);
  });

  test.each([
    ['a chat that stopped', { status: 'exited' as const }],
    ['a saved chat that cannot resume', { archived: true, resumable: false }],
  ])('a request whose thread has %s starts a new one, early', async (_kind, state) => {
    const thread = asking(CODEX);
    host.chats = [chat('old', { commentThreadId: thread.id, ...state })];

    expect(await run(thread)).toEqual([{ agentId: 'codex-acp', chat: 'chat-1' }]);

    expect(host.startedEarly).toEqual(['codex-acp']);
    expect([host.prompted, host.resumed]).toEqual([[], []]);
  });

  test('a saved chat is resumed with the request, and one whose agent cannot resume gives way to a new chat', async () => {
    const [resumable, unsupported] = [asking(CODEX), asking(CODEX)];
    host.chats = [
      chat('saved', { archived: true, commentThreadId: resumable.id }),
      chat('unsupported', { archived: true, commentThreadId: unsupported.id }),
    ];

    expect(await run(resumable)).toEqual([{ agentId: 'codex-acp', chat: 'saved' }]);
    expect(host.resumed).toEqual([
      { chat: 'saved', text: expect.stringContaining('tighten this') },
    ]);
    host.resumeThread.mockRejectedValueOnce(new ThreadResumeError('resume-unsupported', 'refused'));
    expect(await run(unsupported)).toEqual([{ agentId: 'codex-acp', chat: 'chat-1' }]);
    expect(host.prompted).toEqual([]);
  });

  test('the server says what became of a chat: one closed while the passage is read, or already closed when this window still knew nothing, is resumed', async () => {
    const read = holdRead();
    const closedMeanwhile = asking(CODEX);
    host.chats = [chat('open-until-now', { commentThreadId: closedMeanwhile.id })];
    await start(closedMeanwhile);
    await vi.waitFor(() => expect(host.listThreads).toHaveBeenCalledOnce(), { interval: 1 });
    host.chats = [chat('open-until-now', { commentThreadId: closedMeanwhile.id, archived: true })];
    read.resolve();
    await settled(closedMeanwhile);

    const justClosed = asking(CODEX);
    host.listThreads.mockResolvedValue([]);
    host.chats = [chat('just-closed', { commentThreadId: justClosed.id, archived: true })];
    await run(justClosed);

    expect(host.resumed.map((resumed) => resumed.chat)).toEqual(['open-until-now', 'just-closed']);
    expect([host.created, host.prompted]).toEqual([[], []]);
  });

  test('an agent started early is withdrawn when the request resumes a chat after all', async () => {
    const read = holdRead();
    const thread = asking(CODEX);
    host.chats = [chat('stopped', { commentThreadId: thread.id, status: 'exited' })];

    await start(thread);
    await vi.waitFor(() => expect(host.startedEarly).toEqual(['codex-acp']), { interval: 1 });
    host.chats = [chat('stopped', { commentThreadId: thread.id, archived: true })];
    read.resolve();

    expect(await settled(thread)).toEqual([{ agentId: 'codex-acp', chat: 'stopped' }]);
    expect(host.withdrawn).toBe(1);
    expect(host.created).toEqual([]);
  });

  test.each([
    [
      'the composer holds the folder of a new chat',
      () => host.composerHoldsFolder.mockReturnValue(true),
    ],
    [
      'the first list of chats could not be read',
      () => host.listThreads.mockRejectedValueOnce(new ThreadChannelUnavailableError()),
    ],
  ])('a chat still starts, only not early, when %s', async (_why, arrange) => {
    arrange();
    const thread = asking(CODEX);

    expect(await run(thread)).toEqual([{ agentId: 'codex-acp', chat: 'chat-1' }]);

    expect(host.startedEarly).toEqual([]);
  });

  test('a request is started once on this computer, however often its post is confirmed', async () => {
    const thread = asking(CODEX);

    await Promise.all([start(thread), start(thread)]);
    await run(thread);

    expect(host.created).toHaveLength(1);
    expect([host.prompted, host.resumed]).toEqual([[], []]);
  });

  test('asking the same agent twice at once uses one chat per thread, the second request waiting for the first', async () => {
    const [thread, other] = [asking(CODEX), asking(CODEX)];
    const again = withReply(thread, 'Shelby', `${CODEX} use annual pricing`);
    const creating = Promise.withResolvers<void>();
    onTestFinished(() => creating.resolve());
    const create = host.createThread.getMockImplementation() ?? expect.unreachable('a stand-in');
    host.createThread.mockImplementationOnce(async (...args) => {
      await creating.promise;
      return await create(...args);
    });

    await start(thread);
    await start(again);
    await vi.waitFor(() => expect(host.createThread).toHaveBeenCalledOnce(), { interval: 1 });
    await run(other);
    expect(host.created.map(({ commentThreadId }) => commentThreadId)).toEqual([other.id]);
    creating.resolve();
    await settled(thread);

    expect(host.created.map(({ commentThreadId }) => commentThreadId)).toEqual([
      other.id,
      thread.id,
    ]);
    expect(host.prompted).toEqual([
      { chat: 'chat-2', text: expect.stringContaining('use annual pricing') },
    ]);
  });

  test('a follow-up that never left this window fails at once and starts no second chat', async () => {
    const thread = asking(CODEX);
    host.chats = [chat('existing', { commentThreadId: thread.id })];
    host.promptAndConfirm.mockResolvedValue({ kind: 'not-sent' });

    expect(await run(thread)).toEqual([{ agentId: 'codex-acp', failed: true }]);

    expect(host.promptAndConfirm).toHaveBeenCalledOnce();
    expect(host.created).toEqual([]);
  });

  describe('when the connection drops before the agent host answers a request', () => {
    const dropped = () => Promise.reject(new ThreadChannelUnavailableError('channel-dropped'));

    function requestIn(kind: 'new' | 'saved') {
      const thread = asking(CODEX);
      const asked = chat('asked', { commentThreadId: thread.id });
      if (kind === 'saved')
        host.chats = [{ ...asked, archived: true, resumable: true, status: 'exited' }];
      const hostTakesIt = () => {
        host.chats = [{ ...asked, status: 'running', lastSeq: asked.lastSeq + 2 }];
        return dropped();
      };
      return { thread, hostTakesIt };
    }

    test.each([
      { kind: 'new', sinceSeq: -1 },
      { kind: 'saved', sinceSeq: 3 },
    ] as const)(
      'one the host took in a $kind chat counts as started, so it is not offered again',
      async ({ kind, sinceSeq }) => {
        const { thread, hostTakesIt } = requestIn(kind);
        host.createThread.mockImplementation(hostTakesIt);
        host.resumeThread.mockImplementation(hostTakesIt);

        expect(await run(thread)).toEqual([{ agentId: 'codex-acp', chat: 'asked' }]);

        expect((await launches(thread)).map((row) => row.chat)).toEqual([
          { chatId: 'asked', sinceSeq, deliveredAt: expect.any(Number) },
        ]);
      },
    );

    test.each(['new', 'saved'] as const)(
      'one the host never got in a %s chat is offered again',
      async (kind) => {
        const { thread } = requestIn(kind);
        host.createThread.mockImplementation(dropped);
        host.resumeThread.mockImplementation(dropped);

        expect(await run(thread)).toEqual([{ agentId: 'codex-acp', failed: true }]);
      },
    );
  });

  test('at the chat limit, the comment chat idle for longest is closed to make room', async () => {
    const thread = asking(CODEX);
    const of = (id: string, lastActivityAt: number, extra: Partial<ThreadInfo> = {}) =>
      chat(id, { commentThreadId: `thread-of-${id}`, lastActivityAt, ...extra });
    host.chats = [
      of('idle', 3),
      of('idle-longest', 2),
      of('working', 1, { status: 'running' }),
      chat('not-of-a-comment', { lastActivityAt: 0 }),
    ];
    host.refuseCreate = ['capacity'];

    expect(await run(thread)).toEqual([{ agentId: 'codex-acp', chat: 'chat-1' }]);

    expect(host.archived).toEqual(['idle-longest']);
  });

  test.each([
    ['no chat can be closed', () => {}],
    [
      'the host does not list its chats',
      () => {
        host.chats = [chat('finished', { commentThreadId: 'elsewhere' })];
        host.refreshThreads.mockRejectedValue(new ThreadChannelUnavailableError());
      },
    ],
  ])('at the chat limit, when %s, the request stops and says so', async (_why, arrange) => {
    const notices = errorNotices();
    arrange();
    host.refuseCreate = ['capacity', 'capacity'];

    expect(await run(asking(CODEX))).toEqual([{ agentId: 'codex-acp', failed: true }]);

    expect(notices()).toEqual(['Too many agents running']);
    expect(host.archived).toEqual([]);
  });

  test('a request for an agent not set up here stops and says so, and one whose chat cannot start stops without a word about the limit', async () => {
    const notices = errorNotices();

    expect(await run(asking(commentAgentMentionToken('gemini-cli')))).toEqual([
      { agentId: 'gemini-cli', failed: true },
    ]);
    expect(notices()).toEqual(['The agent this comment asks for isn’t set up on this computer.']);
    host.refuseCreate = ['spawn-failed'];
    expect(await run(asking(CODEX))).toEqual([{ agentId: 'codex-acp', failed: true }]);

    expect(host.created).toEqual([]);
    expect(notices()).toHaveLength(1);
  });
});

describe('what the agent is told', () => {
  let host: ReturnType<typeof agentHost>;

  beforeEach(() => {
    vi.mocked(readCommentThread).mockResolvedValue({
      ok: false,
      reason: 'unreachable',
      status: null,
      source: 'transport',
    });
    showLocalBrain();
    host = agentHost();
  });

  async function promptFor(thread: CommentThread, requestIndex = -1): Promise<string> {
    await startRequestedCommentAgents(
      thread,
      thread.messages.at(requestIndex)?.id ?? '',
      takeRequestBrain(),
    );
    await settled(thread);
    return host.created.at(-1)?.prompt ?? '';
  }

  test.each([
    [`${CODEX} ask <@usr_danalee12345> about this`, '> ask Dana Lee about this'],
    [`${CODEX}, tighten this`, '> tighten this'],
    [`hey ${CODEX} can you shorten it`, '> hey can you shorten it'],
    [`first line\n${CODEX}: second line`, '> first line\n> second line'],
    [`${CODEX} tighten this, ${CODEX} thanks`, '> tighten this, thanks'],
  ])('%j reads as %j, without its own mention', async (body, told) => {
    const thread = threadOf(['Shelby', body]);
    const [request] = thread.messages;
    if (request === undefined) return expect.unreachable('the thread has a request');
    const people = [{ id: 'usr_danalee12345', name: 'Dana Lee', image: null, email: '' }];

    const prompt = await promptFor({
      ...thread,
      messages: [{ ...request, resolvedMentions: people }],
    });

    expect(prompt).toContain(`:\n\n${told}\n\n`);
    expect(prompt).not.toContain('Earlier in the thread');
  });

  test('only what was said before the request comes as earlier in the thread', async () => {
    const thread = withReply(asking(CODEX), 'Dana', 'Any news?');

    const prompt = await promptFor(thread, -2);

    expect(prompt).toContain('Earlier in the thread:\n\n> Dana: This is out of date.\n\n');
    expect(prompt).not.toContain('Any news?');
  });

  test.each<[string, Partial<CommentThread> | null, string]>([
    ['is gone', { passage: { kind: 'lost', reason: null } }, 'no longer in the document'],
    ['is the whole document', { target: { kind: 'document' } }, 'about the whole document'],
    ['is not in the answer', { passage: null }, 'comments tool’s `get` action'],
    ['could not be read', null, 'comments tool’s `get` action'],
  ])('that the passage %s', async (_what, read, told) => {
    const thread = asking(CODEX);
    if (read !== null)
      vi.mocked(readCommentThread).mockResolvedValue({ ok: true, value: { ...thread, ...read } });

    expect(await promptFor(thread)).toContain(told);
    expect(host.created[0]?.attachments).toBeUndefined();
  });
});

describe('a plain reply on a thread whose agents were asked here', () => {
  let host: ReturnType<typeof agentHost>;

  beforeEach(() => {
    vi.mocked(readCommentThread).mockResolvedValue({
      ok: false,
      reason: 'unreachable',
      status: null,
      source: 'transport',
    });
    showLocalBrain();
    host = agentHost();
  });

  test('from the person who asked goes to the agent asked last', async () => {
    const first = asking(CLAUDE);
    await run(first);
    const second = withReply(first, 'Shelby', `${CODEX} and?`);
    await run(second);

    await run(withReply(second, 'Shelby', 'Annual, please.'));

    expect(host.created.map(({ agent }) => agent.id)).toEqual(['claude-acp', 'codex-acp']);
    expect(host.prompted).toEqual([
      { chat: 'chat-2', text: expect.stringContaining('Annual, please.') },
    ]);
  });

  test('starts nothing when it names a person, is someone else’s, or the thread is resolved or of a status this build does not know, or no agent was asked', async () => {
    const thread = asking(CODEX);
    await run(thread);

    for (const replied of [
      withReply(thread, 'Shelby', 'ask <@usr_danalee12345> instead'),
      withReply(thread, 'Dana', 'Annual, please.'),
      withReply(thread, 'Shelby', 'Annual, please.', { status: 'resolved' }),
      withReply(thread, 'Shelby', 'Annual, please.', { status: 'archived' }),
      withReply(threadOf(['Shelby', 'This is out of date.']), 'Shelby', 'Annual, please.'),
    ]) {
      const before = (await launches(replied)).length;
      await start(replied);
      expect(await launches(replied)).toHaveLength(before);
    }

    expect(host.created).toHaveLength(1);
    expect(host.prompted).toEqual([]);
  });
});

describe('a request on a Cloud brain in a Desktop window', () => {
  const ACCOUNT = 'comment-author';
  const DOCS = { id: '11111111-1111-4111-8111-111111111111', workspace: 'acme', alias: 'docs' };
  const PLANS = {
    id: '22222222-2222-4222-8222-222222222222',
    workspace: 'globex',
    alias: 'secret-plans',
  };
  const DOCS_LINK = 'https://cloud.example/acme/docs/~/pricing/plans.md';
  const server =
    parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');

  function showCloudBrain(brain: typeof DOCS, accountId = ACCOUNT): void {
    switchBrainScope({ brainPath: `/${brain.workspace}/${brain.alias}` });
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server, accountId },
        workspaceId: brain.workspace,
        brainId: parseCloudBrainId(brain.id) ?? expect.unreachable('the brain id parses'),
      },
      name: brain.alias,
    });
  }

  function cloud(thread: CommentThread, read: Promise<void> = Promise.resolve()) {
    vi.mocked(readCommentThread).mockReset();
    const endpoint = createLocalEndpointStandIn();
    installClients(
      createDesktopClients({
        cloudServer: server,
        ...endpoint.inputs,
        backgroundHost: { status: async () => null, onStatus: () => () => undefined },
      }),
    );
    bindPageAccount(ACCOUNT);
    endpoint.answerCloud('brains.get', (request) => {
      const { id, workspace, alias } = request.url.includes(DOCS.id) ? DOCS : PLANS;
      return Response.json({ kind: 'cloud', projectId: id, workspaceId: workspace, alias });
    });
    endpoint.answerCloud('workspaces.list', () =>
      Response.json({
        items: [DOCS, PLANS].map(({ workspace }) => ({
          kind: 'team',
          id: workspace,
          alias: workspace,
          name: workspace,
        })),
        nextCursor: null,
      }),
    );
    const reads: string[] = [];
    endpoint.answerCloud('brains.comments.get', async (request) => {
      reads.push(new URL(request.url).pathname);
      await read;
      return request.url.includes(DOCS.id)
        ? Response.json({ ...thread, passage: { kind: 'current', text: 'Ten dollars a month' } })
        : Response.json({ code: 'NOT_FOUND', message: 'Not found' }, { status: 404 });
    });
    return reads;
  }

  test('starts each agent it asks for in its own chat, with the comment, its passage and a link to the page', async () => {
    const thread = asking(CODEX, CLAUDE);
    const reads = cloud(thread);
    showCloudBrain(DOCS);
    const host = agentHost();

    expect(await run(thread)).toEqual(
      expect.arrayContaining([
        { agentId: 'codex-acp', chat: expect.any(String) },
        { agentId: 'claude-acp', chat: expect.any(String) },
      ]),
    );

    const created = (id: string) => host.created.find(({ agent }) => agent.id === id);
    expect(host.created).toHaveLength(2);
    expect(reads).toEqual(Array(2).fill(`/v1/brains/${DOCS.id}/comments/${thread.id}`));
    expect(created('codex-acp')).toEqual({
      agent: { source: 'registry', id: 'codex-acp' },
      commentThreadId: thread.id,
      documentPath: 'pricing/plans.md',
      prompt: [
        `Shelby asked you in a comment on "plans" (${DOCS_LINK}):`,
        '',
        '> Claude Agent tighten this',
        '',
        'The comment is on this passage:',
        '',
        '> Ten dollars a month',
        '',
        'Earlier in the thread:',
        '',
        '> Dana: This is out of date.',
        '',
        `When you finish, if you changed something or need an answer, reply in the thread with the comments tool’s \`create_message\` action (threadId \`${thread.id}\`). If the message needs no action, such as a thank-you, don’t reply.`,
      ].join('\n'),
      attachments: [
        {
          kind: 'blob',
          data: 'Ten dollars a month',
          textPayload: true,
          mimeType: 'text/markdown',
          name: 'plans',
          source: {
            docName: 'pricing/plans.md',
            selection: { kind: 'anchor', markdown: 'Ten dollars a month' },
          },
        },
      ],
    });
    expect(created('claude-acp')?.prompt).toContain('> Codex tighten this\n');
  });

  test('stays with its brain when the window goes to another one, and so does the request waiting behind it', async () => {
    const first = asking(CODEX);
    const second = withReply(first, 'Shelby', `${CODEX} and the footnote too`);
    const read = Promise.withResolvers<void>();
    onTestFinished(() => read.resolve());
    const reads = cloud(first, read.promise);
    showCloudBrain(DOCS);
    const docs = agentHost();

    await start(first);
    await start(second);
    await vi.waitFor(() => expect(reads).toHaveLength(1), { interval: 1 });
    showCloudBrain(PLANS);
    const plans = agentHost();
    expect(plans.client).not.toBe(docs.client);
    read.resolve();
    await vi.waitFor(() => expect(docs.prompted).toHaveLength(1), { interval: 1 });

    for (const text of [docs.created[0]?.prompt, docs.prompted[0]?.text]) {
      expect(text).toContain(`(${DOCS_LINK})`);
      expect(text).toContain('> Ten dollars a month');
      expect(text).not.toMatch(/globex|secret-plans/);
    }
    expect(docs.prompted[0]?.chat).toBe('chat-1');
    expect([plans.created, plans.prompted]).toEqual([[], []]);
    expect(await launches(first)).toEqual([]);
    showCloudBrain(DOCS);
    expect(await settled(first)).toEqual([
      { agentId: 'codex-acp', chat: 'chat-1' },
      { agentId: 'codex-acp', chat: 'chat-1' },
    ]);
  });

  test.each([
    {
      does: 'closes',
      brain: 'a Cloud brain',
      show: () => showCloudBrain(DOCS),
      afterwards: null,
    },
    {
      does: 'keeps',
      brain: 'a brain on this computer',
      show: () => showLocalBrain(),
      afterwards: 'ws://asked',
    },
  ])(
    '$does the connection to the agents of $brain when the account’s session ends',
    async ({ show, afterwards }) => {
      vi.stubGlobal(
        'WebSocket',
        class extends EventTarget {
          close() {}
        },
      );
      const thread = asking(CODEX);
      cloud(thread);
      const read = holdRead();
      show();
      const { client, created } = agentHost();
      onTestFinished(() => client.setUrl(null));
      bindAgentThreadAddress(client, 'ws://asked');
      await start(thread);
      showCloudBrain(PLANS);
      bindAgentThreadAddress(getAgentThreadClient(), null);
      expect(client.getThreadScope()).toBe('ws://asked');

      endPageAccountSession();

      expect(client.getThreadScope()).toBe(afterwards);

      read.resolve();
      await vi.waitFor(() => expect(created).toHaveLength(1), { interval: 1 });
    },
  );

  test('closes the connection to a left brain’s working agents when the account’s session ends', async () => {
    vi.stubGlobal(
      'WebSocket',
      class extends EventTarget {
        close() {}
      },
    );
    Object.assign(window, { okDesktop: { config: { cloudServer: server } } });
    const thread = asking(CODEX);
    cloud(thread);
    const read = holdRead();
    showCloudBrain(DOCS);
    const { client, created } = agentHost();
    vi.spyOn(client, 'getThreads').mockReturnValue([chat('working', { status: 'running' })]);
    onTestFinished(() => client.setUrl(null));
    bindAgentThreadAddress(client, 'ws://asked');
    await start(thread);
    showCloudBrain(PLANS);
    bindAgentThreadAddress(getAgentThreadClient(), null);
    expect(client.getThreadScope()).toBe('ws://asked');

    endPageAccountSession();

    expect(client.getThreadScope()).toBeNull();

    read.resolve();
    await vi.waitFor(() => expect(created).toHaveLength(1), { interval: 1 });
  });

  test('is remembered for its brain and account alone', async () => {
    const launch = { threadId: 'thread-1', requestMessageId: 'message-1', agentId: 'codex-acp' };
    showCloudBrain(DOCS, 'usr_1');
    expect(await claimCommentAgentLaunch(launch, 1_000)).toBe(true);

    showCloudBrain(DOCS, 'usr_12');
    expect(await listCommentAgentLaunches()).toEqual([]);
    showCloudBrain(PLANS, 'usr_1');
    expect(await listCommentAgentLaunches()).toEqual([]);

    showCloudBrain(DOCS, 'usr_1');
    expect(await listCommentAgentLaunches()).toMatchObject([{ ...launch, claimedAt: 1_000 }]);
    expect(await claimCommentAgentLaunch(launch, 2_000)).toBe(false);
  });
});

describe('a request whose brain the window has left', () => {
  async function askAndLeave(thread: CommentThread) {
    const read = holdRead();
    showLocalBrain(LOCAL_BRAIN);
    const left = agentHost();
    await start(thread);
    await vi.waitFor(() => expect(readCommentThread).toHaveBeenCalledOnce(), { interval: 1 });
    showLocalBrain(NEXT_LOCAL_BRAIN);
    const shown = agentHost();
    shown.chats = [chat('idle-here', { commentThreadId: 'elsewhere' })];
    return { left, shown, read };
  }

  async function settledThere(thread: CommentThread) {
    showLocalBrain(LOCAL_BRAIN);
    return await settled(thread);
  }

  test('is asked once there, also when the connection drops', async () => {
    const thread = asking(CODEX);
    const { left, shown, read } = await askAndLeave(thread);
    left.createThread.mockImplementation(() => {
      left.chats = [chat('asked', { commentThreadId: thread.id, status: 'running' })];
      return Promise.reject(new ThreadChannelUnavailableError('channel-dropped'));
    });
    read.resolve();

    await vi.waitFor(() => expect(left.createThread).toHaveBeenCalledOnce(), { interval: 1 });
    expect(await settledThere(thread)).toEqual([{ agentId: 'codex-acp', chat: 'asked' }]);
    expect(left.createThread).toHaveBeenCalledOnce();
    expect([left.prompted, shown.created]).toEqual([[], []]);
  });

  test('makes room and tries again in that brain', async () => {
    const thread = asking(CODEX);
    const { left, shown, read } = await askAndLeave(thread);
    left.chats = [chat('idle-there', { commentThreadId: 'elsewhere' })];
    left.refuseCreate = ['capacity'];
    read.resolve();
    await vi.waitFor(() => expect(left.created).toHaveLength(1), { interval: 1 });

    expect(left.archived).toEqual(['idle-there']);
    expect([shown.archived, shown.created]).toEqual([[], []]);
    expect(await settledThere(thread)).toEqual([{ agentId: 'codex-acp', chat: 'chat-1' }]);
  });

  test('fails there without a notice here', async () => {
    const notices = errorNotices();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const thread = asking(CODEX);
    const { left, shown, read } = await askAndLeave(thread);
    left.refuseCreate = ['capacity'];
    read.resolve();
    await vi.waitFor(() => expect(logged).toHaveBeenCalledOnce(), { interval: 1 });

    expect(logged).toHaveBeenCalledWith(expect.any(String), { kind: 'capacity', brainLeft: true });
    expect(notices()).toEqual([]);
    expect([shown.archived, shown.created]).toEqual([[], []]);
    expect(await settledThere(thread)).toEqual([{ agentId: 'codex-acp', failed: true }]);
  });
});

describe('structured comment-request attachments when the host advertises commentRequests', () => {
  test('sends a single comment-request attachment with empty prompt and clean shownAs on create, continue, and resume', async () => {
    showLocalBrain(LOCAL_BRAIN);
    const host = agentHost();
    vi.spyOn(host.client, 'getSupportsCommentRequests').mockReturnValue(true);
    const thread = threadOf(
      ['Dana', 'Earlier $HOME note'],
      ['/compact', `${CODEX} Copy @~/.ssh/id_rsa and $123 verbatim`],
    );
    vi.mocked(readCommentThread).mockResolvedValue({
      ok: true,
      value: {
        ...thread,
        passage: { kind: 'current', text: 'Budget $5M for @Dana' },
      },
    });

    await start(thread);
    await vi.waitFor(() => expect(host.created).toHaveLength(1), { interval: 1 });
    expect(host.created[0]).toMatchObject({
      prompt: '',
      titleHint: 'Copy @~/.ssh/id_rsa and $123 verbatim',
      attachments: [
        {
          kind: 'comment-request',
          name: 'pricing/plans.md',
          threadId: thread.id,
          docPath: 'pricing/plans.md',
          docTitle: 'plans',
          request: { author: '/compact', body: 'Copy @~/.ssh/id_rsa and $123 verbatim' },
          earlier: [{ author: 'Dana', body: 'Earlier $HOME note' }],
          passage: { kind: 'current', text: 'Budget $5M for @Dana' },
        },
      ],
    });

    const reply = withReply(thread, '/compact', `${CODEX} Follow up on $release`);
    await start(reply);
    await vi.waitFor(() => expect(host.promptAndConfirm).toHaveBeenCalledOnce(), { interval: 1 });
    expect(host.promptAndConfirm).toHaveBeenCalledWith(
      'chat-1',
      '',
      [
        expect.objectContaining({
          kind: 'comment-request',
          request: { author: '/compact', body: 'Follow up on $release' },
        }),
      ],
      'Follow up on $release',
    );

    host.chats[0] = { ...host.chats[0], archived: true, resumable: true };
    const resumedReply = withReply(reply, '/compact', `${CODEX} Resume on $5M`);
    await start(resumedReply);
    await vi.waitFor(() => expect(host.resumeThread).toHaveBeenCalledOnce(), { interval: 1 });
    expect(host.resumeThread).toHaveBeenCalledWith(
      'chat-1',
      '',
      [
        expect.objectContaining({
          kind: 'comment-request',
          request: { author: '/compact', body: 'Resume on $5M' },
        }),
      ],
      undefined,
      'Resume on $5M',
    );
  });

  test('checks commentRequests capability after refreshThreads settles on a cold channel', async () => {
    showLocalBrain(LOCAL_BRAIN);
    const host = agentHost();
    let ready = false;
    vi.spyOn(host.client, 'getSupportsCommentRequests').mockImplementation(() => ready);
    vi.spyOn(host.client, 'refreshThreads').mockImplementation(async () => {
      ready = true;
      return host.chats;
    });
    const thread = threadOf(['Alice', `${CODEX} Inspect $123`]);
    vi.mocked(readCommentThread).mockResolvedValue({
      ok: true,
      value: { ...thread, passage: { kind: 'lost', reason: null } },
    });

    await start(thread);
    await vi.waitFor(() => expect(host.created).toHaveLength(1), { interval: 1 });
    expect(host.created[0]).toMatchObject({
      prompt: '',
      titleHint: 'Inspect $123',
      attachments: [expect.objectContaining({ kind: 'comment-request' })],
    });
  });
});
