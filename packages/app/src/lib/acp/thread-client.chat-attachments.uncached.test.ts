import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  parseThreadClientFrame,
  type ThreadClientFrame,
  type ThreadInfo,
  type ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  ChatAttachmentRefusal,
  ChatAttachmentRequest,
  ChatAttachmentResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { brainKey, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { registerChatAttachmentIpc } from '../../../../desktop/src/main/chat-attachment-ipc.ts';
import { attachmentSourcesHere } from '../../../../desktop/src/main/chat-attachment-source.ts';
import { createChatAttachments } from '../../../../desktop/src/main/chat-attachments.ts';
import { createChatAttachmentBridge } from '../../../../desktop/src/preload/chat-attachment-bridge.ts';
import { createInvoker } from '../../../../desktop/src/shared/ipc-invoke.ts';
import { launchAgentThread } from './launch-agent-thread';
import { unsentFilesOwner } from './restage-attachments';
import {
  AgentThreadClient,
  bindAgentThreadAddress,
  getAgentThreadClient,
  holdAgentThreadClient,
} from './thread-client';

type IpcMain = Parameters<typeof registerChatAttachmentIpc>[0]['ipc'];
type IpcMainInvokeEvent = Parameters<
  Parameters<typeof registerChatAttachmentIpc>[0]['placeOfSender']
>[0];
type IpcRenderer = Parameters<typeof createInvoker>[0];

type FileWorkKind = ChatAttachmentRequest['kind'] | 'sweep';

let home: string;
let client: AgentThreadClient;
let shownBrain: string;
const clients = new Set<AgentThreadClient>();
let fileWork: { kind: FileWorkKind; done: Promise<ChatAttachmentResult | undefined> }[];
let expectedRefusals: { kind: FileWorkKind; reason: ChatAttachmentRefusal }[];

class Socket {
  static OPEN = 1;
  static current: Socket;
  readyState = 1;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor() {
    Socket.current = this;
  }
  send(raw: string): void {
    this.sent.push(raw);
  }
  close(): void {}
}
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'ok-thread-chat-')));
  vi.stubGlobal('WebSocket', Socket);
  shownBrain = 'local:project';
  fileWork = [];
  expectedRefusals = [];
  client = new AgentThreadClient();
});

async function settleFileWork(): Promise<void> {
  await Promise.allSettled(fileWork.map(({ done }) => done));
  const refusals: typeof expectedRefusals = [];
  for (const { kind, done } of fileWork) {
    const result = await done;
    if (result?.ok === false) refusals.push({ kind, reason: result.reason });
  }
  expect(refusals).toEqual(expectedRefusals);
}

afterEach(async () => {
  for (const openClient of clients.add(client)) openClient.setUrl(null);
  clients.clear();
  try {
    await settleFileWork();
  } finally {
    vi.unstubAllGlobals();
    rmSync(home, { recursive: true, force: true });
  }
});

function showBrain(name: string): AgentThreadClient {
  const brainId = parseDeviceBrainId(`${basename(home)}-${name}`);
  if (brainId === undefined) throw new Error('invalid fixture brain id');
  const brain = { host: 'device', brainId } as const;
  const brainClient = getAgentThreadClient(
    { kind: 'local', brain, server: `http://${name}` },
    null,
  );
  clients.add(brainClient);
  shownBrain = brainKey(brain);
  bindAgentThreadAddress(brainClient, `ws://${name}/collab/thread`);
  return brainClient;
}

const info: ThreadInfo = {
  threadId: 't1',
  agent: { id: 'test', name: 'Test', source: 'custom' },
  lastSeq: -1,
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  title: 'Thread',
};

function desktopChannel(now: () => number = Date.now) {
  const ownerBrain = shownBrain;
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const event = {} as IpcMainInvokeEvent;
  const ipc = {
    handle: (key: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) =>
      handlers.set(key, fn),
  } as unknown as IpcMain;
  registerChatAttachmentIpc({
    ipc,
    attachments: createChatAttachments({ home, now, sources: attachmentSourcesHere }),
    placeOfSender: () => ({ shown: shownBrain, holds: (host) => host === ownerBrain }),
  });
  const renderer = {
    invoke: async (key: string, ...args: unknown[]) => {
      const fn = handlers.get(key);
      if (fn === undefined) throw new Error('missing handler');
      return structuredClone(await fn(event, ...structuredClone(args)));
    },
  } as unknown as IpcRenderer;
  const bridge = createChatAttachmentBridge(createInvoker(renderer));
  const chatAttachments: typeof bridge = {
    dispatch(request, host) {
      const done = bridge.dispatch(request, host);
      fileWork.push({ kind: request.kind, done });
      return done;
    },
  };
  vi.stubGlobal('window', { okDesktop: { chatAttachments } });
  return chatAttachments;
}

function sweepAttachments(now: () => number): Promise<undefined> {
  const done = createChatAttachments({ home, now, sources: attachmentSourcesHere })
    .sweep()
    .then(() => undefined);
  fileWork.push({ kind: 'sweep', done });
  return done;
}

async function stagedFile(
  bridge: ReturnType<typeof desktopChannel>,
  { name, bytes, threadId }: { name: string; bytes: number[]; threadId?: string },
) {
  const draft = await bridge.dispatch({ kind: 'create', threadId });
  if (!draft.ok || draft.kind !== 'create') throw new Error('no attachment folder');
  const file = await bridge.dispatch({
    kind: 'stage',
    draftId: draft.draftId,
    name,
    bytes: new Uint8Array(bytes),
  });
  if (!file.ok || file.kind !== 'stage') throw new Error('no staged file');
  return { path: file.path, draftId: draft.draftId, directory: draft.directory };
}

async function stagedThread(owner = 't1') {
  const file = await stagedFile(desktopChannel(), {
    name: 'screenshot.png',
    bytes: [1],
    threadId: owner,
  });
  client.setUrl('ws://project/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  return { path: file.path, info };
}

test.each([
  { left: 'sent', owner: 't1' },
  { left: 'still on an unsent message', owner: unsentFilesOwner('t1') },
])(
  'confirmed Desktop thread deletion cleans a file $left through preload and main',
  async ({ owner }) => {
    const file = await stagedThread(owner);
    client.deleteThread('t1');
    expect(Socket.current.sent.map((raw) => JSON.parse(raw))).toContainEqual({
      op: 'delete',
      threadId: 't1',
    });
    expect(existsSync(file.path)).toBe(true);
    client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
    await settleFileWork();
    expect(existsSync(file.path)).toBe(false);
  },
);

test('a refused deletion keeps a still-listed thread attachment', async () => {
  const file = await stagedThread();
  client.deleteThread('t1');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [file.info] }));
  const refusal: ThreadServerFrame = {
    op: 'error',
    code: 'not-ready',
    message: 'refused',
    threadId: 't1',
  };
  client.receiveServerFrame(JSON.stringify(refusal));
  expect([...client.getDeletedThreadIds()]).toEqual([]);
  await settleFileWork();
  expect(existsSync(file.path)).toBe(true);
});

test('another brain cannot confirm deletion of a held thread attachment', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} });
  client = showBrain('project');
  onTestFinished(holdAgentThreadClient(client));
  const file = await stagedThread();
  client.deleteThread('t1');

  const otherClient = showBrain('another-project');
  const emptyRoster = JSON.stringify({ op: 'threads', threads: [] });
  otherClient.receiveServerFrame(emptyRoster);
  await settleFileWork();
  expect(existsSync(file.path)).toBe(true);

  showBrain('project').receiveServerFrame(emptyRoster);
  await settleFileWork();
  expect(existsSync(file.path)).toBe(false);
});

describe('starting a chat on Desktop', () => {
  const agent = { source: 'custom', id: 'test' } as const;
  const DAY_AND_A_BIT_MS = 25 * 60 * 60 * 1000;

  function connect(): void {
    client.setUrl('ws://project/collab/thread');
    client.receiveServerFrame(
      JSON.stringify({
        op: 'threads',
        threads: [],
        attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
      }),
    );
  }

  function creates(): Extract<ThreadClientFrame, { op: 'create' }>[] {
    return Socket.current.sent
      .map(parseThreadClientFrame)
      .filter((frame) => frame !== null)
      .filter((frame) => frame.op === 'create');
  }

  async function answerCreate(count: number, made: ThreadInfo) {
    await expect.poll(() => creates().length).toBe(count);
    const frame = creates()[count - 1];
    client.receiveServerFrame(JSON.stringify({ op: 'created', reqId: frame?.reqId, info: made }));
    return frame;
  }

  test('a chat the agent host made has started even when its folder cannot be tied to it, and the chat list ties it after a restart', async () => {
    const bridge = desktopChannel();
    const dispatch = bridge.dispatch.bind(bridge);
    const tied: boolean[] = [];
    vi.spyOn(bridge, 'dispatch').mockImplementation(async (request) => {
      const result: Awaited<ReturnType<typeof dispatch>> =
        request.kind === 'associate' && tied.length === 0
          ? { ok: false, reason: 'storage-failed' }
          : await dispatch(request);
      if (request.kind === 'associate') tied.push(result.ok);
      return result;
    });
    connect();
    const first = client.createThread({ agent, prompt: 'first' });
    const frame = await answerCreate(1, info);
    await expect(first).resolves.toMatchObject({ threadId: 't1' });
    expect(tied).toEqual([false]);
    const next = client.createThread({ agent, prompt: 'next' });
    await answerCreate(2, { ...info, threadId: 't2' });
    await expect(next).resolves.toMatchObject({ threadId: 't2' });
    expect(creates().map(({ prompt }) => prompt)).toEqual(['first', 'next']);

    client.setUrl(null);
    client = new AgentThreadClient();
    connect();
    const listed = { ...info, attachmentDraftId: frame?.attachmentDraftId };
    client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [listed] }));
    await expect.poll(() => tied).toEqual([false, true, true]);
    expect(await dispatch({ kind: 'create', threadId: 't1' })).toMatchObject({
      ok: true,
      draftId: frame?.attachmentDraftId,
    });
    expect(creates()).toEqual([]);
  });

  test('a listed chat whose folder has expired does not hold up a new chat', async () => {
    expectedRefusals = [{ kind: 'associate', reason: 'cancelled' }];
    const bridge = desktopChannel();
    connect();
    const first = client.createThread({ agent, prompt: 'first' });
    const frame = await answerCreate(1, info);
    await first;
    await bridge.dispatch({ kind: 'delete-thread', threadId: 't1' });
    const dispatch = vi.spyOn(bridge, 'dispatch');

    const expired = { ...info, attachmentDraftId: frame?.attachmentDraftId };
    client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [expired] }));
    await expect
      .poll(() => dispatch.mock.settledResults)
      .toMatchObject([{ type: 'fulfilled', value: { ok: false } }]);

    const next = client.createThread({ agent, prompt: 'next' });
    await answerCreate(2, { ...info, threadId: 't2' });
    await expect(next).resolves.toMatchObject({ threadId: 't2' });
  });

  test('a home whose OpenKnowledge folder is a link still starts a chat, and the log names no path', async () => {
    expectedRefusals = [{ kind: 'create', reason: 'unsafe-path' }];
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'ok-relocated-home-')));
    onTestFinished(() => rmSync(elsewhere, { recursive: true, force: true }));
    symlinkSync(elsewhere, openKnowledgeUserHomeDir(home));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    desktopChannel();
    connect();

    const launched = client.createThread({ agent, prompt: 'A new chat' });
    const frame = await answerCreate(1, info);

    await expect(launched).resolves.toMatchObject({ threadId: 't1' });
    expect(frame).toMatchObject({ prompt: 'A new chat' });
    expect(frame?.attachmentDraftId).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.any(String), { kind: 'unsafe-path' });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(home);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(elsewhere);
  });

  test('a message whose staged folder vanished is not sent, and the person is told the draft was kept', async () => {
    expectedRefusals = [{ kind: 'retain', reason: 'cancelled' }];
    client = getAgentThreadClient();
    const swept = await stagedFile(desktopChannel(), { name: 'swept.pdf', bytes: [1, 2, 3] });
    connect();
    rmSync(swept.directory, { recursive: true });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => error.mockRestore());
    const onFailure = vi.fn();

    const outcome = await launchAgentThread({
      agent,
      prompt: 'Read the attachment',
      attachments: [
        { kind: 'path', path: swept.path, name: 'swept.pdf', attachmentKind: 'file', sizeBytes: 3 },
      ],
      attachmentDraftId: swept.draftId,
      onFailure,
    });

    expect(outcome).toBe('failed');
    expect(onFailure).toHaveBeenCalledWith(
      'Attachments could not be prepared. Your draft was kept. Try again.',
      { kind: 'attachments-unavailable' },
    );
    expect(creates()).toEqual([]);
  });

  test('a chat refused before it leaves keeps its never-sent files eligible for the draft sweep', async () => {
    let clock = Date.UTC(2026, 0, 1);
    const now = () => clock;
    const file = await stagedFile(desktopChannel(now), { name: 'never-sent.pdf', bytes: [1, 2] });
    connect();

    await expect(
      client.createThread({
        agent,
        prompt: 'x'.repeat(1024 * 1024),
        attachmentDraftId: file.draftId,
      }),
    ).rejects.toThrow('Message too large');

    expect(creates()).toEqual([]);
    clock += DAY_AND_A_BIT_MS;
    await sweepAttachments(now);
    expect(existsSync(file.path)).toBe(false);
  });

  test.for([
    { saved: 'without a delivery id, as older versions did', deliveryId: undefined },
    { saved: 'with its delivery id', deliveryId: crypto.randomUUID() },
  ])(
    'a retry refused before it leaves keeps the files of an earlier message that may have arrived, held $saved',
    async ({ deliveryId }) => {
      expectedRefusals = [{ kind: 'discard', reason: 'not-allowed' }];
      let clock = Date.UTC(2026, 0, 1);
      const now = () => clock;
      const bridge = desktopChannel(now);
      const file = await stagedFile(bridge, { name: 'unresolved.pdf', bytes: [4, 5] });
      const { draftId } = file;
      expect(await bridge.dispatch({ kind: 'retain', draftId, deliveryId })).toMatchObject({
        ok: true,
      });
      connect();

      await expect(
        client.createThread({
          agent,
          prompt: 'x'.repeat(1024 * 1024),
          attachmentDraftId: draftId,
        }),
      ).rejects.toThrow('Message too large');

      expect(creates()).toEqual([]);
      expect(await bridge.dispatch({ kind: 'discard', draftId })).toMatchObject({
        ok: false,
        reason: 'not-allowed',
      });
      clock += DAY_AND_A_BIT_MS;
      await sweepAttachments(now);
      expect([...readFileSync(file.path)]).toEqual([4, 5]);
    },
  );
});
