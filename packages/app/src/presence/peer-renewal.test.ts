import type { HocuspocusProvider } from '@hocuspocus/provider';
import { createDecoder, hasContent, readVarString, readVarUint } from 'lib0/decoding';
import { afterEach, expect, test, vi } from 'vitest';
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  outdatedTimeout,
} from 'y-protocols/awareness';
import * as Y from 'yjs';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { fakeCollabSockets } from '@/lib/fake-collab-socket.test-helper';
import { createCollaborationProvider } from '@/lib/managed-collaboration-provider';
import { createPeerRenewal } from './peer-renewal';

vi.hoisted(() => {
  vi.useFakeTimers();
});

const PRESENCE_QUERY = 3;
const UNKNOWN_PEER = 7;
const ANOTHER_UNKNOWN_PEER = 8;

const providers: HocuspocusProvider[] = [];

afterEach(() => {
  for (const provider of providers.splice(0)) provider.destroy();
});

async function openChannel() {
  const { Socket, latest } = fakeCollabSockets();
  const session = new CollaborationSession(
    'wss://cloud.test/projects/p/collab',
    new CollaborationLifecycle(),
    { websocket: { WebSocketPolyfill: Socket } },
  );
  const provider = createCollaborationProvider({ name: '__system__' }, session);
  provider.on('destroy', () => session.dispose());
  providers.push(provider);
  await vi.waitFor(() => latest());
  const socket = latest();
  socket.open();
  const { awareness } = provider;
  if (awareness === null) throw new Error('expected presence');
  const arrive = (name: string): number => {
    const peer = new Awareness(new Y.Doc());
    peer.setLocalState({ user: { name } });
    applyAwarenessUpdate(awareness, encodeAwarenessUpdate(peer, [peer.clientID]), provider);
    peer.destroy();
    return peer.clientID;
  };
  const queries = (): number[][] =>
    socket.sent.flatMap((frame) => {
      if (!(frame instanceof Uint8Array)) return [];
      const decoder = createDecoder(frame);
      const address = readVarString(decoder);
      if (readVarUint(decoder) !== PRESENCE_QUERY) return [];
      expect(address).toBe(provider.effectiveName);
      const asked: number[] = [];
      while (hasContent(decoder)) asked.push(readVarUint(decoder));
      return [asked];
    });
  return { awareness, arrive, queries, renewPeers: createPeerRenewal(provider) };
}

test('peers the server names stay, and one it stops naming goes after the usual time', async () => {
  const { awareness, arrive, renewPeers } = await openChannel();
  const staying = arrive('Ada');
  const leaving = arrive('Grace');

  for (let passed = 0; passed <= outdatedTimeout; passed += 10_000) {
    renewPeers([[staying, 1]]);
    vi.advanceTimersByTime(10_000);
  }

  expect(awareness.getStates().has(staying)).toBe(true);
  expect(awareness.getStates().has(leaving)).toBe(false);
});

test('a window asks at once for each peer it has lost, and for the same one only once in a while', async () => {
  const { arrive, queries, renewPeers } = await openChannel();
  const known = arrive('Ada');
  renewPeers([[known, 1]]);
  expect(queries()).toEqual([]);

  const heard: [number, number][] = [
    [known, 2],
    [UNKNOWN_PEER, 5],
  ];
  renewPeers(heard);
  renewPeers(heard);
  expect(queries()).toEqual([[UNKNOWN_PEER]]);

  vi.advanceTimersByTime(10_000);
  renewPeers([
    [UNKNOWN_PEER, 6],
    [ANOTHER_UNKNOWN_PEER, 2],
  ]);
  expect(queries()).toEqual([[UNKNOWN_PEER], [ANOTHER_UNKNOWN_PEER]]);

  vi.advanceTimersByTime(5_000);
  renewPeers([
    [UNKNOWN_PEER, 6],
    [ANOTHER_UNKNOWN_PEER, 2],
  ]);
  expect(queries()).toEqual([[UNKNOWN_PEER], [ANOTHER_UNKNOWN_PEER], [UNKNOWN_PEER]]);
});

test('a renewal that arrives after a newer record says nothing new about the peer', async () => {
  const { awareness, arrive, renewPeers } = await openChannel();
  const peer = arrive('Ada');
  renewPeers([[peer, 9]]);
  const heard = awareness.meta.get(peer);
  vi.advanceTimersByTime(5_000);

  renewPeers([[peer, 7]]);

  expect(awareness.meta.get(peer)).toEqual(heard);
});

test('its own name does not make a window renew later', async () => {
  const { awareness, renewPeers } = await openChannel();
  awareness.setLocalState({ user: { name: 'Me' } });
  const renewedAt = awareness.meta.get(awareness.clientID)?.lastUpdated;
  vi.advanceTimersByTime(5_000);

  renewPeers([[awareness.clientID, 9]]);

  expect(awareness.meta.get(awareness.clientID)?.lastUpdated).toBe(renewedAt);
});
