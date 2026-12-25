import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { writeHeldFrontmatter } from '../components/held-frontmatter-writes';
import { type FullStateFlush, UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import type { HeldWriteHandlers, ProviderPool } from './provider-pool.test-helper';
import { consumeReplayOutboxEntry, writeReplayOutboxEntry } from './replay-outbox';
import { localBrainScope } from './stored-names.test-helper';
import { eventually, type OpenPage, windowsOnAServer } from './windows-on-a-server.test-helper';

vi.mock('./replay-outbox', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./replay-outbox')>();
  return { ...actual, consumeReplayOutboxEntry: vi.fn(actual.consumeReplayOutboxEntry) };
});

const windows = windowsOnAServer();
const { createPage, liveText, openWindow, show, untilServerHas } = windows;

afterEach(() => {
  vi.mocked(consumeReplayOutboxEntry).mockReset();
});

const HIGHEST_CLIENT_ID = 0xffffffff;

type Page = OpenPage['provider'];

function typeParagraph(document: Y.Doc, text: string): void {
  const body = document.getXmlFragment('default');
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  body.insert(body.length, [paragraph]);
}

function addTitle(onWrite: (page: Page) => void = () => {}): HeldWriteHandlers {
  return {
    write: (page) => {
      onWrite(page);
      writeHeldFrontmatter(page, { properties: { title: 'T' }, drafts: [] });
      return 'taken';
    },
    pageClosed: () => {},
  };
}

function hold(pool: ProviderPool, page: Page, handlers: HeldWriteHandlers, owner = {}) {
  pool.holdWriteUntilServerHoldsLocalEdits(page, owner, handlers);
  return owner;
}

async function openOnThisComputer(content = '') {
  const pool = await openWindow({ onThisComputer: true });
  const [page] = await show(pool, await createPage(content));
  return { pool, page, documentPath: page.documentPath };
}

test('a first property added right after typing waits until the server holds every typed word, and lands above them', async () => {
  const { pool, page, documentPath } = await openOnThisComputer();
  const { provider } = page;
  provider.document.clientID = HIGHEST_CLIENT_ID;
  const panel = bindFrontmatterDoc(provider, {
    localEditsAwaitServer: () => pool.localEditsAwaitServer(provider),
  });
  const written: { awaiting: boolean; source: string }[] = [];

  typeParagraph(provider.document, 'First paragraph');
  typeParagraph(provider.document, 'Second paragraph');
  provider.forceSync();
  const refused = panel.patch({ title: 'T' });
  hold(
    pool,
    provider,
    addTitle(({ document }) =>
      written.push({
        awaiting: pool.localEditsAwaitServer(provider),
        source: document.getText('source').toString(),
      }),
    ),
  );
  expect(written).toEqual([]);

  await untilServerHas(documentPath, 'title: T');
  panel.dispose();
  expect(refused).toMatchObject({ ok: false, error: { code: 'NOT_SYNCED' } });
  expect(written).toEqual([{ awaiting: false, source: 'First paragraph\n\nSecond paragraph\n' }]);
  expect(liveText(documentPath)).toBe('---\ntitle: T\n---\nFirst paragraph\n\nSecond paragraph\n');
});

async function restartWithSavedEdit(
  { pool, page, documentPath }: Awaited<ReturnType<typeof openOnThisComputer>>,
  before: Uint8Array,
) {
  await writeReplayOutboxEntry(
    {
      branch: UNKNOWN_BRANCH_SENTINEL,
      documentPath,
      storageScope: localBrainScope(windows.brainId),
    },
    {
      delta: Y.encodeStateAsUpdate(page.provider.document, before),
      fullState: Y.encodeStateAsUpdate(page.provider.document),
    },
  );
  const actual = await vi.importActual<typeof import('./replay-outbox')>('./replay-outbox');
  const claim = Promise.withResolvers<void>();
  vi.mocked(consumeReplayOutboxEntry).mockImplementationOnce(async (key) => {
    await claim.promise;
    return actual.consumeReplayOutboxEntry(key);
  });
  pool.recycleAllEntries(false);
  const reopened = pool.getActive();
  if (reopened?.kind !== 'active') throw new Error('expected the page to reopen');
  await eventually(() => vi.mocked(consumeReplayOutboxEntry).mock.calls.length).toBe(1);
  await eventually(() => reopened.persistence?.synced).toBe(true);
  return { reopened, bringBackEdit: () => claim.resolve() };
}

test.each<{ edit: string; content: string; make: (document: Y.Doc) => void; lands: string }>([
  {
    edit: 'words',
    content: '',
    make: (document) => typeParagraph(document, 'Typed body'),
    lands: 'Typed body\n',
  },
  {
    edit: 'a deletion',
    content: 'Obsolete body',
    make: (document) => document.getText('source').delete(0, 'Obsolete body'.length),
    lands: '',
  },
])(
  'first properties held when the server restarts are each written once into the reopened page, after the server holds $edit it brings back',
  async ({ content, make, lands }) => {
    const opened = await openOnThisComputer(content);
    const { pool, page, documentPath } = opened;
    const before = Y.encodeStateVector(page.provider.document);
    pool.session.detach(page.provider);
    make(page.provider.document);
    const closed = vi.fn();
    const written: { by: string; into: Page; server: string | undefined }[] = [];
    const record = (by: string) => ({
      ...addTitle((into) => written.push({ by, into, server: liveText(documentPath) })),
      pageClosed: closed,
    });
    hold(pool, page.provider, record('carried over'));
    const panel = hold(pool, page.provider, record('replaced'));

    const { reopened, bringBackEdit } = await restartWithSavedEdit(opened, before);
    hold(pool, reopened.provider, record('held again'), panel);
    const savedHere = Promise.withResolvers<FullStateFlush>();
    if (reopened.persistence)
      vi.spyOn(reopened.persistence, 'flushFullState').mockReturnValue(savedHere.promise);
    expect(pool.localEditsAwaitServer(reopened.provider)).toBe(true);
    expect(written).toEqual([]);

    bringBackEdit();
    await untilServerHas(documentPath, 'title: T');
    expect(pool.hasPendingReplay()).toBe(true);
    savedHere.resolve('loaded-into-document');

    expect(written).toEqual([
      { by: 'carried over', into: reopened.provider, server: lands },
      { by: 'held again', into: reopened.provider, server: lands },
    ]);
    expect(liveText(documentPath)).toBe(`---\ntitle: T\n---\n${lands}`);
    expect(closed).not.toHaveBeenCalled();
  },
);

test('a first property held while a restart brings back words the server already holds is written when that ends', async () => {
  const opened = await openOnThisComputer();
  const { pool, page, documentPath } = opened;
  const before = Y.encodeStateVector(page.provider.document);
  typeParagraph(page.provider.document, 'Typed body');
  await eventually(() => pool.localEditsAwaitServer(page.provider)).toBe(false);
  const { reopened, bringBackEdit } = await restartWithSavedEdit(opened, before);
  const written: string[] = [];
  hold(
    pool,
    reopened.provider,
    addTitle(({ document }) => written.push(document.getText('source').toString())),
  );
  expect(written).toEqual([]);

  bringBackEdit();
  await untilServerHas(documentPath, 'title: T');

  expect(written).toEqual(['Typed body\n']);
  expect(liveText(documentPath)).toBe('---\ntitle: T\n---\nTyped body\n');
});

test('a held write is made at once when the server holds everything, and a page without a connection does not wait', async () => {
  const { pool, page } = await openOnThisComputer();
  const written = vi.fn();

  hold(pool, page.provider, addTitle(written));
  expect(written).toHaveBeenCalledOnce();

  pool.session.detach(page.provider);
  page.provider.synced = false;
  typeParagraph(page.provider.document, 'Typed body');
  expect(pool.localEditsAwaitServer(page.provider)).toBe(false);
});

test.each<{ leave: string; act: (pool: ProviderPool, documentPath: string) => void }>([
  { leave: 'closes', act: (pool, documentPath) => pool.close(documentPath) },
  {
    leave: 'is left hidden by a server restart',
    act: (pool) => {
      pool.clearActive();
      pool.recycleAllEntries(false);
    },
  },
])(
  'when the page $leave, each held write still there is told so and none is made: not a released one, and only the newest of one owner',
  async ({ act }) => {
    const { pool, page, documentPath } = await openOnThisComputer();
    const heard: string[] = [];
    const named = (name: string, attempt: 'taken' | 'still-held' = 'taken') => ({
      write: () => {
        heard.push(`${name} tried`);
        return attempt;
      },
      pageClosed: () => heard.push(`${name} closed`),
    });
    hold(pool, page.provider, named('not ready yet', 'still-held'));
    pool.session.detach(page.provider);
    typeParagraph(page.provider.document, 'Typed body');
    const replaced = hold(pool, page.provider, named('older'));
    hold(pool, page.provider, named('newer'), replaced);
    pool.releaseHeldWrite(page.provider, hold(pool, page.provider, named('released')));

    act(pool, documentPath);

    expect(heard).toEqual(['not ready yet tried', 'not ready yet closed', 'newer closed']);
  },
);
