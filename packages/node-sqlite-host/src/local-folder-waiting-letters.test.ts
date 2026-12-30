import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
} from '@hocuspocus/provider';
import { waitWithinTestBudget } from '@inkeep/openknowledge-server/testing';
import { expect, onTestFinished, test, vi } from 'vitest';
import { messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';

const WAIT = { timeoutMs: 15_000 };

async function openWindow() {
  const sandbox = await makeFolderHostSandbox(
    { 'page.md': 'Start\n', 'other.md': 'Other\n' },
    'ok-waiting-letters-',
  );
  onTestFinished(() => sandbox.close());
  const host = await sandbox.start({ shutdownTimeoutMs: WAIT.timeoutMs });
  await host.opening;
  const { hocuspocus } = host.runtime;
  const windowClosed = Promise.withResolvers<void>();
  const connect = hocuspocus.handleConnection.bind(hocuspocus);
  hocuspocus.handleConnection = (...args) => {
    const client = connect(...args);
    const close = client.handleClose.bind(client);
    client.handleClose = (event) => {
      close(event);
      windowClosed.resolve();
    };
    return client;
  };
  const socket = new HocuspocusProviderWebsocket({
    url: `${host.url.replace('http:', 'ws:')}/collab`,
  });
  onTestFinished(() => socket.destroy());
  const open = async (name: string) => {
    const document = new Y.Doc();
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      websocketProvider: socket,
      name,
      document,
    });
    provider.attach();
    onTestFinished(() => provider.destroy());
    await waitWithinTestBudget(
      `${name} to open and its handshake to be confirmed`,
      () => provider.isSynced && provider.unsyncedChanges === 0,
      WAIT,
    );
    return { document, provider };
  };
  return { host, hocuspocus, sandbox, socket, open, windowClosed: windowClosed.promise };
}

test.for(['stays open', 'closes', 'is open when the server stops'])(
  'letters that wait behind another are stored as one edit when their window %s',
  async (what) => {
    const { host, hocuspocus, sandbox, socket, open, windowClosed } = await openWindow();
    const { document, provider } = await open('page.md');
    const firstIsHeld = Promise.withResolvers<void>();
    const letGo = Promise.withResolvers<void>();
    const edits: number[] = [];
    hocuspocus.configuration.extensions.unshift({
      async beforeSync({ documentName, type, payload }) {
        if (documentName !== 'page.md' || type !== messageYjsUpdate) return;
        edits.push(payload.byteLength);
        firstIsHeld.resolve();
        await letGo.promise;
      },
    });

    const source = document.getText('source');
    for (const letter of 'abcdef') source.insert(source.length - 1, letter);
    await firstIsHeld.promise;
    await open('other.md');
    expect(edits).toHaveLength(1);
    if (what === 'closes') {
      socket.shouldConnect = false;
      socket.webSocket?.close();
      await windowClosed;
      const page = hocuspocus.documents.get('page.md');
      if (page !== undefined) await hocuspocus.unloadDocument(page);
    }
    if (what === 'is open when the server stops') {
      const storing = vi.spyOn(host.runtime, 'settleReceivedEdits');
      const stopped = host.close();
      await Promise.race([
        stopped,
        vi.waitFor(() => expect(storing).toHaveBeenCalled(), WAIT.timeoutMs),
      ]);
      letGo.resolve();
      await stopped;
      await sandbox.start();
    }
    letGo.resolve();

    await vi.waitFor(
      async () =>
        expect(await readFile(join(sandbox.folder, 'page.md'), 'utf8')).toBe('Startabcdef\n'),
      WAIT.timeoutMs,
    );
    expect(edits).toHaveLength(2);
    if (what === 'stays open')
      await waitWithinTestBudget(
        'every letter to be confirmed',
        () => provider.unsyncedChanges === 0,
        WAIT,
      );
  },
);

test('an edit that is never stored holds up a stop for only a part of its time, and stays unconfirmed', async () => {
  const { host, hocuspocus, socket, open } = await openWindow();
  const { document, provider } = await open('page.md');
  const isHeld = Promise.withResolvers<void>();
  const letGo = Promise.withResolvers<void>();
  onTestFinished(() => letGo.resolve());
  hocuspocus.configuration.extensions.unshift({
    async beforeSync({ type }) {
      if (type !== messageYjsUpdate) return;
      isHeld.resolve();
      await letGo.promise;
    },
  });
  document.getText('source').insert(0, 'a');
  await isHeld.promise;
  socket.shouldConnect = false;

  const stopped = host.close();
  await waitWithinTestBudget(
    'the window to lose its server',
    () => socket.status === WebSocketStatus.Disconnected,
    { timeoutMs: WAIT.timeoutMs / 2 },
  );

  expect(provider.unsyncedChanges).toBe(1);
  letGo.resolve();
  await stopped;
});
