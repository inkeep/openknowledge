import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getPageListCache, subscribePageListCache } from '@/editor/page-list-cache';
import { emitCreateUntitledFile } from '@/lib/create-file-events';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import {
  fileDuplicatedAnswer,
  fileMovedAnswer,
  fixtureId,
  fixtureLookupAnswer,
  parseFileActionRequest,
  serveFolderListings,
} from './file-tree-namespace.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const MODIFIED = '2026-11-01T00:00:00.000Z';
const CHECK_FILES = 'Could not confirm the change. Check Files before trying again.';
const NAME_TAKEN = 'Something with that name already exists.';
const PAGE_MAY_EXIST = 'Your page may already be created. Check Files before trying again.';
const NO_NEW_PAGES = 'You cannot add pages to this brain.';

interface ListedItem {
  readonly kind: 'document' | 'folder' | 'uploading';
  readonly path: string;
}

type Answer = (body: Record<string, unknown>, listed: ListedItem[]) => Response | Promise<Response>;

interface ChangeServer {
  readonly duplicates: unknown[];
  readonly moves: unknown[];
  readonly creates: string[];
  readonly listings: () => number;
  readonly list: (item: ListedItem) => void;
  readonly holdListings: () => () => void;
}

function listingItem(item: ListedItem) {
  if (item.kind === 'uploading')
    return {
      kind: 'asset',
      path: item.path,
      assetExt: 'png',
      state: 'uploading',
      size: 1,
      modified: MODIFIED,
    };
  return item.kind === 'document'
    ? {
        kind: 'document',
        documentPath: item.path,
        docExt: '.md',
        path: item.path,
        size: 1,
        modified: MODIFIED,
      }
    : { kind: 'folder', path: item.path, size: 0, modified: MODIFIED };
}

function refused(title: string): Response {
  const envelope = publicApiErrorEnvelope('CONFLICT', title, undefined, {
    type: 'urn:openknowledge:error:already-exists',
    committed: false,
  });
  return new Response(envelope.body, envelope);
}

function forbidden(title: string): Response {
  const envelope = publicApiErrorEnvelope('FORBIDDEN', title);
  return new Response(envelope.body, envelope);
}

function gatewayTimeout(): Response {
  const envelope = publicApiErrorEnvelope('GATEWAY_TIMEOUT', 'Gateway Timeout');
  return new Response(envelope.body, envelope);
}

function noAnswer(): Response {
  throw new TypeError('Failed to fetch');
}

type Respond = (listed: ListedItem[]) => Response;

function held(): { answer: Answer; release: (respond: Respond) => void } {
  const answered = Promise.withResolvers<Respond>();
  onTestFinished(() => answered.resolve(() => refused('test over')));
  return {
    answer: (_body, listed) => answered.promise.then((respond) => respond(listed)),
    release: answered.resolve,
  };
}

function heldThenUnanswered(): { answer: Answer; release: () => void } {
  const answered = Promise.withResolvers<void>();
  onTestFinished(() => answered.resolve());
  return {
    answer: () => answered.promise.then(noAnswer),
    release: () => answered.resolve(),
  };
}

const notAsked: Answer = () => refused('not part of this test');

async function openChangeWindow({
  duplicate = notAsked,
  move = notAsked,
  create = notAsked,
  documents = ['source.md'],
  alsoListed = [],
}: {
  readonly duplicate?: Answer;
  readonly move?: Answer;
  readonly create?: Answer;
  readonly documents?: readonly string[];
  readonly alsoListed?: readonly ListedItem[];
}): Promise<ChangeServer> {
  const listed: ListedItem[] = [
    ...documents.map((path): ListedItem => ({ kind: 'document', path })),
    { kind: 'folder', path: 'notes' },
    ...alsoListed,
  ];
  let listingHold: Promise<void> | null = null;
  let listings = 0;
  const server: ChangeServer = {
    duplicates: [],
    moves: [],
    creates: [],
    listings: () => listings,
    list: (item) => {
      listed.push(item);
    },
    holdListings: () => {
      const gate = Promise.withResolvers<void>();
      onTestFinished(() => gate.resolve());
      listingHold = gate.promise;
      return () => {
        listingHold = null;
        gate.resolve();
      };
    },
  };
  const files = serveFolderListings(
    async () => {
      listings += 1;
      if (listingHold !== null) await listingHold;
      return listed.map(listingItem);
    },
    { revisionOf: () => JSON.stringify(listed) },
  );
  await openPaneWindow({
    documents: ['source.md'],
    answerRequest: (url, init) => {
      const method = init?.method ?? 'GET';
      const listedFiles = files.answer(url.href, init);
      if (listedFiles !== undefined) return listedFiles;
      const lookup = fixtureLookupAnswer(url.href, init, (kind, path) =>
        listed.some((item) => item.kind === kind && item.path === path),
      );
      if (lookup !== undefined) return lookup;
      if (method === 'GET' && url.pathname.includes('/documents/')) {
        for (const item of listed) {
          if (item.kind !== 'document') continue;
          const document = listedDocument(item.path);
          if (url.pathname.endsWith(`/documents/${document.id}`)) return Response.json(document);
        }
      }
      const body = () => JSON.parse(String(init.body)) as Record<string, unknown>;
      const fileAction = parseFileActionRequest(url.href, init);
      if (fileAction?.action === 'duplicate') {
        server.duplicates.push({ route: url.pathname, body: fileAction.body });
        return Promise.resolve().then(() => duplicate(fileAction.body, listed));
      }
      if (fileAction?.action === 'move') {
        server.moves.push({ route: url.pathname, body: fileAction.body });
        return Promise.resolve().then(() => move(fileAction.body, listed));
      }
      if (url.pathname.endsWith('/documents') && method === 'POST') {
        server.creates.push(String(body().path));
        return Promise.resolve().then(() => create(body(), listed));
      }
      return undefined;
    },
  });
  return server;
}

function duplicated(listed: ListedItem[]): Response {
  listed.push({ kind: 'document', path: 'source copy.md' });
  return fileDuplicatedAnswer('document', 'source copy.md');
}

function moved(listed: ListedItem[]): Response {
  const at = listed.findIndex((item) => item.kind === 'document' && item.path === 'source.md');
  listed.splice(at, 1, { kind: 'document', path: 'renamed.md' });
  return fileMovedAnswer(
    { kind: 'document', id: fixtureId('document', 'source.md') },
    'renamed.md',
  );
}

function listedDocument(path: string) {
  return documentItem(path, { id: fixtureId('document', path) });
}

function createdAt(path: string, listed: ListedItem[]): Response {
  listed.push({ kind: 'document', path });
  return Response.json({ document: listedDocument(path) }, { status: 201 });
}

function createdUntitled(listed: ListedItem[]): Response {
  return createdAt('untitled.md', listed);
}

async function readFilesAgain(server: ChangeServer): Promise<void> {
  server.list({ kind: 'document', path: 'listed-again.md' });
  emitDocumentsChanged(['files']);
  await expect.element(row('listed-again.md')).toBeVisible();
}

function tabName(path: string): RegExp {
  const name = path.replace(/\.md$/, '');
  return new RegExp(`^${name}(\\.md)?$`);
}

function row(name: string) {
  return page.getByRole('treeitem', { name, exact: true });
}

async function duplicateSource(): Promise<void> {
  await row('source.md').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
}

async function renameSourceFromItsTab(name: string): Promise<void> {
  await row('source.md').click();
  const tab = page.getByRole('button', { name: /^source(\.md)?$/ });
  await expect.element(tab).toBeVisible();
  await tab.click({ button: 'right' });
  await page.getByRole('menuitem', { name: /^Rename/ }).click();
  const field = page.getByRole('textbox', { name: 'Name', exact: true });
  await field.fill(name);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
}

beforeEach(() => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  return () => online.mockRestore();
});

test('Duplicate shows a placeholder row beside the source before the server answers, then the copy the server named', async () => {
  const pending = held();
  const server = await openChangeWindow({ duplicate: pending.answer });

  await duplicateSource();

  await expect.poll(() => server.duplicates).toHaveLength(1);
  await expect.element(row('source.md (duplicating…)')).toBeVisible();
  expect(row('source copy.md').elements()).toHaveLength(0);

  pending.release(duplicated);

  await expect.element(row('source copy.md')).toBeVisible();
  await expect.element(row('source.md (duplicating…)')).not.toBeInTheDocument();
  await readFilesAgain(server);
  await expect.element(row('source copy.md')).toBeVisible();
  await expect.element(row('source.md')).toBeVisible();
});

test('a folder copy the server refuses takes its placeholder away and says why, and a click on the placeholder before that opens nothing', async ({
  signal,
}) => {
  const pending = held();
  const server = await openChangeWindow({ duplicate: pending.answer });
  await row('source.md').dblClick();
  await expect.element(page.getByRole('button', { name: tabName('source.md') })).toBeVisible();
  const address = window.location.href;

  await row('notes').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Duplicate', exact: true }).click();
  await expect.poll(() => server.duplicates).toHaveLength(1);
  await row('notes (duplicating…)').click();
  await framesPassed(signal);
  expect(window.location.href).toBe(address);
  expect(page.getByRole('button', { name: /^notes \(duplicating/ }).elements()).toHaveLength(0);

  pending.release(() => refused(NAME_TAKEN));

  await expect.element(page.getByText(NAME_TAKEN, { exact: true })).toBeVisible();
  await expect.element(row('notes (duplicating…)')).not.toBeInTheDocument();
  expect(row('notes copy').elements()).toHaveLength(0);
  expect(window.location.href).toBe(address);
});

test('a Duplicate that gets no answer keeps the placeholder, says it could not confirm, and the files read again decide', async () => {
  const server = await openChangeWindow({ duplicate: noAnswer });
  const releaseListings = server.holdListings();

  await duplicateSource();

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('source.md (duplicating…)')).toBeVisible();

  releaseListings();

  await expect.element(row('source.md (duplicating…)')).not.toBeInTheDocument();
  await expect.element(row('source.md')).toBeVisible();
});

test('renaming a page from its tab moves its row before the server answers', async () => {
  const pending = held();
  const server = await openChangeWindow({ move: pending.answer });

  await renameSourceFromItsTab('renamed.md');

  await expect.poll(() => server.moves).toHaveLength(1);
  await expect.element(row('renamed.md')).toBeVisible();
  expect(row('source.md').elements()).toHaveLength(0);

  pending.release(moved);

  await readFilesAgain(server);
  await expect.element(row('renamed.md')).toBeVisible();
  await expect.element(row('source.md')).not.toBeInTheDocument();
  await expect.element(row('renamed.md')).not.toHaveAttribute('aria-busy');
});

test('a rename from the tab the server refuses puts the row back and says why', async () => {
  const pending = held();
  const server = await openChangeWindow({ move: pending.answer });

  await renameSourceFromItsTab('renamed.md');
  await expect.poll(() => server.moves).toHaveLength(1);
  await expect.element(row('renamed.md')).toBeVisible();

  pending.release(() => refused(NAME_TAKEN));

  await expect.element(page.getByText(NAME_TAKEN, { exact: true })).toBeVisible();
  await expect.element(row('source.md')).toBeVisible();
  expect(row('renamed.md').elements()).toHaveLength(0);
});

test('a rename from the tab that gets no answer keeps the row where it was put, says it could not confirm, and the files read again decide', async () => {
  const pending = heldThenUnanswered();
  const server = await openChangeWindow({ move: pending.answer });
  const releaseListings = server.holdListings();

  await renameSourceFromItsTab('renamed.md');
  await expect.poll(() => server.moves).toHaveLength(1);
  await expect.element(row('renamed.md')).toBeVisible();

  pending.release();

  await expect.element(page.getByText(CHECK_FILES, { exact: true })).toBeVisible();
  await expect.element(row('renamed.md')).toBeVisible();
  expect(row('source.md').elements()).toHaveLength(0);

  releaseListings();

  await expect.element(row('source.md')).toBeVisible();
  expect(row('renamed.md').elements()).toHaveLength(0);
});

test('a new tab that creates a file shows its row before the server answers', async () => {
  const pending = held();
  const server = await openChangeWindow({ create: pending.answer });

  emitCreateUntitledFile({ paneId: 'no-such-pane' });

  await expect.poll(() => server.creates).toEqual(['untitled.md']);
  await expect.element(row('untitled.md')).toBeVisible();

  const listingsAtAnswer = server.listings();
  pending.release(createdUntitled);

  await expect.element(page.getByRole('button', { name: /^untitled(\.md)?$/ })).toBeVisible();
  await expect.poll(() => server.listings()).toBeGreaterThan(listingsAtAnswer);
  await expect.element(row('untitled.md')).toBeVisible();
});

test('a new file the server refuses takes its row away, keeps its tab and says why', async () => {
  const pending = held();
  const server = await openChangeWindow({ create: pending.answer });

  emitCreateUntitledFile({ paneId: 'no-such-pane' });
  await expect.poll(() => server.creates).toHaveLength(1);
  const created = server.creates[0] ?? expect.unreachable();
  await expect.element(row(created)).toBeVisible();

  pending.release(() => forbidden(NO_NEW_PAGES));

  await expect.element(page.getByText(NO_NEW_PAGES, { exact: true }).first()).toBeVisible();
  await expect.element(row(created)).not.toBeInTheDocument();
  await expect.element(page.getByRole('button', { name: tabName(created) })).toBeVisible();
});

test('a new file whose answer is unknown keeps its row and its tab and is sent again', async () => {
  let answers = 0;
  const server = await openChangeWindow({
    create: (body, listed) => {
      answers += 1;
      return answers === 1 ? gatewayTimeout() : createdAt(String(body.path), listed);
    },
  });

  emitCreateUntitledFile({ paneId: 'no-such-pane' });

  await expect.poll(() => server.creates).not.toHaveLength(0);
  const created = server.creates[0] ?? expect.unreachable();
  await expect.element(row(created)).toBeVisible();
  await expect.element(page.getByRole('button', { name: tabName(created) })).toBeVisible();
  expect(page.getByText(PAGE_MAY_EXIST, { exact: true }).elements()).toHaveLength(0);
  await expect.poll(() => server.creates, { timeout: 10_000 }).toEqual([created, created]);
  await expect.element(row(created)).toBeVisible();
  expect(page.getByText(PAGE_MAY_EXIST, { exact: true }).elements()).toHaveLength(0);
});

test('a folder cannot be moved to the trash while a new tab is still creating a page inside it', async () => {
  const pending = held();
  const server = await openChangeWindow({
    create: pending.answer,
    documents: ['source.md', 'notes/intro.md'],
  });
  await row('notes').click();
  await row('intro.md').click();
  await expect.poll(() => decodeURIComponent(location.href)).toContain('notes/intro.md');

  emitCreateUntitledFile({ paneId: 'no-such-pane' });
  await expect.poll(() => server.creates).toHaveLength(1);
  const created = server.creates[0] ?? expect.unreachable();
  expect(created.startsWith('notes/')).toBe(true);

  await row('notes').click({ button: 'right' });
  const trash = page.getByRole('menuitem', { name: 'Move to Trash', exact: true });
  await expect.element(trash).toHaveAttribute('aria-disabled', 'true');
  await userEvent.keyboard('{Escape}');

  pending.release((listed) => createdAt(created, listed));
  await expect.poll(() => decodeURIComponent(location.href)).toContain(created);
  await readFilesAgain(server);

  await row('notes').click({ button: 'right' });
  await expect.element(trash).not.toHaveAttribute('aria-disabled', 'true');
});

const BATCH = ['one.md', 'two.md', 'three.md'];

async function dragBatchIntoNotes(): Promise<void> {
  await row('one.md').click();
  await row('two.md').click({ modifiers: ['ControlOrMeta'] });
  await row('three.md').click({ modifiers: ['ControlOrMeta'] });
  await userEvent.dragAndDrop(row('three.md'), row('notes'));
}

function movesHoldingTheThird(third: Answer): Answer {
  let asked = 0;
  return (body, listed) => {
    asked += 1;
    if (asked === 3) return third(body, listed);
    const from = listed.findIndex((item) => item.path === String(body.path).slice('notes/'.length));
    listed.splice(from, 1, { kind: 'document', path: String(body.path) });
    return fileMovedAnswer(
      { kind: 'document', id: fixtureId('document', String(body.path).slice('notes/'.length)) },
      String(body.path),
    );
  };
}

function shownIn(folder: string): string[] {
  const root = document.querySelector('file-tree-container')?.shadowRoot;
  return [...(root?.querySelectorAll<HTMLElement>('[role="treeitem"][data-item-path]') ?? [])]
    .map((item) => item.dataset.itemPath ?? '')
    .filter((path) => path.startsWith(folder) && path !== folder);
}

test('files dragged into a folder together all show there at once, stay there while the folder is read again, and say how many have moved', async () => {
  const third = held();
  const server = await openChangeWindow({
    documents: ['source.md', ...BATCH],
    move: movesHoldingTheThird(third.answer),
  });
  await row('notes').click();
  await expect.element(row('notes')).toHaveAttribute('aria-expanded', 'true');

  await dragBatchIntoNotes();

  await expect.poll(() => server.moves).toHaveLength(3);
  await expect.element(page.getByText('Moving 2 of 3 items', { exact: true })).toBeVisible();
  expect(shownIn('notes/').sort()).toEqual(BATCH.map((path) => `notes/${path}`).sort());
  await readFilesAgain(server);
  expect(shownIn('notes/').sort()).toEqual(BATCH.map((path) => `notes/${path}`).sort());
  expect(row('three.md').elements()).toHaveLength(1);

  third.release((listed) => {
    listed.push({ kind: 'document', path: 'notes/three.md' });
    listed.splice(
      listed.findIndex((item) => item.path === 'three.md'),
      1,
    );
    return fileMovedAnswer(
      { kind: 'document', id: fixtureId('document', 'three.md') },
      'notes/three.md',
    );
  });
  await expect.element(page.getByText('Moved 3 items', { exact: true })).toBeVisible();
  expect(shownIn('notes/').sort()).toEqual(BATCH.map((path) => `notes/${path}`).sort());
});

test('a file still uploading stays open and moves with its folder, also when the files show the new place before the move answers, unless the person went to another tab', async ({
  signal,
}) => {
  const answers = [held(), held()];
  let asked = 0;
  const server = await openChangeWindow({
    alsoListed: [
      { kind: 'folder', path: 'box' },
      { kind: 'uploading', path: 'box/pending.png' },
      { kind: 'folder', path: 'archive' },
    ],
    move: (body, listed) => {
      const answer = answers[asked];
      asked += 1;
      if (answer === undefined) return refused('a third move is not part of this test');
      const from = asked === 1 ? 'box' : 'notes/box';
      const to = String(body.path);
      for (const [index, item] of listed.entries())
        if (item.path === from || item.path.startsWith(`${from}/`))
          listed[index] = { kind: item.kind, path: `${to}${item.path.slice(from.length)}` };
      emitDocumentsChanged(['files']);
      return answer.answer(body, listed);
    },
  });
  await row('source.md').dblClick();
  await expect.element(page.getByRole('button', { name: tabName('source.md') })).toBeVisible();
  await row('notes').click();
  await row('archive').click();
  await row('box').click();
  await page.getByRole('treeitem', { name: /^pending\.png/ }).click();
  await expect.element(page.getByTestId('asset-upload-placeholder')).toBeVisible();
  const shownFile = () => decodeURIComponent(window.location.href).split('#')[1] ?? '';
  await expect.poll(shownFile).toMatch(/\/box\/pending\.png$/);
  const folderMoved = (from: string, to: string) => () =>
    fileMovedAnswer({ kind: 'folder', id: fixtureId('folder', from) }, to);

  await userEvent.dragAndDrop(row('box'), row('notes'));
  await expect.poll(() => server.moves).toHaveLength(1);
  await expect.poll(() => shownIn('notes/')).toContain('notes/box/');
  const pageListApplied = Promise.withResolvers<void>();
  onTestFinished(
    subscribePageListCache(() => {
      if (getPageListCache()?.pages.has('listed-again.md')) pageListApplied.resolve();
    }),
  );
  await readFilesAgain(server);
  await pageListApplied.promise;
  await framesPassed(signal);
  expect(shownFile()).toMatch(/\/box\/pending\.png$/);
  await expect
    .element(page.getByRole('button', { name: 'Close box/pending.png', exact: true }))
    .toBeVisible();
  answers[0]?.release(folderMoved('box', 'notes/box'));

  await expect
    .element(page.getByRole('button', { name: 'Close notes/box/pending.png', exact: true }))
    .toBeVisible();
  await expect.poll(shownFile).toMatch(/\/notes\/box\/pending\.png$/);
  await expect.element(page.getByTestId('asset-upload-placeholder')).toBeVisible();

  await userEvent.dragAndDrop(row('box'), row('archive'));
  await expect.poll(() => server.moves).toHaveLength(2);
  await page.getByRole('button', { name: tabName('source.md') }).click();
  await expect.poll(shownFile).toMatch(/\/source\.md$/);
  await expect.poll(() => shownIn('archive/')).toContain('archive/box/');
  const files = document.querySelector('file-tree-container');
  if (files === null) throw new Error('the window shows no files');
  expect(files).toHaveAttribute('data-state', 'busy');
  answers[1]?.release(folderMoved('notes/box', 'archive/box'));

  await expect.element(page.elementLocator(files)).toHaveAttribute('data-state', 'idle');
  await framesPassed(signal);
  expect(shownFile(), 'the person stays on the tab they went to').toMatch(/\/source\.md$/);
});
