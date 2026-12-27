import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import type { ThreadServerFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket as WsClient } from 'ws';
import { acpWriter } from '../../server/src/acp/document-write.ts';
import { writeResumableAgentEntry } from '../../server/src/acp/thread-manager.test-helper.ts';
import { toBroadcasterKey } from '../../server/src/agent-id.ts';
import { writerPresenceKey } from '../../server/src/identity/writer-presence-key.ts';
import {
  bootFolderHostRig,
  type FolderHostRig,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

async function poll<T>(
  read: () => T,
  predicate: (value: T) => boolean,
  timeoutMs: number,
  intervalMs = 20,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = read();
  while (!predicate(last) && Date.now() < deadline) {
    await wait(intervalMs);
    last = read();
  }
  return last;
}

const rigs: FolderHostRig[] = [];

function presenceOn(rig: FolderHostRig, path: string) {
  const entries = Object.entries(rig.host.runtime.agentPresence.getPresenceMap());
  const found = entries.find(([, entry]) => entry.currentDoc === path);
  return found === undefined ? undefined : { key: found[0], entry: found[1] };
}

async function bootTestServer(opts: { keepaliveGraceMs?: number } = {}): Promise<FolderHostRig> {
  const rig = await bootFolderHostRig(
    { 'test-doc.md': '' },
    { keepaliveGraceMs: opts.keepaliveGraceMs ?? 100 },
  );
  rigs.push(rig);
  return rig;
}

afterAll(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});

function writeAs(rig: FolderHostRig, connectionId: string): Promise<Response> {
  return writeDocumentAt(
    `${rig.url}/v1/brains/local`,
    'test-doc.md',
    { content: '# Written\n', mode: 'replace' },
    { headers: { [SESSION_ID_HEADER]: connectionId, [SESSION_NAME_HEADER]: 'claude-code' } },
  );
}

async function openMcpConnection(rig: FolderHostRig, session: string): Promise<WsClient> {
  const query = new URLSearchParams({
    connectionId: `mcp-${session}`,
    displayName: 'Codex',
    clientName: 'codex',
  });
  const socket = new WsClient(`ws://127.0.0.1:${rig.port}/collab/keepalive?${query}`);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  onTestFinished(() => socket.close());
  return socket;
}

async function closeConnection(socket: WsClient): Promise<void> {
  const closed = new Promise((resolve) => socket.once('close', resolve));
  socket.close();
  await closed;
}

describe('one agent session reached by several routes', () => {
  const chatKey = (rig: FolderHostRig, threadId: string) =>
    writerPresenceKey(acpWriter(rig.host.localPrincipal.id, { threadId, agentId: 'codex' }));

  test('its MCP connection, its chat and its command line share one mark, and another session has its own', async () => {
    const rig = await bootTestServer();
    await rig.host.opening;
    const shown = () => Object.keys(rig.host.runtime.agentPresence.getPresenceMap()).sort();

    await openMcpConnection(rig, 'one-chat');
    expect(shown()).toEqual([chatKey(rig, 'one-chat')]);
    expect((await writeAs(rig, 'one-chat')).status).toBe(200);
    expect(shown()).toEqual([chatKey(rig, 'one-chat')]);
    expect(presenceOn(rig, 'test-doc.md')?.key).toBe(chatKey(rig, 'one-chat'));

    await openMcpConnection(rig, 'second-chat');
    expect(shown()).toEqual([chatKey(rig, 'one-chat'), chatKey(rig, 'second-chat')].sort());
  });

  test('a chat closed and opened again on a held MCP connection gets its mark back before it writes, and none while it is closed', async () => {
    const sandbox = await makeFolderHostSandbox();
    onTestFinished(() => sandbox.close());
    writeResumableAgentEntry(sandbox.root, 'reader', { FAKE_CAPS: 'resume' });
    const host = await sandbox.start({
      keepaliveGraceMs: 100,
      agentThreads: {
        globalDir: join(sandbox.home, '.openknowledge'),
        testAgentsFile: join(sandbox.root, 'acp-agents.json'),
      },
    });
    await host.opening;
    const rig = { ...sandbox, host, url: host.url, port: host.port };
    const shown = () => Object.keys(host.runtime.agentPresence.getPresenceMap());
    const chats = new WsClient(`ws://127.0.0.1:${host.port}/collab/thread`);
    onTestFinished(() => chats.close());
    const frames: ThreadServerFrame[] = [];
    chats.on('message', (data) => frames.push(JSON.parse(String(data))));
    await new Promise((resolve) => chats.once('open', resolve));
    const tell = (frame: unknown) => chats.send(JSON.stringify(frame));
    const answer = async <Op extends ThreadServerFrame['op']>(op: Op) => {
      await vi.waitFor(() => expect(frames.map((frame) => frame.op)).toContain(op), {
        timeout: 15_000,
      });
      return frames.find((frame) => frame.op === op) as Extract<ThreadServerFrame, { op: Op }>;
    };
    const statusOf = (threadId: string) =>
      frames.findLast((frame) => frame.op === 'info' && frame.info.threadId === threadId);

    tell({
      op: 'create',
      reqId: 'c1',
      agent: { source: 'custom', id: 'reader' },
      prompt: 'read the plan',
    });
    const { threadId } = (await answer('created')).info;
    await openMcpConnection(rig, threadId);
    expect(shown()).toEqual([chatKey(rig, threadId)]);
    await vi.waitFor(
      () => expect(statusOf(threadId)).toMatchObject({ info: { status: 'ready' } }),
      { timeout: 15_000 },
    );

    tell({ op: 'close', threadId });
    expect((await answer('threads')).threads).toContainEqual(
      expect.objectContaining({ threadId, archived: true }),
    );
    expect(shown()).toEqual([]);
    await openMcpConnection(rig, 'another-session');
    expect(shown()).toEqual([chatKey(rig, 'another-session')]);

    tell({ op: 'resume', reqId: 'r1', threadId });
    await answer('resumed');
    expect(shown().sort()).toEqual(
      [chatKey(rig, 'another-session'), chatKey(rig, threadId)].sort(),
    );
  }, 60_000);

  test('a write after its MCP connection closed keeps its mark when the connection is cleaned up', async () => {
    const rig = await bootTestServer({ keepaliveGraceMs: 500 });
    await rig.host.opening;
    const shown = () => Object.keys(rig.host.runtime.agentPresence.getPresenceMap());

    const connection = await openMcpConnection(rig, 'one-chat');
    await closeConnection(connection);
    const laterConnection = await openMcpConnection(rig, 'silent-chat');
    expect((await writeAs(rig, 'one-chat')).status).toBe(200);
    expect(shown()).toContain(chatKey(rig, 'silent-chat'));

    await closeConnection(laterConnection);
    await vi.waitFor(() => expect(shown()).not.toContain(chatKey(rig, 'silent-chat')), {
      timeout: 5_000,
    });
    expect(shown()).toEqual([chatKey(rig, 'one-chat')]);
  });
});

describe('keepalive WS close → grace timer → clearPresence (US-004)', () => {
  test('keepalive expiry closes a shell session first acquired during publication', async () => {
    const rig = await bootTestServer({ keepaliveGraceMs: 20 });
    await rig.host.opening;
    const { hocuspocus, application } = rig.host.runtime;
    const peer = await hocuspocus.openDirectConnection('test-doc.md');
    const manager = application.sessionManager;
    const id = 'shell-grace';
    const connectionId = `mcp-${id}`;
    const agentId = toBroadcasterKey(connectionId);
    const socket = new WsClient(
      `ws://127.0.0.1:${rig.port}/collab/keepalive?connectionId=${connectionId}`,
    );
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    const client = await connectFetchMcpClient(
      `${rig.url}/brain-mcp`,
      (input, init) => {
        const headers = new Headers(init?.headers);
        if (!headers.has('openknowledge-connection-type'))
          headers.set('openknowledge-connection-type', 'cli');
        headers.set(SESSION_ID_HEADER, id);
        return fetch(input, {
          ...init,
          headers,
        });
      },
      { era: 'modern', name: 'codex-mcp-client' },
    );
    const beforeAcquisition = Promise.withResolvers<void>();
    const continuePublication = Promise.withResolvers<void>();
    const closing = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    onTestFinished(() => {
      continuePublication.resolve();
      closing.resolve();
    });
    const bind = manager.bindStagedWriter.bind(manager);
    let writerOrigin: unknown;
    const binding = vi.spyOn(manager, 'bindStagedWriter').mockImplementation((...args) => {
      const writer = bind(...args);
      if (!writer) return undefined;
      return {
        ...writer,
        async publish(apply) {
          beforeAcquisition.resolve();
          await continuePublication.promise;
          return writer.publish((origin) => {
            writerOrigin = origin;
            return apply(origin);
          });
        },
      };
    });
    const close = manager.closeAllForAgent.bind(manager);
    const cleanup = vi
      .spyOn(manager, 'closeAllForAgent')
      .mockImplementation(async (key, current) => {
        closing.resolve();
        try {
          await close(key, current);
        } finally {
          closed.resolve();
        }
      });
    const write = client.callTool({
      name: 'exec',
      arguments: { command: "printf 'from the shell\\n' >> test-doc.md" },
    });
    try {
      await Promise.race([
        beforeAcquisition.promise,
        write.then(() => {
          throw new Error('the write did not enter resident publication');
        }),
      ]);
      expect(manager.connectionKeys?.keysFor(connectionId)?.sessions).toContain(agentId);
      const writing = presenceOn(rig, 'test-doc.md');
      expect(writing?.entry.displayName).toBe('Codex');
      expect(manager.connectionKeys?.keysFor(connectionId)?.presence).toEqual([writing?.key]);
      expect(manager.hasSession('test-doc.md', agentId)).toBe(false);
      socket.close();
      await closing.promise;
      continuePublication.resolve();
      expect((await write).structuredContent).toMatchObject({ exitCode: 0 });
      await closed.promise;
      expect(writerOrigin).toMatchObject({
        context: {
          session_id: connectionId,
          display_name: 'Codex',
          agent_type: 'codex-mcp-client',
          color_seed: writing?.key,
        },
      });
      expect(manager.hasSession('test-doc.md', agentId)).toBe(false);
    } finally {
      continuePublication.resolve();
      await Promise.allSettled([write]);
      cleanup.mockRestore();
      binding.mockRestore();
      socket.close();
      await client.close();
      await peer.disconnect();
    }
  });

  test('reconnecting while session cleanup for the closed connection is suspended preserves the new live connection', async () => {
    const rig = await bootTestServer({ keepaliveGraceMs: 20 });
    const id = 'reconnect-during-cleanup';
    const url = `ws://127.0.0.1:${rig.port}/collab/keepalive?connectionId=${id}&displayName=Claude&clientName=claude-code&colorSeed=Claude`;
    const manager = rig.host.runtime.application.sessionManager;
    const closeAll = manager.closeAllForAgent.bind(manager);
    const { promise: starting, resolve: entered } = Promise.withResolvers<void>();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const cleanup = vi
      .spyOn(manager, 'closeAllForAgent')
      .mockImplementation(async (agent, current) => {
        entered();
        await held;
        await closeAll(agent, current);
      });
    const open = async () => {
      const ws = new WsClient(url);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      return ws;
    };
    const first = await open();
    let second: WsClient | undefined;
    try {
      const write = await writeAs(rig, id);
      expect(write.status, await write.clone().text()).toBe(200);
      first.close();
      await starting;
      second = await open();
      release();
      await cleanup.mock.results[0]?.value;
      expect(presenceOn(rig, 'test-doc.md')).toBeDefined();
      expect(manager.liveSessionCount).toBe(1);
      expect(second.readyState).toBe(WsClient.OPEN);
    } finally {
      release();
      first.close();
      second?.close();
      cleanup.mockRestore();
    }
  });

  test('a replacement opened before the old socket closes keeps its presence and sessions past grace', async () => {
    const graceMs = 50;
    const rig = await bootTestServer({ keepaliveGraceMs: graceMs });
    const id = 'overlapping-reconnect';
    const url = `ws://127.0.0.1:${rig.port}/collab/keepalive?connectionId=${id}&displayName=Claude&clientName=claude-code&colorSeed=Claude`;
    const open = async () => {
      const ws = new WsClient(url);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', resolve);
        ws.once('error', reject);
      });
      return ws;
    };
    const oldServerClosed = new Promise<void>((resolve) => {
      rig.host.httpServer.once('upgrade', (_request, socket) => socket.once('close', resolve));
    });
    const first = await open();
    const second = await open();
    const sessions = rig.host.runtime.application.sessionManager;
    try {
      const write = await writeAs(rig, id);
      expect(write.status, await write.clone().text()).toBe(200);
      expect(sessions.liveSessionCount).toBe(1);
      first.close();
      await oldServerClosed;
      await wait(graceMs * 2);
      expect(presenceOn(rig, 'test-doc.md')?.entry).toMatchObject({ currentDoc: 'test-doc.md' });
      expect(sessions.liveSessionCount).toBe(1);
    } finally {
      first.close();
      second.close();
    }
  });

  test('closing the keepalive WS clears the presence entry after the grace period', async () => {
    const rig = await bootTestServer({ keepaliveGraceMs: 100 });
    const broadcaster = rig.host.runtime.agentPresence;
    const connectionId = 'test-agent-close';
    const presenceKey = toBroadcasterKey(connectionId);

    broadcaster.setPresence(presenceKey, {
      displayName: 'Claude',
      icon: 'claude',
      color: '#D97757',
      currentDoc: 'foo.md',
      mode: 'idle',
      ts: Date.now(),
    });
    expect(broadcaster.getPresenceMap()[presenceKey]).toBeDefined();

    const ws = new WsClient(
      `ws://127.0.0.1:${rig.port}/collab/keepalive?pid=${process.pid}&connectionId=${connectionId}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });

    ws.close();

    const finalMap = await poll(
      () => broadcaster.getPresenceMap(),
      (map) => !(presenceKey in map),
      1000,
      10,
    );
    expect(finalMap[presenceKey]).toBeUndefined();
  });

  test('reconnect within the grace window cancels the timer (no premature clear)', async () => {
    const rig = await bootTestServer({ keepaliveGraceMs: 200 });
    const broadcaster = rig.host.runtime.agentPresence;
    const connectionId = 'reconnect-agent';
    const presenceKey = toBroadcasterKey(connectionId);

    broadcaster.setPresence(presenceKey, {
      displayName: 'Claude',
      icon: 'claude',
      color: '#D97757',
      currentDoc: 'foo.md',
      mode: 'idle',
      ts: Date.now(),
    });

    const ws1 = new WsClient(
      `ws://127.0.0.1:${rig.port}/collab/keepalive?pid=${process.pid}&connectionId=${connectionId}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', () => resolve());
      ws1.once('error', (err) => reject(err));
    });
    ws1.close();

    await wait(50);
    const ws2 = new WsClient(
      `ws://127.0.0.1:${rig.port}/collab/keepalive?pid=${process.pid}&connectionId=${connectionId}`,
    );
    await new Promise<void>((resolve, reject) => {
      ws2.once('open', () => resolve());
      ws2.once('error', (err) => reject(err));
    });

    await wait(300);
    expect(broadcaster.getPresenceMap()[presenceKey]).toBeDefined();

    ws2.close();
  });

  test('legacy keepalive URL without connectionId does not crash on close', async () => {
    const rig = await bootTestServer({ keepaliveGraceMs: 100 });
    const broadcaster = rig.host.runtime.agentPresence;

    const survivingAgentKey = toBroadcasterKey('survivor');
    broadcaster.setPresence(survivingAgentKey, {
      displayName: 'Cursor',
      icon: 'cursor',
      color: '#888',
      currentDoc: 'bar.md',
      mode: 'idle',
      ts: Date.now(),
    });

    const ws = new WsClient(`ws://127.0.0.1:${rig.port}/collab/keepalive?pid=${process.pid}`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', (err) => reject(err));
    });
    ws.close();
    await wait(200);
    expect(broadcaster.getPresenceMap()[survivingAgentKey]).toBeDefined();
  });
});
