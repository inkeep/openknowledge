import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
} from '@hocuspocus/provider';
import { Server } from '@hocuspocus/server';
import { expect, onTestFinished, test } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { stampHumanAwarenessStates } from '../../../server/src/presence-awareness';

const IDENTITY = {
  principalId: 'authenticated-principal',
  displayName: 'Ada',
  tabSessionId: 'authenticated-tab',
};

async function presenceServer() {
  const received: number[] = [];
  const server = new Server({
    port: 0,
    address: '127.0.0.1',
    quiet: true,
    stopOnSignals: false,
    async beforeHandleAwareness({ states }) {
      received.push(...states.keys());
      stampHumanAwarenessStates(states, IDENTITY);
    },
  });
  onTestFinished(() => server.destroy());
  await server.listen();

  async function join(presence: Record<string, unknown>) {
    const socket = new HocuspocusProviderWebsocket({
      url: server.webSocketURL,
      WebSocketPolyfill: WebSocket,
    });
    const provider = new HocuspocusProvider({
      websocketProvider: socket,
      name: '__system__',
      document: new Y.Doc(),
    });
    onTestFinished(() => {
      provider.destroy();
      socket.destroy();
      provider.document.destroy();
    });
    const awareness = provider.awareness ?? expect.unreachable('presence is on');
    awareness.setLocalState(presence);
    provider.attach();
    const isSynced = () => provider.isSynced;
    await expect.poll(isSynced).toBe(true);
    const id = awareness.clientID;
    return {
      id,
      socket,
      awareness,
      isSynced,
      sees: (peer: { readonly id: number }) => awareness.getStates().get(peer.id),
      sent: () => received.filter((client) => client === id).length,
    };
  }

  return { join };
}

test('a watcher the server keeps out of the presence list says so once, instead of announcing itself forever', async () => {
  const { join } = await presenceServer();
  const watcher = await join({});
  await expect.poll(watcher.sent).toBe(1);
  watcher.awareness.setLocalState({});
  const clock = () => watcher.awareness.meta.get(watcher.id)?.clock ?? 0;
  const announced = clock();
  await expect.poll(clock).toBeGreaterThan(announced);
  const sent = watcher.sent();

  const peer = await join({ user: { name: 'Peer' } });
  await expect.poll(() => watcher.sees(peer)).toBeDefined();
  expect(watcher.sent()).toBe(sent);
  expect(watcher.awareness.getLocalState()).toEqual({});
  expect(peer.sees(watcher)).toBeUndefined();
});

test('others see a person as who the server says they are, not once they drop, and again when they renew their presence after reconnecting', async () => {
  const { join } = await presenceServer();
  const forged = { user: { name: 'Forged', principalId: 'forged' } };
  const ada = { user: { name: 'Ada', principalId: 'authenticated-principal' } };
  const person = await join(forged);
  const peer = await join({ user: { name: 'Peer' } });
  await expect.poll(() => peer.sees(person)).toMatchObject(ada);

  person.socket.disconnect();
  await expect
    .poll(() => ({ presence: peer.sees(person), socket: person.socket.status }))
    .toStrictEqual({ presence: undefined, socket: WebSocketStatus.Disconnected });

  await person.socket.connect();
  await expect.poll(person.isSynced).toBe(true);
  person.awareness.setLocalState(person.awareness.getLocalState());
  await expect.poll(() => peer.sees(person)).toMatchObject(ada);
});
