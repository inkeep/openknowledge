import assert from 'node:assert/strict';
import { Hocuspocus } from '@hocuspocus/server';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { listenBrainCollab } from '../../../server/src/brain-collab.test-helper';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { createConnectivityRetry } from '../lib/connectivity-retry';
import { noteServerLost } from '../lib/server-reachability';
import { SyncPageOpenError, SyncPageSizeError } from './document-refusals';
import { ProviderPool } from './provider-pool';
import { getSyncTimeoutMs, syncPromise } from './sync-promise';

test('the first recovery attempt opens the selected uncached document on the reconnected socket', {
  timeout: 2 * getSyncTimeoutMs(),
}, async ({ onTestFinished }) => {
  const target = 'uncached';
  const content = 'Selected while disconnected';
  const server = new Hocuspocus({
    quiet: true,
    async onLoadDocument({ documentName, document }) {
      if (documentName === target) document.getText('source').insert(0, content);
    },
  });
  const listener = await listenBrainCollab((socket, request) =>
    server.handleConnection(socket, request),
  );
  onTestFinished(() => listener.close());
  onTestFinished(noteServerLost);
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      Event,
      CustomEvent,
      location: new URL(`http://127.0.0.1:${listener.port}/workspace/brain`),
    }),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });

  let beforeSocketOpen: (() => void) | undefined;
  class Socket extends WebSocket {
    constructor(url: string) {
      super(url);
      this.once('open', () => beforeSocketOpen?.());
    }
  }
  const session = new CollaborationSession(
    `ws://127.0.0.1:${listener.port}`,
    new CollaborationLifecycle(),
    {
      websocket: { WebSocketPolyfill: Socket },
    },
  );
  onTestFinished(() => session.dispose());
  const pool = new ProviderPool(2, { session, hiddenPagesStayConnected: false });
  onTestFinished(() => pool.dispose());
  pool.setActivityPaths(new Set(['control', target]));
  const control = pool.open('control');
  assert(control);
  await syncPromise('control', control.provider);

  const disconnected = Promise.withResolvers<void>();
  session.websocket.on('disconnect', () => disconnected.resolve());
  session.websocket.disconnect();
  await disconnected.promise;
  const previous = pool.open(target);
  assert(previous);
  pool.setActive(target);
  expect(previous.provider.synced).toBe(false);

  const opened = Promise.withResolvers<string>();
  const retry = createConnectivityRetry(() => {
    pool.recycle(target);
    const current = pool.getActive();
    if (current?.documentPath !== target) {
      opened.reject(new Error('The selected document is no longer active'));
      return;
    }
    opened.resolve(
      syncPromise(target, current.provider).then(() =>
        current.provider.document.getText('source').toString(),
      ),
    );
  });
  onTestFinished(retry.dispose);
  beforeSocketOpen = retry.failed;

  await expect(opened.promise).resolves.toBe(content);
  await expect
    .poll(() => pool.documentPathsUncommitted(), { timeout: getSyncTimeoutMs() })
    .toEqual([]);
});

test.for([
  {
    when: 'on reconnecting',
    refusedWith: COLLABORATION_REJECTION.documentOpenTooLarge,
    PanelError: SyncPageSizeError,
  },
  {
    when: 'at its first sync',
    refusedWith: COLLABORATION_REJECTION.documentOpenFailed,
    PanelError: SyncPageOpenError,
  },
])(
  'trying again opens a page refused $when whose unsent words are only in memory',
  { timeout: 2 * getSyncTimeoutMs() },
  async ({ when, refusedWith, PanelError }, { onTestFinished }) => {
    const target = 'refused';
    let refusing = when === 'at its first sync';
    let refusals = 0;
    const server = new Hocuspocus({
      quiet: true,
      async onAuthenticate() {
        if (!refusing) return;
        refusals += 1;
        throw Object.assign(new Error('refused'), { reason: refusedWith });
      },
    });
    const listener = await listenBrainCollab((socket, request) =>
      server.handleConnection(socket, request),
    );
    onTestFinished(() => listener.close());
    const session = new CollaborationSession(
      `ws://127.0.0.1:${listener.port}`,
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    onTestFinished(() => session.dispose());
    const pool = new ProviderPool(2, { session, hiddenPagesStayConnected: false });
    onTestFinished(() => pool.dispose());
    pool.setActivityPaths(new Set([target]));
    const page = pool.open(target);
    assert(page);
    pool.setActive(target);
    const opened = syncPromise(target, page.provider);
    const words = page.provider.document.getText('source');
    if (refusing) {
      words.insert(0, 'My words');
      await expect(opened).rejects.toBeInstanceOf(PanelError);
    } else {
      await opened;
      refusing = true;
      const disconnected = Promise.withResolvers<void>();
      session.websocket.on('disconnect', () => disconnected.resolve());
      session.websocket.disconnect();
      await disconnected.promise;
      words.insert(0, 'My words');
      void session.websocket.connect();
    }
    await expect
      .poll(() => page.collaborationError, { timeout: getSyncTimeoutMs() })
      .toBeInstanceOf(PanelError);

    const tryAgain = async () => {
      pool.recycle(target);
      const shown = pool.getActive();
      assert(shown);
      expect(shown.collaborationError).toBeUndefined();
      await syncPromise(target, shown.provider);
      return shown;
    };
    refusals = 0;
    await expect(tryAgain()).rejects.toBeInstanceOf(PanelError);
    expect(refusals).toBe(1);
    expect(pool.getActive()?.collaborationError).toBeInstanceOf(PanelError);

    refusing = false;
    const reopened = await tryAgain();
    expect(reopened.collaborationError).toBeUndefined();
    expect(reopened.provider.document.getText('source').toString()).toBe('My words');
    await expect
      .poll(() => server.documents.get(target)?.getText('source').toString(), {
        timeout: getSyncTimeoutMs(),
      })
      .toBe('My words');
  },
);
