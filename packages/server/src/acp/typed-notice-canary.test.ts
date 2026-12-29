import {
  client as acpClient,
  methods as acpMethods,
  ndJsonStream,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const SESSION_ID = 'canary-session';

type Peer = {
  send: (message: unknown) => void;
  endAgentOutput: () => void;
  delivered: SessionNotification[];
  connectionState: () => 'open' | 'settled';
  dispose: () => Promise<void>;
};

let refusals: Record<string, unknown>[] = [];

beforeEach(() => {
  refusals = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg === 'object' && arg !== null && 'code' in arg) {
        refusals.push(arg as Record<string, unknown>);
      }
    }
  });
});

function connectToFakeAgent(): Peer {
  const encoder = new TextEncoder();
  let enqueue!: (line: string) => void;
  let endAgentOutput!: () => void;
  const agentToClient = new ReadableStream<Uint8Array>({
    start(controller) {
      enqueue = (line) => controller.enqueue(encoder.encode(`${line}\n`));
      endAgentOutput = () => controller.close();
    },
  });
  const clientToAgent = new WritableStream<Uint8Array>({ write() {} });

  const delivered: SessionNotification[] = [];
  const conn = acpClient({ name: 'openknowledge-typed-notice-canary' })
    .onNotification(acpMethods.client.session.update, (ctx) => {
      delivered.push(ctx.params);
    })
    .connect(ndJsonStream(clientToAgent, agentToClient));

  let state: 'open' | 'settled' = 'open';
  const settle = () => {
    state = 'settled';
  };
  conn.closed.then(settle, settle);

  return {
    send: (message) => enqueue(JSON.stringify(message)),
    endAgentOutput,
    delivered,
    connectionState: () => state,
    dispose: async () => {
      if (state === 'open') endAgentOutput();
      await conn.closed.catch(() => {});
    },
  };
}

function typedNoticeNotification(): unknown {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: SESSION_ID,
      update: {
        sessionUpdate: 'notice',
        severity: 'warning',
        title: 'skill bundle exceeded its budget',
      },
    },
  };
}

function agentTextNotification(text: string): unknown {
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: SESSION_ID,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
    },
  };
}

const deliveredText = (peer: Peer): string[] =>
  peer.delivered.flatMap(({ update }) =>
    update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text'
      ? [update.content.text]
      : [],
  );

async function until(pred: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

let peers: Peer[] = [];
function openPeer(): Peer {
  const peer = connectToFakeAgent();
  peers.push(peer);
  return peer;
}

afterEach(async () => {
  const open = peers;
  peers = [];
  for (const peer of open) await peer.dispose();
  vi.restoreAllMocks();
});

describe('installed ACP SDK versus a typed session notice', () => {
  test('delivers a supported update through this transport', async () => {
    const peer = openPeer();

    peer.send(agentTextNotification('ordinary answer'));
    await until(() => peer.delivered.length > 0, 'the supported update to arrive');

    expect(deliveredText(peer)).toEqual(['ordinary answer']);
  });

  test('delivers a typed notice before the next message', async () => {
    const peer = openPeer();

    peer.send(typedNoticeNotification());
    peer.send(agentTextNotification('ordinary answer'));
    await until(() => peer.delivered.length === 2, 'the notice and the message to arrive');

    expect(peer.delivered.map((n) => n.update.sessionUpdate)).toEqual([
      'notice',
      'agent_message_chunk',
    ]);
  });

  test('retains the title and severity without a protocol refusal', async () => {
    const peer = openPeer();

    peer.send(typedNoticeNotification());
    await until(() => peer.delivered.length === 1, 'the notice to be delivered');

    expect(peer.delivered[0]?.update).toEqual({
      sessionUpdate: 'notice',
      severity: 'warning',
      title: 'skill bundle exceeded its budget',
    });
    expect(refusals).toHaveLength(0);
  });

  test('keeps the connection open and still delivers later supported updates', async () => {
    const peer = openPeer();

    peer.send(typedNoticeNotification());
    peer.send(agentTextNotification('answer after the notice'));
    peer.send(agentTextNotification('and the one after that'));
    await until(() => peer.delivered.length === 3, 'both later updates to arrive');

    expect(peer.connectionState()).toBe('open');
    expect(deliveredText(peer)).toEqual(['answer after the notice', 'and the one after that']);
  });

  test('survives a run of typed notices without degrading', async () => {
    const peer = openPeer();
    const run = 5;

    for (let i = 0; i < run; i++) peer.send(typedNoticeNotification());
    peer.send(agentTextNotification('still answering'));
    await until(
      () => peer.delivered.length === run + 1,
      'every notice and the supported update to arrive',
    );

    expect(peer.connectionState()).toBe('open');
    expect(deliveredText(peer)).toEqual(['still answering']);
    expect(peer.delivered.filter((n) => n.update.sessionUpdate === 'notice')).toHaveLength(run);
    expect(refusals).toHaveLength(0);
  });

  test('settles the connection once the agent stops writing', async () => {
    const peer = openPeer();
    expect(peer.connectionState()).toBe('open');

    peer.endAgentOutput();
    await until(() => peer.connectionState() === 'settled', 'the connection to settle');

    expect(peer.connectionState()).toBe('settled');
  });
});
