import { CC1ServerInfoPayloadSchema } from '@inkeep/openknowledge-core/schemas/cc1';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { listenBrainCollab } from './brain-collab.test-helper.ts';
import { createBrainRuntime } from './brain-runtime.ts';
import { SYSTEM_DOC_NAME } from './cc1-broadcast.ts';
import { connectCollabDocClient } from './collab-doc-client.test-helper.ts';
import { createReadOnlyWhileExtension } from './read-only-while-extension.ts';
import { makeConformingProviderBundle } from './storage/conforming-provider-bundle.test-helper.ts';

const PERSON = { outcome: 'resolved', principal: { id: 'person', source: 'test' } } as const;

const EMPTY_STATE = Y.encodeStateAsUpdate(new Y.Doc());

function textUpdate(text: string): Uint8Array {
  const source = new Y.Doc();
  source.getText('notes').insert(0, text);
  const update = Y.encodeStateAsUpdate(source);
  source.destroy();
  return update;
}

async function startSystemChannel({
  writable,
  heldWindows,
}: {
  writable?: () => boolean;
  heldWindows?: () => number;
} = {}) {
  const storage = makeConformingProviderBundle();
  storage.docRegistry.list = () => [];
  const runtime = await createBrainRuntime({
    websiteTransport: { fetch: globalThis.fetch },
    principalResolver: { name: 'test', resolve: async () => PERSON },
    storage,
    maxResidentDocuments: 10,
    serverInstanceId: 'system-channel-test',
  });
  onTestFinished(() => runtime.destroy());
  if (heldWindows !== undefined) runtime.cc1Broadcaster.countHeldWindows(heldWindows);
  if (writable !== undefined)
    runtime.hocuspocus.configuration.extensions.push(createReadOnlyWhileExtension(writable));
  const listener = await listenBrainCollab((socket, request) =>
    runtime.handleConnection(socket, request, { resolution: PERSON, admit: async () => true }),
  );
  onTestFinished(() => listener.close());
  return async (doc?: Y.Doc, token?: string) => {
    const client = await connectCollabDocClient({
      port: listener.port,
      documentName: SYSTEM_DOC_NAME,
      ...(token === undefined ? {} : { token }),
      ...(doc === undefined ? {} : { doc }),
    });
    onTestFinished(() => client.close());
    return client;
  };
}

test('the system channel refuses document content from a client that can edit', async () => {
  const connect = await startSystemChannel();
  const writer = await connect();
  expect(writer.scope).toBe('read-write');
  expect(await writer.handshake()).toBe(true);

  expect(await writer.sendUpdate(textUpdate('made-up text'))).toBe(false);

  const subscriber = await connect();
  expect(Y.encodeStateAsUpdate(subscriber.doc)).toEqual(EMPTY_STATE);
});

test('the system channel refuses document content a reconnecting client sends in its handshake reply', async () => {
  const connect = await startSystemChannel();
  const held = new Y.Doc();
  held.getText('notes').insert(0, 'text from an earlier server');
  const writer = await connect(held);
  expect(writer.scope).toBe('read-write');

  expect(await writer.handshake()).toBe(false);

  const subscriber = await connect();
  expect(Y.encodeStateAsUpdate(subscriber.doc)).toEqual(EMPTY_STATE);
});

test('the system channel refuses document content from a client its host made writable again', async () => {
  let writable = false;
  const connect = await startSystemChannel({ writable: () => writable });
  const writer = await connect();
  expect(await writer.handshake()).toBe(true);
  expect(await writer.sendUpdate(EMPTY_STATE)).toBe(false);
  writable = true;
  expect(await writer.sendUpdate(EMPTY_STATE)).toBe(true);

  expect(await writer.sendUpdate(textUpdate('made-up text'))).toBe(false);

  const subscriber = await connect();
  expect(Y.encodeStateAsUpdate(subscriber.doc)).toEqual(EMPTY_STATE);
});

test('a window that joins is told about the server, and the windows already there are not told again', async () => {
  const connect = await startSystemChannel();
  const told = ({ announcements }: Awaited<ReturnType<typeof connect>>) =>
    announcements.map((payload) => CC1ServerInfoPayloadSchema.parse(JSON.parse(payload)));
  const info = expect.objectContaining({ serverInstanceId: 'system-channel-test' });
  const first = await connect();
  await expect.poll(() => told(first)).toEqual([info]);

  const second = await connect();
  await expect.poll(() => told(second)).toEqual([info]);

  await first.sendUpdate(EMPTY_STATE);
  expect(told(first)).toEqual([info]);
});

test('every window learns how far to spread its return as the crowd grows and shrinks', async () => {
  const connect = await startSystemChannel();
  const spreadTold = ({ announcements }: Awaited<ReturnType<typeof connect>>) =>
    CC1ServerInfoPayloadSchema.parse(JSON.parse(announcements.at(-1) ?? '{}')).reconnectSpreadMs;
  const first = await connect();
  await expect.poll(() => spreadTold(first)).toBe(1_000);
  const others = await Promise.all(Array.from({ length: 49 }, () => connect()));
  await expect.poll(() => others.map(spreadTold)).toEqual(others.map(() => 1_000));
  expect(first.announcements).toHaveLength(1);

  others.push(await connect());
  await expect.poll(() => spreadTold(others.at(-1) ?? first), { timeout: 10_000 }).toBe(2_000);
  await expect.poll(() => spreadTold(first), { timeout: 10_000 }).toBe(2_000);

  for (const window of others.slice(0, 12)) window.close();
  await expect.poll(() => spreadTold(first), { timeout: 10_000 }).toBe(1_000);
}, 30_000);

test('windows that a woken brain still holds count before they join again', async () => {
  const connect = await startSystemChannel({ heldWindows: () => 120 });
  const first = await connect();
  await expect
    .poll(() => first.announcements.map((text) => JSON.parse(text).reconnectSpreadMs))
    .toEqual([4_000]);
});

test('a presence renewed without a change is only named to a window that reads renewals, and repeated to an older one', async () => {
  const connect = await startSystemChannel();
  const reader = await connect(undefined, JSON.stringify({ readsPresenceRenewals: true }));
  const older = await connect();
  const person = await connect();
  const id = person.doc.clientID;

  person.announcePresence({ user: { name: 'Ada' } });
  person.announcePresence({ user: { name: 'Ada' } });

  await expect.poll(() => older.presenceHeard).toEqual([[id], [id]]);
  await expect
    .poll(() => reader.announcements.at(-1))
    .toBe(JSON.stringify({ v: 1, ch: 'still-present', seq: 0, clients: [[id, 2]] }));
  expect(reader.presenceHeard).toEqual([[id]]);
});
