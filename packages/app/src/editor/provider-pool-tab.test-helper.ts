import { randomUUID } from 'node:crypto';
import type { ScopedStorageScope } from '@inkeep/openknowledge-core/names';
import { parseHocuspocusAuthToken } from '@inkeep/openknowledge-server';
import { expect, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { isCloudHost } from '../lib/brain-capabilities';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { type FakeCollabSocket, fakeCollabSockets } from '../lib/fake-collab-socket.test-helper';
import type { ClientPersistenceProvider } from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { type RecoveryScope, readRecoveredEdits } from './recovered-edits';
import { editsBeingKeptSettled } from './recovery-failure';
import {
  deliver,
  receivePageFromServer,
  serverCloseFrame,
  serverPage,
  serverReceiptFrame,
  serverRefusalFrame,
} from './server-frames.test-helper';
import { localBrainScope } from './stored-names.test-helper';

const URL = 'ws://localhost:1/collab';
const SOON = { interval: 5, timeout: 5_000 };

export type OpenPage = Extract<ReturnType<ProviderPool['open']>, { kind: 'active' }>;

interface TabBrain {
  readonly storageNamespace: string;
  readonly storageScope: ScopedStorageScope;
}

type TabOptions = Omit<
  NonNullable<ConstructorParameters<typeof ProviderPool>[2]>,
  keyof TabBrain | 'accountId' | 'session'
> & {
  readonly brain?: TabBrain;
  readonly server?: string | null;
};

export interface Tab {
  readonly pool: ProviderPool;
  readonly brain: TabBrain;
  readonly scope: RecoveryScope;
  readonly keepsCopies: boolean;
  readonly socket: () => FakeCollabSocket;
}

export function showCloudBrain(): void {
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      location: { pathname: '/acme/notes' },
      CustomEvent,
      Event,
    }),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  expect(isCloudHost()).toBe(true);
}

export function brainOnThisComputer(): TabBrain {
  const id = randomUUID();
  return { storageNamespace: `/projects/${id}`, storageScope: localBrainScope(id) };
}

export function openTab({
  brain = brainOnThisComputer(),
  server = 'server-one',
  ...options
}: TabOptions = {}): Tab {
  const sockets = fakeCollabSockets();
  const session = new CollaborationSession(URL, new CollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: sockets.Socket },
  });
  const pool = new ProviderPool(3, URL, { ...options, ...brain, session });
  onTestFinished(() => {
    if (!pool.isDisposed) pool.dispose();
    session.dispose();
  });
  if (server !== null) pool.setExpectedServerInstanceId(server);
  return {
    pool,
    brain,
    scope: { namespace: brain.storageNamespace, storageScope: brain.storageScope },
    keepsCopies: server !== null,
    socket: sockets.latest,
  };
}

export function showPage(tab: Tab, documentPath = `${randomUUID()}.md`): OpenPage {
  const entry = tab.pool.open(documentPath);
  if (entry?.kind !== 'active') throw new Error(`Expected ${documentPath} to open`);
  tab.pool.setActive(documentPath);
  return entry;
}

async function connect(tab: Tab, page: OpenPage): Promise<void> {
  const socket = await vi.waitFor(tab.socket, SOON);
  if (socket.readyState === 0) socket.open();
  await vi.waitFor(() => expect(page.provider.unsyncedChanges).toBeGreaterThan(0), SOON);
}

export async function reconnect(tab: Tab, page: OpenPage): Promise<void> {
  const server = new Y.Doc();
  Y.applyUpdate(server, Y.encodeStateAsUpdate(page.provider.document));
  void tab.pool.session.websocket.connect();
  await connect(tab, page);
  receivePageFromServer(page.provider, server);
}

export function loseConnection(tab: Tab): void {
  tab.socket().closeFromServer(1006, '');
}

export async function localCopyOf(page: OpenPage): Promise<ClientPersistenceProvider> {
  const copy = await vi.waitFor(() => {
    if (page.persistence === null) throw new Error(`${page.documentPath} has no local copy`);
    return page.persistence;
  }, SOON);
  await copy.whenSynced;
  return copy;
}

export function reopened(tab: Tab, page: OpenPage): Promise<OpenPage> {
  return vi.waitFor(() => {
    const current = tab.pool.entries.get(page.documentPath);
    if (current?.kind !== 'active' || current === page)
      throw new Error(`${page.documentPath} has not opened again`);
    return current;
  }, SOON);
}

export async function openLoadingPage(tab: Tab, documentPath?: string): Promise<OpenPage> {
  const page = showPage(tab, documentPath);
  await connect(tab, page);
  return page;
}

export async function openSavedPage(
  tab: Tab,
  {
    documentPath,
    text = 'Saved text.',
    server = serverPage(text),
  }: { documentPath?: string; text?: string; server?: Y.Doc } = {},
): Promise<OpenPage> {
  const page = await openLoadingPage(tab, documentPath);
  receivePageFromServer(page.provider, server);
  if (tab.keepsCopies) await localCopyOf(page);
  return page;
}

export async function leave({ pool }: Tab): Promise<void> {
  const copies = [...pool.entries.values()].flatMap(({ persistence }) => persistence ?? []);
  const stores = copies.map((copy) => vi.spyOn(copy, 'storeUpdate'));
  const closes = copies.map((copy) => vi.spyOn(copy, 'destroy'));
  pool.dispose();
  await vi.waitFor(() => {
    for (const close of closes) expect(close).toHaveBeenCalled();
  }, SOON);
  await Promise.all([...stores, ...closes].flatMap(({ mock }) => mock.results.map((r) => r.value)));
}

export async function openSavedCopy(
  options: TabOptions = {},
  server = serverPage('Saved text.'),
): Promise<{ tab: Tab; page: OpenPage }> {
  const brain = options.brain ?? brainOnThisComputer();
  const earlier = openTab({ brain });
  const saved = await openSavedPage(earlier, { server });
  await leave(earlier);
  const tab = openTab({ ...options, brain });
  const page = await openLoadingPage(tab, saved.documentPath);
  await localCopyOf(page);
  expect(textOf(page)).toBe(server.getText('source').toString());
  return { tab, page };
}

export function type(page: OpenPage, text: string): void {
  page.provider.document.getText('source').insert(0, text);
}

export function textOf(page: OpenPage): string {
  return page.provider.document.getText('source').toString();
}

export async function textKeptOnDevice({ brain }: Tab, { documentPath }: OpenPage) {
  const tab = openTab({ brain });
  const page = showPage(tab, documentPath);
  await localCopyOf(page);
  return textOf(page);
}

export async function claimOf(page: OpenPage) {
  const claim = parseHocuspocusAuthToken(await page.provider.getToken());
  if (claim === undefined) throw new Error('Expected the server to read the claim');
  return claim;
}

export function saveOnServer(tab: Tab, page: OpenPage): void {
  for (let sent = page.provider.unsyncedChanges; sent > 0; sent -= 1)
    tab.socket().receive(serverReceiptFrame(page.provider.effectiveName));
  expect(page.provider.unsyncedChanges).toBe(0);
}

export function refuse(page: OpenPage, reason: string): void {
  deliver(page.provider, serverRefusalFrame(page.provider.effectiveName, reason));
}

export function closeFromServer(page: OpenPage, reason: string): void {
  deliver(page.provider, serverCloseFrame(page.provider.effectiveName, reason));
}

export async function recoveredCopies(tab: Tab, page: OpenPage) {
  await editsBeingKeptSettled();
  return (await readRecoveredEdits(tab.scope))
    .filter((edit) => edit.documentPath === page.documentPath)
    .map(({ markdown, reason }) => ({ markdown, reason }));
}
