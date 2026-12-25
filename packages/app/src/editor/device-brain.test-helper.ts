import { randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createMemoryHistory } from '@tanstack/react-router';
import { createDecoder, readVarString } from 'lib0/decoding';
import { expect, onTestFinished, vi } from 'vitest';
import { messageYjsSyncStep1 } from 'y-protocols/sync';
import * as Y from 'yjs';
import { resetBrainSwitchForTests } from '../cloud-web/brain-switch';
import { goToThisComputerHome } from '../cloud-web/desktop-window/local-brain-navigation';
import type { ShellRouter } from '../cloud-web/router';
import { getBrainScope, getBrainScopeSignal, switchBrainScope } from '../lib/brain-scope';
import { registerBrainSessionRecovery } from '../lib/brain-session-ended';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { fakeCollabSockets, SYNC_FRAME } from '../lib/fake-collab-socket.test-helper';
import { isNoticeActive, toast, toastId } from '../lib/toast';
import { createClientPersistence, UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import {
  receiveAcknowledgement,
  receiveServerUpdate,
  waitForPageReplay,
  wireSessions,
} from './provider-pool-scenes.test-helper';
import { readRecoveredEdits } from './recovered-edits';
import { editsBeingKeptSettled, noteEditsBeingKept } from './recovery-failure';
import * as replayOutbox from './replay-outbox';
import { serverPage } from './server-frames.test-helper';
import { readServerSyncUpdate } from './server-sync-update';
import { localBrainScope } from './stored-names.test-helper';

const URL_OF_SERVER = 'ws://localhost:1/collab';
const LEAVE_NOTICE = toastId('project-admission-save-failed');

type CopiesOnDevice = 'kept' | 'none yet' | 'refused';
type PoolOptions = NonNullable<ConstructorParameters<typeof ProviderPool>[2]>;

export interface Forms {
  readonly source: Y.Text;
  readonly paragraph: Y.XmlText;
}
export type Edit = (forms: Forms) => void;

type SavedEdit = NonNullable<Awaited<ReturnType<typeof replayOutbox.readReplayOutboxEntry>>>;
type ClaimAnswer = Awaited<ReturnType<typeof replayOutbox.consumeReplayOutboxEntry>>;
type Step<T> = (work: () => Promise<T>) => Promise<T>;
export type ClaimStep = Step<ClaimAnswer>;
export type LookupStep = Step<SavedEdit | null>;

interface Held<T> {
  readonly reached: Promise<T>;
  readonly resume: () => void;
}

function formsOf(doc: Y.Doc): Forms {
  return {
    source: doc.getText('source'),
    get paragraph() {
      const paragraph = doc.getXmlFragment('default').get(0);
      const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : null;
      if (!(text instanceof Y.XmlText)) throw new Error('Expected a paragraph with text');
      return text;
    },
  };
}

function textOf(doc: Y.Doc) {
  const { source, paragraph } = formsOf(doc);
  return { source: source.toString(), paragraph: paragraph.toString() };
}

export const both = (text: string) => ({ source: text, paragraph: text });

export function pageInBothForms(text: string, lineage?: string): Y.Doc {
  const doc = serverPage(text, lineage);
  const paragraph = new Y.XmlElement('paragraph');
  doc.getXmlFragment('default').insert(0, [paragraph]);
  paragraph.insert(0, [new Y.XmlText(text)]);
  return doc;
}

function script<T>(resumes: (() => void)[]) {
  const steps = new Map<string, Step<T>[]>();
  const add = (path: string, step: Step<T>) => {
    steps.set(path, [...(steps.get(path) ?? []), step]);
  };
  return {
    add,
    run(path: string, work: () => Promise<T>): Promise<T> {
      const step = steps.get(path)?.shift();
      return step === undefined ? work() : step(work);
    },
    hold(path: string, when: 'before' | 'after' = 'after'): Held<T | undefined> {
      const reached = Promise.withResolvers<T | undefined>();
      const resumed = Promise.withResolvers<void>();
      resumes.push(resumed.resolve);
      add(path, async (work) => {
        if (when === 'before') {
          reached.resolve(undefined);
          await resumed.promise;
          return work();
        }
        const answer = await work();
        reached.resolve(answer);
        await resumed.promise;
        return answer;
      });
      return { reached: reached.promise, resume: () => resumed.resolve() };
    },
  };
}

function reachedBefore<T>(held: Held<T>, ending: Promise<unknown>): Promise<T> {
  return Promise.race([
    held.reached,
    ending.then(() => {
      throw new Error('It ended without reaching this step');
    }),
  ]);
}

export function homeNavigation(
  brainId: string,
  window: { readonly pool: ProviderPool; readonly leave: () => void },
) {
  const brainPath = `/this-device/brn_${brainId}`;
  const location = { pathname: brainPath };
  const editorSaved = Promise.withResolvers<void>();
  const notices = vi.spyOn(toast, 'show');
  const previousScope = getBrainScope();
  vi.stubGlobal(
    'window',
    Object.assign(Object.create(globalThis), {
      location: new URL(brainPath, 'http://127.0.0.1'),
      okDesktop: { platform: 'darwin' },
    }),
  );
  switchBrainScope({ brainPath });
  const unregister = registerBrainSessionRecovery({
    save: async (unsent, homeDeparture) => {
      if (unsent === 'refused') return window.pool.keepRefusedEdits();
      await window.pool.prepareForNavigation(homeDeparture);
      editorSaved.resolve();
    },
    resume: () => window.pool.resumeAccountSession(),
  });
  onTestFinished(() => {
    unregister();
    notices.mockRestore();
    toast.clearAll();
    resetBrainSwitchForTests();
    switchBrainScope(previousScope);
    vi.unstubAllGlobals();
  });

  const shownNotice = () =>
    isNoticeActive(LEAVE_NOTICE)
      ? notices.mock.calls.map(([notice]) => notice).findLast(({ id }) => id === LEAVE_NOTICE)
      : undefined;
  return {
    editorSaved: editorSaved.promise,
    goHome(whileLeaving: () => undefined | Promise<undefined | 'blocked'> = () => undefined) {
      const router = {
        history: createMemoryHistory({ initialEntries: [location.pathname] }),
        state: { location },
        navigate: async ({ to }: { to: string }) => {
          if ((await whileLeaving()) === 'blocked') return;
          location.pathname = to;
          window.leave();
        },
      };
      return goToThisComputerHome(router as unknown as ShellRouter).then(() =>
        location.pathname === brainPath ? 'the brain' : 'Home',
      );
    },
    notice: () => shownNotice()?.title ?? null,
    pressNoticeAction() {
      const notice = shownNotice();
      const action = notice !== undefined && 'actions' in notice ? notice.actions?.main : undefined;
      if (action?.kind !== 'retry') throw new Error('Expected a notice that offers Try again');
      Reflect.apply(action.onSelect, undefined, []);
    },
  };
}

export const refusesToSave: typeof createClientPersistence = (args) => {
  const persistence = createClientPersistence({ ...args, doc: new Y.Doc() });
  persistence.flushFullState = () => Promise.reject(new Error('the disk is full'));
  return persistence;
};

export async function openDeviceBrain(
  text: string,
  {
    copies = 'kept',
    openedIn = 'the Desktop app',
    peekStoredLineageEpoch,
  }: { copies?: CopiesOnDevice; openedIn?: 'the Desktop app' | 'a browser' } & Pick<
    PoolOptions,
    'peekStoredLineageEpoch'
  > = {},
) {
  const brainId = randomUUID();
  const storageScope = localBrainScope(brainId);
  const account =
    openedIn === 'a browser' ? { accountId: 'local-user', storageNamespace: brainId } : {};
  const recoveryScope = { namespace: null, storageScope };
  const documentPath = randomUUID();
  const outboxKey = { storageScope, documentPath, branch: UNKNOWN_BRANCH_SENTINEL };
  const server = pageInBothForms(text);
  const resumes: (() => void)[] = [];
  const leaves: (() => void)[] = [];

  const lookups = script<SavedEdit | null>(resumes);
  const claims = script<ClaimAnswer>(resumes);
  const { readReplayOutboxEntry: read, consumeReplayOutboxEntry: consume } = replayOutbox;
  vi.spyOn(replayOutbox, 'readReplayOutboxEntry').mockImplementation((key) =>
    lookups.run(key.documentPath, () => read(key)),
  );
  vi.spyOn(replayOutbox, 'consumeReplayOutboxEntry').mockImplementation((key, ...rest) =>
    claims.run(key.documentPath, () => consume(key, ...rest)),
  );

  async function openWindow(windowCopies = copies) {
    const transport = fakeCollabSockets();
    const session = new CollaborationSession(URL_OF_SERVER, new CollaborationLifecycle(), {
      websocket: { WebSocketPolyfill: transport.Socket },
    });
    wireSessions.set(session.websocket, transport);
    const pool = new ProviderPool(3, URL_OF_SERVER, {
      ...account,
      storageScope,
      session,
      peekStoredLineageEpoch,
      ...(windowCopies === 'refused' ? { persistenceFactory: refusesToSave } : {}),
    });
    if (windowCopies !== 'none yet') pool.setExpectedServerInstanceId('server-one');

    const page = () => {
      const entry = pool.peek(documentPath);
      if (entry?.kind !== 'active') throw new Error('Expected an open page');
      return entry;
    };
    const leave = () => {
      if (pool.isDisposed) return;
      session.dispose();
      pool.dispose();
    };
    leaves.push(leave);
    pool.open(documentPath);
    pool.setActive(documentPath);
    await vi.waitFor(() => transport.latest().open(), { interval: 1 });
    await vi.waitFor(() => expect(transport.latest().sentKinds()).toContain(SYNC_FRAME), {
      interval: 1,
    });

    const receivePage = () => {
      const { provider } = page();
      receiveServerUpdate(provider, documentPath, Y.encodeStateAsUpdate(server));
      receiveServerUpdate(provider, documentPath, Y.encodeStateVector(server), messageYjsSyncStep1);
    };
    let taken = 0;
    const deliver = () => {
      const { provider } = page();
      provider.flushPendingUpdates();
      const { sent } = transport.latest();
      for (; taken < sent.length; taken += 1) {
        const message = sent[taken];
        if (!(message instanceof Uint8Array)) continue;
        const frame = readServerSyncUpdate(message);
        if (frame === null || readVarString(createDecoder(message)) !== provider.effectiveName)
          continue;
        Y.applyUpdate(server, frame.update);
        receiveAcknowledgement(provider, documentPath);
      }
    };
    const edit = (change: Edit) => change(formsOf(page().provider.document));
    return {
      pool,
      page,
      leave,
      deliver,
      receivePage,
      sync() {
        receivePage();
        deliver();
      },
      replayed: () => waitForPageReplay(pool),
      reaches: <T>(held: Held<T>) => reachedBefore(held, waitForPageReplay(pool)),
      text: () => textOf(page().provider.document),
      awaitsServer: () => pool.localEditsAwaitServer(page().provider),
      edit,
      async keepForNextServer(change: Edit) {
        edit(change);
        await pool.keepUnsentEditsForNextServer();
        taken = transport.latest().sent.length;
      },
    };
  }

  const window = await openWindow();
  const openAnotherPage = () => {
    const path = randomUUID();
    const opened = window.pool.open(path);
    if (opened?.kind !== 'active') throw new Error('Expected another open page');
    return { path, source: opened.provider.document.getText('source') };
  };
  const home = homeNavigation(brainId, window);
  const { goHome } = home;
  onTestFinished(async () => {
    for (const resume of resumes) resume();
    for (const leave of leaves) leave();
    await editsBeingKeptSettled();
    vi.restoreAllMocks();
    server.destroy();
  });

  return {
    documentPath,
    server,
    window,
    openAnotherPage,
    goHome,
    holdLookup: (path = documentPath) => lookups.hold(path),
    onNextLookup: (step: LookupStep) => lookups.add(documentPath, step),
    holdClaim: (when?: 'before' | 'after') => claims.hold(documentPath, when),
    onNextClaim: (step: ClaimStep) => claims.add(documentPath, step),
    settled: async () => {
      await window.replayed();
      await editsBeingKeptSettled();
    },
    notice: home.notice,
    pressNoticeAction: home.pressNoticeAction,
    async reopen() {
      const reopened = await openWindow();
      reopened.sync();
      await reopened.replayed();
      await reopened.page().persistenceAttachTask;
      await reopened.page().persistence?.whenSynced;
      return reopened;
    },
    async anotherWindow() {
      const other = await openWindow('refused');
      other.sync();
      await other.replayed();
      return other;
    },
    serverText: () => textOf(server),
    async sendSavedEditToServer() {
      const row = await read(outboxKey);
      if (row === null) throw new Error('Expected a saved edit');
      Y.applyUpdate(server, row.delta);
    },
    changeOnServer: (change: Edit) => change(formsOf(server)),
    async saveEditOf(page: Y.Doc, change: Edit, requireSameLineage = true) {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(page));
      const before = Y.encodeStateVector(doc);
      change(formsOf(doc));
      const saved = {
        delta: Y.encodeStateAsUpdate(doc, before),
        fullState: Y.encodeStateAsUpdate(doc),
        ...(requireSameLineage ? { requireSameLineage } : {}),
      };
      const inItsPlace = (await read(outboxKey)) ?? undefined;
      await replayOutbox.queueReplayOutboxEntry(outboxKey, saved, inItsPlace);
    },
    async saveUnreadableEdit() {
      const unreadable = Y.encodeStateAsUpdate(server).slice(0, 4);
      await replayOutbox.writeReplayOutboxEntry(outboxKey, {
        delta: unreadable,
        fullState: unreadable,
      });
    },
    async savedEdit() {
      const row = await read(outboxKey);
      if (row === null) return null;
      const doc = new Y.Doc();
      Y.applyUpdate(doc, row.fullState);
      return textOf(doc);
    },
    async copies() {
      const kept = await readRecoveredEdits(recoveryScope);
      return kept
        .filter((copy) => copy.documentPath === documentPath)
        .map(({ markdown, reason }) => ({ markdown, reason }));
    },
    homeWhile(moment: HomeMoment) {
      return this.leaveWhile(moment, goHome);
    },
    async leaveWhile<T>(moment: HomeMoment, leave: () => Promise<T>) {
      if (moment === 'reads the edits saved for the page') {
        const reading = lookups.hold(documentPath);
        const leaving = leave();
        await reachedBefore(reading, leaving);
        return { home: leaving, goOn: reading.resume };
      }
      if (moment === 'checks another page') {
        const reading = lookups.hold(openAnotherPage().path);
        const leaving = leave();
        await reachedBefore(reading, leaving);
        return { home: leaving, goOn: reading.resume };
      }
      const kept = Promise.withResolvers<void>();
      resumes.push(kept.resolve);
      noteEditsBeingKept(kept.promise, getBrainScopeSignal());
      const leaving = leave();
      await home.editorSaved;
      await nextTurn();
      return { home: leaving, goOn: () => kept.resolve() };
    },
  };
}

export type HomeMoment =
  | 'reads the edits saved for the page'
  | 'checks another page'
  | 'waits for other edits to be kept';
