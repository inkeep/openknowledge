import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { MessageType } from '@hocuspocus/provider';
import { LINEAGE_DOC_ID_KEY, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import {
  createEncoder,
  toUint8Array,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { type MockInstance, onTestFinished, vi } from 'vitest';
import { messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { fakeCollabSockets } from '../lib/fake-collab-socket.test-helper';
import { writeRowsAsAnotherTab } from './another-tab-copy.test-helper';
import {
  clientPersistenceDbName,
  deleteCopyDatabase,
  UNKNOWN_BRANCH_SENTINEL,
} from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { readRecoveredEdits, readStoredDocument } from './recovered-edits';
import { readReplayOutboxEntry } from './replay-outbox';
import {
  cloudBrainScope,
  installWebStorageInNode,
  localBrainScope,
} from './stored-names.test-helper';

export type Host = 'desktop' | 'cloud';
type Entry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

const ACCOUNT = 'account-a';
const NAMESPACE = '/editor-windows';
const SERVER_URL = 'ws://editor-windows/collab';
const TURNS_WITHOUT_STORAGE_WORK = 60;

const acting = new AsyncLocalStorage<EditorWindow>();
const owners = new WeakMap<object, EditorWindow>();
let databaseCallingBack: string | null = null;
let storageWork = 0;
let storageWorkRunning = 0;

function transactionOf(target: object): IDBTransaction | null {
  return target instanceof IDBRequest ? target.transaction : null;
}

function ownerOf(target: object): EditorWindow | undefined {
  return owners.get(target) ?? owners.get(transactionOf(target) ?? target);
}

async function storageAtRest(): Promise<void> {
  for (let quiet = 0; quiet < TURNS_WITHOUT_STORAGE_WORK; quiet += 1) {
    const before = storageWork;
    await nextTurn();
    if (storageWork !== before || storageWorkRunning > 0) quiet = 0;
  }
}

function requestStartedOnce(
  released: Promise<void>,
  start: () => IDBOpenDBRequest,
): IDBOpenDBRequest {
  const request = {
    onsuccess: null,
    onerror: null,
    onupgradeneeded: null,
    onblocked: null,
    result: undefined,
    error: null,
    transaction: null,
  } as unknown as { -readonly [Key in keyof IDBOpenDBRequest]: IDBOpenDBRequest[Key] };
  void released.then(() => {
    const started = start();
    for (const type of ['success', 'error', 'upgradeneeded', 'blocked'] as const)
      started.addEventListener(type, () => {
        if (type !== 'blocked')
          Object.assign(request, {
            result: started.result,
            error: started.error,
            transaction: started.transaction,
          });
        (request[`on${type}`] as ((event: unknown) => void) | null)?.({ type, target: request });
      });
  });
  return request;
}

function attributeStorageToWindows(): MockInstance[] {
  const { databases, deleteDatabase, open } = indexedDB;
  const { transaction } = IDBDatabase.prototype;
  const eventTargets = Object.getPrototypeOf(IDBTransaction.prototype) as EventTarget;
  const { dispatchEvent } = eventTargets;
  const { digest } = crypto.subtle;
  return [
    vi.spyOn(indexedDB, 'open').mockImplementation((name, version) => {
      const start = () =>
        version === undefined ? open.call(indexedDB, name) : open.call(indexedDB, name, version);
      return acting.getStore()?.storageRequest('open', name, start) ?? start();
    }),
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation((name) => {
      const start = () => deleteDatabase.call(indexedDB, name);
      return acting.getStore()?.storageRequest('delete', name, start) ?? start();
    }),
    vi.spyOn(indexedDB, 'databases').mockImplementation(() => {
      const start = () => databases.call(indexedDB);
      return acting.getStore()?.storageListing(start) ?? start();
    }),
    vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      ...args
    ) {
      const started = transaction.apply(this, args);
      acting.getStore()?.transactionStarted(started);
      return started;
    }),
    vi.spyOn(eventTargets, 'dispatchEvent').mockImplementation(function (this: EventTarget, event) {
      const deliver = () => dispatchEvent.call(this, event);
      const before = databaseCallingBack;
      databaseCallingBack = transactionOf(this)?.db.name ?? null;
      try {
        return ownerOf(this)?.act(deliver) ?? deliver();
      } finally {
        databaseCallingBack = before;
      }
    }),
    vi.spyOn(crypto.subtle, 'digest').mockImplementation(async (...args) => {
      storageWorkRunning += 1;
      try {
        return await digest.apply(crypto.subtle, args);
      } finally {
        storageWorkRunning -= 1;
      }
    }),
  ];
}

export interface Stop {
  readonly reached: Promise<true>;
  readonly goOn: () => void;
}

class EditorWindow {
  readonly pool: ProviderPool;
  readonly storageSteps: string[] = [];
  private readonly stage: EditorStage;
  private readonly session = new CollaborationSession(SERVER_URL, new CollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: fakeCollabSockets().Socket },
  });
  private readonly connections = new Set<IDBDatabase>();
  private ended = false;
  private stop: { readonly isNext: () => boolean; readonly reached: () => void } | null = null;
  private released: Promise<void> = Promise.resolve();

  constructor(stage: EditorStage) {
    this.stage = stage;
    this.pool = this.act(
      () =>
        new ProviderPool(5, SERVER_URL, {
          session: this.session,
          backgroundSync: true,
          hiddenPagesStayConnected: stage.host === 'desktop',
          storageNamespace: NAMESPACE,
          storageScope: stage.scope.storageScope,
          ...(stage.host === 'cloud' ? { accountId: ACCOUNT } : {}),
        }),
    );
    this.pool.setTabIdentity({ principalId: ACCOUNT, tabSessionId: randomUUID() });
    this.pool.setExpectedServerInstanceId('server-one');
  }

  act<Result>(work: () => Result): Result {
    return acting.run(this, work);
  }

  entry(path: string): Entry {
    const entry = this.pool.peek(path);
    if (entry?.kind !== 'active') throw new Error(`${path} is not open in this window`);
    return entry;
  }

  text(path: string): string {
    return this.entry(path).provider.document.getText('source').toString();
  }

  async open(path: string, server: 'answers' | 'unreachable' = 'answers'): Promise<void> {
    this.act(() => {
      this.pool.open(path);
      this.pool.setActive(path);
      this.entry(path).observerCleanup ??= () => {};
    });
    if (server === 'answers') await this.stage.answer(this);
    else await storageAtRest();
  }

  async type(path: string, text: string): Promise<void> {
    this.act(() => {
      const source = this.entry(path).provider.document.getText('source');
      source.insert(source.length, text);
    });
    await storageAtRest();
  }

  async takeBack(path: string, text: string): Promise<void> {
    this.act(() => {
      const source = this.entry(path).provider.document.getText('source');
      source.delete(source.toString().indexOf(text), text.length);
    });
    await storageAtRest();
  }

  async hide(): Promise<void> {
    this.act(() => this.pool.flushOnHide());
    await storageAtRest();
  }

  async closeTab(path: string): Promise<void> {
    this.act(() => this.pool.closeTab(path));
    await storageAtRest();
  }

  async followMove(from = this.stage.from, to = this.stage.to): Promise<void> {
    await this.act(() => this.pool.renameAndClearPersistence(from, to));
    await storageAtRest();
  }

  stopAtStorageStep(step: number): Stop {
    return this.stopBefore((steps) => steps.length === step);
  }

  stopBefore(isNext: (steps: readonly string[]) => boolean): Stop {
    const reached = Promise.withResolvers<true>();
    const gate = Promise.withResolvers<void>();
    const from = this.storageSteps.length;
    this.released = gate.promise;
    this.stop = {
      isNext: () => isNext(this.storageSteps.slice(from)),
      reached: () => reached.resolve(true),
    };
    return { reached: reached.promise, goOn: gate.resolve };
  }

  end(): void {
    this.ended = true;
    for (const connection of this.connections) connection.close();
  }

  dispose(): void {
    this.end();
    this.act(() => this.pool.dispose());
    this.session.dispose();
  }

  storageRequest(
    action: 'open' | 'delete',
    database: string,
    start: () => IDBOpenDBRequest,
  ): IDBOpenDBRequest {
    storageWork += 1;
    if (this.ended) return requestStartedOnce(new Promise(() => {}), start);
    const isPartOfTransaction = databaseCallingBack === database;
    if (!isPartOfTransaction && this.stopsAt(`${action} ${this.stage.nameOf(database)}`))
      return requestStartedOnce(this.released, () => this.requested(start()));
    return this.requested(start());
  }

  async storageListing<Result>(start: () => Promise<Result>): Promise<Result> {
    storageWork += 1;
    if (this.ended) return new Promise(() => {});
    if (this.stopsAt('look for a database')) await this.released;
    return start();
  }

  transactionStarted(transaction: IDBTransaction): void {
    owners.set(transaction, this);
    storageWork += 1;
    storageWorkRunning += 1;
    const finished = () => {
      storageWorkRunning -= 1;
    };
    transaction.addEventListener('complete', finished);
    transaction.addEventListener('abort', finished);
  }

  private requested(request: IDBOpenDBRequest): IDBOpenDBRequest {
    owners.set(request, this);
    request.addEventListener('success', () => {
      storageWork += 1;
      if (!(request.result instanceof IDBDatabase)) return;
      owners.set(request.result, this);
      if (this.ended) request.result.close();
      else this.connections.add(request.result);
    });
    return request;
  }

  private stopsAt(step: string): boolean {
    this.storageSteps.push(step);
    if (this.stop === null || !this.stop.isNext()) return false;
    this.stop.reached();
    this.stop = null;
    return true;
  }
}

export type { EditorWindow };

export class EditorStage {
  readonly host: Host;
  readonly from = `${randomUUID()}.md`;
  readonly to = `archive/${this.from}`;
  readonly scope;
  private readonly served = new Map<string, Y.Doc>();
  private readonly windows: EditorWindow[] = [];
  private readonly connections: IDBDatabase[] = [];
  private readonly attributed: readonly MockInstance[];
  private closed = false;

  constructor(host: Host) {
    this.host = host;
    this.scope =
      host === 'cloud'
        ? {
            namespace: NAMESPACE,
            accountId: ACCOUNT,
            storageScope: cloudBrainScope(ACCOUNT, randomUUID()),
          }
        : { namespace: NAMESPACE, storageScope: localBrainScope(randomUUID()) };
    installWebStorageInNode();
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    this.attributed = attributeStorageToWindows();
    onTestFinished(() => this.close());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const window of this.windows) window.dispose();
    for (const connection of this.connections) connection.close();
    for (const page of this.served.values()) page.destroy();
    vi.useRealTimers();
    for (const patch of this.attributed) patch.mockRestore();
  }

  nameOf(database: string): string {
    const place = database.includes(encodeURIComponent(this.to)) ? 'new' : 'old';
    if (database.includes('ydoc-v1')) return `the copy at the ${place} place`;
    if (database.includes('replay-outbox-v1')) return `the queue at the ${place} place`;
    return 'the recovery copies';
  }

  window(): EditorWindow {
    const window = new EditorWindow(this);
    this.windows.push(window);
    return window;
  }

  serve(path: string, text: string, lineage: string): void {
    const page = new Y.Doc();
    page.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, lineage);
    page.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, `id-of-${lineage}`);
    page.getText('source').insert(0, text);
    this.served.set(path, page);
  }

  markMovedOnServer(): Uint8Array {
    const page = this.servedAt(this.from);
    const before = Y.encodeStateVector(page);
    page.getMap('lifecycle').set('status', 'renamed');
    return Y.encodeStateAsUpdate(page, before);
  }

  moveOnServer(from = this.from, to = this.to): void {
    const page = this.servedAt(from);
    this.served.delete(from);
    this.served.set(to, page);
  }

  takeTypingFrom(window: EditorWindow, path = this.to): void {
    const { document } = window.entry(path).provider;
    Y.applyUpdate(this.servedAt(path), Y.encodeStateAsUpdate(document));
  }

  private servedAt(path: string): Y.Doc {
    const page = this.served.get(path);
    if (page === undefined) throw new Error(`the server has no page at ${path}`);
    return page;
  }

  async deliverToOldPlace(window: EditorWindow, update: Uint8Array): Promise<void> {
    this.receive(window, window.entry(this.from), messageYjsUpdate, update);
    await storageAtRest();
  }

  async answer(window: EditorWindow): Promise<void> {
    do await storageAtRest();
    while (this.answerPagesWaiting(window));
  }

  async storedAt(documentPath: string): Promise<{ copy: string | null; queue: string | null }> {
    const key = { ...this.scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath };
    const stored = await readStoredDocument(key);
    const name = this.copyNameOf(documentPath);
    const copyExists = (await indexedDB.databases()).some((database) => database.name === name);
    const queued = await readReplayOutboxEntry(key);
    const queuedPage = new Y.Doc();
    if (queued !== null) Y.applyUpdate(queuedPage, queued.fullState);
    const found = {
      copy: copyExists ? (stored?.document.getText('source').toString() ?? '') : null,
      queue: queued === null ? null : queuedPage.getText('source').toString(),
    };
    stored?.document.destroy();
    queuedPage.destroy();
    return found;
  }

  async replaceCopyWithOneJustMade(documentPath: string): Promise<void> {
    const name = this.copyNameOf(documentPath);
    await deleteCopyDatabase(name);
    await writeRowsAsAnotherTab(name, []);
  }

  connectionToCopy(documentPath: string): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.copyNameOf(documentPath));
      request.onsuccess = () => {
        this.connections.push(request.result);
        resolve(request.result);
      };
      request.onerror = () => reject(request.error);
    });
  }

  private copyNameOf(documentPath: string) {
    const name = clientPersistenceDbName({
      storageScope: this.scope.storageScope,
      branch: UNKNOWN_BRANCH_SENTINEL,
      documentPath,
    });
    if (name === undefined) throw new Error('the stage has no storage');
    return name;
  }

  async recoveryCopies(): Promise<string[]> {
    return (await readRecoveredEdits(this.scope)).map(({ markdown }) => markdown);
  }

  private answerPagesWaiting(window: EditorWindow): boolean {
    let answered = false;
    for (const [path, entry] of Array.from(window.pool.entries)) {
      const page = this.served.get(path);
      if (page === undefined || entry.kind !== 'active') continue;
      if (!entry.provider.isAttached || entry.provider.synced) continue;
      entry.observerCleanup ??= () => {};
      const { token } = entry.provider.configuration;
      const claim = JSON.parse(typeof token === 'function' ? String(token()) : String(token));
      const claimed = claim.expectedDocLineageEpoch;
      if (claimed !== undefined && claimed !== page.getMap('lifecycle').get(LINEAGE_EPOCH_KEY))
        window.act(() => entry.provider.permissionDeniedHandler('doc-lineage-mismatch'));
      else {
        this.receive(window, entry, messageYjsSyncStep2, Y.encodeStateAsUpdate(page));
        window.act(() => {
          entry.provider.synced = true;
          if (this.host === 'desktop') window.pool.observeDiskAck(path, Y.encodeStateVector(page));
        });
      }
      answered = true;
    }
    return answered;
  }

  private receive(window: EditorWindow, entry: Entry, kind: number, update: Uint8Array): void {
    const message = createEncoder();
    writeVarString(message, entry.provider.effectiveName);
    writeVarUint(message, MessageType.Sync);
    writeVarUint(message, kind);
    writeVarUint8Array(message, update);
    const data = toUint8Array(message).buffer as ArrayBuffer;
    window.act(() => entry.provider.onMessage(new MessageEvent('message', { data })));
  }
}
