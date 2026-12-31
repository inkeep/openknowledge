import { randomUUID } from 'node:crypto';
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  createLinkReplace,
  daemonFsAdapter,
  type PublicationFsAdapter,
} from '@inkeep/openknowledge-daemon';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { stageTextOnlyContent } from '@inkeep/openknowledge-server/text-only-write';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import { createBrainStorageProviders } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { type NodeBrainDb, openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { readLogHead } from '@inkeep/openknowledge-sqlite-storage/doclog/log-state';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { KEPT_VERSION_NOTICE_REASON } from './document-notices.ts';
import { LocalFileSync } from './file-sync.ts';
import { LocalBrainImport } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';

const MERMAID = 'graph TD;\n  a-->b;\n';
const MERMAID_OUTSIDE = 'graph TD;\n  a-->b;\n  b-->c;\n';
const MERMAID_CANONICAL = 'graph TD;\n  a-->b;\n  a-->a2;\n';

type TextOnlyFixtureOptions = {
  readonly relPath: string;
  readonly initial: string;
  readonly canonical: string;
  readonly outside: string;
  readonly duringSave?: (page: string) => void;
  readonly afterSave?: (page: string) => void;
};

function savingAround({ duringSave, afterSave }: TextOnlyFixtureOptions) {
  const native = createLinkReplace();
  let saves = 0;
  return {
    ...daemonFsAdapter,
    linkReplace: {
      supports: (path, purpose) => native.supports(path, purpose),
      link: (page, aside, displaced) => native.link(page, aside, displaced),
      replace: async (from, page, displaced, beforeRename) => {
        const first = saves++ === 0;
        if (first) duringSave?.(page);
        const replaced = await native.replace(from, page, displaced, beforeRename);
        if (first) afterSave?.(page);
        return replaced;
      },
    },
  } satisfies PublicationFsAdapter;
}

const MERMAID_FIXTURE: TextOnlyFixtureOptions = {
  relPath: 'diagram.mmd',
  initial: MERMAID,
  canonical: MERMAID_CANONICAL,
  outside: MERMAID_OUTSIDE,
};

async function textOnlyFixture(options: TextOnlyFixtureOptions = MERMAID_FIXTURE) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-filesync-text-only-')));
  const resources: {
    db?: NodeBrainDb;
    importer?: LocalBrainImport;
    sync?: LocalFileSync;
  } = {};
  onTestFinished(async () => {
    try {
      await resources.sync?.close();
    } finally {
      try {
        await resources.db?.close();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
  const folder = join(root, 'content');
  const state = join(root, 'state');
  await mkdir(folder);
  await mkdir(state);
  const db = openNodeSqliteDb(join(root, 'project.sqlite'));
  resources.db = db;
  await applyLocalBrainMigrations(db);
  const brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
  await writeFile(join(folder, options.relPath), options.initial, { flag: 'wx', flush: true });
  await writeFile(join(folder, 'note.md'), '# note\n', { flag: 'wx', flush: true });
  const importer = await LocalBrainImport.open({
    db,
    folder,
    stateDir: state,
    projectId: brainId,
    bindingId,
    generation,
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  });
  resources.importer = importer;
  await importer.stage();
  await importer.activate(async () => {});
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  await storage.lease.acquire();
  const rows = (
    await db.query<{
      doc_id: string;
      current_epoch: string;
      name: string;
      update_bytes: Uint8Array;
    }>(
      `SELECT d.doc_id, d.current_epoch, d.name, r.update_bytes
      FROM docs d JOIN replica r ON d.doc_id = r.doc_id
      WHERE r.workspace_id = ? ORDER BY d.name`,
      [`${bindingId}:${generation}:1`],
    )
  ).rows;
  const document = rows.find((row) => row.name === options.relPath);
  if (!document) throw new Error(`Missing imported text fixture document: ${options.relPath}`);
  const edit = async (content: string) => {
    document.update_bytes = stageTextOnlyContent(document.update_bytes, content);
    await storage.transactCanonical((tx) => {
      appendLogUpdate(tx, {
        docId: parseDocId(document.doc_id),
        epoch: document.current_epoch,
        bytes: document.update_bytes,
        principal: 'user',
        session: 'editor',
        brainId,
        actorTimestamp: Date.now(),
      });
    });
  };
  await edit(options.canonical);
  await writeFile(join(folder, options.relPath), options.outside, { flush: true });
  const projector = new LocalProjector({
    ...(options.duringSave === undefined ? {} : { fsAdapter: savingAround(options) }),
    db,
    folder,
    bindingId,
    transactCanonical: storage.transactCanonical,
  });
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector: {
      recoverOwnedPublications: (options) => projector.recoverOwnedPublications(options),
      close: () => projector.close(),
      heldMove: (revision) => projector.heldMove(revision),
      admitPublicationDestination: (file, ownerDocId) =>
        projector.admitPublicationDestination(file, ownerDocId),
      drain: async (options) => projector.drain(options),
    },
    publishResident: async () => undefined,
  });
  resources.sync = sync;
  return {
    db,
    sync,
    folder,
    edit,
    docId: document.doc_id,
    bindingId,
    status: (id: string) => LocalProjectionJournal.status(db, bindingId, id),
    disk: () => readFile(join(folder, options.relPath), 'utf8'),
    diskBytes: () => readFile(join(folder, options.relPath)),
    pageText: () =>
      db.transaction((tx) => {
        const page = new Y.Doc();
        try {
          const id = parseDocId(document.doc_id);
          const head = readLogHead(tx, id, document.current_epoch);
          replayDocStateInTransaction(tx, page, id, document.current_epoch, head);
          return page.getText('source').toString();
        } finally {
          page.destroy();
        }
      }),
    notices: async () =>
      (
        await db.query<{ id: number; detail: string | null }>(
          'SELECT id, detail FROM notice WHERE reason = ? AND doc_id = ?',
          [KEPT_VERSION_NOTICE_REASON, document.doc_id],
        )
      ).rows,
    liveDoc: async (name: string) =>
      (
        await db.query<{ doc_id: string }>(
          'SELECT doc_id FROM docs WHERE name = ? AND deleted_at IS NULL',
          [name],
        )
      ).rows[0]?.doc_id,
  };
}

test('an outside mermaid save that changed the same line as a local edit keeps the local line, takes the other change and records no notice', async () => {
  const f = await textOnlyFixture({
    ...MERMAID_FIXTURE,
    canonical: 'graph TD;\n  a-->mine;\n',
    outside: 'graph LR;\n  a-->theirs;\n',
  });
  const pass = await f.sync.reconcile();
  expect(pass.conflicts).toEqual([]);
  expect(await f.disk()).toBe('graph LR;\n  a-->mine;\n');
  expect((await f.status(f.docId)).state).toBe('settled');
  expect(await f.notices()).toEqual([]);
});

test.each([
  {
    ...MERMAID_FIXTURE,
    both: 'graph TD;\n  a-->b;\n  a-->a2;\n  b-->c;\n',
  },
  {
    relPath: 'chart.mmd',
    initial: 'graph TD;\n  a-->b;\n  b-->c;\n',
    canonical: 'graph LR;\n  a-->b;\n  b-->c;\n',
    outside: 'graph TD;\n  a-->b;\n  b-->d;\n',
    both: 'graph LR;\n  a-->b;\n  b-->d;\n',
  },
  {
    relPath: 'board.mmd',
    initial: 'graph TD\n  A[Dock intake] --> B[Seal cargo]\n',
    canonical: 'graph TD\n  A[Gate intake] --> B[Seal cargo]\n',
    outside: 'graph TD\n  A[Dock intake] --> B[Dock audit]\n',
    both: 'graph TD\n  A[Gate intake] --> B[Dock audit]\n',
  },
  {
    relPath: 'board.excalidraw',
    initial: '{\n  "type": "excalidraw",\n  "elements": [],\n  "appState": {}\n}\n',
    canonical:
      '{\n  "type": "excalidraw",\n  "version": 2,\n  "elements": [],\n  "appState": {}\n}\n',
    outside: '{\n  "type": "excalidraw",\n  "elements": [],\n  "appState": { "gridSize": 20 }\n}\n',
    both: '{\n  "type": "excalidraw",\n  "version": 2,\n  "elements": [],\n  "appState": { "gridSize": 20 }\n}\n',
  },
  {
    relPath: 'LICENSE',
    initial: '\uFEFFroot:\r\n\tbase\r\nmiddle\nlast',
    canonical: '\uFEFFroot:\r\n\tlocal\r\nmiddle\nlast',
    outside: '\uFEFFroot:\r\n\tbase\r\nmiddle\noutside',
    both: '\uFEFFroot:\r\n\tlocal\r\nmiddle\noutside',
  },
])(
  'an outside save of $relPath and a waiting local edit that changed no word in common both land in the page and the file',
  async ({ both, ...fixture }) => {
    const f = await textOnlyFixture(fixture);
    const pass = await f.sync.reconcile();
    expect(pass.conflicts).toEqual([]);
    expect(await f.pageText()).toBe(both);
    expect((await f.diskBytes()).toString('hex')).toBe(Buffer.from(both).toString('hex'));
    expect((await f.status(f.docId)).state).toBe('settled');
    expect(await f.notices()).toEqual([]);
  },
);

const CODE = 'const first = 1;\nconst last = 9;\n';
const BOARD = '{\n  "type": "excalidraw",\n  "elements": [\n  ]\n}\n';
const withShape = (board: string, id: string) =>
  board.replace('"elements": [\n', `"elements": [\n    { "id": "${id}" }\n`);

test.each([
  {
    relPath: 'plan.ts',
    initial: CODE,
    canonical: CODE.replace('1', '100'),
    duringSave: (page: string) => appendFileSync(page, 'const during = 1;\n'),
    afterSave: (page: string) => appendFileSync(page, 'const after = 2;\n'),
    both: `${CODE.replace('1', '100')}const during = 1;\nconst after = 2;\n`,
  },
  {
    relPath: 'board.mmd',
    initial: 'graph TD\n  A[Dock] --> B[Seal]\n  B --> C\n',
    canonical: 'graph TD\n  A[Gate] --> B[Seal]\n  B --> C\n',
    duringSave: (page: string) =>
      writeFileSync(page, 'graph TD\n  A[Dock] --> B[Audit]\n  B --> C\n  C --> D\n'),
    afterSave: (page: string) => appendFileSync(page, '  C --> E\n'),
    both: 'graph TD\n  A[Gate] --> B[Audit]\n  B --> C\n  C --> D\n  C --> E\n',
  },
  {
    relPath: 'board.excalidraw',
    initial: BOARD,
    canonical: BOARD.replace('{\n', '{\n  "version": 2,\n'),
    duringSave: (page: string) =>
      writeFileSync(page, withShape(readFileSync(page, 'utf8'), 'during')),
    afterSave: (page: string) =>
      writeFileSync(page, withShape(readFileSync(page, 'utf8'), 'after')),
    both: withShape(BOARD.replace('{\n', '{\n  "version": 2,\n'), 'after'),
  },
])(
  'a change to $relPath made during its save and one made right after leave a file that can be read, and the page saves again',
  async ({ both, ...changes }) => {
    const f = await textOnlyFixture({ ...changes, outside: changes.initial });
    for (let pass = 0; pass < 3; pass += 1) await f.sync.reconcile();

    expect(await f.disk()).toBe(both);
    expect(await f.pageText()).toBe(both);
    expect((await f.status(f.docId)).state).toBe('settled');
  },
);

test('a change with Git conflict markers that a program made during the save of plan.ts stays in its hidden file, and the page stays held', async () => {
  const conflicted = `${CODE}<<<<<<< ours\nmine();\n=======\ntheirs();\n>>>>>>> other\n`;
  const f = await textOnlyFixture({
    relPath: 'plan.ts',
    initial: CODE,
    canonical: CODE.replace('1', '100'),
    outside: CODE,
    duringSave: (page) => writeFileSync(page, conflicted),
    afterSave: (page) => appendFileSync(page, 'const after = 2;\n'),
  });
  await f.sync.reconcile();
  await f.edit(CODE.replace('1', '1000'));
  for (let pass = 0; pass < 3; pass += 1) await f.sync.reconcile();

  const hidden = readdirSync(f.folder).filter((name) => name.includes('.publication-'));
  expect(hidden.map((name) => readFileSync(join(f.folder, name), 'utf8'))).toEqual([conflicted]);
  expect((await f.status(f.docId)).state).not.toBe('settled');
});

test.each([CODE.replace('1', '2'), CODE.replace('1', '1000'), CODE.replace('const', 'let')])(
  'an agent that writes to plan.ts is told that a hidden change of the line typed here is not on the page, although the change of its file is: %j',
  async (hidden) => {
    const f = await textOnlyFixture({
      relPath: 'plan.ts',
      initial: CODE,
      canonical: CODE.replace('1', '100'),
      outside: CODE,
      duringSave: (page) => writeFileSync(page, hidden),
      afterSave: (page) => appendFileSync(page, 'const after = 2;\n'),
    });
    await f.sync.reconcile();

    expect(await f.sync.takeInBeforeAgentWrite(storedDocumentPath('plan.ts'), 5000)).toMatchObject({
      kind: 'taken-in',
      mergeOutcome: 'kept-live',
    });
    expect(await f.pageText()).toBe(`${CODE.replace('1', '100')}const after = 2;\n`);
  },
);

test('an unowned csv that is not UTF-8 stays a file and raises no conflict', async () => {
  const f = await textOnlyFixture();
  await f.sync.reconcile();
  await writeFile(join(f.folder, 'export.csv'), Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  const pass = await f.sync.reconcile();
  expect(pass.conflicts).toEqual([]);
  expect(await f.liveDoc('export.csv')).toBeUndefined();
});

test('an owned text document survives its file being emptied', async () => {
  const f = await textOnlyFixture();
  await writeFile(join(f.folder, 'scratch.txt'), 'draft\n');
  await f.sync.reconcile();
  const docId = await f.liveDoc('scratch.txt');
  expect(docId).toBeTypeOf('string');
  await writeFile(join(f.folder, 'scratch.txt'), '');
  const pass = await f.sync.reconcile();
  expect(pass.conflicts).toEqual([]);
  expect(await f.liveDoc('scratch.txt')).toBe(docId);
});
