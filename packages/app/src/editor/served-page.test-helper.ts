import { MessageType } from '@hocuspocus/provider';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { createDecoder, readVarString, readVarUint, readVarUint8Array } from 'lib0/decoding';
import { expect, onTestFinished, vi } from 'vitest';
import { messageYjsSyncStep1 } from 'y-protocols/sync';
import * as Y from 'yjs';
import { switchBrainScope } from '../lib/brain-scope';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { type FakeCollabSocket, fakeCollabSockets } from '../lib/fake-collab-socket.test-helper';
import { readCopyRows, writeRowsAsAnotherTab } from './another-tab-copy.test-helper';
import {
  clientPersistenceDbName,
  createClientPersistence,
  peekStoredLineageEpoch,
  UNKNOWN_BRANCH_SENTINEL,
} from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { type RecoveredEdit, readRecoveredEdits, removeRecoveredEdit } from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import { editsBeingKeptSettled } from './recovery-failure';
import {
  serverAuthenticationFrame,
  serverCloseFrame,
  serverReceiptFrame,
  serverRefusalFrame,
  serverSyncFrame,
} from './server-frames.test-helper';
import { cloudBrainScope, localBrainScope } from './stored-names.test-helper';

const COLLAB_URL = 'ws://localhost:1/collab';
const ACCOUNT = 'account-a';
const NAMESPACE = '/projects/served-page';

const BRAINS = {
  cloud: {
    options: { accountId: ACCOUNT, storageNamespace: NAMESPACE },
    scope: {
      namespace: NAMESPACE,
      accountId: ACCOUNT,
      storageScope: cloudBrainScope(ACCOUNT),
    },
  },
  'this computer': {
    options: {},
    scope: { namespace: null, storageScope: localBrainScope() },
  },
};

export type BrainPlace = keyof typeof BRAINS;

type ActiveEntry = Extract<NonNullable<ReturnType<ProviderPool['open']>>, { kind: 'active' }>;

interface WindowFrame {
  readonly address: string;
  readonly type: number;
  readonly sync?: number;
  readonly claimedLineage?: string;
  readonly payload: Uint8Array;
}

function readWindowFrame(bytes: Uint8Array): WindowFrame {
  const decoder = createDecoder(bytes);
  const address = readVarString(decoder);
  const type = readVarUint(decoder);
  const payload = new Uint8Array();
  if (type === MessageType.Auth) {
    readVarUint(decoder);
    const claim: { expectedDocLineageEpoch?: string } = JSON.parse(readVarString(decoder));
    return { address, type, claimedLineage: claim.expectedDocLineageEpoch, payload };
  }
  if (type !== MessageType.Sync) return { address, type, payload };
  return { address, type, sync: readVarUint(decoder), payload: readVarUint8Array(decoder) };
}

function isEdit({ sync }: WindowFrame): boolean {
  return sync !== undefined && sync !== messageYjsSyncStep1;
}

export const soon = (check: () => void | Promise<void>) =>
  vi.waitFor(check, { interval: 1, timeout: 5_000 });

const WRITES_TO_THE_COPY = [
  'storeUpdate',
  'recordServerSnapshot',
  'recordConfirmedServerState',
  'flushFullState',
  'destroy',
] as const;

type EditFate = 'answered' | 'unanswered' | 'refused';

export class PageServer {
  page: Y.Doc;
  private readonly sockets: ReturnType<typeof fakeCollabSockets>;
  private readonly inbox: WindowFrame[] = [];
  private readonly subscriptions = new Set<string>();
  private socket: FakeCollabSocket | undefined;
  private read = 0;
  private heard = true;
  private asked = 0;

  constructor(sockets: ReturnType<typeof fakeCollabSockets>) {
    this.sockets = sockets;
    this.page = this.newPage('lineage-one');
  }

  private get lineage(): unknown {
    return this.page.getMap('lifecycle').get(LINEAGE_EPOCH_KEY);
  }

  private newPage(lineage: string): Y.Doc {
    const page = new Y.Doc();
    page.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, lineage);
    page.on('update', (update: Uint8Array) => {
      if (!this.heard || this.subscriptions.size === 0) return;
      this.collect();
      for (const address of this.subscriptions)
        this.send(serverSyncFrame(address, 'update', update));
    });
    onTestFinished(() => page.destroy());
    return page;
  }

  replacesPage(text: string): void {
    this.subscriptions.clear();
    this.page = this.newPage('lineage-two');
    writeInBothViews(this.page, text);
  }

  turnsAway(reason: string): void {
    this.collect();
    for (const address of this.subscriptions) {
      this.subscriptions.delete(address);
      this.send(serverRefusalFrame(address, reason));
    }
  }

  send(frame: Uint8Array<ArrayBuffer>): void {
    this.sockets.latest().receive(frame.buffer);
  }

  private collect(): void {
    const socket = this.sockets.latest();
    if (socket !== this.socket) {
      this.socket = socket;
      this.read = 0;
      this.inbox.length = 0;
      this.subscriptions.clear();
    }
    for (const bytes of socket.sent.slice(this.read)) {
      if (!(bytes instanceof Uint8Array) || bytes.length <= 1) continue;
      const frame = readWindowFrame(bytes);
      if (frame.type === MessageType.Auth) this.asked += 1;
      this.inbox.push(frame);
    }
    this.read = socket.sent.length;
  }

  private next(takingEdits: boolean): WindowFrame | undefined {
    this.collect();
    const index = this.inbox.findIndex(
      ({ address, type }) => type === MessageType.Auth || this.subscriptions.has(address),
    );
    const frame = this.inbox[index];
    if (frame === undefined || (!takingEdits && isEdit(frame))) return undefined;
    this.inbox.splice(index, 1);
    return frame;
  }

  timesAsked(): number {
    this.collect();
    return this.asked;
  }

  async whenAsked(address: string): Promise<void> {
    await soon(() => {
      this.collect();
      expect(
        this.inbox.some((frame) => frame.address === address && frame.sync === messageYjsSyncStep1),
      ).toBe(true);
    });
  }

  answers(): void {
    this.handle('answered', 0);
  }

  takes(edits = Number.POSITIVE_INFINITY): void {
    this.handle('answered', edits);
  }

  takesWithoutAnswering(): void {
    this.handle('unanswered', Number.POSITIVE_INFINITY);
  }

  refuses(): void {
    this.handle('refused', Number.POSITIVE_INFINITY);
  }

  private handle(fate: EditFate, edits: number): void {
    let left = edits;
    for (let frame = this.next(left > 0); frame !== undefined; frame = this.next(left > 0)) {
      const { address, type, sync, payload } = frame;
      if (type === MessageType.Auth) {
        if ((frame.claimedLineage ?? this.lineage) === this.lineage) {
          this.subscriptions.add(address);
          this.send(serverAuthenticationFrame(address, 'read-write'));
        } else this.send(serverRefusalFrame(address, 'doc-lineage-mismatch'));
      } else if (type === MessageType.CLOSE) this.subscriptions.delete(address);
      else if (sync === messageYjsSyncStep1) {
        this.send(serverSyncFrame(address, 'stateVector', Y.encodeStateVector(this.page)));
        this.send(serverSyncFrame(address, 'snapshot', Y.encodeStateAsUpdate(this.page, payload)));
      } else if (sync !== undefined) {
        left -= 1;
        this.receive(address, payload, fate);
      }
    }
    if (Number.isFinite(left)) expect(left).toBe(0);
  }

  private receive(address: string, update: Uint8Array, fate: EditFate): void {
    if (fate !== 'refused') {
      this.heard = fate === 'answered';
      Y.applyUpdate(this.page, update);
      this.heard = true;
    }
    if (fate !== 'unanswered') this.send(serverReceiptFrame(address, fate === 'answered'));
  }

  saves({ pool, name }: Pick<ServedPage, 'pool' | 'name'>): void {
    pool.observeDiskAck(name, Y.encodeStateVector(this.page));
  }

  closesPage(reason: string): void {
    this.collect();
    for (const address of this.subscriptions) {
      this.subscriptions.delete(address);
      this.send(serverCloseFrame(address, reason));
    }
  }
}

export function writeInBothViews(page: Y.Doc, text: string): void {
  page.transact(() => {
    page.getText('source').insert(0, `${text}\n`);
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText(text)]);
    page.getXmlFragment('default').insert(0, [paragraph]);
  });
}

export function paragraphOf(page: Y.Doc): Y.XmlText {
  const paragraph = page.getXmlFragment('default').get(0);
  if (!(paragraph instanceof Y.XmlElement)) throw new Error('Expected a paragraph');
  const text = paragraph.get(0);
  if (!(text instanceof Y.XmlText)) throw new Error('Expected the text of the paragraph');
  return text;
}

export class ServedPage {
  readonly brain: BrainPlace;
  readonly name: string;
  readonly copyName: string;
  readonly server: PageServer;
  readonly pool: ProviderPool;
  private readonly writes: Promise<unknown>[] = [];
  private readonly scope: (typeof BRAINS)[BrainPlace]['scope'];
  private readonly sockets = fakeCollabSockets();
  whileNextCopyLoads: () => void = () => {};
  private lookup: Promise<void> = Promise.resolve();

  constructor(
    brain: BrainPlace,
    holds: (page: Y.Doc) => void = (page) => writeInBothViews(page, 'Saved.'),
    name = `${crypto.randomUUID()}.md`,
  ) {
    const { options, scope } = BRAINS[brain];
    this.brain = brain;
    this.name = name;
    this.scope = scope;
    this.copyName =
      clientPersistenceDbName({
        storageScope: scope.storageScope,
        branch: UNKNOWN_BRANCH_SENTINEL,
        documentPath: name,
      }) ?? expect.unreachable('a brain names its copies');
    this.server = new PageServer(this.sockets);
    holds(this.server.page);
    const session = new CollaborationSession(COLLAB_URL, new CollaborationLifecycle(), {
      websocket: { WebSocketPolyfill: this.sockets.Socket },
    });
    this.pool = new ProviderPool(3, COLLAB_URL, {
      ...options,
      session,
      persistenceFactory: (args) => {
        const persistence = createClientPersistence(args);
        for (const method of WRITES_TO_THE_COPY) this.track(persistence, method);
        queueMicrotask(this.whileNextCopyLoads);
        this.whileNextCopyLoads = () => {};
        return persistence;
      },
      peekStoredLineageEpoch: async (args) => {
        await this.lookup;
        return peekStoredLineageEpoch(args);
      },
    });
    this.pool.setExpectedServerInstanceId('server-one');
    onTestFinished(async () => {
      this.pool.dispose();
      session.dispose();
      await this.kept();
      switchBrainScope({ brainPath: null });
    });
  }

  private track(
    persistence: ReturnType<typeof createClientPersistence>,
    method: (typeof WRITES_TO_THE_COPY)[number],
  ): void {
    const write: ((...args: never[]) => Promise<unknown>) | undefined = persistence[method];
    if (write === undefined) throw new Error(`Expected a copy with ${method}`);
    const run = write.bind(persistence);
    Object.assign(persistence, {
      [method]: (...args: never[]) => {
        const written = run(...args);
        this.writes.push(written);
        return written;
      },
    });
  }

  holdStoredCopyLookup(): () => void {
    const held = Promise.withResolvers<void>();
    this.lookup = held.promise;
    onTestFinished(() => held.resolve());
    return held.resolve;
  }

  get outboxKey() {
    return { ...this.scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath: this.name };
  }

  get entry(): ActiveEntry {
    const entry = this.pool.peek(this.name);
    if (entry?.kind !== 'active') throw new Error('Expected the page to be open');
    return entry;
  }

  get document(): Y.Doc {
    return this.entry.provider.document;
  }

  get source(): Y.Text {
    return this.document.getText('source');
  }

  get paragraph(): Y.XmlText {
    return paragraphOf(this.document);
  }

  types(text: string): void {
    this.source.insert(this.source.length, text);
  }

  async opens(): Promise<void> {
    this.pool.open(this.name);
    this.pool.setActive(this.name);
    await this.entry.persistence?.whenSynced;
  }

  async connects(): Promise<void> {
    const { websocket } = this.pool.session;
    if (this.sockets.sockets.length === 0 || this.sockets.latest().readyState !== 1) {
      const before = this.sockets.sockets.length;
      void websocket.connect();
      await soon(() => expect(this.sockets.sockets.length).toBeGreaterThan(before));
      this.sockets.latest().open();
    }
    await this.server.whenAsked(this.entry.provider.effectiveName);
    this.server.answers();
  }

  async opensAgain(previous: ActiveEntry): Promise<void> {
    await soon(() => expect(this.pool.peek(this.name) ?? previous).not.toBe(previous));
  }

  async comesBack(previous: ActiveEntry): Promise<void> {
    await this.opensAgain(previous);
    await this.connects();
    this.server.takes();
  }

  loses(reason = ''): void {
    this.sockets.latest().closeFromServer(1006, reason);
  }

  async storedHere(): Promise<void> {
    await soon(() => expect(this.entry.persistence).not.toBeNull());
    await this.entry.persistence?.whenSynced;
  }

  async kept(): Promise<void> {
    await editsBeingKeptSettled();
    for (let seen = -1; seen !== this.writes.length; ) {
      seen = this.writes.length;
      await Promise.allSettled(this.writes);
    }
  }

  async closes(): Promise<void> {
    this.pool.close(this.name);
    await this.kept();
  }

  async anotherWindowKeeps(edit: (page: Y.Doc) => void): Promise<void> {
    const other = new Y.Doc();
    Y.applyUpdate(other, Y.encodeStateAsUpdate(this.server.page));
    edit(other);
    await writeRowsAsAnotherTab(this.copyName, [Y.encodeStateAsUpdate(other)]);
    other.destroy();
  }

  async crashes(): Promise<ServedPage> {
    await this.kept();
    await readCopyRows(this.copyName);
    return new ServedPage(this.brain, undefined, this.name);
  }

  async copyOnDevice(): Promise<string> {
    const copy = new Y.Doc();
    for (const row of await readCopyRows(this.copyName)) Y.applyUpdate(copy, row);
    const text = copy.getText('source').toString();
    copy.destroy();
    return text;
  }

  async copies(): Promise<RecoveredEdit[]> {
    const kept = await readRecoveredEdits(this.scope);
    return kept.filter(({ documentPath }) => documentPath === this.name);
  }

  async offered(): Promise<string[]> {
    const told = new Set(
      vi
        .mocked(showRecoveredEdit)
        .mock.calls.flatMap(([, edit]) => (edit.documentPath === this.name ? [edit.id] : [])),
    );
    const kept = await this.copies();
    expect(new Set(kept.map(({ id }) => id))).toEqual(told);
    return kept.map(({ markdown }) => markdown);
  }

  async discardsCopies(): Promise<void> {
    for (const { id } of await this.copies()) await removeRecoveredEdit(this.scope, id);
  }

  isDeletedElsewhere(): Promise<void> {
    return this.pool.closeAndClearPersistence(this.name, false, 'document-deleted');
  }
}

export async function openServedPage({
  brain = 'cloud',
  holds,
  name,
}: {
  brain?: BrainPlace;
  holds?: (page: Y.Doc) => void;
  name?: string;
} = {}): Promise<ServedPage> {
  const page = new ServedPage(brain, holds, name);
  await page.opens();
  await page.connects();
  page.server.takes();
  await page.storedHere();
  await page.kept();
  expect(page.entry.hasSynced).toBe(true);
  return page;
}
