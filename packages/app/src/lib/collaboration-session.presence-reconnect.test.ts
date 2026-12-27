import assert from 'node:assert/strict';
import {
  type HocuspocusProvider,
  MessageType,
  type onMessageParameters,
  WebSocketStatus,
} from '@hocuspocus/provider';
import { Server } from '@hocuspocus/server';
import {
  CollaborationLiveness,
  LIVENESS_TICK_MS,
} from '@inkeep/openknowledge-core/collaboration-liveness';
import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';
import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { Awareness, applyAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { createAwarenessOwnershipExtension } from '../../../server/src/awareness-ownership';
import {
  type AuthenticatedAwarenessIdentity,
  stampHumanAwarenessStates,
} from '../../../server/src/presence-awareness';
import { WorkerIntervalTicker } from '../editor/interval-ticker';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import { createCollaborationProvider } from './managed-collaboration-provider';
import { noteServerLost } from './server-reachability';

function presenceFrom(receiver: HocuspocusProvider, peer: HocuspocusProvider): unknown {
  assert(receiver.awareness, 'the system provider has awareness enabled');
  return receiver.awareness.getStates().get(peer.document.clientID);
}

async function startPresenceFixture(documentName = SYSTEM_DOC_NAME) {
  onTestFinished(noteServerLost);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const identities = new Map<string, AuthenticatedAwarenessIdentity>();
  const server = new Server<AuthenticatedAwarenessIdentity>({
    address: '127.0.0.1',
    port: 0,
    quiet: true,
    stopOnSignals: false,
    extensions: [createAwarenessOwnershipExtension()],
    async onAuthenticate({ token }) {
      const identity = identities.get(token);
      assert(identity, 'the participant is registered in the presence fixture');
      return identity;
    },
    async beforeHandleAwareness({ states, context }) {
      if (context) stampHumanAwarenessStates(states, context);
    },
  });
  onTestFinished(() => server.destroy());
  await server.listen();

  const liveness = new CollaborationLiveness(new WorkerIntervalTicker(LIVENESS_TICK_MS));
  function join(name: string, currentDoc: string, onMessage?: (data: onMessageParameters) => void) {
    const token = crypto.randomUUID();
    const user: AwarenessUser = { type: 'human', name, color: '#555555', tabId: `tab-${name}` };
    identities.set(token, { principalId: name, displayName: name, tabSessionId: user.tabId });
    const session = new CollaborationSession(server.webSocketURL, new CollaborationLifecycle(), {
      websocket: { WebSocketPolyfill: WebSocket },
      liveness,
    });
    onTestFinished(() => session.dispose());
    const document = new Y.Doc();
    onTestFinished(() => document.destroy());
    const provider = createCollaborationProvider(
      { name: documentName, token, document, ...(onMessage === undefined ? {} : { onMessage }) },
      session,
    );
    onTestFinished(() => provider.destroy());
    assert(provider.awareness, 'the system provider has awareness enabled');
    provider.awareness.setLocalState(
      documentName === SYSTEM_DOC_NAME ? { user, humanPresence: { user, currentDoc } } : { user },
    );
    return { provider, websocket: session.websocket };
  }

  return { join, server };
}

test('restores current peers when the presence viewer reconnects', async () => {
  const { join } = await startPresenceFixture();
  const receivedClocks = new Map<number, number>();
  const viewer = join('Viewer', 'notes/viewer.md', ({ message }) => {
    message.readVarString();
    if (message.readVarUint() !== MessageType.Awareness) return;
    const update = createDecoder(message.readVarUint8Array());
    for (let remaining = readVarUint(update); remaining > 0; remaining -= 1) {
      const clientId = readVarUint(update);
      const clock = readVarUint(update);
      if (readVarString(update) !== 'null') receivedClocks.set(clientId, clock);
    }
  });
  const staying = join('Ari', 'notes/peers.md');
  const departing = join('Bo', 'notes/peers.md');
  const stayingPresence = {
    humanPresence: { user: { name: 'Ari' }, currentDoc: 'notes/peers.md' },
  };
  const departingPresence = {
    humanPresence: { user: { name: 'Bo' }, currentDoc: 'notes/peers.md' },
  };
  await expect
    .poll(() => presenceFrom(viewer.provider, staying.provider))
    .toMatchObject(stayingPresence);
  await expect
    .poll(() => presenceFrom(viewer.provider, departing.provider))
    .toMatchObject(departingPresence);
  await expect
    .poll(() => presenceFrom(staying.provider, departing.provider))
    .toMatchObject(departingPresence);
  const stayingId = staying.provider.document.clientID;
  const before = receivedClocks.get(stayingId);
  expect(before, 'the viewer received the staying peer before disconnecting').toBeTypeOf('number');

  viewer.websocket.disconnect();
  await expect.poll(() => viewer.websocket.status).toBe(WebSocketStatus.Disconnected);
  departing.websocket.disconnect();
  await expect.poll(() => presenceFrom(staying.provider, departing.provider)).toBeUndefined();
  receivedClocks.clear();

  await viewer.websocket.connect();
  await expect.poll(() => viewer.provider.isSynced).toBe(true);
  await expect
    .poll(() => receivedClocks.get(stayingId), {
      message: 'the new connection received the unchanged peer',
    })
    .toBe(before);

  expect(presenceFrom(viewer.provider, departing.provider)).toBeUndefined();
  expect(presenceFrom(viewer.provider, staying.provider)).toMatchObject(stayingPresence);
});

test('keeps superseded and departed presence absent after the viewer disconnects', async () => {
  const { join } = await startPresenceFixture();
  const delivered: Uint8Array[] = [];
  const viewer = join('Viewer', 'notes/viewer.md', ({ message }) => {
    message.readVarString();
    if (message.readVarUint() === MessageType.Awareness)
      delivered.push(message.readVarUint8Array());
  });
  const moving = join('Ari', 'notes/first.md');
  const departing = join('Bo', 'notes/second.md');
  await expect
    .poll(() => presenceFrom(viewer.provider, moving.provider))
    .toMatchObject({ humanPresence: { currentDoc: 'notes/first.md' } });
  await expect
    .poll(() => presenceFrom(viewer.provider, departing.provider))
    .toMatchObject({ humanPresence: { currentDoc: 'notes/second.md' } });
  const previous = delivered.splice(0);
  const freshDocument = new Y.Doc();
  onTestFinished(() => freshDocument.destroy());
  const fresh = new Awareness(freshDocument);
  for (const update of previous) applyAwarenessUpdate(fresh, update, viewer.provider);
  expect(fresh.getStates().get(moving.provider.document.clientID)).toMatchObject({
    humanPresence: { currentDoc: 'notes/first.md' },
  });
  expect(fresh.getStates().get(departing.provider.document.clientID)).toMatchObject({
    humanPresence: { currentDoc: 'notes/second.md' },
  });

  const user = moving.provider.awareness?.getLocalState()?.user;
  assert(user);
  moving.provider.setAwarenessField('humanPresence', { user, currentDoc: 'notes/third.md' });
  await expect
    .poll(() => presenceFrom(viewer.provider, moving.provider))
    .toMatchObject({ humanPresence: { currentDoc: 'notes/third.md' } });
  departing.websocket.disconnect();
  await expect.poll(() => presenceFrom(viewer.provider, departing.provider)).toBeUndefined();

  viewer.websocket.disconnect();
  await expect.poll(() => viewer.websocket.status).toBe(WebSocketStatus.Disconnected);
  const receiver = viewer.provider.awareness;
  assert(receiver);
  expect(presenceFrom(viewer.provider, moving.provider)).toBeUndefined();
  for (const update of previous) applyAwarenessUpdate(receiver, update, viewer.provider);
  expect([
    presenceFrom(viewer.provider, moving.provider),
    presenceFrom(viewer.provider, departing.provider),
  ]).toEqual([undefined, undefined]);
});

test.each([
  ['the list of who is here', SYSTEM_DOC_NAME],
  ['an open page', 'notes/shared.md'],
])(
  'two people see each other once in %s as soon as the connection of one returns, and not after they leave',
  async (_where, documentName) => {
    const { join } = await startPresenceFixture(documentName);
    const staying = join('Ari', 'notes/first.md');
    const returning = join('Bo', 'notes/second.md');
    const seenBy = ({ provider: { awareness } }: typeof staying) => {
      assert(awareness, 'the provider has awareness enabled');
      return [...awareness.getStates()].flatMap(([clientId, { user }]) =>
        clientId === awareness.clientID ? [] : [user?.name],
      );
    };
    await expect.poll(() => [seenBy(staying), seenBy(returning)]).toEqual([['Bo'], ['Ari']]);

    for (let drop = 0; drop < 2; drop += 1) {
      returning.websocket.disconnect();
      await expect.poll(() => [seenBy(staying), seenBy(returning)]).toEqual([[], []]);
      await returning.websocket.connect();
      await expect
        .poll(() => [seenBy(staying), seenBy(returning)], { message: `after drop ${drop + 1}` })
        .toEqual([['Bo'], ['Ari']]);
    }

    returning.websocket.disconnect();
    await expect.poll(() => seenBy(staying)).toEqual([]);
  },
);

test('shows an agent at work again as soon as the connection of the person watching returns', async () => {
  const { join, server } = await startPresenceFixture();
  const viewer = join('Viewer', 'notes/viewer.md');
  const staying = join('Ari', 'notes/first.md');
  await expect
    .poll(() => [viewer.provider.isSynced, staying.provider.isSynced])
    .toEqual([true, true]);
  const system = server.hocuspocus.documents.get(SYSTEM_DOC_NAME);
  assert(system, 'the server has the system document open');
  const agentPresence = { agent: { currentDoc: 'notes/plan.md' } };
  system.awareness.setLocalState({ agentPresence });
  const agents = () => viewer.provider.awareness?.getStates().get(system.awareness.clientID);
  await expect.poll(agents).toEqual({ agentPresence });

  viewer.websocket.disconnect();
  await expect.poll(agents).toBeUndefined();
  await viewer.websocket.connect();

  await expect.poll(agents).toEqual({ agentPresence });
});
