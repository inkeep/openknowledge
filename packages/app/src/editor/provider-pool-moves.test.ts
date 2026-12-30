import { randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { type HocuspocusProvider, MessageType } from '@hocuspocus/provider';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { expect, onTestFinished, test, vi } from 'vitest';
import { messageYjsSyncStep1, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import {
  clientPersistenceDbName,
  createClientPersistence,
  SERVER_CONFIRMED_STATE_KEY,
  UNKNOWN_BRANCH_SENTINEL,
} from './client-persistence';
import {
  closePoolsAfterEach,
  edits,
  makePool,
  pools,
  receiveAcknowledgement,
  receiveServerUpdate,
  reconciler,
  scope,
  surfacesOf,
  waitForPageReplay,
  wireSessions,
} from './provider-pool-scenes.test-helper';
import { readStoredDocument } from './recovered-edits';
import { showRecoveredEdit, showRecoveryFailure } from './recovered-edits-notice';
import { editsAreBeingKept } from './recovery-failure';
import { readReplayOutboxEntry } from './replay-outbox';
import { readServerSyncUpdate } from './server-sync-update';

vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));

closePoolsAfterEach();

type Window = ReturnType<typeof makePool>;
type View = 'source' | 'visual';

interface Page {
  readonly name: string;
  readonly server: Y.Doc;
}

const BOTH_VIEWS = ['source', 'visual'] as const;

const soon = <T>(check: () => T) => vi.waitFor(check, { interval: 1, timeout: 5_000 });

function textIn(doc: Y.Doc, view: View): Y.Text {
  if (view === 'source') return doc.getText('source');
  const paragraph = doc.getXmlFragment('default').get(0);
  const text = paragraph instanceof Y.XmlElement ? paragraph.get(0) : undefined;
  if (!(text instanceof Y.XmlText)) throw new Error('Expected a paragraph with text');
  return text;
}

function type(doc: Y.Doc, words: string, views: readonly View[] = ['source']) {
  for (const view of views) textIn(doc, view).insert(textIn(doc, view).length, words);
}

function erase(doc: Y.Doc, words: string, views: readonly View[] = ['source']) {
  for (const view of views)
    textIn(doc, view).delete(textIn(doc, view).toString().indexOf(words), words.length);
}

function pageOnServer(name = `${randomUUID()}.md`): Page {
  const server = new Y.Doc();
  onTestFinished(() => server.destroy());
  server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'page-epoch');
  server.getMap('lifecycle').set('docId', `id of ${name}`);
  const paragraph = new Y.XmlElement('paragraph');
  server.getXmlFragment('default').insert(0, [paragraph]);
  paragraph.insert(0, [new Y.XmlText('')]);
  type(server, 'Page old', BOTH_VIEWS);
  erase(server, ' old', BOTH_VIEWS);
  return { name, server };
}

function openWindow(accountId: string | null = scope.accountId): Window {
  return makePool('server-one', accountId, undefined, true);
}

function closeWindow(window: Window) {
  pools.splice(pools.indexOf(window), 1);
  window.dispose();
}

function shownIn(window: Window, name: string) {
  const entry = window.peek(name);
  if (entry?.kind !== 'active') throw new Error('Expected the page in the window');
  return { entry, doc: entry.provider.document };
}

function wireOf(provider: HocuspocusProvider) {
  const wire = wireSessions.get(provider.configuration.websocketProvider);
  if (wire === undefined) throw new Error('Expected a controlled connection');
  return wire;
}

async function connect(provider: HocuspocusProvider) {
  const wire = wireOf(provider);
  await soon(() => expect(wire.sockets).not.toHaveLength(0));
  if (wire.latest().readyState === 0) wire.latest().open();
  await soon(() => expect(wire.latest().sent.some(asksForPage(provider))).toBe(true));
}

function asksForPage(provider: HocuspocusProvider) {
  return (message: unknown) => {
    if (!(message instanceof Uint8Array)) return false;
    const decoder = createDecoder(message);
    return (
      readVarString(decoder) === provider.effectiveName && readVarUint(decoder) === MessageType.Sync
    );
  };
}

function answer(provider: HocuspocusProvider, name: string, server: Y.Doc) {
  receiveServerUpdate(provider, name, Y.encodeStateAsUpdate(server));
  receiveServerUpdate(provider, name, Y.encodeStateVector(server), messageYjsSyncStep1);
  receiveAcknowledgement(provider, name);
}

async function showBeforeItsCopyLoads(window: Window, { name, server }: Page) {
  window.open(name);
  window.setActive(name);
  const { entry, doc } = shownIn(window, name);
  await connect(entry.provider);
  answer(entry.provider, name, server);
  return doc;
}

async function show(window: Window, page: Page) {
  const { name } = page;
  const doc = await showBeforeItsCopyLoads(window, page);
  const { entry } = shownIn(window, name);
  await entry.persistenceAttachTask;
  await entry.persistence?.whenSynced;
  await entry.serverSnapshotWrite;
  await saved(window, name);
  expect(entry.hasSynced).toBe(true);
  expect(entry.provider.unsyncedChanges).toBe(0);
  return doc;
}

function copyIn(window: Window, name: string) {
  const { persistence } = shownIn(window, name).entry;
  if (persistence === null) throw new Error('Expected a copy of the page on this device');
  return persistence;
}

async function saved(window: Window, name: string) {
  await copyIn(window, name).flushFullState();
}

async function close(window: Window, name: string) {
  const persistence = copyIn(window, name);
  const writes = [vi.spyOn(persistence, 'storeUpdate'), vi.spyOn(persistence, 'destroy')];
  window.close(name);
  await soon(() => expect(persistence.destroy).toHaveBeenCalled());
  await Promise.all(writes.flatMap(({ mock }) => mock.results.map(({ value }) => value)));
}

function serverSends(
  page: Page,
  heardBy: readonly Window[],
  change: (doc: Y.Doc) => void = (doc) => type(doc, ' extra', BOTH_VIEWS),
) {
  const before = Y.encodeStateVector(page.server);
  change(page.server);
  const update = Y.encodeStateAsUpdate(page.server, before);
  for (const window of heardBy)
    receiveServerUpdate(
      shownIn(window, page.name).entry.provider,
      page.name,
      update,
      messageYjsUpdate,
    );
}

function sentFrom(provider: HocuspocusProvider): Uint8Array[] {
  provider.flushPendingUpdates();
  return wireOf(provider)
    .latest()
    .sent.flatMap((message) => {
      const frame = message instanceof Uint8Array ? readServerSyncUpdate(message) : null;
      return frame === null ? [] : [frame.update];
    });
}

function storedAs(name: string) {
  return { ...scope, branch: UNKNOWN_BRANCH_SENTINEL, documentPath: name };
}

async function openMoved(window: Window, { name, server }: Page, signal: AbortSignal) {
  window.open(name);
  window.setActive(name);
  const { entry, doc } = shownIn(window, name);
  await connect(entry.provider);
  answer(entry.provider, name, server);
  await waitForPageReplay(window, signal);
  const received = new Y.Doc();
  onTestFinished(() => received.destroy());
  for (const update of [Y.encodeStateAsUpdate(server), ...sentFrom(entry.provider)])
    Y.applyUpdate(received, update);
  return { shown: surfacesOf(doc), onServer: surfacesOf(received) };
}

function serverTakes(page: Page, window: Window) {
  const { provider } = shownIn(window, page.name).entry;
  for (const update of sentFrom(provider)) {
    if (Y.snapshotContainsUpdate(Y.snapshot(page.server), update)) continue;
    Y.applyUpdate(page.server, update);
    receiveAcknowledgement(provider, page.name);
  }
}

async function untilSent(page: Page, window: Window) {
  const told = Promise.withResolvers<void>();
  const stop = window.addUnsyncedWorkListener(() => {
    if (window.documentPathsUncommitted().length === 0) told.resolve();
  });
  serverTakes(page, window);
  await told.promise;
  stop();
}

async function openWithoutServer(window: Window, name: string) {
  window.open(name);
  window.setActive(name);
  const { entry, doc } = shownIn(window, name);
  await entry.persistenceAttachTask;
  expect(await entry.persistence?.whenSynced).toBe('loaded');
  expect(entry.hasSynced).toBe(false);
  return doc;
}

async function showThenReopenWithoutServer(window: Window, page: Page) {
  await show(window, page);
  await close(window, page.name);
  return openWithoutServer(window, page.name);
}

async function copyOnThisDevice(name: string) {
  const stored = await readStoredDocument(storedAs(name));
  if (stored === null) throw new Error('Expected a copy of the page on this device');
  onTestFinished(() => stored.document.destroy());
  return stored.document;
}

function inArchive(page: Page): Page {
  return { ...page, name: `Archive/${page.name}` };
}

async function move(window: Window, page: Page) {
  const moved = inArchive(page);
  await reconciler(window).reconcileLocalRename({
    renamed: [{ fromPath: page.name, toPath: moved.name }],
  });
  return moved;
}

function followRedirects(window: Window) {
  const followed: Promise<void>[] = [];
  window.setOnRenameRedirect(({ fromDocumentPath, toDocumentPath }) => {
    followed.push(
      reconciler(window).reconcileAuthRename({ fromDocumentPath, toDocumentPath, announce: false }),
    );
  });
  return {
    redirects: (page: Page, moved: Page) =>
      shownIn(window, page.name).entry.provider.permissionDeniedHandler(
        `rename-redirect:${moved.name}`,
      ),
    followed: () => Promise.all(followed),
  };
}

function quotaExceeded(): never {
  throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
}

function atStorageCall<T>(
  moment: number,
  { act, during }: { act: () => void; during: () => Promise<T> },
): Promise<T> {
  let calls = 0;
  const counting = <Args extends unknown[], Result>(real: (...args: Args) => Result) => {
    const call = real.bind(indexedDB);
    return (...args: Args) => {
      calls += 1;
      if (calls === moment) act();
      return call(...args);
    };
  };
  const [open, list, remove] = [
    counting(indexedDB.open),
    counting(indexedDB.databases),
    counting(indexedDB.deleteDatabase),
  ];
  const spies = [
    vi.spyOn(indexedDB, 'open').mockImplementation(open),
    vi.spyOn(indexedDB, 'databases').mockImplementation(list),
    vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation(remove),
  ];
  return during().finally(() => {
    for (const spy of spies) spy.mockRestore();
  });
}

async function atEveryMoment(
  signal: AbortSignal,
  actsInTime: (moment: number) => Promise<boolean>,
) {
  let moment = 1;
  while (await actsInTime(moment)) {
    signal.throwIfAborted();
    moment += 1;
  }
  expect(moment).toBeGreaterThan(5);
}

function textFileAt(name: string): Page {
  const server = new Y.Doc();
  server.clientID = 1;
  onTestFinished(() => server.destroy());
  server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'file-epoch');
  server.getMap('lifecycle').set('docId', 'id of the text file');
  server.getText('source').insert(0, 'A text file');
  return { name, server };
}

async function leaveSavedCopyOf(earlier: Page) {
  const window = openWindow();
  await show(window, earlier);
  await close(window, earlier.name);
  closeWindow(window);
}

async function serverReplacesOpenFile(window: Window, name: string) {
  const { entry } = shownIn(window, name);
  entry.provider.permissionDeniedHandler('doc-lineage-mismatch');
  await soon(() => expect(shownIn(window, name).entry).not.toBe(entry));
}

async function offeredFor({ name }: Page) {
  return (await edits()).flatMap((edit) =>
    edit.documentPath.endsWith(name) ? [edit.markdown] : [],
  );
}

async function toBeSentAt(name: string) {
  const row = await readReplayOutboxEntry(storedAs(name));
  if (row === null) return null;
  const doc = new Y.Doc();
  onTestFinished(() => doc.destroy());
  Y.applyUpdate(doc, row.fullState);
  return doc.getText('source').toString();
}

async function forgetWhatServerConfirmed(name: string) {
  const dbName = clientPersistenceDbName(storedAs(name));
  if (dbName === undefined) throw new Error('Expected a copy of the page on this device');
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(dbName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const change = db.transaction('custom', 'readwrite');
  change.objectStore('custom').delete(SERVER_CONFIRMED_STATE_KEY);
  await new Promise((resolve) => change.addEventListener('complete', resolve));
  db.close();
}

const nothingUnsent: Record<string, (page: Page) => Promise<Window>> = {
  'a page that was only downloaded': async (page) => {
    const window = openWindow();
    const download = window.cacheDocumentForOffline(page.name);
    const { entry } = shownIn(window, page.name);
    await connect(entry.provider);
    answer(entry.provider, page.name, page.server);
    expect(await download).toBe('cached');
    expect(window.has(page.name)).toBe(false);
    return window;
  },
  'a page whose save was confirmed after it closed': async (page) => {
    const window = openWindow();
    await show(window, page);
    window.observeDiskAck(page.name, Y.encodeStateVector(page.server));
    serverSends(page, [window]);
    await close(window, page.name);
    window.observeDiskAck(page.name, Y.encodeStateVector(page.server));
    return window;
  },
  'an open page that has just asked the server what it holds': async (page) => {
    const window = openWindow();
    await show(window, page);
    shownIn(window, page.name).entry.provider.forceSync();
    return window;
  },
  'a page closed after someone else added words and took them out': async (page) => {
    const window = openWindow();
    await show(window, page);
    serverSends(page, [window]);
    serverSends(page, [window], (doc) => erase(doc, ' extra', BOTH_VIEWS));
    await close(window, page.name);
    return window;
  },
  'an open page that another window heard more of': async (page) => {
    const [window, other] = [openWindow(), openWindow()];
    await show(window, page);
    await show(other, page);
    serverSends(page, [other]);
    await saved(other, page.name);
    return window;
  },
  'an open page when another window has just heard that it moved': async (page) => {
    const [window, other] = [openWindow(), openWindow()];
    const doc = await show(window, page);
    await show(other, page);
    vi.spyOn(copyIn(other, page.name), 'recordConfirmedServerState').mockResolvedValue();
    serverSends(page, [other], (server) => server.getMap('lifecycle').set('status', 'renamed'));
    const stored = await copyOnThisDevice(page.name);
    expect(stored.getMap('lifecycle').get('status')).toBe('renamed');
    expect(doc.getMap('lifecycle').get('status')).toBeUndefined();
    return window;
  },
  'a page reopened without the server that another window heard more of': async (page) => {
    const [window, other] = [openWindow(), openWindow()];
    await showThenReopenWithoutServer(window, page);
    await show(other, page);
    serverSends(page, [other]);
    await saved(other, page.name);
    return window;
  },
  'a page open in another window that sent what was typed there': async (page) => {
    const other = openWindow();
    type(await show(other, page), ' typed');
    await untilSent(page, other);
    return openWindow();
  },
  "a page edited in two windows and closed last by the one that missed the other's edit": async (
    page,
  ) => {
    const last = await editInTwoWindows(page);
    await close(last, page.name);
    return openWindow();
  },
  "a page edited in two windows and kept last by the one that missed the other's edit, on its way Home":
    async (page) => {
      const last = await editInTwoWindows(page);
      await last.prepareForNavigation();
      return openWindow();
    },
};

async function editInTwoWindows(page: Page) {
  const [first, last] = [openWindow(), openWindow()];
  const inFirst = await show(first, page);
  const inLast = await show(last, page);
  type(inLast, ' two');
  await untilSent(page, last);
  erase(inFirst, 'Pa');
  type(inFirst, ' one');
  await untilSent(page, first);
  await close(first, page.name);
  expect(surfacesOf(inLast)).not.toEqual(surfacesOf(page.server));
  return last;
}

test.for(Object.entries(nothingUnsent))(
  'moving %s says nothing is unsaved',
  async ([, scene], { signal }) => {
    const page = pageOnServer();
    const window = await scene(page);
    const served = surfacesOf(page.server);
    expect(surfacesOf(await copyOnThisDevice(page.name))).toEqual(served);

    const moved = await move(window, page);

    expect(window.documentPathsUncommitted()).toEqual([]);
    expect(await openMoved(openWindow(), moved, signal)).toEqual({
      shown: served,
      onServer: served,
    });
    expect(await offeredFor(page)).toEqual([]);
  },
);

async function closedBeforeItsLinkWasSaved(
  window: Window,
  page = pageOnServer(),
  shownElsewhere = async () => {},
) {
  textIn(page.server, 'visual').setAttribute('target', 'Plan');
  await show(window, page);
  await shownElsewhere();
  const before = Y.encodeStateVector(page.server);
  window.observeDiskAck(page.name, before);
  serverSends(page, [window], (doc) => textIn(doc, 'visual').setAttribute('target', 'Schedule'));
  await close(window, page.name);
  return { page, before };
}

test('a rename finishing after the brain closes cannot take the cursor from the next brain', async () => {
  const window = openWindow();
  const page = pageOnServer();
  await show(window, page);
  const takeCursor = vi.fn();

  const moving = window.renameAndClearPersistence(page.name, inArchive(page).name, takeCursor);
  closeWindow(window);
  await moving;

  expect(takeCursor).not.toHaveBeenCalled();
});

test('a save confirmed under the latest name settles a closed page after two moves', async () => {
  const window = openWindow();
  const { page, before } = await closedBeforeItsLinkWasSaved(window);

  const moved = await move(window, await move(window, page));
  window.observeDiskAck(moved.name, before);
  expect(window.documentPathsUncommitted()).toEqual([moved.name]);

  window.observeDiskAck(moved.name, Y.encodeStateVector(page.server));
  await soon(() => expect(window.documentPathsUncommitted()).toEqual([]));
  expect(await toBeSentAt(moved.name)).toBeNull();
});

test.for([
  { order: 'first', name: 'old', movedBefore: false, under: (page: Page) => page.name },
  { order: 'first', name: 'new', movedBefore: false, under: (page: Page) => inArchive(page).name },
  { order: 'second', name: 'old', movedBefore: true, under: (page: Page) => page.name },
  { order: 'second', name: 'new', movedBefore: true, under: (page: Page) => inArchive(page).name },
])(
  'a save confirmed under the $name name during the $order move of a closed page settles it, whichever moment it falls in',
  async ({ movedBefore, under }, { signal }) => {
    await atEveryMoment(signal, async (moment) => {
      const window = openWindow();
      const { page } = await closedBeforeItsLinkWasSaved(window);
      const from = movedBefore ? await move(window, page) : page;
      let confirmed = false;

      const moved = await atStorageCall(moment, {
        act: () => {
          const isMoving = !movedBefore || window.documentPathsUncommitted().includes(from.name);
          if (!isMoving) return;
          window.observeDiskAck(under(from), Y.encodeStateVector(page.server));
          confirmed = true;
        },
        during: () => move(window, from),
      });

      if (confirmed) {
        await soon(() => expect(window.documentPathsUncommitted(), `moment ${moment}`).toEqual([]));
        expect(await toBeSentAt(moved.name), `moment ${moment}`).toBeNull();
      }
      closeWindow(window);
      return confirmed;
    });
  },
);

test('a link the server changes while the open page moves is settled by its save, whichever moment it falls in', async ({
  signal,
}) => {
  await atEveryMoment(signal, async (moment) => {
    const page = pageOnServer();
    textIn(page.server, 'visual').setAttribute('target', 'Plan');
    const window = openWindow();
    const doc = await show(window, page);
    window.observeDiskAck(page.name, Y.encodeStateVector(page.server));
    const linkTo = (target: string) =>
      serverSends(page, [window], (server) =>
        textIn(server, 'visual').setAttribute('target', target),
      );
    linkTo('Schedule');
    let changed = false;

    const moved = await atStorageCall(moment, {
      act: () => {
        if (window.peek(page.name)?.provider.document !== doc) return;
        linkTo('Calendar');
        changed = true;
      },
      during: () => move(window, page),
    });

    window.observeDiskAck(moved.name, Y.encodeStateVector(page.server));
    await soon(() => expect(window.documentPathsUncommitted(), `moment ${moment}`).toEqual([]));
    expect(await toBeSentAt(moved.name), `moment ${moment}`).toBeNull();
    closeWindow(window);
    return changed;
  });
});

test('words another window adds, unnoted, to a waiting page keep it listed when what this window queued is saved, also after another move', async () => {
  const [window, other] = [openWindow(), openWindow()];
  const page = pageOnServer();
  await closedBeforeItsLinkWasSaved(window, page, async () => {
    await show(other, page);
  });
  const { doc: words } = shownIn(other, page.name);
  const saveOf = ({ name, server }: Page) =>
    window.observeDiskAck(name, Y.encodeStateVector(server));
  const staysAfterSave = async (moved: Page) => {
    const control = await move(window, (await closedBeforeItsLinkWasSaved(window)).page);
    expect(window.documentPathsUncommitted()).toContain(control.name);
    saveOf(moved);
    saveOf(control);
    await soon(() => expect(window.documentPathsUncommitted()).not.toContain(control.name));
    expect(window.documentPathsUncommitted()).toEqual([moved.name]);
    expect(await toBeSentAt(moved.name)).toBe('Page draft');
  };
  const moved = await move(window, page);
  const notes = vi.spyOn(localStorage, 'setItem').mockImplementation(quotaExceeded);
  type(words, ' draft');
  await move(other, page);
  closeWindow(other);
  notes.mockRestore();

  await staysAfterSave(moved);
  await staysAfterSave(await move(window, moved));
});

test.for([
  { words: 'that the save holds', serverHasThem: true },
  { words: 'that the server does not have', serverHasThem: false },
])(
  'when another window queues, unnoted, words $words while a saved page leaves the queue, only words that are saved leave with it',
  async ({ serverHasThem }) => {
    const [window, other] = [openWindow(), openWindow()];
    const page = pageOnServer();
    await closedBeforeItsLinkWasSaved(window, page, async () => {
      await show(other, page);
    });
    const { doc: words } = shownIn(other, page.name);
    const moved = await move(window, page);
    const control = await move(window, (await closedBeforeItsLinkWasSaved(window)).page);
    const notes = vi.spyOn(localStorage, 'setItem').mockImplementation(quotaExceeded);
    type(words, ' draft');
    if (serverHasThem) Y.applyUpdate(page.server, Y.encodeStateAsUpdate(words));

    const queued = Promise.withResolvers<Page>();
    const listDatabases = indexedDB.databases.bind(indexedDB);
    let lists = 0;
    const lookups = vi.spyOn(indexedDB, 'databases').mockImplementation(async () => {
      lists += 1;
      const isClaim = lists === 2;
      if (isClaim) queued.resolve(await move(other, page));
      return listDatabases();
    });
    window.observeDiskAck(moved.name, Y.encodeStateVector(page.server));
    await queued.promise;
    lookups.mockRestore();
    notes.mockRestore();
    window.observeDiskAck(control.name, Y.encodeStateVector(control.server));

    const left = serverHasThem ? [] : [moved.name];
    await soon(() => expect(window.documentPathsUncommitted()).toEqual(left));
    expect(await toBeSentAt(moved.name)).toBe(serverHasThem ? null : 'Page draft');
  },
);

test('a page moved on from where an older copy of it lies is settled by its save', async () => {
  const page = pageOnServer();
  await leaveSavedCopyOf(inArchive(page));
  const window = openWindow();
  await closedBeforeItsLinkWasSaved(window, page);

  const moved = await move(window, await move(window, page));
  expect(window.documentPathsUncommitted()).toEqual([moved.name]);
  window.observeDiskAck(moved.name, Y.encodeStateVector(page.server));

  await soon(() => expect(window.documentPathsUncommitted()).toEqual([]));
  expect(await toBeSentAt(moved.name)).toBeNull();
});

test('a change refresh under the old name of a moved page says nothing is unsaved', async () => {
  const page = pageOnServer();
  const window = openWindow();
  await show(window, page);
  await close(window, page.name);
  const moved = await move(window, page);
  const server = followRedirects(window);

  const refreshed = window.cacheDocumentForOffline(page.name);
  await connect(shownIn(window, page.name).entry.provider);
  server.redirects(page, moved);

  expect(await refreshed).toBe('redirected');
  await server.followed();
  expect(window.documentPathsUncommitted()).toEqual([]);
});

const unsentWords: Record<string, (page: Page) => Promise<{ window: Window; words: Y.Doc }>> = {
  'words typed in the visual editor of the open page': async (page) => {
    const window = openWindow();
    const words = await show(window, page);
    type(words, ' draft', ['visual']);
    return { window, words };
  },
  'words typed in another window': async (page) => {
    const [window, other] = [openWindow(), openWindow()];
    await show(window, page);
    const words = await show(other, page);
    type(words, ' draft');
    await saved(other, page.name);
    expect(window.documentPathsUncommitted()).toEqual([page.name]);
    return { window, words };
  },
  'a visual deletion made in another window': async (page) => {
    const [window, other] = [openWindow(), openWindow()];
    await show(window, page);
    const words = await show(other, page);
    erase(words, 'Pa', ['visual']);
    await saved(other, page.name);
    return { window, words };
  },
  'the deletion in another window of words this window never heard of': async (page) => {
    const [window, other] = [openWindow(), openWindow()];
    await show(window, page);
    const words = await show(other, page);
    serverSends(page, [other]);
    erase(words, ' extra');
    await saved(other, page.name);
    return { window, words };
  },
  'words typed after the page reopened without the server': async (page) => {
    const window = openWindow();
    const words = await showThenReopenWithoutServer(window, page);
    type(words, ' draft');
    return { window, words };
  },
  'a deletion made before the page closed and reopened without the server': async (page) => {
    const window = openWindow();
    const before = await show(window, page);
    serverSends(page, [window]);
    erase(before, ' extra');
    await close(window, page.name);
    return { window, words: await openWithoutServer(window, page.name) };
  },
  'a deletion the browser refused to note, in a page closed last by a window that missed it':
    async (page) => {
      const [editing, last] = [openWindow(), openWindow()];
      const words = await show(editing, page);
      await show(last, page);
      serverSends(page, [editing]);
      const notes = vi.spyOn(localStorage, 'setItem').mockImplementation(quotaExceeded);
      erase(words, ' extra');
      for (const window of [editing, last]) {
        await close(window, page.name);
        closeWindow(window);
      }
      notes.mockRestore();
      const window = openWindow();
      expect(window.documentPathsUncommitted()).toEqual([]);
      return { window, words };
    },
};

test.for(Object.entries(unsentWords))(
  'a move keeps, and sends once, %s',
  async ([, scene], { signal }) => {
    const page = pageOnServer();
    const { window, words } = await scene(page);
    const written = surfacesOf(words);
    expect(written).not.toEqual(surfacesOf(page.server));

    const moved = await move(window, page);
    window.observeDiskAck(moved.name, Y.encodeStateVector(page.server));

    expect(window.documentPathsUncommitted()).toEqual([moved.name]);
    expect(await openMoved(openWindow(), moved, signal)).toEqual({
      shown: written,
      onServer: written,
    });
    expect(window.documentPathsUncommitted()).toEqual([moved.name]);
    expect(await readReplayOutboxEntry(storedAs(moved.name))).toBeNull();
    expect(await offeredFor(page)).toEqual([]);
  },
);

test.for([{ written: false }, { written: true }])(
  'on this computer, a move keeps words the server took until the file has them (file has them: $written)',
  async ({ written }, { signal }) => {
    const page = pageOnServer();
    const file = new Y.Doc();
    onTestFinished(() => file.destroy());
    Y.applyUpdate(file, Y.encodeStateAsUpdate(page.server));
    const window = openWindow(null);
    const doc = await show(window, page);
    window.observeDiskAck(page.name, Y.encodeStateVector(page.server));
    type(doc, ' typed');
    await untilSent(page, window);
    if (written) window.observeDiskAck(page.name, Y.encodeStateVector(page.server));

    const moved = await move(window, page);

    expect(window.documentPathsUncommitted()).toEqual(written ? [] : [moved.name]);
    expect(window.documentPathsWithPendingEdits()).toEqual([]);
    const restarted = { name: moved.name, server: written ? page.server : file };
    const { shown } = await openMoved(openWindow(null), restarted, signal);
    expect(shown.source).toBe('Page typed');
  },
);

test('unsent words of a moved page wait to be sent although its old name is due for a change refresh', async () => {
  const page = pageOnServer();
  const window = openWindow();
  type(await show(window, page), ' draft');
  await close(window, page.name);
  const moved = await move(window, page);

  expect(await window.cacheDocumentForOffline(page.name)).toBe('deferred');

  expect(window.documentPathsUncommitted()).toEqual([moved.name]);
  expect(await toBeSentAt(moved.name)).toBe('Page draft');
  expect(await offeredFor(page)).toEqual([]);
});

test.for([
  { when: 'at once', later: (window: Window) => window },
  {
    when: 'after the app reloads',
    later: (window: Window) => {
      closeWindow(window);
      return openWindow();
    },
  },
])(
  'a page moved again $when, before its words were sent, still sends them once',
  async ({ later }, { signal }) => {
    const page = pageOnServer();
    const first = openWindow();
    const words = await show(first, page);
    type(words, ' draft');
    const written = surfacesOf(words);
    const between = await move(first, page);
    const window = later(first);

    const moved = await move(window, between);

    expect(window.documentPathsUncommitted()).toEqual([moved.name]);
    expect(await openMoved(openWindow(), moved, signal)).toEqual({
      shown: written,
      onServer: written,
    });
    expect(await readReplayOutboxEntry(storedAs(between.name))).toBeNull();
    expect(await offeredFor(page)).toEqual([]);
  },
);

test('words another window left waiting when it moved the page and closed go along when the page moves again', async ({
  signal,
}) => {
  const page = pageOnServer();
  const between = inArchive(page);
  const [window, other] = [openWindow(), openWindow()];
  const words = await show(other, page);
  type(words, ' draft');
  const written = surfacesOf(words);
  await show(window, between);
  await move(other, page);
  closeWindow(other);

  const moved = await move(window, between);

  expect(await openMoved(openWindow(), moved, signal)).toEqual({
    shown: written,
    onServer: written,
  });
  expect(await offeredFor(page)).toEqual([]);
});

test('unsent words of a moved page keep a copy on this device until the page that took them is saved here', async ({
  signal,
}) => {
  const page = pageOnServer();
  const earlier = openWindow();
  type(await show(earlier, page), ' draft');
  const moved = await move(earlier, page);
  closeWindow(earlier);
  const saves = Promise.withResolvers<void>();
  onTestFinished(() => saves.resolve());
  const window = makePool(
    'server-one',
    scope.accountId,
    (args) => {
      const copy = createClientPersistence(args);
      const save = copy.flushFullState.bind(copy);
      copy.flushFullState = () => saves.promise.then(save);
      return copy;
    },
    true,
  );
  window.open(moved.name);
  window.setActive(moved.name);
  const { entry, doc } = shownIn(window, moved.name);
  await connect(entry.provider);
  answer(entry.provider, moved.name, moved.server);
  await soon(() => expect(doc.getText('source').toString()).toBe('Page draft'));
  await soon(async () => expect(await toBeSentAt(moved.name)).toBeNull());
  expect(await offeredFor(page)).toContain('Page draft');

  saves.resolve();
  await waitForPageReplay(window, signal);

  expect(await offeredFor(page)).toEqual([]);
});

test('a page whose redirects and move answer arrive together sends its unsent words once', async ({
  signal,
}) => {
  const page = pageOnServer();
  const window = openWindow();
  const words = await show(window, page);
  type(words, ' draft');
  const written = surfacesOf(words);
  const server = followRedirects(window);

  server.redirects(page, inArchive(page));
  server.redirects(page, inArchive(page));
  const moved = await move(window, page);
  expect(await server.followed()).toHaveLength(1);

  expect(await openMoved(window, moved, signal)).toEqual({ shown: written, onServer: written });
  expect(await offeredFor(page)).toEqual([]);
});

async function refreshCopyOf(window: Window, { name }: Page) {
  void window.cacheDocumentForOffline(name);
  const { entry } = shownIn(window, name);
  await entry.persistenceAttachTask;
  expect(await entry.persistence?.whenSynced).toBe('loaded');
}

function browserRefusesToDeleteOnce({ name }: Page) {
  let refused = clientPersistenceDbName(storedAs(name));
  const remove = indexedDB.deleteDatabase.bind(indexedDB);
  const deleting = vi.spyOn(indexedDB, 'deleteDatabase').mockImplementation((database) => {
    if (database !== refused) return remove(database);
    refused = undefined;
    throw new DOMException('Internal error.', 'UnknownError');
  });
  onTestFinished(() => deleting.mockRestore());
}

test.for([
  { copy: 'holds a copy', prepare: async () => {} },
  { copy: 'is refreshing its copy', prepare: refreshCopyOf },
  {
    copy: 'is refreshing its copy and at first cannot delete the old one',
    prepare: async (window: Window, moved: Page, page: Page) => {
      await refreshCopyOf(window, moved);
      browserRefusesToDeleteOnce(page);
    },
  },
])(
  'a page that moved to a name under which this device $copy opens there with its unsent words, and sends them once',
  async ({ prepare }, { signal }) => {
    const page = pageOnServer();
    const moved = inArchive(page);
    const window = openWindow();
    const words = await show(window, page);
    await leaveSavedCopyOf(moved);
    type(words, ' draft', BOTH_VIEWS);
    const written = surfacesOf(words);
    await prepare(window, moved, page);
    const server = followRedirects(window);

    server.redirects(page, moved);
    await server.followed();

    expect(window.documentPathsUncommitted()).toEqual([moved.name]);
    expect(surfacesOf(await openWithoutServer(window, moved.name))).toEqual(written);
    expect(await openMoved(window, moved, signal)).toEqual({ shown: written, onServer: written });
    expect(await offeredFor(page)).toEqual([]);
    expect(await readStoredDocument(storedAs(page.name))).toBeNull();
  },
);

test('unsent words that moved with a page are offered once when another page takes its new name before the server answers', async () => {
  const page = pageOnServer();
  const moved = inArchive(page);
  const window = openWindow();
  const words = await show(window, page);
  await leaveSavedCopyOf(moved);
  type(words, ' draft', BOTH_VIEWS);
  const server = followRedirects(window);
  server.redirects(page, moved);
  await server.followed();
  await openWithoutServer(window, moved.name);

  await serverReplacesOpenFile(window, moved.name);

  expect(await offeredFor(page)).toEqual(['Page draft']);
});

test('words typed at the new name stay when the answer to the move arrives after the redirect', async () => {
  const page = pageOnServer();
  const window = openWindow();
  await show(window, page);
  const server = followRedirects(window);
  server.redirects(page, inArchive(page));
  await server.followed();
  const words = await show(window, inArchive(page));
  type(words, ' draft');
  await show(window, pageOnServer());

  const moved = await move(window, page);

  expect(shownIn(window, moved.name).doc).toBe(words);
  expect(words.getText('source').toString()).toBe('Page draft');
  expect(await offeredFor(page)).toEqual([]);
});

test.for([
  { page: 'an open page', prepare: show, closes: false },
  { page: 'an open page that closes right after it', prepare: show, closes: true },
  {
    page: 'an open page with unsent words',
    prepare: async (window: Window, page: Page) => {
      const doc = await show(window, page);
      type(doc, ' draft');
      return doc;
    },
    closes: false,
  },
  {
    page: 'a page reopened without the server',
    prepare: showThenReopenWithoutServer,
    closes: false,
  },
  {
    page: 'an open page with unsent words and no copy on this device yet',
    prepare: async (window: Window, page: Page) => {
      const doc = await showBeforeItsCopyLoads(window, page);
      type(doc, ' draft');
      return doc;
    },
    closes: false,
    openWindow: () => makePool(null, scope.accountId, undefined, true),
  },
])(
  'a deletion in $page is kept, whichever moment of a move to the place of a removed page it falls in',
  async ({ prepare, closes, openWindow: open = openWindow }, { signal }) => {
    await atEveryMoment(signal, async (moment) => {
      const window = open();
      const page = pageOnServer();
      await leaveSavedCopyOf(textFileAt(inArchive(page).name));
      const doc = await prepare(window, page);
      const before = doc.getText('source').toString();
      let deleted = false;
      const moved = await atStorageCall(moment, {
        act: () => {
          if (window.peek(page.name)?.provider.document === doc) {
            erase(doc, 'Pa');
            deleted = true;
            if (closes) window.close(page.name);
          }
          window.open(page.name);
        },
        during: () => move(window, page),
      });
      window.setExpectedServerInstanceId('server-one');
      const { shown } = await openMoved(window, moved, signal);
      const kept = deleted ? before.replace('Pa', '') : before;
      expect(shown.source, `moment ${moment}`).toBe(kept);
      expect(window.has(page.name)).toBe(false);
      expect(await offeredFor(page)).toEqual([]);
      closeWindow(window);
      return deleted;
    });
  },
);

test('a move whose words this device cannot store leaves the page and its words under the old name', async () => {
  const page = pageOnServer();
  const window = openWindow();
  const words = await show(window, page);
  type(words, ' draft');
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(quotaExceeded);

  await expect(move(window, page)).rejects.toThrow();

  expect(shownIn(window, page.name).doc).toBe(words);
  expect(words.getText('source').toString()).toBe('Page draft');
  expect(window.documentPathsUncommitted()).toEqual([page.name]);
});

const STEPS_OF_A_MOVE = [
  'reads its copy',
  'reads its copy again',
  'checks its copy before deleting it',
  'reads its copy once more because it changed',
] as const;
const STEPS_OF_MOVING_A_CLOSED_PAGE = [
  'finds its copy',
  'finds its version',
  ...STEPS_OF_A_MOVE,
] as const;

type Step = (typeof STEPS_OF_MOVING_A_CLOSED_PAGE)[number] | 'deletes its copy' | 'loads its copy';

function browserSilentOnce(
  page: Page,
  silentAt: Step,
  openings: readonly Step[] = STEPS_OF_A_MOVE,
  before: (step: Step | undefined) => void = () => {},
) {
  const copy = clientPersistenceDbName(storedAs(page.name));
  const open = indexedDB.open.bind(indexedDB);
  const remove = indexedDB.deleteDatabase.bind(indexedDB);
  const silent = Promise.withResolvers<void>();
  const answers: (() => void)[] = [];
  let opened = 0;
  const ask = (step: Step | undefined, request: () => IDBOpenDBRequest) => {
    before(step);
    if (step !== silentAt && answers.length === 0) return request();
    const unanswered: IDBOpenDBRequest = Object.create(IDBOpenDBRequest.prototype, {
      result: { value: undefined, writable: true },
      onsuccess: { value: null, writable: true },
      onerror: { value: null, writable: true },
      onupgradeneeded: { value: null, writable: true },
      onblocked: { value: null, writable: true },
    });
    answers.push(() => {
      const answered = request();
      answered.onsuccess = (event) => {
        Object.assign(unanswered, { result: answered.result });
        unanswered.onsuccess?.(event);
      };
    });
    silent.resolve();
    return unanswered;
  };
  const asking = [
    vi
      .spyOn(indexedDB, 'open')
      .mockImplementation((name, version) =>
        name === copy ? ask(openings[opened++], () => open(name, version)) : open(name, version),
      ),
    vi
      .spyOn(indexedDB, 'deleteDatabase')
      .mockImplementation((name) =>
        name === copy ? ask('deletes its copy', () => remove(name)) : remove(name),
      ),
  ];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const outlasting = async <T>(work: () => Promise<T>) => {
    const working = work();
    await silent.promise;
    await vi.advanceTimersByTimeAsync(10_000);
    const outcome = await working;
    for (const spy of asking) spy.mockRestore();
    vi.useRealTimers();
    return outcome;
  };
  return {
    outlasting,
    outlastedByMoveIn: (window: Window) =>
      outlasting(() => move(window, page).catch(() => 'not moved' as const)),
    async answers() {
      for (const answer of answers) answer();
      for (let turn = 0; turn < 60; turn += 1) await nextTurn();
    },
  };
}

function wordsOf(text: string) {
  return text.split(' ').toSorted().join(' ');
}

test.for([
  ['an open', 'reads its copy', 'no words', 'mine', false],
  ['an open', 'reads its copy', 'words from before', 'mine', true],
  ['an open', 'reads its copy again', 'no words', 'mine', false],
  ['an open', 'reads its copy again', 'words from before', 'mine theirs', false],
  ['an open', 'reads its copy again', 'words of that moment', 'mine', true],
  ['an unedited', 'reads its copy again', 'words from before', 'theirs', false],
  ['a closed', 'reads its copy again', 'no words', 'mine', false],
  ['an open', 'checks its copy before deleting it', 'no words', 'mine', false],
  ['an open', 'checks its copy before deleting it', 'words of that moment', 'mine', true],
  ['an open', 'reads its copy once more because it changed', 'no words', 'mine', false],
  ['an open', 'reads its copy once more because it changed', 'words of that moment', 'mine', true],
  ['a closed', 'reads its copy once more because it changed', 'words of that moment', 'mine', true],
  ['an open', 'deletes its copy', 'no words', 'mine', false],
  ['an open', 'deletes its copy', 'words from before', 'mine theirs', false],
] as const)(
  'when the browser falls silent as the move of %s page %s, with %s of another window in it, the page moves with "%s", and a late answer offers what the page lacks (%s) once',
  async ([kind, silentAt, theirs, moves, offers], { signal }) => {
    const page = pageOnServer();
    const [window, other] = [openWindow(), openWindow()];
    const words = await show(window, page);
    const elsewhere = await show(other, page);
    if (theirs === 'words from before') type(elsewhere, ' theirs');
    const changesAt = STEPS_OF_A_MOVE[3] === silentAt ? STEPS_OF_A_MOVE[2] : silentAt;
    const change = {
      'words from before': () => {},
      'words of that moment': () => type(elsewhere, ' theirs'),
      'no words': () => serverSends(page, [other]),
    }[theirs];
    if (changesAt === silentAt && theirs !== 'words of that moment') {
      await close(other, page.name);
      closeWindow(other);
    }
    if (kind !== 'an unedited') type(words, ' mine');
    if (kind === 'a closed') await close(window, page.name);
    const browser = browserSilentOnce(
      page,
      silentAt,
      kind === 'a closed' ? STEPS_OF_MOVING_A_CLOSED_PAGE : STEPS_OF_A_MOVE,
      (step) => {
        if (step === changesAt && other.has(page.name)) change();
      },
    );

    const moved = await browser.outlastedByMoveIn(window);

    if (moved === 'not moved') return expect.unreachable('the page moves');
    expect(window.documentPathsUncommitted()).toEqual([moved.name]);
    const { shown, onServer } = await openMoved(openWindow(), moved, signal);
    expect(wordsOf(shown.source)).toBe(wordsOf(`${page.server.getText('source')} ${moves}`));
    expect(onServer).toEqual(shown);
    expect(await offeredFor(page)).toEqual([]);
    await copyOnThisDevice(page.name);

    await browser.answers();

    expect((await offeredFor(page)).map(wordsOf)).toEqual(offers ? ['Page mine theirs'] : []);
    expect(vi.mocked(showRecoveredEdit)).toHaveBeenCalledTimes(offers ? 1 : 0);
    expect(window.documentPathsUncommitted()).not.toContain(page.name);
    expect(await readStoredDocument(storedAs(page.name))).toBeNull();
  },
);

function closedPageWhoseMoveStallsAt(silentAt: 'finds its copy' | 'finds its version') {
  return async (page: Page) => {
    const earlier = openWindow();
    type(await show(earlier, page), ' draft');
    await close(earlier, page.name);
    closeWindow(earlier);
    return {
      window: openWindow(),
      browser: browserSilentOnce(page, silentAt, STEPS_OF_MOVING_A_CLOSED_PAGE),
    };
  };
}

const movesOnlyOnceTheBrowserAnswers: Record<
  string,
  (page: Page) => Promise<{ window: Window; browser: ReturnType<typeof browserSilentOnce> }>
> = {
  'a page that is not open': closedPageWhoseMoveStallsAt('finds its copy'),
  'a page that is not open and whose copy was found':
    closedPageWhoseMoveStallsAt('finds its version'),
  'an unedited page whose copy holds words of a closed window': async (page) => {
    const [window, other] = [openWindow(), openWindow()];
    await show(window, page);
    type(await show(other, page), ' draft');
    await close(other, page.name);
    closeWindow(other);
    return { window, browser: browserSilentOnce(page, 'reads its copy') };
  },
  'an edited page whose copy is still loading': async (page) => {
    const window = openWindow();
    await show(window, page);
    await close(window, page.name);
    const browser = browserSilentOnce(page, 'loads its copy', ['loads its copy']);
    type(await showBeforeItsCopyLoads(window, page), ' draft');
    return { window, browser };
  },
};

test.for(Object.entries(movesOnlyOnceTheBrowserAnswers))(
  '%s stays under the old name with its unsent words when the browser never answers for its copy',
  async ([, scene]) => {
    const page = pageOnServer();
    const { window, browser } = await scene(page);

    expect(await browser.outlastedByMoveIn(window)).toBe('not moved');

    expect(window.documentPathsUncommitted()).toEqual([page.name]);
    await browser.answers();
    expect((await copyOnThisDevice(page.name)).getText('source').toString()).toBe('Page draft');
    expect(await offeredFor(page)).toEqual([]);
  },
);

test('a move to the name of a removed page offers the unsent words this device still holds of that page, and keeps those of the moved one', async ({
  signal,
}) => {
  const page = pageOnServer();
  const removed = textFileAt(inArchive(page).name);
  const window = openWindow();
  type(await show(window, removed), ' and more');
  await close(window, removed.name);
  type(await show(window, page), ' draft');

  const moved = await move(window, page);

  expect(await offeredFor(page)).toEqual(['A text file and more']);
  expect(Object.fromEntries(await window.localDocumentIds(['Archive']))).toEqual({
    [moved.name]: `id of ${page.name}`,
  });
  expect((await openMoved(window, moved, signal)).shown.source).toBe('Page draft');
});

async function editWaitsUnder(name: string, page: Page, edit: (doc: Y.Doc) => void) {
  const earlier = openWindow();
  edit(await show(earlier, page));
  await reconciler(earlier).reconcileLocalRename({
    renamed: [{ fromPath: page.name, toPath: name }],
  });
  closeWindow(earlier);
}

async function waitingUnder(name: string) {
  const row = await readReplayOutboxEntry(storedAs(name));
  if (row === null) throw new Error(`No edit waits under ${name}`);
  const doc = new Y.Doc();
  onTestFinished(() => doc.destroy());
  Y.applyUpdate(doc, row.fullState);
  return surfacesOf(doc);
}

test.for([
  { emptied: 'a whole page', views: BOTH_VIEWS },
  { emptied: 'the visual text of a page', views: ['visual'] as const },
])(
  'an unsent edit that emptied $emptied, which no copy can hold, keeps the name it waits under, and a page with unsent words stays where it is',
  async ({ views }) => {
    const page = pageOnServer();
    const { name } = inArchive(page);
    const removed = pageOnServer(`Drafts/${page.name}`);
    removed.server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'removed-epoch');
    await editWaitsUnder(name, removed, (doc) => erase(doc, 'Page', views));
    const waiting = await waitingUnder(name);
    const window = openWindow();
    const words = await show(window, page);
    type(words, ' draft');

    await expect(move(window, page)).rejects.toThrow('Cannot durably preserve renamed edits');

    expect(await waitingUnder(name)).toEqual(waiting);
    expect(shownIn(window, page.name).doc).toBe(words);
    expect(words.getText('source').toString()).toBe('Page draft');
    expect(await offeredFor(inArchive(page))).toEqual([]);
  },
);

test('unsent words typed in the source of a page whose visual text is still blank make room for the page that takes its name, and are offered', async () => {
  const page = pageOnServer();
  const { name } = inArchive(page);
  const removed = { name: `Drafts/${page.name}`, server: new Y.Doc() };
  onTestFinished(() => removed.server.destroy());
  removed.server.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, 'removed-epoch');
  const blank = new Y.XmlElement('paragraph');
  blank.insert(0, [new Y.XmlText('')]);
  removed.server.getXmlFragment('default').insert(0, [blank]);
  await editWaitsUnder(name, removed, (doc) => type(doc, 'Removed page'));
  const window = openWindow();
  type(await show(window, page), ' draft');

  await move(window, page);

  expect((await waitingUnder(name)).source).toBe('Page draft');
  expect(await offeredFor(inArchive(page))).toEqual(['Removed page']);
});

test('unsent words this device holds of a removed page are offered, and stay out of the page that took its name, when that one moves as it loads', async ({
  signal,
}) => {
  const page = pageOnServer();
  const earlier = openWindow();
  const notes = vi.spyOn(localStorage, 'setItem').mockImplementation(quotaExceeded);
  type(await show(earlier, textFileAt(page.name)), ' and more');
  await close(earlier, page.name);
  closeWindow(earlier);
  notes.mockRestore();
  const window = openWindow();
  window.open(page.name);
  window.setActive(page.name);
  const { entry } = shownIn(window, page.name);
  await connect(entry.provider);
  const moving = Promise.withResolvers<Page>();

  const moved = await atStorageCall(1, {
    act: () => moving.resolve(move(window, page)),
    during: () => {
      answer(entry.provider, page.name, page.server);
      return moving.promise;
    },
  });

  expect((await openMoved(openWindow(), moved, signal)).shown.source).toBe('Page');
  expect(await offeredFor(page)).toEqual(['A text file and more']);
});

test.for([
  { typed: 'after that one loaded', loaded: true },
  { typed: 'before that one loaded', loaded: false },
])(
  'words another window left waiting under the name of a removed page, typed $typed, are offered once, and stay out of the page that took the name, whichever moment of its move this one loads in',
  async ({ loaded }, { signal }) => {
    await atEveryMoment(signal, async (moment) => {
      const page = pageOnServer();
      const removed = textFileAt(`Drafts/${page.name}`);
      const earlier = openWindow();
      if (loaded) type(await show(earlier, removed), ' and more');
      else type(await openWithoutServer(earlier, removed.name), 'A text file and more');
      await reconciler(earlier).reconcileLocalRename({
        renamed: [{ fromPath: removed.name, toPath: page.name }],
      });
      closeWindow(earlier);
      const window = openWindow();
      window.open(page.name);
      window.setActive(page.name);
      const { entry } = shownIn(window, page.name);
      await connect(entry.provider);
      const loads = vi.fn(() => answer(entry.provider, page.name, page.server));

      const moved = await atStorageCall(moment, { act: loads, during: () => move(window, page) });

      const { shown, onServer } = await openMoved(openWindow(), moved, signal);
      expect(shown.source, `loaded at storage call ${moment}`).toBe('Page');
      expect(onServer.source).toBe('Page');
      expect(await offeredFor(page), `loaded at storage call ${moment}`).toEqual([
        'A text file and more',
      ]);
      expect(await toBeSentAt(moved.name)).toBeNull();
      return loads.mock.calls.length > 0;
    });
  },
);

const movedOntoOpenFile: Record<string, (page: Page) => Promise<Window>> = {
  'what was typed before the page closed': async (page) => {
    const window = openWindow();
    type(await show(window, page), ' draft');
    await close(window, page.name);
    await show(window, textFileAt(inArchive(page).name));
    await move(window, page);
    return window;
  },
  'what was typed after the page reopened without the server': async (page) => {
    const window = openWindow();
    type(await showThenReopenWithoutServer(window, page), ' draft');
    await show(window, textFileAt(inArchive(page).name));
    await move(window, page);
    return window;
  },
  'what was typed in another window that moved the page and closed': async (page) => {
    const [window, other] = [openWindow(), openWindow()];
    await show(window, textFileAt(inArchive(page).name));
    type(await show(other, page), ' draft');
    await move(other, page);
    closeWindow(other);
    return window;
  },
};

test.for(Object.entries(movedOntoOpenFile))(
  'a page moved onto the open text file it replaces offers %s',
  async ([, scene]) => {
    const page = pageOnServer();
    const window = await scene(page);

    await serverReplacesOpenFile(window, inArchive(page).name);

    expect(await offeredFor(page)).toContain('Page draft');
    expect(await toBeSentAt(inArchive(page).name)).toBeNull();
  },
);

test('unsent words of a page moved onto an open text file are offered or still to be sent, whichever moment the file is replaced', async ({
  signal,
}) => {
  await atEveryMoment(signal, async (moment) => {
    const page = pageOnServer();
    const window = openWindow();
    type(await show(window, page), ' draft');
    await show(window, textFileAt(inArchive(page).name));
    let replaced: Promise<void> | undefined;
    const moved = await atStorageCall(moment, {
      act: () => {
        replaced = serverReplacesOpenFile(window, inArchive(page).name);
      },
      during: () => move(window, page),
    });
    await (replaced ?? serverReplacesOpenFile(window, moved.name));
    const kept = [...(await offeredFor(page)), await toBeSentAt(moved.name)];
    expect(kept, `moment ${moment}`).toContain('Page draft');
    closeWindow(window);
    return replaced !== undefined;
  });
});

test('words typed into an open text file while a moved page replaces it are offered, whichever moment they fall in', async ({
  signal,
}) => {
  await atEveryMoment(signal, async (moment) => {
    const page = pageOnServer();
    const window = openWindow();
    type(await show(window, page), ' draft');
    const file = await show(window, textFileAt(inArchive(page).name));
    const moved = await move(window, page);
    let typed = false;
    await atStorageCall(moment, {
      act: () => {
        if (window.peek(moved.name)?.provider.document !== file) return;
        type(file, ' and more');
        typed = true;
      },
      during: () => serverReplacesOpenFile(window, moved.name),
    });
    const offered = await offeredFor(page);
    expect(offered).toContain('Page draft');
    if (typed) expect(offered, `moment ${moment}`).toContain('A text file and more');
    closeWindow(window);
    return typed;
  });
});

test('Try again offers the words of a page moved onto an open text file once this device can store them', async () => {
  const page = pageOnServer();
  const window = openWindow();
  type(await show(window, page), ' draft');
  const file = await show(window, textFileAt(inArchive(page).name));
  const moved = await move(window, page);
  const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(quotaExceeded);
  shownIn(window, moved.name).entry.provider.permissionDeniedHandler('doc-lineage-mismatch');
  const tryAgain = await soon(() => {
    const told = vi.mocked(showRecoveryFailure).mock.calls.find(([about]) => about === moved.name);
    if (told?.[2] === undefined) throw new Error('Expected the person to be told');
    return told[2];
  });
  expect(shownIn(window, moved.name).doc).toBe(file);
  expect(await offeredFor(page)).toEqual([]);
  full.mockRestore();

  await tryAgain();

  expect(await offeredFor(page)).toContain('Page draft');
});

test('a copy the browser answered for late stays until this device can store its words, and Try again offers them, and then what came into it since', async () => {
  const page = pageOnServer();
  const [window, other] = [openWindow(), openWindow()];
  const words = await show(window, page);
  const elsewhere = await show(other, page);
  type(elsewhere, ' theirs');
  type(words, ' mine');
  const browser = browserSilentOnce(page, 'reads its copy');
  await browser.outlastedByMoveIn(window);
  const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(quotaExceeded);

  await browser.answers();

  const tryAgain = vi.mocked(showRecoveryFailure).mock.lastCall?.[2];
  if (tryAgain === undefined) return expect.unreachable('the person is told');
  expect(await offeredFor(page)).toEqual([]);
  full.mockRestore();
  type(elsewhere, ' later');
  await saved(other, page.name);

  await tryAgain();

  await vi.waitFor(async () => expect(await readStoredDocument(storedAs(page.name))).toBeNull());
  expect((await offeredFor(page)).map(wordsOf).toSorted()).toEqual([
    'Page later mine theirs',
    'Page mine theirs',
  ]);
});

test('Try again ends although the browser does not answer when the copy it has kept is deleted', async () => {
  const page = pageOnServer();
  const [window, other] = [openWindow(), openWindow()];
  const words = await show(window, page);
  type(await show(other, page), ' theirs');
  await close(other, page.name);
  type(words, ' mine');
  const browser = browserSilentOnce(page, 'reads its copy');
  await browser.outlastedByMoveIn(window);
  const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(quotaExceeded);
  await browser.answers();
  const tryAgain = vi.mocked(showRecoveryFailure).mock.lastCall?.[2];
  if (tryAgain === undefined) return expect.unreachable('the person is told');
  full.mockRestore();
  const silentLater = browserSilentOnce(page, 'deletes its copy');

  await silentLater.outlasting(tryAgain);

  expect((await offeredFor(page)).map(wordsOf)).toEqual(['Page mine theirs']);
  await silentLater.answers();
  expect(await readStoredDocument(storedAs(page.name))).toBeNull();
});

test('a page saved by an earlier version of the app, with nothing unsent, offers nothing when it moves onto an open text file', async () => {
  const page = pageOnServer();
  const window = openWindow();
  await show(window, page);
  await close(window, page.name);
  await forgetWhatServerConfirmed(page.name);
  await show(window, textFileAt(inArchive(page).name));

  const moved = await move(window, page);
  expect(await toBeSentAt(moved.name)).toBe('Page');
  await serverReplacesOpenFile(window, moved.name);

  expect(await offeredFor(page)).toEqual([]);
});

test('the pages this device keeps in a folder are found by their identity when the move of the folder goes unanswered', async () => {
  const [open, saved, waiting] = ['notes/open.md', 'notes/saved.md', 'waiting.md'].map(
    pageOnServer,
  );
  if (!open || !saved || !waiting) throw new Error('Expected three pages');
  const earlier = openWindow();
  const notes = vi.spyOn(localStorage, 'setItem').mockImplementation(quotaExceeded);
  await show(earlier, saved);
  await close(earlier, saved.name);
  type(await show(earlier, waiting), ' draft');
  await reconciler(earlier).reconcileLocalRename({
    renamed: [{ fromPath: waiting.name, toPath: 'notes/waiting.md' }],
  });
  closeWindow(earlier);
  notes.mockRestore();
  const window = openWindow();
  await show(window, open);

  expect(Object.fromEntries(await window.localDocumentIds(['notes']))).toEqual({
    'notes/open.md': 'id of notes/open.md',
    'notes/saved.md': 'id of notes/saved.md',
    'notes/waiting.md': 'id of waiting.md',
  });
});

test('keeps words carried to the new name after a colleague removed the line', async ({
  signal,
}) => {
  const window = openWindow();
  const page = pageOnServer();
  const doc = await show(window, page);
  type(doc, ' by noon', ['visual']);
  page.server.getXmlFragment('default').delete(0, 1);
  const moved = await move(window, page);
  const keptMeanwhile: boolean[] = [];
  vi.mocked(showRecoveredEdit).mockImplementationOnce(() => {
    keptMeanwhile.push(editsAreBeingKept());
  });
  await openMoved(window, moved, signal);
  expect(await offeredFor(moved)).toEqual(['Page by noon\n']);
  expect((await edits()).map(({ reason }) => reason)).toEqual(['missing-words']);
  expect(keptMeanwhile).toEqual([true]);
});
