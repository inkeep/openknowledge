import { randomUUID } from 'node:crypto';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { emitProviderEvent } from '@/test-utils/hocuspocus-provider.test-helper';
import { deletePageRequest, movePathRequest } from '../../tests/integration/test-harness';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { waitForSavedWork } from '../lib/install-stale-tab-reload-prompt';
import { DRAIN_TIMEOUT_MS } from './pending-document-sync';
import { readRecoveredEdits } from './recovered-edits';
import { eventually, type OpenPage, windowsOnAServer } from './windows-on-a-server.test-helper';

const windows = windowsOnAServer();
const {
  bytesSent,
  closeWindow,
  connections,
  createPage,
  forgetSent,
  goOffline,
  goOnline,
  openWindow,
  recoveryScope,
  releaseReceipts,
  serverText,
  show,
  untilNothingWaits,
  untilSaved,
  untilServerHas,
  withholdReceipts,
} = windows;

const LONG_PAGE = Array.from(
  { length: 400 },
  (_, row) => `- Item ${row}: follow up on the launch checklist with the owning team\n`,
).join('');

function type(page: OpenPage, text: string): void {
  page.provider.document.getText('source').insert(0, text);
}

function textOf(page: OpenPage): string {
  return page.provider.document.getText('source').toString();
}

async function expectSentOnceAndAlone(page: OpenPage, words: string): Promise<void> {
  await untilSaved(page);
  const text = await serverText(page.documentPath);
  expect(text).toBe(`${words}${LONG_PAGE}`);
  expect(textOf(page)).toBe(text);
  expect(bytesSent(page.documentPath)).toBeLessThan(LONG_PAGE.length / 4);
}

test('words typed offline reach the server once on reconnecting, without a copy of the page', async () => {
  const window = await openWindow();
  const [page] = await show(window, await createPage(LONG_PAGE));
  forgetSent();

  await goOffline();
  type(page, 'typed offline\n');
  await goOnline();

  await untilServerHas(page.documentPath, 'typed offline');
  await expectSentOnceAndAlone(page, 'typed offline\n');
});

test('words taken back with Undo on a new page come back to both people with Redo after the connection was lost', async () => {
  const [mine, theirs] = [await openWindow(), await openWindow()];
  const documentPath = await createPage();
  const [page] = await show(mine, documentPath);
  const [other] = await show(theirs, documentPath);
  const body = page.provider.document.getXmlFragment('default');
  body.delete(0, body.length);
  const undo = new Y.UndoManager(body);
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText('First words.')]);
  body.insert(0, [paragraph]);
  await eventually(() => textOf(other)).toBe('First words.\n');
  undo.undo();
  await untilSaved(page);
  await eventually(() => [textOf(page), textOf(other)]).toEqual(['', '']);

  await goOffline();
  expect(mine.open(documentPath) === page).toBe(true);
  await goOnline();
  await untilSaved(page);
  const [theirPage] = await show(theirs, documentPath);
  undo.redo();

  await eventually(() => [textOf(page), textOf(theirPage)]).toEqual([
    'First words.\n',
    'First words.\n',
  ]);
  await untilServerHas(documentPath, 'First words.');
});

test.each(['before', 'after'])(
  'words typed offline in a window that closed reach the server once when the page is reopened, without a copy of the page, with the network back %s that',
  async (networkBack) => {
    const documentPath = await createPage(LONG_PAGE);
    const closed = await openWindow();
    const [typedIn] = await show(closed, documentPath);
    await goOffline();
    type(typedIn, 'typed offline\n');
    await closeWindow(closed);
    expect(await serverText(documentPath)).toBe(LONG_PAGE);
    forgetSent();

    const next = await openWindow();
    if (networkBack === 'before') await goOnline();
    const [page] = await show(next, documentPath);
    await eventually(() => textOf(page)).toBe(`typed offline\n${LONG_PAGE}`);
    await goOnline();

    await untilServerHas(documentPath, 'typed offline');
    await expectSentOnceAndAlone(page, 'typed offline\n');
  },
);

test('words typed offline and deletions made offline in a window that closed are sent by the next window, with nobody opening their pages', async () => {
  const [typedIn, emptied, other] = [
    await createPage(LONG_PAGE),
    await createPage('Cut'),
    await createPage(),
  ];
  const closed = await openWindow();
  const [first, second] = await show(closed, typedIn, emptied);
  await goOffline();
  type(first, 'typed offline');
  second.provider.document.getText('source').delete(0, 'Cut'.length);
  await closeWindow(closed);
  expect(await serverText(emptied)).toBe('Cut');

  await goOnline();
  forgetSent();
  const next = await openWindow({ maxSize: 2 });
  const inTabs = new Set<string>();
  next.setOnChange(() => {
    for (const documentPath of next.editorEntries.keys()) inTabs.add(documentPath);
  });
  expect(next.unsavedWorkReport().documentPaths).toEqual([typedIn, emptied].sort());
  await show(next, other);

  await untilNothingWaits(next);
  expect(await serverText(typedIn)).toBe(`typed offline${LONG_PAGE}`);
  expect(bytesSent(typedIn)).toBeLessThan(LONG_PAGE.length / 4);
  expect(await serverText(emptied)).toBe('');
  expect([...inTabs]).toEqual([other]);
  expect(next.openPaths()).toEqual([other]);
});

test('words kept on this device are sent when their page opens, though the browser lost the list of waiting pages', async () => {
  const documentPath = await createPage(LONG_PAGE);
  const closed = await openWindow();
  const [typedIn] = await show(closed, documentPath);
  await goOffline();
  type(typedIn, 'typed offline\n');
  await closeWindow(closed);
  globalThis.localStorage.clear();
  await goOnline();

  const next = await openWindow();
  const [page] = await show(next, documentPath);

  await untilServerHas(documentPath, 'typed offline');
  await untilSaved(page);
  expect(await serverText(documentPath)).toBe(`typed offline\n${LONG_PAGE}`);
  expect(textOf(page)).toBe(`typed offline\n${LONG_PAGE}`);
});

test('words and deletions of hidden pages are sent on reconnecting one page at a time, beside the page being read, and pages with nothing to send stay disconnected', async () => {
  const window = await openWindow({ maxSize: 5 });
  const [read, typedIn, emptied, clean] = await show(
    window,
    await createPage(),
    await createPage(),
    await createPage('Cut'),
    await createPage(),
  );
  await goOffline();
  type(typedIn, 'typed offline');
  emptied.provider.document.getText('source').delete(0, 'Cut'.length);
  window.setActivityPaths(new Set([read.documentPath]));
  await eventually(() => typedIn.syncState).toBe('suspended');
  const hidden = [typedIn, emptied, clean];
  const connectedTogether: string[][] = [];
  for (const { provider } of hidden)
    provider.on('outgoingMessage', () =>
      connectedTogether.push(
        hidden.filter((page) => page.provider.isAttached).map((page) => page.documentPath),
      ),
    );

  await goOnline();
  type(read, 'typed meanwhile');

  await untilServerHas(read.documentPath, 'typed meanwhile');
  await untilNothingWaits(window);
  expect(await serverText(typedIn.documentPath)).toBe('typed offline');
  expect(await serverText(emptied.documentPath)).toBe('');
  expect(new Set(connectedTogether.map((paths) => paths.join()))).toEqual(
    new Set([typedIn.documentPath, emptied.documentPath]),
  );
  await eventually(() => hidden.filter((page) => page.provider.isAttached)).toEqual([]);
  expect(connections(read.documentPath)).toBe(1);

  await show(window, typedIn.documentPath);
  expect(textOf(typedIn)).toBe('typed offline');
});

test('words typed just before their page is hidden hold a reload until the server has them', async () => {
  const window = await openWindow();
  const [page, other] = await show(window, await createPage(), await createPage());

  type(page, 'last words');
  await show(window, other.documentPath);
  expect(page.provider.isAttached).toBe(false);
  expect(window.hasUnsavedWork()).toBe(true);

  await expect(waitForSavedWork(window, 10_000)).resolves.toBe('saved');
  expect(await serverText(page.documentPath)).toBe('last words');
});

test('a window put in the background while offline sends its words when the network is back, and connects its open page again when it returns', async () => {
  const lifecycle = new CollaborationLifecycle({ graceMs: 0 });
  lifecycle.setEnabled(true);
  const window = await openWindow({ lifecycle });
  const [page, hidden] = await show(window, await createPage(), await createPage());
  await show(window, page.documentPath);
  await goOffline();
  type(page, 'typed offline');
  lifecycle.setHidden(true);
  await eventually(() => lifecycle.isSuspended).toBe(true);

  await goOnline();

  await untilServerHas(page.documentPath, 'typed offline');
  await untilNothingWaits(window);
  await eventually(() => page.syncState).toBe('suspended');
  expect(window.session.websocket.shouldConnect).toBe(false);
  lifecycle.setHidden(false);
  await eventually(() => page.syncState).toBe('synced');
  expect(hidden.syncState).toBe('suspended');
});

test('words typed offline in a page that was moved meanwhile reach it under its new name', async () => {
  const window = await openWindow();
  const [page] = await show(window, await createPage());
  const from = page.documentPath;
  const to = `renamed-${randomUUID()}.md`;
  const moved = vi.fn(async () => {
    await window.renameAndClearPersistence(from, to);
    window.open(to);
    window.setActive(to);
  });
  window.setOnRenameRedirect(() => void moved());
  await goOffline();
  type(page, 'typed offline');
  expect(
    (await movePathRequest(windows.server, { kind: 'file', fromPath: from, toPath: to })).ok,
  ).toBe(true);

  await goOnline();

  await untilServerHas(to, 'typed offline');
  await untilNothingWaits(window);
  await eventually(() => window.hasPendingReplay()).toBe(false);
  expect(await serverText(to)).toBe('typed offline');
  expect(await readRecoveredEdits(recoveryScope())).toEqual([]);
  expect(moved).toHaveBeenCalledOnce();
  expect(window.has(from)).toBe(false);
});

test('words typed offline in a page that was deleted meanwhile are kept as a copy, and the page is not opened again', async () => {
  const window = await openWindow();
  const [other, page] = await show(window, await createPage(), await createPage());
  const { documentPath } = page;
  const deleted = vi.fn(() =>
    window.closeAndClearPersistence(documentPath, false, 'document-deleted'),
  );
  window.setOnDocDeleted(() => void deleted());
  await goOffline();
  type(page, 'typed offline');
  expect((await deletePageRequest(windows.server, documentPath)).ok).toBe(true);

  await goOnline();

  await eventually(() => readRecoveredEdits(recoveryScope())).toEqual([
    expect.objectContaining({ documentPath, markdown: 'typed offline' }),
  ]);
  type(other, 'typed after');
  window.setActivityPaths(new Set());
  window.clearActive();
  await untilServerHas(other.documentPath, 'typed after');
  await untilNothingWaits(window);
  expect(deleted).toHaveBeenCalledOnce();
  expect(window.has(documentPath)).toBe(false);
});

test('words typed in a page that is being downloaded when the connection drops are sent by the next window', async () => {
  const documentPath = await createPage('saved');
  const lookup = Promise.withResolvers<null>();
  const closed = await openWindow({ peekStoredLineageEpoch: () => lookup.promise });
  const downloading = closed.cacheDocumentForOffline(documentPath);
  const page = closed.entries.get(documentPath);
  if (page?.kind !== 'active') throw new Error('Expected the page to load');
  await eventually(() => page.hasSynced).toBe(true);
  await goOffline();
  type(page, 'typed ');
  lookup.resolve(null);
  expect(await downloading).toBe('cached');
  await closeWindow(closed);
  expect(await serverText(documentPath)).toBe('saved');

  await goOnline();
  const next = await openWindow();
  await untilServerHas(documentPath, 'typed saved');
  await untilNothingWaits(next);
});

test('words of a closed window that the server confirms only after the time limit are sent once, and then nothing waits', async () => {
  const documentPath = await createPage();
  const closed = await openWindow();
  const [typedIn] = await show(closed, documentPath);
  await goOffline();
  type(typedIn, 'typed offline');
  await closeWindow(closed);
  await goOnline();
  withholdReceipts();
  const next = await openWindow();
  await untilServerHas(documentPath, 'typed offline');

  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + DRAIN_TIMEOUT_MS });
  try {
    await eventually(() => next.entries.get(documentPath)?.provider.isAttached).toBe(false);
    expect(next.unsavedWorkReport().documentPaths).toEqual([documentPath]);
    vi.setSystemTime(Date.now() + DRAIN_TIMEOUT_MS);
    releaseReceipts();
    await untilNothingWaits(next);
  } finally {
    vi.useRealTimers();
  }
  expect(await serverText(documentPath)).toBe('typed offline');
});

test('words of a closed window reach the server from a hidden page whose own copy another window had cleared', async () => {
  const documentPath = await createPage();
  const next = await openWindow();
  await show(next, documentPath);
  await show(next, await createPage());
  const clearing = await openWindow();
  await show(clearing, documentPath);
  await clearing.closeAndClearPersistence(documentPath);
  await closeWindow(clearing);
  const closed = await openWindow();
  const [typedIn] = await show(closed, documentPath);
  closed.session.detach(typedIn.provider);
  type(typedIn, 'typed offline');
  await closeWindow(closed);

  next.resyncUnsavedWork();

  await untilServerHas(documentPath, 'typed offline');
  await untilNothingWaits(next);
});

test.each([
  {
    refused: 'refuses the page for a moment',
    refuse: (page: OpenPage) =>
      page.provider.permissionDeniedHandler(COLLABORATION_REJECTION.temporarilyUnavailable),
  },
  {
    refused: 'closes the page again and again',
    refuse: (page: OpenPage) =>
      eventually(() => {
        if (!page.serverDrivenCloseReauthInFlight)
          emitProviderEvent(page.provider, 'close', {
            event: { code: 1000, reason: 'Reset Connection' },
          });
        return page.provider.isAttached;
      }).toBe(false),
  },
])('words hold a reload while the server $refused, until it has them', async ({ refuse }) => {
  const window = await openWindow();
  const [page] = await show(window, await createPage());
  withholdReceipts();
  type(page, 'typed');
  const results: string[] = [];
  const saved = waitForSavedWork(window, 10_000).then((result) => results.push(result));
  const address = page.provider.effectiveName;

  await refuse(page);
  await eventually(() => page.provider.isAttached && page.provider.effectiveName !== address).toBe(
    true,
  );
  expect(results).toEqual([]);
  releaseReceipts();
  await saved;

  expect(results).toEqual(['saved']);
  expect(await serverText(page.documentPath)).toBe('typed');
});

test('refreshing pages kept for offline reading saves what a teammate wrote since, and says each time that a page was moved', async () => {
  const window = await openWindow();
  const [kept, moving] = [await createPage('old text'), await createPage()];
  window.setActivityPaths(new Set([kept, moving]));
  for (const documentPath of [kept, moving]) {
    const page = window.prewarm(documentPath, true);
    if (page?.kind !== 'active') throw new Error('expected a page loaded in the background');
    await untilSaved(page);
  }
  window.setActivityPaths(new Set());
  const [theirs] = await show(await openWindow(), kept);
  type(theirs, 'new and ');
  await untilServerHas(kept, 'new and old text');

  await expect(window.cacheDocumentForOffline(kept)).resolves.toBe('cached');

  const redirects: string[] = [];
  window.setOnRenameRedirect(({ toDocumentPath }) => redirects.push(toDocumentPath));
  const to = `renamed-${randomUUID()}.md`;
  await movePathRequest(windows.server, { kind: 'file', fromPath: moving, toPath: to });
  for (const attempt of ['first', 'second'])
    await expect(window.cacheDocumentForOffline(moving), `${attempt} refresh`).resolves.toBe(
      'redirected',
    );
  expect(redirects).toEqual([to, to]);

  await goOffline();
  const [read] = await show(await openWindow(), kept);
  await eventually(() => textOf(read)).toBe('new and old text');
});
