import type { HocuspocusProvider } from '@hocuspocus/provider';
import { afterEach, vi } from 'vitest';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import type * as Y from 'yjs';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { fakeCollabSockets } from '../lib/fake-collab-socket.test-helper';
import type { createClientPersistence } from './client-persistence';
import {
  type ClientRemovalReconciliationPorts,
  createClientRemovalReconciler,
} from './client-removal-reconciliation';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits } from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import { deliver, serverReceiptFrame, serverSyncFrame } from './server-frames.test-helper';
import { cloudBrainScope } from './stored-names.test-helper';

export const pools: ProviderPool[] = [];

export const wireSessions = new WeakMap<
  HocuspocusProvider['configuration']['websocketProvider'],
  ReturnType<typeof fakeCollabSockets>
>();

export const scope = {
  namespace: '/projects/offline-test',
  accountId: 'account-a',
  storageScope: cloudBrainScope('account-a'),
};

const SYNC_KINDS = {
  [messageYjsSyncStep1]: 'stateVector',
  [messageYjsSyncStep2]: 'snapshot',
  [messageYjsUpdate]: 'update',
} as const;

function send(provider: HocuspocusProvider, frame: Uint8Array<ArrayBuffer>) {
  const transport = wireSessions.get(provider.configuration.websocketProvider);
  if (transport === undefined) deliver(provider, frame);
  else transport.latest().receive(frame.buffer);
}

function addressOf(provider: HocuspocusProvider, name: string) {
  return wireSessions.has(provider.configuration.websocketProvider) ? provider.effectiveName : name;
}

export function receiveServerUpdate(
  provider: HocuspocusProvider,
  name: string,
  update: Uint8Array,
  kind: keyof typeof SYNC_KINDS = messageYjsSyncStep2,
) {
  send(provider, serverSyncFrame(addressOf(provider, name), SYNC_KINDS[kind], update));
}

export function receiveAcknowledgement(provider: HocuspocusProvider, name: string) {
  send(provider, serverReceiptFrame(addressOf(provider, name)));
}

export function makePool(
  instance: string | null = 'server-one',
  accountId: string | null = scope.accountId,
  persistenceFactory?: typeof createClientPersistence,
  wire = false,
) {
  const transport = wire ? fakeCollabSockets() : null;
  const session =
    transport === null
      ? undefined
      : new CollaborationSession('ws://localhost:1/collab', new CollaborationLifecycle(), {
          websocket: { WebSocketPolyfill: transport.Socket },
        });
  if (session !== undefined && transport !== null) wireSessions.set(session.websocket, transport);
  const pool = new ProviderPool(3, 'ws://localhost:1/collab', {
    storageNamespace: scope.namespace,
    accountId: accountId ?? undefined,
    persistenceFactory,
    session,
  });
  if (session !== undefined) {
    const dispose = pool.dispose.bind(pool);
    pool.dispose = () => {
      dispose();
      session.dispose();
    };
  }
  pools.push(pool);
  pool.setExpectedServerInstanceId(instance);
  return pool;
}

export function edits() {
  return readRecoveredEdits(scope);
}

export function reconciler(pool: ProviderPool) {
  const noop = () => {};
  const ports: ClientRemovalReconciliationPorts = {
    captureRenameSnapshots: noop,
    beginAuthRenameFocus: () => null,
    cancelRenameFocus: noop,
    getActivePoolPath: () => pool.getActivePath(),
    focusedPaneShows: () => true,
    hasPooledDocument: (name) => pool.has(name),
    closeAndClear: (name, reason) => pool.closeAndClearPersistence(name, false, reason),
    renameAndClear: (from, to) => pool.renameAndClearPersistence(from, to),
    renamePendingDraft: (from, to, retarget) => pool.renamePendingDraft(from, to, retarget),
    discardPendingDraft: (name) => pool.discardPendingDraft(name),
    openAndActivate: (name) => {
      pool.open(name);
      pool.setActive(name);
    },
    remapTabs: noop,
    closeTabs: noop,
    currentTabMountKey: () => undefined,
    arrivedChangeActivation: () => 'automatic',
    removeDocumentTab: noop,
    isSkillRelocating: () => false,
    clearActiveTargetForRemoval: noop,
    navigateToDocument: noop,
    announceFollowedRename: noop,
    navigateHome: noop,
  };
  return createClientRemovalReconciler(ports);
}

export function closePoolsAfterEach(): void {
  afterEach(async () => {
    for (const pool of pools.splice(0)) {
      await pool.prepareForNavigation().catch(() => {});
      for (const documentPath of pool.entries.keys())
        await pool.closeAndClearPersistence(documentPath).catch(() => {});
      pool.dispose();
    }
    vi.restoreAllMocks();
    vi.mocked(showRecoveredEdit).mockClear();
  });
}

export async function waitForPageReplay(pool: ProviderPool, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const settled = Promise.withResolvers<void>();
  const stop = () => settled.reject(signal?.reason);
  const check = () => {
    if (!pool.hasPendingReplay()) settled.resolve();
  };
  const unsubscribe = pool.addUnsyncedWorkListener(check);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    check();
    await settled.promise;
  } finally {
    unsubscribe();
    signal?.removeEventListener('abort', stop);
  }
}

export function surfacesOf(doc: Y.Doc): { source: string; fragment: string } {
  return {
    source: doc.getText('source').toString(),
    fragment: doc.getXmlFragment('default').toString(),
  };
}
