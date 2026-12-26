import type { AssetItem, DocumentItem, FolderItem } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, test } from 'vitest';

export interface BrainFilesSubject {
  putImage(path: string): Promise<void> | void;
  send(method: string, path: string, body?: unknown): Promise<Response>;
  firstSync(
    path: string,
  ): Promise<{ readonly id: string | null; readonly text: string; readonly blocks: string }>;
}

type Item = AssetItem | DocumentItem | FolderItem;

interface Listing {
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
  readonly folderRevision: string | null;
}

const IN_FILES_ORDER = 'group=folders&sortBy=name&sortOrder=asc&nameOrder=natural&limit=50';

function brainFiles(subject: BrainFilesSubject) {
  const answer = async (status: number, method: string, path: string, body?: unknown) => {
    const response = await subject.send(method, path, body);
    const text = await response.text();
    expect(response.status, `${method} ${path} answered ${text}`).toBe(status);
    return JSON.parse(text);
  };
  const keyed = (body: object) => ({ ...body, idempotencyKey: crypto.randomUUID() });
  const createFolder = (path: string, status = 201) =>
    answer(status, 'POST', 'folders', keyed({ path }));
  const createPage = (path: string, content = '', status = 201) =>
    answer(status, 'POST', 'documents', keyed({ path, content }));
  return {
    answer,
    createFolder,
    createPage,
    page: async (path: string, content = ''): Promise<Item> =>
      (await createPage(path, content)).document,
    list: (folderId: string): Promise<Listing> =>
      answer(200, 'GET', `files?${IN_FILES_ORDER}&folderId=${folderId}`),
    move: (item: Item, path: string, status = 200) =>
      answer(status, 'POST', `${item.kind}s/${item.id}/move`, keyed({ path })),
    duplicate: (item: Item) => answer(201, 'POST', `${item.kind}s/${item.id}/duplicate`, keyed({})),
    remove: (item: Item, { status = 200, permanent = false } = {}) =>
      answer(status, 'DELETE', `${item.kind}s/${item.id}${permanent ? '?permanent=true' : ''}`),
    restore: (entryId: string) =>
      answer(200, 'POST', `trash/${encodeURIComponent(entryId)}/restore`, {}),
    lookup: (path: string, status = 200) =>
      answer(status, 'GET', `documents/lookup?${new URLSearchParams({ path })}`),
    ownFolder: (): Promise<Item> => createFolder(`contract-${crypto.randomUUID()}`),
  };
}

const PLAN_PAGE = '---\ntitle: Plan\n---\n\n# Plan\n\nFirst words.\n\n- one\n- two\n\n<Widget />\n';

const NAME_TAKEN = { code: 'DOCUMENT_ALREADY_EXISTS', message: expect.any(String) };

export function describeBrainFiles(label: string, open: () => BrainFilesSubject): void {
  describe(`${label} answers for a brain’s files`, () => {
    test('a folder lists what is directly in it, folders first and numbers in order', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      const at = (name: string) => `${folder.path}/${name}`;
      for (const name of ['b.md', 'a10.md', 'a2.md']) await files.page(at(name));
      await files.page(at('notes/draft.md'));
      await files.createFolder(at('empty'));

      const listing = await files.list(folder.id);

      expect(listing.nextCursor).toBeNull();
      expect(listing.items).toEqual([
        expect.objectContaining({ kind: 'folder', path: at('empty'), hasChildren: false }),
        expect.objectContaining({ kind: 'folder', path: at('notes'), hasChildren: true }),
        expect.objectContaining({ kind: 'document', path: at('a2.md') }),
        expect.objectContaining({ kind: 'document', path: at('a10.md') }),
        expect.objectContaining({ kind: 'document', path: at('b.md') }),
      ]);
    });

    test('a folder’s files read by kind, backwards, below it and a page at a time are the same files', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      for (const name of ['a.md', 'b.md', 'notes/c.md', 'notes/old/d.md'])
        await files.page(`${folder.path}/${name}`);
      const names = async (query: string) => {
        const read: string[] = [];
        for (let cursor: string | null = ''; cursor !== null; ) {
          const page: Listing = await files.answer(
            200,
            'GET',
            `files?${query}&limit=2&${new URLSearchParams({ folderPath: folder.path, ...(cursor && { cursor }) })}`,
          );
          expect(page.items.length).toBeLessThanOrEqual(2);
          read.push(...page.items.map((item) => item.path.slice(folder.path.length + 1)));
          cursor = page.nextCursor;
        }
        return read;
      };

      expect(await names('group=files&sortBy=name&sortOrder=desc')).toEqual([
        'b.md',
        'a.md',
        'notes',
      ]);
      expect((await names('recursive=true')).toSorted()).toEqual([
        'a.md',
        'b.md',
        'notes',
        'notes/c.md',
        'notes/old',
        'notes/old/d.md',
      ]);
      expect(await names('kind=folder')).toEqual(['notes']);
    });

    test('a folder’s revision changes with its files, and a folder that is gone has none', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      const gone = await files.ownFolder();
      await files.remove(gone);
      const inner = await files.createFolder(`${folder.path}/inner`);

      const seen = [(await files.list(folder.id)).folderRevision];
      for (const change of [
        () => files.page(`${folder.path}/new.md`),
        () => files.page(`${inner.path}/first.md`),
        () => files.move(inner, `${folder.path}/renamed`),
        () => files.remove(inner),
      ]) {
        await change();
        seen.push((await files.list(folder.id)).folderRevision);
      }

      expect(seen[0]).toEqual(expect.any(String));
      expect(new Set(seen).size).toBe(seen.length);
      expect(
        await files.answer(200, 'QUERY', 'folders/revisions', { folderIds: [folder.id, gone.id] }),
      ).toEqual({
        items: [
          { folderId: folder.id, revision: (await files.list(folder.id)).folderRevision },
          { folderId: gone.id, revision: null },
        ],
      });
    });

    test('a new page and a new folder answer with the item that is then listed', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();

      const page = await files.page(`${folder.path}/Ideas.md`);
      const inner = await files.createFolder(`${folder.path}/plans`);

      expect(page).toMatchObject({
        kind: 'document',
        path: `${folder.path}/Ideas.md`,
        title: `${folder.path}/Ideas`,
      });
      expect(inner).toMatchObject({ kind: 'folder', path: `${folder.path}/plans` });
      const { items } = await files.list(folder.id);
      expect(items.map((item) => item.id)).toEqual([inner.id, page.id]);
      expect(await files.lookup(page.path)).toMatchObject({ id: page.id, path: page.path });
    });

    test('a name already used is refused for a new page, a new folder and a rename', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      const taken = await files.page(`${folder.path}/taken.md`);
      const other = await files.page(`${folder.path}/other.md`);
      const inner = await files.createFolder(`${folder.path}/plans`);
      const before = await files.list(folder.id);

      expect(await files.createPage(taken.path, '', 409)).toEqual(NAME_TAKEN);
      expect(await files.createFolder(inner.path, 409)).toEqual(NAME_TAKEN);
      expect(await files.move(other, taken.path, 409)).toEqual(NAME_TAKEN);

      expect((await files.list(folder.id)).items).toEqual(before.items);
    });

    test('a renamed page keeps its id and leaves its old name', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      const page = await files.page(`${folder.path}/before.md`);

      const renamed = await files.move(page, `${folder.path}/after.md`);

      expect(renamed).toMatchObject({
        document: { kind: 'document', id: page.id, path: `${folder.path}/after.md` },
        links: { rewritten: [], skipped: [], incomplete: null },
      });
      expect(await files.lookup(page.path, 404)).toMatchObject({
        code: 'NOT_FOUND',
        data: { resource: 'document' },
      });
      const { items } = await files.list(folder.id);
      expect(items).toEqual([
        expect.objectContaining({
          id: page.id,
          path: `${folder.path}/after.md`,
          title: `${folder.path}/after`,
        }),
      ]);
      expect((await files.page(page.path)).id).not.toBe(page.id);
    });

    test('a text file renamed to a page is listed as a page, and as text once it is renamed back', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      const file = await files.page(`${folder.path}/ideas.py`);
      expect(file).toMatchObject({ documentType: 'text' });

      for (const [path, documentType] of [
        [`${folder.path}/Ideas.md`, 'markdown'],
        [`${folder.path}/ideas.py`, 'text'],
      ] as const) {
        const renamed = expect.objectContaining({ id: file.id, path, documentType });
        expect(await files.move(file, path)).toMatchObject({ document: renamed });
        expect((await files.list(folder.id)).items).toEqual([renamed]);
      }
    });

    test('a change sent again under its key is made once and answered the same', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      const twice = async (status: number, path: string, body: object) => {
        const keyed = { ...body, idempotencyKey: crypto.randomUUID() };
        const first = await files.answer(status, 'POST', path, keyed);
        expect(await files.answer(status, 'POST', path, keyed)).toEqual(first);
        return first;
      };

      const { document } = await twice(201, 'documents', {
        path: `${folder.path}/a.md`,
        content: '',
      });
      await twice(200, `documents/${document.id}/move`, { path: `${folder.path}/b.md` });
      await twice(201, `documents/${document.id}/duplicate`, {});

      expect((await files.list(folder.id)).items.map((item) => item.path)).toEqual([
        `${folder.path}/b copy.md`,
        `${folder.path}/b.md`,
      ]);
    });

    test('a renamed folder takes its pages along under the same ids', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      const page = await files.page(`${folder.path}/draft.md`);

      const renamed = await files.move(folder, `${folder.path}-renamed`);

      expect(renamed.folder).toMatchObject({ id: folder.id, path: `${folder.path}-renamed` });
      expect((await files.list(folder.id)).items).toEqual([
        expect.objectContaining({ id: page.id, path: `${folder.path}-renamed/draft.md` }),
      ]);
    });

    test('a duplicate stands beside its source under a new id, a folder with its pages', async () => {
      const files = brainFiles(open());
      const outer = await files.ownFolder();
      const folder = await files.createFolder(`${outer.path}/notes`);
      const page = await files.page(`${folder.path}/draft.md`);

      const copiedPage = await files.duplicate(page);
      const { folder: copiedFolder } = await files.duplicate(folder);

      expect(copiedPage).toMatchObject({
        kind: 'document',
        path: `${folder.path}/draft copy.md`,
        title: `${folder.path}/draft copy`,
      });
      expect(copiedPage.id).not.toBe(page.id);
      expect(copiedFolder).toMatchObject({ kind: 'folder', path: `${outer.path}/notes copy` });
      expect((await files.list(copiedFolder.id)).items.map((item) => item.path)).toEqual([
        `${copiedFolder.path}/draft copy.md`,
        `${copiedFolder.path}/draft.md`,
      ]);
      expect((await files.duplicate(page)).path).toBe(`${folder.path}/draft copy 2.md`);
    });

    test('a page moved to the trash leaves the list and comes back under its id', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      const page = await files.page(`${folder.path}/draft.md`);

      const { document, trashEntry } = await files.remove(page);

      expect(document).toMatchObject({ id: page.id, path: page.path });
      expect(trashEntry).toMatchObject({ kind: 'document', path: page.path, fileCount: 1 });
      expect((await files.list(folder.id)).items).toEqual([]);
      expect(await files.remove(page, { status: 404 })).toMatchObject({
        code: 'NOT_FOUND',
        data: { resource: 'document' },
      });

      expect(await files.restore(trashEntry.id)).toMatchObject({
        entry: { id: trashEntry.id, kind: 'document', path: page.path },
        restoredPath: page.path,
        filesMissing: false,
      });
      expect((await files.list(folder.id)).items).toEqual([
        expect.objectContaining({ id: page.id, path: page.path }),
      ]);
      await files.move(page, `${folder.path}/kept.md`);
      expect(await files.restore(trashEntry.id)).toMatchObject({
        restoredPath: `${folder.path}/kept.md`,
      });
      expect((await files.list(folder.id)).items).toHaveLength(1);
    });

    test('a page restored to a name taken meanwhile comes back beside it', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      const page = await files.page(`${folder.path}/draft.md`);
      const { trashEntry } = await files.remove(page);
      const newer = await files.page(page.path);

      expect(await files.restore(trashEntry.id)).toMatchObject({
        entry: { path: page.path },
        restoredPath: `${folder.path}/draft-1.md`,
      });
      expect(await files.lookup(`${folder.path}/draft-1.md`)).toMatchObject({ id: page.id });
      expect(await files.lookup(page.path)).toMatchObject({ id: newer.id });
    });

    test('a folder moved to the trash takes its pages, counts them and brings them back', async () => {
      const files = brainFiles(open());
      const outer = await files.ownFolder();
      const folder = await files.createFolder(`${outer.path}/notes`);
      const page = await files.page(`${folder.path}/draft.md`);

      const { trashEntry } = await files.remove(folder);

      expect(trashEntry).toMatchObject({ kind: 'folder', path: folder.path, fileCount: 1 });
      await files.lookup(page.path, 404);
      expect((await files.list(outer.id)).items).toEqual([]);

      await files.restore(trashEntry.id);

      expect(await files.lookup(page.path)).toMatchObject({ id: page.id });
    });

    test('an image is renamed, duplicated, trashed and restored as an image', async () => {
      const subject = open();
      const files = brainFiles(subject);
      const folder = await files.ownFolder();
      await subject.putImage(`${folder.path}/sketch.png`);
      const [image] = (await files.list(folder.id)).items;
      expect(image).toMatchObject({ kind: 'asset', path: `${folder.path}/sketch.png` });

      await files.move(image, `${folder.path}/plan.png`);
      const copy = await files.duplicate(image);
      const { trashEntry } = await files.remove(image);

      expect(copy).toMatchObject({ kind: 'asset', path: `${folder.path}/plan copy.png` });
      expect(trashEntry).toMatchObject({ kind: 'asset', path: `${folder.path}/plan.png` });
      expect((await files.list(folder.id)).items.map((item) => item.path)).toEqual([copy.path]);

      await files.restore(trashEntry.id);

      expect((await files.list(folder.id)).items).toEqual([
        expect.objectContaining({ kind: 'asset', path: copy.path }),
        expect.objectContaining({ kind: 'asset', id: image.id, path: `${folder.path}/plan.png` }),
      ]);
    });

    test('a page deleted for good has no trash entry to restore', async () => {
      const files = brainFiles(open());
      const folder = await files.ownFolder();
      const page = await files.page(`${folder.path}/draft.md`);

      expect(await files.remove(page, { permanent: true })).toMatchObject({
        document: { id: page.id },
        trashEntry: null,
      });
      expect((await files.list(folder.id)).items).toEqual([]);
    });

    test('a page opened for the first time brings its id, its Markdown and the blocks it stands for', async () => {
      const subject = open();
      const files = brainFiles(subject);
      const folder = await files.ownFolder();
      const page = await files.page(`${folder.path}/plan.md`, PLAN_PAGE);

      const { id, text, blocks } = await subject.firstSync(page.path);

      expect(id).toBe(page.id);
      expect(await files.lookup(page.path)).toMatchObject({ title: 'Plan' });
      expect(text).toBe(PLAN_PAGE);
      expect(blocks.replace(/ (?!level=)[\w-]+="[^"]*"/g, '')).toBe(
        '<heading level="1">Plan</heading><paragraph>First words.</paragraph>' +
          '<list><listitem><paragraph>one</paragraph></listitem>' +
          '<listitem><paragraph>two</paragraph></listitem></list>' +
          '<rawmdxfallback><Widget /></rawmdxfallback>',
      );
    });

    test('a page’s text goes with it to a new name and into its duplicate', async () => {
      const subject = open();
      const files = brainFiles(subject);
      const folder = await files.ownFolder();
      const page = await files.page(`${folder.path}/draft.md`, 'First words.\n');

      const copy = await files.duplicate(page);
      await files.move(page, `${folder.path}/plan.md`);

      expect((await subject.firstSync(copy.path)).text).toBe('First words.\n');
      expect((await subject.firstSync(`${folder.path}/plan.md`)).text).toBe('First words.\n');
    });
  });
}
