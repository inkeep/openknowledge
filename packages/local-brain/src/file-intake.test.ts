import { randomUUID } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DISPLACED_VERSION_TTL_MS } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { daemonFsAdapter } from '@inkeep/openknowledge-daemon';
import {
  getLogger,
  keepStoredPage,
  OBSERVER_SYNC_ORIGIN,
  setupServerObservers,
  stageFileContent,
} from '@inkeep/openknowledge-server';
import { isOwnEntrySession, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  type BrainStorageBundle,
  createBrainStorageProviders,
} from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { applyLocalBrainMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { type NodeBrainDb, openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import {
  highestLogSeqs,
  pruneLogThroughHead,
  storedLogHeads,
} from '@inkeep/openknowledge-sqlite-storage/doclog/log-heads.test-helper';
import { CLOUD_IDLE_THRESHOLD_MS } from '@inkeep/openknowledge-sqlite-storage/history/timeline-grouping';
import { LocalProjectionJournal } from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { SqliteNamespaceRepository } from '@inkeep/openknowledge-sqlite-storage/namespace/repository';
import { insertKeyframe } from '@inkeep/openknowledge-sqlite-storage/persistence/payloads';
import { replayDocState } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { readTextAuthorshipInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/text-authorship';
import { RESIDUAL_DERIVE_SESSION } from '@inkeep/openknowledge-sqlite-storage/writer-sessions';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { xmlTextContaining } from '../../server/src/fragment-text.test-helper.ts';
import { mdManager, schema } from '../../server/src/md-manager.ts';
import { insertUpdateFixture } from '../../sqlite-storage/src/doclog/append.test-helper.ts';
import {
  KEPT_VERSION_NOTICE_REASON,
  keptVersionNoticeOf,
  resolveKeptVersionNotice,
  settleKeptVersionNotice,
} from './document-notices.ts';
import { changeAfterBirth, writeBornAfter } from './file-birth.test-helper.ts';
import { type LocalFileProposal, reconcileLocalFile } from './file-intake.ts';
import { LocalFileSync } from './file-sync.ts';
import { LocalBrainImport } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';

let folder: string;
let state: string;
let db: NodeBrainDb;
let importer: LocalBrainImport;
let proposal: LocalFileProposal;
let brainId: string;
let original: Uint8Array;
let projector: LocalProjector;
const base = '# First\n\nFirst paragraph.\n\n# Second\n\nSecond paragraph.\n';

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-local-intake-'));
  state = await mkdtemp(join(tmpdir(), 'ok-local-intake-state-'));
  db = openNodeSqliteDb(':memory:');
  await applyLocalBrainMigrations(db);
  brainId = randomUUID();
  const bindingId = randomUUID();
  const generation = randomUUID();
  await writeFile(join(folder, 'note.md'), base);
  importer = await LocalBrainImport.open({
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
  await importer.stage();
  await importer.activate(async () => {});
  const row = (
    await db.query<{ doc_id: string; epoch: string }>(
      'SELECT doc_id, epoch FROM local_import_files',
    )
  ).rows[0];
  if (!row) throw new Error('Missing fixture');
  proposal = {
    bindingId,
    generation,
    bindingEpoch: 1,
    docId: parseDocId(row.doc_id),
    relPath: 'note.md',
    bytes: Buffer.from(base),
    expectedHead: { epoch: row.epoch, seq: 1 },
  };
  original =
    (
      await db.query<{ update_bytes: Buffer }>(
        "SELECT update_bytes FROM replica WHERE workspace_id NOT LIKE 'import:%'",
      )
    ).rows[0]?.update_bytes ?? new Uint8Array();
  projector = new LocalProjector({ db, folder, bindingId });
});
afterEach(async () => {
  vi.useRealTimers();
  importer.close();
  db.close();
  await rm(folder, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function canonicalEdit(content: string): Promise<void> {
  await db.transaction((tx) =>
    insertUpdateFixture(tx, {
      docId: proposal.docId,
      epoch: proposal.expectedHead.epoch,
      seq: 2,
      bytes: stageFileContent(original, content),
      principal: 'user',
      session: 'editor',
      brainId,
      actorTimestamp: Date.now(),
    }),
  );
  proposal = { ...proposal, expectedHead: { ...proposal.expectedHead, seq: 2 } };
}

async function ingest(content: string) {
  await writeFile(join(folder, 'note.md'), content);
  return db.transaction((tx) =>
    reconcileLocalFile(tx, { ...proposal, bytes: Buffer.from(content) }, undefined),
  );
}

async function lastSaveStandsAlone(): Promise<boolean> {
  const { rows } = await db.query<{ session: string }>(
    'SELECT session FROM doc_updates ORDER BY seq DESC LIMIT 1',
  );
  return isOwnEntrySession(rows[0].session);
}

async function withFileSync(
  body: (sync: LocalFileSync, storage: BrainStorageBundle) => Promise<void>,
): Promise<void> {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector,
    publishResident: async () => undefined,
  });
  try {
    await body(sync, storage);
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
}

async function syncAfterPruning(
  body: (sync: LocalFileSync, storage: BrainStorageBundle) => Promise<void>,
): Promise<void> {
  await pruneLogThroughHead(
    db,
    { id: proposal.docId, epoch: proposal.expectedHead.epoch },
    proposal.expectedHead.seq,
  );
  await withFileSync(body);
}

async function giveInodeOfUnrelatedFile(
  docId: string,
  content: string | Uint8Array = '# Unrelated\n',
): Promise<string> {
  const unrelated = join(state, 'unrelated.md');
  const stored = await recordedFileBirth(docId);
  expect(stored).toEqual(expect.any(String));
  await writeBornAfter(unrelated, content, String(stored));
  await changeAfterBirth(unrelated);
  const reused = await stat(unrelated, { bigint: true });
  expect(stored).not.toBe(String(reused.birthtimeNs));
  await db.query('UPDATE doc_mapping SET file_identity = ? WHERE doc_id = ?', [
    `${reused.dev}:${reused.ino}`,
    docId,
  ]);
  return unrelated;
}

async function recordedFileBirth(docId: string): Promise<string | null | undefined> {
  const { rows } = await db.query<{ file_birth: string | null }>(
    'SELECT file_birth FROM doc_mapping WHERE doc_id = ?',
    [docId],
  );
  return rows[0]?.file_birth;
}

test('a fenced sync pass ingests offline edits before publishing and updates shared stored heads', async () => {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
    headMirrorTrailingMs: 1,
  });
  const lease = await storage.lease.acquire();
  const residents: string[] = [];
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector,
    publishResident: async (docId) => {
      residents.push(docId);
    },
  });
  try {
    await canonicalEdit(base.replace('First paragraph.', 'Canonical first.'));
    await writeFile(join(folder, 'note.md'), base.replace('Second paragraph.', 'Offline second.'));
    const result = await sync.reconcile();
    expect(result).toMatchObject({
      accepted: 1,
      conflicts: [],
      namespaceChanges: [],
      projection: { settled: 1 },
    });
    expect(residents).toEqual([proposal.docId]);
    const content = await readFile(join(folder, 'note.md'), 'utf8');
    expect(content).toContain('Canonical first.');
    expect(content).toContain('Offline second.');
    await expect
      .poll(async () =>
        storage.collaborationPersistence.readStoredHead(storedDocumentPath('note.md')),
      )
      .toMatchObject({ ok: true, content });
    await db.query('UPDATE leases SET fence_token = fence_token + 1');
    await writeFile(join(folder, 'note.md'), 'fenced edit');
    await expect(sync.reconcile()).rejects.toThrow('fence token');
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('fenced edit');
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('a closed page keeps a link its file never got when the file is changed elsewhere', async () => {
  const page = new Y.Doc();
  Y.applyUpdate(page, original);
  const before = Y.encodeStateVector(page);
  const words = page.getXmlFragment('default').get(1);
  const text = words instanceof Y.XmlElement ? words.get(0) : undefined;
  if (!(text instanceof Y.XmlText)) throw new Error('The first paragraph holds no text');
  const save = (seq: number, session: string, bytes: Uint8Array) =>
    db.transaction((tx) =>
      insertUpdateFixture(tx, {
        docId: proposal.docId,
        epoch: proposal.expectedHead.epoch,
        seq,
        bytes,
        principal: 'user',
        session,
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
  text.insert(0, 'Site', { link: { href: 'https://example.com/a' } });
  await save(2, 'editor', Y.encodeStateAsUpdate(page, before));
  const typed = Y.encodeStateVector(page);
  page.getText('source').insert(base.indexOf('First paragraph'), 'Site');
  await save(3, 'residual-derive', Y.encodeStateAsUpdate(page, typed));
  proposal = { ...proposal, expectedHead: { ...proposal.expectedHead, seq: 3 } };

  const changed = page
    .getText('source')
    .toString()
    .replace('Second paragraph.', 'Changed outside.');
  expect(await ingest(changed)).toMatchObject({ kind: 'accepted' });

  const stored = new Y.Doc();
  await replayDocState(db, stored, proposal.docId, proposal.expectedHead.epoch);
  expect(stored.getText('source').toString()).toBe(changed);
  expect(stored.getXmlFragment('default').toString()).toContain('Changed outside.');
  expect(stored.getXmlFragment('default').toString()).toMatch(
    /<link [^>]*href="https:\/\/example\.com\/a"[^>]*>Site<\/link>/,
  );
});

describe('a line that an earlier version spelled so that today it reads otherwise', () => {
  const AS_SAVED = 'wo**[site](https://example.com/a)**rds';
  const AS_NOW = 'wo[**site**](https://example.com/a)rds';
  const NAMES = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Row', 'Next'];
  const BROWSER = { connectionType: 'browser', session: 'ws-1' };
  const SERVER = { connectionType: 'system', session: RESIDUAL_DERIVE_SESSION };
  const PLACES = ['Alpha', 'Gamma', 'Row'];
  const LINE_ENDS = ['\n', '\r\n'];
  const IN_EACH_PLACE = PLACES.flatMap((name) =>
    LINE_ENDS.map((lineEnd) => [name, JSON.stringify(lineEnd), lineEnd] as const),
  );

  const pageWith = (words: (name: string) => string, last = 'Last paragraph.'): string => {
    const line = (name: string): string => `${name} ${words(name)} here.`;
    return `# Plan

${line('Alpha')}

${line('Beta')}

- one item
- ${line('Gamma')}
- ${line('Delta')}

| a | b |
| --- | --- |
| ${line('Row')} | c |
| ${line('Next')} | d |

${last}
`;
  };

  const savedPage = pageWith(() => AS_SAVED);

  const textOn = (page: Y.Doc, words: string): Y.XmlText =>
    xmlTextContaining(page.getXmlFragment('default'), words);

  async function save(by: typeof BROWSER, bytes: Uint8Array): Promise<void> {
    const seq = proposal.expectedHead.seq + 1;
    await db.transaction((tx) =>
      insertUpdateFixture(tx, {
        docId: proposal.docId,
        epoch: proposal.expectedHead.epoch,
        seq,
        bytes,
        principal: 'user',
        session: by.session,
        brainId,
        actorTimestamp: Date.now(),
        attribution: {
          principalId: 'user',
          actorClientId: null,
          actorConnectionType: by.connectionType,
          actorSessionId: null,
          actorSessionName: null,
        },
      }),
    );
    proposal = { ...proposal, expectedHead: { ...proposal.expectedHead, seq } };
  }

  async function change(
    by: typeof BROWSER,
    page: Y.Doc,
    edit: (page: Y.Doc) => void,
  ): Promise<void> {
    const before = Y.encodeStateVector(page);
    page.transact(() => edit(page));
    await save(by, Y.encodeStateAsUpdate(page, before));
  }

  async function storedPage(): Promise<Y.Doc> {
    const page = new Y.Doc();
    await replayDocState(db, page, proposal.docId, proposal.expectedHead.epoch);
    return page;
  }

  const fileText = (): Promise<string> => readFile(join(folder, 'note.md'), 'utf8');

  async function savedByEarlierVersion(
    lineEnd: string,
    written: Readonly<Record<string, string>> = {},
  ): Promise<void> {
    const plain = pageWith(() => 'words').replaceAll('\n', lineEnd);
    expect(await ingest(plain)).toMatchObject({ kind: 'accepted' });
    proposal = { ...proposal, expectedHead: { ...proposal.expectedHead, seq: 2 } };
    const page = await storedPage();
    await change(BROWSER, page, () => {
      for (const name of NAMES)
        textOn(page, `${name} words`).insert(`${name} wo`.length, 'site', {
          strong: {},
          link: { href: 'https://example.com/a' },
        });
    });
    const text = page.getText('source');
    await change(SERVER, page, () => {
      for (const name of NAMES)
        text.insert(
          text.toString().indexOf(`${name} words`) + `${name} wo`.length,
          written[name] ?? '**[site](https://example.com/a)**',
        );
    });
    await projector.drain();
    const saved = pageWith((name) => (name in written ? `wo${written[name]}rds` : AS_SAVED));
    expect(await fileText()).toBe(saved.replaceAll('\n', lineEnd));
  }

  async function editInApp(edit: (page: Y.Doc) => void): Promise<void> {
    const page = await storedPage();
    const { docId, expectedHead } = proposal;
    const authorship = await db.transaction((tx) =>
      readTextAuthorshipInTransaction(tx, docId, expectedHead.epoch),
    );
    keepStoredPage(page, undefined, () => authorship);
    const stop = setupServerObservers({
      doc: page,
      xmlFragment: page.getXmlFragment('default'),
      ytext: page.getText('source'),
      mdManager,
      schema,
      documentPath: 'note.md',
    });
    const written: [typeof BROWSER, Uint8Array][] = [];
    page.on('update', (update: Uint8Array, origin: unknown) => {
      written.push([origin === OBSERVER_SYNC_ORIGIN ? SERVER : BROWSER, update]);
    });
    page.transact(() => edit(page));
    stop();
    for (const [by, update] of written) await save(by, update);
  }

  const typeBelow = (page: Y.Doc): void => textOn(page, 'Last paragraph').insert(0, 'X');

  const changedOutside = (name: string, lineEnd: string): string =>
    savedPage
      .replace(`${name} ${AS_SAVED} here.`, `${name} ${AS_SAVED} there.`)
      .replaceAll('\n', lineEnd);

  test.each(IN_EACH_PLACE)(
    'stands once, as changed outside, and every other line keeps its new form: %s, line ends %s',
    async (name, _shown, lineEnd) => {
      await savedByEarlierVersion(lineEnd);
      await editInApp(typeBelow);
      expect(await ingest(changedOutside(name, lineEnd))).toMatchObject({
        kind: 'accepted',
        kept: { mergeOutcome: 'merged' },
      });
      await projector.drain();
      expect(await fileText()).toBe(
        pageWith((at) => (at === name ? AS_SAVED : AS_NOW), 'XLast paragraph.')
          .replace(`${name} ${AS_SAVED} here.`, `${name} ${AS_SAVED} there.`)
          .replaceAll('\n', lineEnd),
      );
    },
  );

  test.each(IN_EACH_PLACE)(
    'stands in both versions when somebody made a word in it bold: %s, line ends %s',
    async (name, _shown, lineEnd) => {
      await savedByEarlierVersion(lineEnd);
      await editInApp((page) => textOn(page, `${name} wo`).format(0, name.length, { strong: {} }));
      expect(await ingest(changedOutside(name, lineEnd))).toMatchObject({
        kind: 'accepted',
        kept: { mergeOutcome: 'both-kept', keptBlocks: { duplicated: 1 } },
      });
      await projector.drain();
      const text = await fileText();
      expect(text).toContain(`**${name}** ${AS_NOW} here.`);
      expect(text).toContain(`${name} ${AS_SAVED} there.`);
    },
  );

  test.each([
    ['a link', 'site'],
    ['bold', '[site](https://example.com/a)'],
  ])(
    'stands in both versions when the earlier version never wrote %s that the page holds',
    async (_what, written) => {
      await savedByEarlierVersion('\n', { Beta: written });
      await editInApp(typeBelow);
      const outside = pageWith((name) => (name === 'Beta' ? `wo${written}rds` : AS_SAVED)).replace(
        `Beta wo${written}rds here.`,
        `Beta wo${written}rds there.`,
      );
      expect(await ingest(outside)).toMatchObject({
        kept: { mergeOutcome: 'both-kept', keptBlocks: { duplicated: 1 } },
      });
      await projector.drain();
      const text = await fileText();
      expect(text).toContain(`Beta ${AS_NOW} here.`);
      expect(text).toContain(`Beta wo${written}rds there.`);
    },
  );

  test('stands as another program wrote it where that put it into a code block', async () => {
    await savedByEarlierVersion('\n');
    await editInApp(typeBelow);
    const inCode = `\`\`\`md\nBeta ${AS_SAVED} here.\n\`\`\``;
    const outside = changedOutside('Alpha', '\n').replace(`Beta ${AS_SAVED} here.`, inCode);
    expect(await ingest(outside)).toMatchObject({ kept: { mergeOutcome: 'merged' } });
    await projector.drain();
    expect(await fileText()).toBe(
      pageWith(() => AS_NOW, 'XLast paragraph.')
        .replace(`Alpha ${AS_NOW} here.`, `Alpha ${AS_SAVED} there.`)
        .replace(`Beta ${AS_NOW} here.`, inCode),
    );
  });

  test('keeps its new form when the other program changed another line and every line end', async () => {
    await savedByEarlierVersion('\n');
    await editInApp(typeBelow);
    expect(await ingest(changedOutside('Alpha', '\r\n'))).toMatchObject({ kind: 'accepted' });
    await projector.drain();
    const text = await fileText();
    for (const name of NAMES) expect(text).toContain(`${name} ${AS_NOW} here.`);
    expect(text).toContain(`Alpha ${AS_SAVED} there.`);
  });

  test('stands in both versions when the page of the last sync is damaged', async () => {
    await savedByEarlierVersion('\n');
    await editInApp(typeBelow);
    const { docId, expectedHead } = proposal;
    const page = Buffer.from(Y.encodeStateAsUpdate(await storedPage()));
    await db.transaction((tx) => {
      const keyframe = { docId, epoch: expectedHead.epoch };
      insertKeyframe(tx, { ...keyframe, uptoSeq: expectedHead.seq, bytes: page });
      insertKeyframe(tx, { ...keyframe, uptoSeq: 1, bytes: Buffer.alloc(3, 255) });
    });
    expect(await ingest(changedOutside('Alpha', '\n'))).toMatchObject({
      kept: { mergeOutcome: 'both-kept', keptBlocks: { duplicated: 1 } },
    });
  });

  test('stands as changed outside while it still waits here for its new form', async () => {
    await savedByEarlierVersion('\n');
    await change({ connectionType: 'cli', session: 'agent' }, await storedPage(), (page) => {
      const by = ', by an agent';
      textOn(page, 'Last paragraph').insert('Last paragraph'.length, by);
      const text = page.getText('source');
      text.insert(text.toString().indexOf('Last paragraph') + 'Last paragraph'.length, by);
    });
    const outside = changedOutside('Alpha', '\n').replace(
      'Last paragraph',
      'Last paragraph, outside',
    );
    expect(await ingest(outside)).toMatchObject({
      kept: { mergeOutcome: 'both-kept', keptBlocks: { duplicated: 1 } },
    });
    await projector.drain();
    const text = await fileText();
    expect(text.match(/^Alpha .*/gm)).toEqual([`Alpha ${AS_SAVED} there.`]);
    expect(text).toContain('Last paragraph, by an agent.');
    expect(text).toContain('Last paragraph, outside.');
  });

  test('stays deleted when it was deleted outside', async () => {
    await savedByEarlierVersion('\n');
    await editInApp(typeBelow);
    expect(await ingest(savedPage.replace(`Beta ${AS_SAVED} here.\n\n`, ''))).toMatchObject({
      kept: { mergeOutcome: 'merged' },
    });
    await projector.drain();
    expect(await fileText()).toBe(
      pageWith(() => AS_NOW, 'XLast paragraph.').replace(`Beta ${AS_NOW} here.\n\n`, ''),
    );
  });

  test('stands as somebody changed it here when the other side only spelled it as today', async () => {
    await savedByEarlierVersion('\n');
    await editInApp((page) => textOn(page, 'Alpha wo').format(0, 'Alpha'.length, { strong: {} }));
    const fromUpdatedApp = savedPage.replace(`Alpha ${AS_SAVED}`, `Alpha ${AS_NOW}`);
    expect(await ingest(fromUpdatedApp)).toMatchObject({ kind: 'accepted' });
    await projector.drain();
    expect(await fileText()).toBe(pageWith(() => AS_NOW).replace('Alpha', '**Alpha**'));
  });

  test.each<[string, Readonly<Record<string, string>>]>([
    ['', {}],
    [' and it holds a link that the earlier version never wrote', { Beta: 'site' }],
  ])(
    'does not keep an outside change out when the other side spelled another line as today%s',
    async (_what, written) => {
      await savedByEarlierVersion('\n', written);
      await editInApp(typeBelow);
      const fromUpdatedApp = pageWith((name) => (name === 'Beta' ? AS_NOW : AS_SAVED)).replace(
        `Alpha ${AS_SAVED} here.\n\n`,
        '',
      );
      expect(await ingest(fromUpdatedApp)).toMatchObject({ kept: { mergeOutcome: 'merged' } });
      await projector.drain();
      expect(await fileText()).toBe(
        pageWith(() => AS_NOW, 'XLast paragraph.').replace(`Alpha ${AS_NOW} here.\n\n`, ''),
      );
    },
  );

  describe('and one written by hand that no longer reads as the page', () => {
    const BY_HAND = '\\<u>words\\</u>';
    const byHand = savedPage.replace(`Beta ${AS_SAVED}`, `Beta ${BY_HAND}`);
    const outside = byHand.replace(`Beta ${BY_HAND} here.`, `Beta ${BY_HAND} there.`);

    async function savedByHand(): Promise<void> {
      await savedByEarlierVersion('\n');
      expect(await ingest(byHand)).toMatchObject({ kind: 'accepted' });
      proposal = {
        ...proposal,
        expectedHead: { ...proposal.expectedHead, seq: proposal.expectedHead.seq + 1 },
      };
      await projector.drain();
      await change({ connectionType: 'cli', session: 'agent' }, await storedPage(), (page) => {
        const words = textOn(page, 'Beta');
        words.delete(0, words.length);
        words.insert(0, 'Beta ');
        words.insert(5, 'words', { underline: {} });
        words.insert(10, ' here.', { underline: null });
      });
      await projector.drain();
    }

    test('each stand as changed outside', async () => {
      await savedByHand();
      await editInApp(typeBelow);
      expect(
        await ingest(outside.replace(`Alpha ${AS_SAVED} here.`, `Alpha ${AS_SAVED} there.`)),
      ).toMatchObject({ kept: { mergeOutcome: 'merged' } });
      await projector.drain();
      expect(await fileText()).toBe(
        pageWith(() => AS_NOW, 'XLast paragraph.')
          .replace(`Alpha ${AS_NOW} here.`, `Alpha ${AS_SAVED} there.`)
          .replace(`Beta ${AS_NOW} here.`, `Beta ${BY_HAND} there.`),
      );
    });

    test('the latter stands in both versions when somebody repaired it here', async () => {
      await savedByHand();
      await change(SERVER, await storedPage(), (page) => {
        const text = page.getText('source');
        const at = text.toString().indexOf(BY_HAND);
        text.delete(at, BY_HAND.length);
        text.insert(at, '<u>words</u>');
      });
      expect(await ingest(outside)).toMatchObject({
        kept: { mergeOutcome: 'both-kept', keptBlocks: { duplicated: 1 } },
      });
      await projector.drain();
      const text = await fileText();
      expect(text).toContain('Beta <u>words</u> here.');
      expect(text).toContain(`Beta ${BY_HAND} there.`);
    });
  });

  test('stands once when another program writes it while the app saves the page', async () => {
    await savedByEarlierVersion('\n');
    await editInApp(typeBelow);
    const outside = changedOutside('Alpha', '\n');
    let isWritten = false;
    const saving = new LocalProjector({
      db,
      folder,
      bindingId: proposal.bindingId,
      fsAdapter: {
        ...daemonFsAdapter,
        writeFile: async (...args) => {
          await daemonFsAdapter.writeFile(...args);
          if (!isWritten) await writeFile(join(folder, 'note.md'), outside);
          isWritten = true;
        },
      },
    });
    expect((await saving.drain()).settled).toBe(0);
    expect(await fileText()).toBe(outside);
    expect(await ingest(outside)).toMatchObject({ kept: { mergeOutcome: 'merged' } });
    await projector.drain();
    expect(await fileText()).toBe(
      pageWith(() => AS_NOW, 'XLast paragraph.').replace(
        `Alpha ${AS_NOW} here.`,
        `Alpha ${AS_SAVED} there.`,
      ),
    );
  });

  test('stands in both versions when the bold word reached the page but not yet its text at the last sync', async () => {
    await savedByEarlierVersion('\n');
    const page = await storedPage();
    await change(BROWSER, page, () =>
      textOn(page, 'Last paragraph').format(0, 'Last'.length, { strong: {} }),
    );
    expect((await projector.drain()).settled).toBe(1);
    const text = page.getText('source');
    await change(SERVER, page, () => {
      const at = text.toString().indexOf('Last');
      text.insert(at + 'Last'.length, '**');
      text.insert(at, '**');
    });
    expect(
      await ingest(savedPage.replace('Last paragraph.', 'Last paragraph, changed outside.')),
    ).toMatchObject({ kept: { mergeOutcome: 'both-kept', keptBlocks: { duplicated: 1 } } });
    await projector.drain();
    const saved = await fileText();
    expect(saved).toContain('**Last** paragraph.');
    expect(saved).toContain('Last paragraph, changed outside.');
  });
});

test('local import, file intake, file sync and namespace intake each keep the stored head at the highest seq', async () => {
  const note = { doc: proposal.docId, epoch: proposal.expectedHead.epoch };
  expect(await storedLogHeads(db)).toEqual([{ ...note, head: 1 }]);
  expect(await storedLogHeads(db)).toEqual(await highestLogSeqs(db));

  expect((await ingest(`${base}Edited on disk.\n`)).kind).toBe('accepted');
  expect(await storedLogHeads(db)).toEqual([{ ...note, head: 2 }]);

  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector,
    publishResident: async () => undefined,
  });
  try {
    await writeFile(join(folder, 'note.md'), `${base}Edited again.\n`);
    await writeFile(join(folder, 'new.md'), '# New\n');
    expect(await sync.reconcile()).toMatchObject({ accepted: 2, namespaceChanges: [] });
    const created = storage.docRegistry.lookupForLoad(storedDocumentPath('new.md'));
    if (created === undefined) throw new Error('Missing created document');
    const heads = await storedLogHeads(db);
    expect(heads).toEqual(await highestLogSeqs(db));
    expect(Object.fromEntries(heads.map(({ doc, head }) => [doc, head]))).toEqual({
      [note.doc]: 3,
      [created.id]: 1,
    });
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('a file edited after its log rows are pruned merges from the stored head and appends after it', async () => {
  const note = { doc: proposal.docId, epoch: proposal.expectedHead.epoch };
  await syncAfterPruning(async (sync, storage) => {
    const edited = base.replace('Second paragraph.', 'Edited after pruning.');
    await writeFile(join(folder, 'note.md'), edited);
    expect(await sync.reconcile()).toMatchObject({
      accepted: 1,
      conflicts: [],
      namespaceChanges: [],
    });
    expect(await storedLogHeads(db)).toEqual([{ ...note, head: 2 }]);
    expect(
      await storage.collaborationPersistence.readStoredHead(storedDocumentPath('note.md')),
    ).toMatchObject({
      ok: true,
      content: edited,
    });
  });
});

test('an offline rename after the log rows are pruned merges its edit from the stored head', async () => {
  const note = { doc: proposal.docId, epoch: proposal.expectedHead.epoch };
  await syncAfterPruning(async (sync, storage) => {
    await changeAfterBirth(join(folder, 'note.md'));
    await sync.reconcile();
    const edited = base.replace('Second paragraph.', 'Renamed and edited.');
    await rename(join(folder, 'note.md'), join(folder, 'renamed.md'));
    await writeFile(join(folder, 'renamed.md'), edited);
    expect(await sync.reconcile()).toMatchObject({
      accepted: 1,
      conflicts: [],
      namespaceChanges: [],
    });
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('renamed.md'))?.id).toBe(
      proposal.docId,
    );
    expect(await storedLogHeads(db)).toEqual([{ ...note, head: 2 }]);
    expect(
      await storage.collaborationPersistence.readStoredHead(storedDocumentPath('renamed.md')),
    ).toMatchObject({
      ok: true,
      content: edited,
    });
  });
});

test('a file deleted on disk and an unrelated file given its inode are a removal and a new page, not a rename', async () => {
  await withFileSync(async (sync, storage) => {
    await changeAfterBirth(join(folder, 'note.md'));
    await sync.reconcile();
    const unrelated = await giveInodeOfUnrelatedFile(proposal.docId);
    await rm(join(folder, 'note.md'));
    await rename(unrelated, join(folder, 'unrelated.md'));
    await sync.reconcile();

    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))).toBeUndefined();
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('unrelated.md'))?.id).toEqual(
      expect.any(String),
    );
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('unrelated.md'))?.id).not.toBe(
      proposal.docId,
    );
  });
});

test('a page the host just published keeps its file birth time, so a file given its inode after a deletion is a new page', async () => {
  await withFileSync(async (sync, storage) => {
    await changeAfterBirth(folder);
    await sync.reconcile();
    await canonicalEdit(`${base}Edited in the app.\n`);
    expect(await sync.reconcile()).toMatchObject({ projection: { settled: 1 } });
    const published = await stat(join(folder, 'note.md'), { bigint: true });
    expect(await recordedFileBirth(proposal.docId)).toBe(String(published.birthtimeNs));

    const unrelated = await giveInodeOfUnrelatedFile(proposal.docId);
    await rm(join(folder, 'note.md'));
    await rename(unrelated, join(folder, 'unrelated.md'));
    await sync.reconcile();

    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))).toBeUndefined();
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('unrelated.md'))?.id).toEqual(
      expect.any(String),
    );
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('unrelated.md'))?.id).not.toBe(
      proposal.docId,
    );
  });
});

async function takeInNewPageThatLeavesAsItSettles(
  sync: LocalFileSync,
  leave: (path: string) => Promise<void>,
): Promise<void> {
  await sync.reconcile();
  const inventory = await import('./inventory.ts');
  const { landedFileIdentity } = inventory;
  const settling = vi
    .spyOn(inventory, 'landedFileIdentity')
    .mockImplementationOnce(async (path, ...sighting) => {
      await leave(path);
      return landedFileIdentity(path, ...sighting);
    });
  try {
    await writeFile(join(folder, 'fresh.md'), 'Written outside.\n');
    await changeAfterBirth(join(folder, 'fresh.md'));
    await sync.reconcile();
    expect(existsSync(join(folder, 'fresh.md'))).toBe(false);
  } finally {
    settling.mockRestore();
  }
}

test('a new file moved just as its page settles keeps that page', async () => {
  await withFileSync(async (sync, storage) => {
    await takeInNewPageThatLeavesAsItSettles(sync, (path) =>
      rename(path, join(folder, 'moved.md')),
    );
    const page = storage.docRegistry.lookupForLoad(storedDocumentPath('fresh.md'))?.id;
    expect(page).toEqual(expect.any(String));
    await sync.reconcile();

    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('moved.md'))?.id).toBe(page);
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('fresh.md'))).toBeUndefined();
    expect(existsSync(join(folder, 'fresh.md'))).toBe(false);
  });
});

test.each([
  ['the same text', 'Written outside.\n'],
  ['other text', '# Unrelated\n'],
])(
  'a new page whose file is deleted just as it settles is not taken for a file with its inode and %s',
  async (_, content) => {
    await withFileSync(async (sync, storage) => {
      await takeInNewPageThatLeavesAsItSettles(sync, (path) => rm(path));
      const deleted = storage.docRegistry.lookupForLoad(storedDocumentPath('fresh.md'))?.id;
      if (deleted === undefined) throw new Error('The new page was not taken in');
      const unrelated = await giveInodeOfUnrelatedFile(deleted, content);
      await rename(unrelated, join(folder, 'unrelated.md'));
      await sync.reconcile();

      expect(storage.docRegistry.lookupForLoad(storedDocumentPath('fresh.md'))).toBeUndefined();
      const created = storage.docRegistry.lookupForLoad(storedDocumentPath('unrelated.md'))?.id;
      expect(created).toEqual(expect.any(String));
      expect(created).not.toBe(deleted);
      expect(await readFile(join(folder, 'unrelated.md'), 'utf8')).toBe(content);
    });
  },
);

function pageAt(storage: BrainStorageBundle, name: string): string | undefined {
  return storage.docRegistry.lookupForLoad(storedDocumentPath(name))?.id;
}

async function takeInPage(
  sync: LocalFileSync,
  storage: BrainStorageBundle,
  name: string,
): Promise<string> {
  await writeFile(join(folder, name), 'Milk\n');
  await changeAfterBirth(join(folder, name));
  await sync.reconcile();
  const page = pageAt(storage, name);
  if (page === undefined) throw new Error(`${name} was not taken in`);
  return page;
}

test.each([
  ['an empty text file', 'known', 'todo.txt', ''],
  ['an empty text file', 'not on record', 'todo.txt', ''],
  ['a page that is not valid UTF-8', 'known', 'broken.md', Buffer.from([0xff, 0x61])],
])(
  'when %s gets the inode of a deleted page whose birth time is %s, that page leaves the brain and other pages still save',
  async (_, birth, name, content) => {
    await withFileSync(async (sync, storage) => {
      const deleted = await takeInPage(sync, storage, 'old.md');
      const unrelated = await giveInodeOfUnrelatedFile(deleted, content);
      if (birth === 'not on record')
        await db.query('UPDATE doc_mapping SET file_birth = NULL WHERE doc_id = ?', [deleted]);
      await rm(join(folder, 'old.md'));
      await rename(unrelated, join(folder, name));
      const edited = `${base}Edited in the app.\n`;
      await canonicalEdit(edited);
      await sync.reconcile();

      expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(edited);
      expect(pageAt(storage, 'old.md')).toBeUndefined();
      const created = pageAt(storage, name);
      if (content === '') {
        expect(created).toEqual(expect.any(String));
        expect(created).not.toBe(deleted);
      } else {
        expect(created).toBeUndefined();
      }
      expect(await readFile(join(folder, name))).toEqual(Buffer.from(content));
    });
  },
);

test.each(['moved.md', 'moved.txt'])(
  'a page renamed to %s keeps its page while its file is empty and when it holds text again',
  async (to) => {
    await withFileSync(async (sync, storage) => {
      const from = to.replace('moved', 'list');
      const page = await takeInPage(sync, storage, from);
      await rename(join(folder, from), join(folder, to));
      await writeFile(join(folder, to), '');
      await sync.reconcile();
      expect(pageAt(storage, to)).toBe(page);

      await writeFile(join(folder, to), 'Milk\nEggs\n');
      await sync.reconcile();
      expect(pageAt(storage, to)).toBe(page);
      expect(pageAt(storage, from)).toBeUndefined();
      expect(await readFile(join(folder, to), 'utf8')).toBe('Milk\nEggs\n');
    });
  },
);

test('a page whose file was already saved with its new text settles with that file and its birth time', async () => {
  const edited = `${base}Edited in the app.\n`;
  await canonicalEdit(edited);
  await writeFile(join(folder, 'note.md.swap'), edited);
  await rename(join(folder, 'note.md.swap'), join(folder, 'note.md'));
  await changeAfterBirth(join(folder, 'note.md'));
  expect((await projector.drain()).settled).toBe(1);

  const saved = await stat(join(folder, 'note.md'), { bigint: true });
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(edited);
  expect(await recordedFileBirth(proposal.docId)).toBe(String(saved.birthtimeNs));
});

test('a mapping recorded without a birth time still pairs a rename by its inode, and then records one', async () => {
  await withFileSync(async (sync, storage) => {
    await changeAfterBirth(join(folder, 'note.md'));
    await db.query('UPDATE doc_mapping SET file_birth = NULL WHERE doc_id = ?', [proposal.docId]);
    await rename(join(folder, 'note.md'), join(folder, 'renamed.md'));
    await sync.reconcile();

    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('renamed.md'))?.id).toBe(
      proposal.docId,
    );
    await sync.reconcile();
    const renamed = await stat(join(folder, 'renamed.md'), { bigint: true });
    expect(await recordedFileBirth(proposal.docId)).toBe(String(renamed.birthtimeNs));
  });
});

test('an outside edit taken in but not yet published keeps its page when the unchanged file is renamed with no birth time on record', async () => {
  await withFileSync(async (sync, storage) => {
    expect((await ingest(`${base}Edited on disk.\n`)).kind).toBe('accepted');
    const edited = await stat(join(folder, 'note.md'), { bigint: true });
    const { rows } = await db.query<{ content_hash: string | null }>(
      'UPDATE doc_mapping SET file_identity = ?, file_birth = NULL WHERE doc_id = ? RETURNING content_hash',
      [`${edited.dev}:${edited.ino}`, proposal.docId],
    );
    expect(rows).toEqual([{ content_hash: null }]);
    await rename(join(folder, 'note.md'), join(folder, 'renamed.md'));
    await sync.reconcile();

    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('renamed.md'))?.id).toBe(
      proposal.docId,
    );
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))).toBeUndefined();
  });
});

test('a rename plus an edit of a page with no birth time on record is a removal and a new page', async () => {
  await withFileSync(async (sync, storage) => {
    await db.query('UPDATE doc_mapping SET file_birth = NULL WHERE doc_id = ?', [proposal.docId]);
    await rename(join(folder, 'note.md'), join(folder, 'renamed.md'));
    await writeFile(join(folder, 'renamed.md'), 'renamed and edited');
    await sync.reconcile();

    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))).toBeUndefined();
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('renamed.md'))?.id).toEqual(
      expect.any(String),
    );
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('renamed.md'))?.id).not.toBe(
      proposal.docId,
    );
  });
});

test('an editor save that replaces the file keeps its page, and a later rename of the saved file still pairs', async () => {
  await withFileSync(async (sync, storage) => {
    await changeAfterBirth(join(folder, 'note.md'));
    await sync.reconcile();
    await writeFile(join(folder, 'note.md.swap'), `${base}Saved.\n`);
    await rename(join(folder, 'note.md.swap'), join(folder, 'note.md'));
    await changeAfterBirth(join(folder, 'note.md'));
    await sync.reconcile();
    await sync.reconcile();

    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))?.id).toBe(
      proposal.docId,
    );
    const saved = await stat(join(folder, 'note.md'), { bigint: true });
    expect(await recordedFileBirth(proposal.docId)).toBe(String(saved.birthtimeNs));

    await rename(join(folder, 'note.md'), join(folder, 'renamed.md'));
    await sync.reconcile();
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('renamed.md'))?.id).toBe(
      proposal.docId,
    );
  });
});

test('an offline deletion after the log rows are pruned is checked against the stored head', async () => {
  await syncAfterPruning(async (sync, storage) => {
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))?.id).toBe(
      proposal.docId,
    );
    await rm(join(folder, 'note.md'));
    expect(await sync.reconcile()).toMatchObject({ accepted: 1, namespaceChanges: [] });
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))).toBeUndefined();
    expect(
      (await db.query('SELECT reason FROM conflict_record WHERE resolved_at IS NULL')).rows,
    ).toEqual([]);
  });
});

test('an offline deletion of a file with an unpublished edit recreates the file with the edit', async () => {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  let publications = 0;
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector: {
      recoverOwnedPublications: (options) => projector.recoverOwnedPublications(options),
      close: () => projector.close(),
      heldMove: (revision) => projector.heldMove(revision),
      admitPublicationDestination: (file, ownerDocId) =>
        projector.admitPublicationDestination(file, ownerDocId),
      drain: (options) => {
        publications++;
        return projector.drain(options);
      },
    },
    publishResident: async () => undefined,
  });
  try {
    await canonicalEdit('new canonical edit');
    await rm(join(folder, 'note.md'));
    expect(await sync.reconcile()).toMatchObject({
      accepted: 0,
      conflicts: [],
      namespaceChanges: [],
      projection: { settled: 1, conflicts: [] },
    });
    expect(publications).toBe(1);
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('new canonical edit');
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))?.id).toBe(
      proposal.docId,
    );
    expect(
      (await db.query('SELECT reason FROM conflict_record WHERE resolved_at IS NULL')).rows,
    ).toEqual([]);
    expect(
      await LocalProjectionJournal.status(db, proposal.bindingId, proposal.docId),
    ).toMatchObject({ state: 'settled' });
    await sync.close();
    await expect(sync.reconcile()).rejects.toThrow('closed');
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('a deletion conflict recorded before keep-both sync is cleared and its file recreated', async () => {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector,
    publishResident: async () => undefined,
  });
  try {
    await canonicalEdit('edit held by an old deletion conflict');
    await rm(join(folder, 'note.md'));
    await db.query(
      `INSERT INTO conflict_record (workspace_id, doc_id, reason, base_text, ours_text, theirs_text, created_seq)
      VALUES (?, ?, 'delete-versus-canonical-edit', ?, '', ?, 2)`,
      [
        `${proposal.bindingId}:${proposal.generation}:${proposal.bindingEpoch}`,
        proposal.docId,
        base,
        'edit held by an old deletion conflict',
      ],
    );
    expect(await sync.reconcile()).toMatchObject({
      conflicts: [],
      namespaceChanges: [],
      projection: { settled: 1, conflicts: [] },
    });
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(
      'edit held by an old deletion conflict',
    );
    expect(
      (await db.query('SELECT reason FROM conflict_record WHERE resolved_at IS NULL')).rows,
    ).toEqual([]);
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('offline creation and deletion commit through the shared catalog and settle on disk', async () => {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector,
    publishResident: async () => undefined,
  });
  try {
    await writeFile(join(folder, 'new.md'), '\uFEFF# new\r\n');
    expect(await sync.reconcile()).toMatchObject({
      accepted: 1,
      namespaceChanges: [],
      projection: { settled: 1 },
    });
    const id = storage.docRegistry.lookupForLoad(storedDocumentPath('new.md'))?.id;
    expect(id).toBeDefined();
    expect(await readFile(join(folder, 'new.md'), 'utf8')).toBe('\uFEFF# new\r\n');
    await rm(join(folder, 'new.md'));
    expect(await sync.reconcile()).toMatchObject({
      accepted: 1,
      namespaceChanges: [],
      projection: { settled: 0, conflicts: [] },
    });
    if (id === undefined) throw new Error('Missing created document');
    expect(await LocalProjectionJournal.status(db, proposal.bindingId, id)).toMatchObject({
      state: 'settled',
      revision: { deleted: true },
    });
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('new.md'))).toBeUndefined();
    expect(
      (await db.query('SELECT doc_id FROM docs WHERE doc_id = ? AND deleted_at IS NOT NULL', [id]))
        .rows,
    ).toHaveLength(1);
    expect(
      (await db.query('SELECT bytes FROM recovery_version WHERE doc_id = ?', [id])).rows.length,
    ).toBeGreaterThan(0);
    expect(await sync.reconcile()).toMatchObject({
      accepted: 0,
      namespaceChanges: [],
      projection: { settled: 0 },
    });
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('offline rename retains document identity and publishes pending canonical bytes at its new path', async () => {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector,
    publishResident: async () => undefined,
  });
  try {
    await canonicalEdit('canonical after rename');
    await rename(join(folder, 'note.md'), join(folder, 'renamed.md'));
    expect(await sync.reconcile()).toMatchObject({
      accepted: 1,
      namespaceChanges: [],
      projection: { settled: 1 },
    });
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('renamed.md'))?.id).toBe(
      proposal.docId,
    );
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('note.md'))).toBeUndefined();
    expect(await readFile(join(folder, 'renamed.md'), 'utf8')).toBe('canonical after rename');
    expect((await db.query('SELECT doc_id FROM docs')).rows).toHaveLength(1);
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('an offline rename with edited bytes preserves its original document identity', async () => {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector,
    publishResident: async () => undefined,
  });
  try {
    await changeAfterBirth(join(folder, 'note.md'));
    await sync.reconcile();
    expect(await recordedFileBirth(proposal.docId)).toEqual(expect.any(String));
    await rename(join(folder, 'note.md'), join(folder, 'renamed.md'));
    await writeFile(join(folder, 'renamed.md'), 'renamed and edited');
    const modified = new Date('2024-02-01T12:00:00Z');
    await utimes(join(folder, 'renamed.md'), modified, modified);
    expect(await sync.reconcile()).toMatchObject({
      accepted: 1,
      conflicts: [],
      namespaceChanges: [],
      projection: { settled: 1 },
    });
    expect(storage.docRegistry.lookupForLoad(storedDocumentPath('renamed.md'))?.id).toBe(
      proposal.docId,
    );
    expect(await readFile(join(folder, 'renamed.md'), 'utf8')).toBe('renamed and edited');
    const { rows } = await new SqliteNamespaceRepository(db, brainId).listFiles({
      folder: null,
      recursive: false,
    });
    expect(rows.map((row) => row.updatedAt)).toEqual([modified.getTime()]);
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('excluding a tracked file does not turn absence from inventory into deletion', async () => {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: {
      isExcluded: (path) => path === 'note.md',
      isDirExcluded: (path) => path === '.openknowledge',
    },
    projector,
    publishResident: async () => undefined,
  });
  try {
    await canonicalEdit('canonical edit held while the file is excluded');
    expect(await sync.reconcile()).toMatchObject({
      accepted: 0,
      namespaceChanges: [],
      held: [proposal.docId],
      projection: { settled: 0, conflicts: [] },
    });
    expect((await db.query('SELECT deleted_at FROM docs')).rows).toEqual([{ deleted_at: null }]);
    expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(base);
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('the watcher ingests writes and the file-operation queue reconciles before resuming publication', async () => {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const errors: unknown[] = [];
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector,
    publishResident: async () => undefined,
  });
  try {
    await sync.start(
      (error) => {
        errors.push(error);
      },
      { safetyFloorMs: 100 },
    );
    await writeFile(join(folder, 'note.md'), 'watcher edit');
    await expect
      .poll(async () => (await db.query('SELECT seq FROM doc_updates')).rows.length)
      .toBe(2);
    await sync.withFilesSettled(async () => {
      expect(await LocalProjectionJournal.pending(db, proposal.bindingId)).toEqual([]);
      await writeFile(join(folder, 'note.md'), 'git checkout edit');
    });
    expect((await db.query('SELECT seq FROM doc_updates')).rows).toHaveLength(3);
    expect(await LocalProjectionJournal.pending(db, proposal.bindingId)).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('external byte edits become canonical and settle only after projection', async () => {
  const content = '\uFEFF# External\r\n';
  const result = await ingest(content);
  expect(result.kind).toBe('accepted');
  const [ticket] = await LocalProjectionJournal.pending(db, proposal.bindingId);
  if (!ticket) throw new Error('Missing publication obligation');
  expect(Buffer.from(await LocalProjectionJournal.readBytes(db, ticket)).toString()).toBe(content);
  expect(await LocalProjectionJournal.isSettled(db, ticket)).toBe(false);
  expect((await projector.drain()).settled).toBe(1);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(content);
});

test('disjoint canonical and file edits merge without publishing superseded intermediate bytes', async () => {
  await canonicalEdit(base.replace('First paragraph.', 'Canonical first.'));
  const [older] = await LocalProjectionJournal.pending(db, proposal.bindingId);
  expect((await ingest(base.replace('Second paragraph.', 'External second.'))).kind).toBe(
    'accepted',
  );
  const pending = await LocalProjectionJournal.pending(db, proposal.bindingId);
  expect(pending).toHaveLength(1);
  if (!older) throw new Error('Missing older revision');
  expect(await LocalProjectionJournal.canPublish(db, older)).toBe(false);
  expect(await LocalProjectionJournal.isSettled(db, older)).toBe(false);
  expect((await projector.drain()).settled).toBe(1);
  const content = await readFile(join(folder, 'note.md'), 'utf8');
  expect(content).toContain('Canonical first.');
  expect(content).toContain('External second.');
});

test('overlapping edits keep both versions side by side and publish them', async () => {
  await canonicalEdit(base.replace('First paragraph.', 'Canonical first.'));
  const external = base.replace('First paragraph.', 'External first.');
  const kept = { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 };
  expect(await ingest(external)).toMatchObject({
    kind: 'accepted',
    kept: { mergeOutcome: 'both-kept', keptBlocks: kept },
  });
  expect(await lastSaveStandsAlone()).toBe(false);
  expect((await db.query('SELECT id FROM conflict_record WHERE resolved_at IS NULL')).rows).toEqual(
    [],
  );
  expect((await projector.drain()).settled).toBe(1);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(
    '# First\n\nCanonical first.\n\nExternal first.\n\n# Second\n\nSecond paragraph.\n',
  );
  const notices = (
    await db.query<{ id: number; detail: string | null }>(
      'SELECT id, detail FROM notice WHERE reason = ?',
      [KEPT_VERSION_NOTICE_REASON],
    )
  ).rows.map(keptVersionNoticeOf);
  expect(notices).toEqual([
    expect.objectContaining({
      kind: 'both_kept',
      documentPath: 'note.md',
      file: 'note.md',
      events: 1,
      kept,
    }),
  ]);
});

async function resolvedNotices() {
  return db.transaction((tx) =>
    tx
      .query<{ id: number; doc_id: string | null; detail: string | null }>(
        'SELECT id, doc_id, detail FROM notice WHERE reason = ?',
        [KEPT_VERSION_NOTICE_REASON],
      )
      .rows.map((row) => {
        const resolved = resolveKeptVersionNotice(tx, brainId, row);
        settleKeptVersionNotice(tx, brainId, row, resolved);
        return resolved;
      }),
  );
}

async function keepBothVersions(): Promise<void> {
  await canonicalEdit(base.replace('First paragraph.', 'Canonical first.'));
  expect(await ingest(base.replace('First paragraph.', 'External first.'))).toMatchObject({
    kind: 'accepted',
    kept: { mergeOutcome: 'both-kept' },
  });
}

test('a kept-version notice follows its document to a new path in the served folder', async () => {
  await keepBothVersions();
  await db.query('UPDATE doc_mapping SET rel_path = ? WHERE doc_id = ?', [
    'notes/renamed.md',
    proposal.docId,
  ]);
  await db.query(
    'INSERT INTO doc_mapping (workspace_id, doc_id, rel_path, seq) VALUES (?, ?, ?, 1)',
    ['0-retired-binding:1:1', proposal.docId, 'retired.md'],
  );
  const moved = expect.objectContaining({
    documentPath: 'notes/renamed.md',
    file: 'notes/renamed.md',
  });
  expect(await resolvedNotices()).toEqual([{ state: 'updated', notice: moved }]);
  expect(await resolvedNotices()).toEqual([{ state: 'current', notice: moved }]);
});

test('a kept-version notice is withdrawn when its document is deleted', async () => {
  await keepBothVersions();
  await db.query('UPDATE docs SET deleted_at = ? WHERE doc_id = ?', [Date.now(), proposal.docId]);
  expect(await resolvedNotices()).toEqual([{ state: 'withdrawn' }]);
  expect(await resolvedNotices()).toEqual([]);
});

test('a merge that keeps both versions survives a restart before it reaches the file', async () => {
  await canonicalEdit(base.replace('First paragraph.', 'Canonical first.'));
  const external = base.replace('First paragraph.', 'External first.');
  expect((await ingest(external)).kind).toBe('accepted');
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(external);
  const restarted = new LocalProjector({ db, folder, bindingId: proposal.bindingId });
  expect((await restarted.drain()).settled).toBe(1);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(
    '# First\n\nCanonical first.\n\nExternal first.\n\n# Second\n\nSecond paragraph.\n',
  );
});

test('a second outside save before publication merges again without duplicating either side', async () => {
  await canonicalEdit(base.replace('First paragraph.', 'Canonical first.'));
  const external = base.replace('First paragraph.', 'External first.');
  const first = await ingest(external);
  if (first.kind !== 'accepted') throw new Error(`Expected acceptance, got ${first.kind}`);
  proposal = { ...proposal, expectedHead: { ...proposal.expectedHead, seq: first.seq } };
  expect((await ingest(external.replace('Second paragraph.', 'External second.'))).kind).toBe(
    'accepted',
  );
  expect((await projector.drain()).settled).toBe(1);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(
    '# First\n\nCanonical first.\n\nExternal first.\n\n# Second\n\nExternal second.\n',
  );
});

test('a notice that cannot be recorded rolls the intake back, so a retry from the same head keeps both', async () => {
  await canonicalEdit(base.replace('First paragraph.', 'Canonical first.'));
  const external = base.replace('First paragraph.', 'External first.');
  await db.query(
    "CREATE TEMP TRIGGER refuse_notice BEFORE INSERT ON notice BEGIN SELECT RAISE(ABORT, 'injected notice failure'); END",
  );
  await expect(ingest(external)).rejects.toThrow('injected notice failure');
  await db.query('DROP TRIGGER refuse_notice');
  expect(
    (await db.query('SELECT id FROM notice WHERE reason = ?', [KEPT_VERSION_NOTICE_REASON])).rows,
  ).toEqual([]);

  expect(proposal.expectedHead.seq).toBe(2);
  expect(await ingest(external)).toMatchObject({
    kind: 'accepted',
    kept: { mergeOutcome: 'both-kept' },
  });
  expect(
    (await db.query('SELECT id FROM notice WHERE reason = ?', [KEPT_VERSION_NOTICE_REASON])).rows,
  ).toHaveLength(1);
});

test('properties added on both sides land in one frontmatter region on disk', async () => {
  await canonicalEdit(`---\ntitle: Mine\n---\n\n${base}`);
  const external = `---\nowner: sam\n---\n\n${base.replace('First paragraph.', 'External first.')}`;
  expect(await ingest(external)).toMatchObject({
    kind: 'accepted',
    kept: { mergeOutcome: 'merged' },
  });
  expect((await projector.drain()).settled).toBe(1);
  const published = await readFile(join(folder, 'note.md'), 'utf8');
  expect(published).toBe(
    '---\ntitle: Mine\nowner: sam\n---\n\n# First\n\nExternal first.\n\n# Second\n\nSecond paragraph.\n',
  );
  expect(published.match(/^---$/gm)).toHaveLength(2);
});

test('a stale expected head is refused but captured bytes remain recoverable', async () => {
  const expectedHead = proposal.expectedHead;
  await canonicalEdit(base.replace('First paragraph.', 'Canonical first.'));
  const decision = await db.transaction((tx) =>
    reconcileLocalFile(
      tx,
      { ...proposal, expectedHead, bytes: Buffer.from('external') },
      undefined,
    ),
  );
  expect(decision).toEqual({ kind: 'stale' });
  expect(
    (
      await db.query<{ bytes: Buffer }>(
        "SELECT bytes FROM recovery_version WHERE reason = 'file-intake'",
      )
    ).rows[0]?.bytes.toString(),
  ).toBe('external');
});

test('custody failure rolls back canonical acceptance and its publication obligation', async () => {
  await db.query(`CREATE TRIGGER refuse_base BEFORE INSERT ON base_content
    BEGIN SELECT RAISE(ABORT, 'custody failed'); END`);
  await expect(ingest('external')).rejects.toThrow('custody failed');
  expect((await db.query('SELECT seq FROM doc_updates')).rows).toHaveLength(1);
  expect(await LocalProjectionJournal.pending(db, proposal.bindingId)).toEqual([]);
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('external');
});

async function withTargetedRefresh(
  body: (sync: LocalFileSync, published: () => Promise<void>) => Promise<void>,
  isExcluded: (path: string) => boolean = () => false,
): Promise<void> {
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const published = vi.fn(async () => undefined);
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId: proposal.bindingId,
    filter: { isExcluded, isDirExcluded: (path) => path === '.openknowledge' },
    projector,
    publishResident: published,
  });
  try {
    await projector.drain();
    await body(sync, published);
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
}

test('targeted refresh reports invalid UTF-8 once per stable observation without accepting its bytes', async () => {
  const warn = vi.spyOn(getLogger('local-file-sync'), 'warn').mockImplementation(() => {});
  const debug = vi.spyOn(getLogger('local-file-sync'), 'debug').mockImplementation(() => {});
  const message = 'Targeted refresh left requested documents unapplied';
  const warnings = () => warn.mock.calls.filter(([, text]) => text === message);
  let excluded = false;
  try {
    await withTargetedRefresh(
      async (sync, published) => {
        const heads = await storedLogHeads(db);
        const invalid = Buffer.from([0xff, 0x61]);
        await writeFile(join(folder, 'note.md'), invalid);
        expect(await sync.recheckDocuments([storedDocumentPath('note.md')])).toEqual({
          checked: 1,
          found: 0,
        });
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]?.[0]).toMatchObject({
          conflict: 1,
          causes: { 'invalid-utf8': 1, 'document-identity-changed': 0 },
          outcome: 'not-accepted',
        });
        expect(
          await sync.recheckDocuments([
            storedDocumentPath('note.md'),
            storedDocumentPath('not-mapped.md'),
          ]),
        ).toEqual({
          checked: 1,
          found: 0,
        });
        expect(warnings()).toHaveLength(1);
        expect(debug.mock.calls.filter(([, text]) => text === message).at(-1)?.[0]).toMatchObject({
          conflict: 1,
          causes: { 'invalid-utf8': 1 },
          outcome: 'not-accepted',
        });
        expect(await storedLogHeads(db)).toEqual(heads);
        expect(await readFile(join(folder, 'note.md'))).toEqual(invalid);
        expect(published).not.toHaveBeenCalled();
        expect(
          (
            await db.query<{ bytes: Buffer }>(
              'SELECT bytes FROM recovery_version WHERE doc_id = ?',
              [proposal.docId],
            )
          ).rows.map((row) => Buffer.from(row.bytes)),
        ).toContainEqual(invalid);
        excluded = true;
        expect(await sync.recheckDocuments([storedDocumentPath('note.md')])).toEqual({
          checked: 0,
          found: 0,
        });
        excluded = false;
        await sync.recheckDocuments([storedDocumentPath('note.md')]);
        expect(warnings()).toHaveLength(2);
        await writeFile(join(folder, 'note.md'), Buffer.from([0xff, 0x62]));
        await sync.recheckDocuments([storedDocumentPath('note.md')]);
        expect(warnings()).toHaveLength(3);
        await writeFile(join(folder, 'note.md'), `${base}Repaired.\n`);
        expect(await sync.recheckDocuments([storedDocumentPath('note.md')])).toEqual({
          checked: 1,
          found: 1,
        });
        expect(published).toHaveBeenCalledTimes(1);
        expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(`${base}Repaired.\n`);
        expect(warnings()).toHaveLength(3);
      },
      (path) => excluded && path === 'note.md',
    );
  } finally {
    warn.mockRestore();
    debug.mockRestore();
  }
});

test('targeted refresh keeps repeated identity-conflict warnings and canonical state intact', async () => {
  const warn = vi.spyOn(getLogger('local-file-sync'), 'warn').mockImplementation(() => {});
  try {
    await withTargetedRefresh(async (sync, published) => {
      const heads = await storedLogHeads(db);
      await db.query('DELETE FROM base_content WHERE workspace_id = ? AND doc_id = ?', [
        `${proposal.bindingId}:${proposal.generation}:${proposal.bindingEpoch}`,
        proposal.docId,
      ]);
      for (let attempt = 0; attempt < 2; attempt++)
        expect(await sync.recheckDocuments([storedDocumentPath('note.md')])).toEqual({
          checked: 1,
          found: 0,
        });
      const warnings = warn.mock.calls.filter(
        ([, text]) => text === 'Targeted refresh left requested documents unapplied',
      );
      expect(warnings).toHaveLength(2);
      for (const [summary] of warnings)
        expect(summary).toMatchObject({
          conflict: 1,
          causes: { 'document-identity-changed': 1 },
          outcome: 'not-accepted',
        });
      expect(await storedLogHeads(db)).toEqual(heads);
      expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(base);
      expect(published).not.toHaveBeenCalled();
    });
  } finally {
    warn.mockRestore();
  }
});

test('a file changing after targeted inventory warns on every refused refresh', async () => {
  const warn = vi.spyOn(getLogger('local-file-sync'), 'warn').mockImplementation(() => {});
  let armed = false;
  let revision = 0;
  try {
    await withTargetedRefresh(
      async (sync, published) => {
        await mkdir(join(folder, 'later'));
        await writeFile(join(folder, 'later', 'trigger.md'), '# Trigger\n');
        await sync.reconcile();
        await projector.drain();
        vi.mocked(published).mockClear();
        const heads = await storedLogHeads(db);
        for (let attempt = 0; attempt < 2; attempt++) {
          armed = true;
          expect(
            await sync.recheckDocuments([
              storedDocumentPath('note.md'),
              storedDocumentPath('later/trigger.md'),
            ]),
          ).toEqual({
            checked: 1,
            found: 0,
          });
          expect(armed).toBe(false);
        }
        const warnings = warn.mock.calls.filter(
          ([, text]) => text === 'Targeted refresh left requested documents unapplied',
        );
        expect(warnings).toHaveLength(2);
        for (const [summary] of warnings)
          expect(summary).toMatchObject({
            skippedInventory: 1,
            causes: { 'changed-after-inventory': 1 },
            outcome: 'not-accepted',
          });
        expect(await storedLogHeads(db)).toEqual(heads);
        expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe(
          `${base}${'x'.repeat(revision)}\n`,
        );
        expect(published).not.toHaveBeenCalled();
      },
      (path) => {
        if (path === 'later/trigger.md' && armed) {
          armed = false;
          writeFileSync(join(folder, 'note.md'), `${base}${'x'.repeat(++revision)}\n`);
        }
        return false;
      },
    );
  } finally {
    warn.mockRestore();
  }
});

test('a resident publication failure does not remember an invalid observation before its first warning', async () => {
  const warn = vi.spyOn(getLogger('local-file-sync'), 'warn').mockImplementation(() => {});
  const message = 'Targeted refresh left requested documents unapplied';
  const warnings = () => warn.mock.calls.filter(([, text]) => text === message);
  try {
    await withTargetedRefresh(async (sync, published) => {
      await writeFile(join(folder, 'later.md'), '# Later\n');
      expect(await sync.reconcile()).toMatchObject({ accepted: 1, conflicts: [] });
      vi.mocked(published).mockClear();
      vi.mocked(published).mockRejectedValueOnce(new Error('resident publication refused'));
      const invalid = Buffer.from([0xff, 0x61]);
      await writeFile(join(folder, 'note.md'), invalid);
      await writeFile(join(folder, 'later.md'), '# Later changed\n');
      await expect(
        sync.recheckDocuments([storedDocumentPath('note.md'), storedDocumentPath('later.md')]),
      ).rejects.toThrow('resident publication refused');
      expect(published).toHaveBeenCalledTimes(1);
      expect(warnings()).toHaveLength(0);
      const captured = await db.query<{ bytes: Buffer }>(
        'SELECT bytes FROM recovery_version WHERE doc_id = ?',
        [proposal.docId],
      );
      expect(captured.rows.map((row) => Buffer.from(row.bytes))).toContainEqual(invalid);
      expect(await readFile(join(folder, 'note.md'))).toEqual(invalid);
      expect(await sync.recheckDocuments([storedDocumentPath('note.md')])).toEqual({
        checked: 1,
        found: 0,
      });
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]?.[0]).toMatchObject({
        conflict: 1,
        causes: { 'invalid-utf8': 1 },
        outcome: 'not-accepted',
      });
      expect(published).toHaveBeenCalledTimes(1);
      await sync.recheckDocuments([storedDocumentPath('note.md')]);
      expect(warnings()).toHaveLength(1);
    });
  } finally {
    warn.mockRestore();
  }
});

describe('an exact older copy of text a host write replaced on disk', () => {
  const first = base.replace('First paragraph.', 'Host first revision.');
  const second = base.replace('First paragraph.', 'Host second revision.');
  const never = { exempt: () => false };
  let written: Uint8Array;

  beforeEach(() => {
    written = original;
  });

  async function append(content: string): Promise<void> {
    const seq = proposal.expectedHead.seq + 1;
    const known = Y.encodeStateVectorFromUpdate(written);
    written = stageFileContent(written, content);
    await db.transaction((tx) =>
      insertUpdateFixture(tx, {
        docId: proposal.docId,
        epoch: proposal.expectedHead.epoch,
        seq,
        bytes: Y.diffUpdate(written, known),
        principal: 'user',
        session: 'editor',
        brainId,
        actorTimestamp: Date.now(),
      }),
    );
    proposal = { ...proposal, expectedHead: { ...proposal.expectedHead, seq } };
  }

  async function onDisk(): Promise<string> {
    return readFile(join(folder, 'note.md'), 'utf8');
  }

  async function hostWrite(content: string): Promise<void> {
    await append(content);
    expect((await projector.drain()).settled).toBe(1);
    expect(await onDisk()).toBe(content);
  }

  async function ingestCopy(content: string, keepNewer?: LocalFileProposal['keepNewer']) {
    await writeFile(join(folder, 'note.md'), content);
    const decision = await db.transaction((tx) =>
      reconcileLocalFile(
        tx,
        { ...proposal, bytes: Buffer.from(content), ...(keepNewer ? { keepNewer } : {}) },
        undefined,
      ),
    );
    if (decision.kind === 'accepted') {
      proposal = { ...proposal, expectedHead: { ...proposal.expectedHead, seq: decision.seq } };
      written = decision.update;
    }
    return decision;
  }

  async function updateCount(): Promise<number> {
    return (await db.query('SELECT seq FROM doc_updates')).rows.length;
  }

  async function notices() {
    return (
      await db.query<{ id: number; detail: string | null }>(
        'SELECT id, detail FROM notice WHERE reason = ?',
        [KEPT_VERSION_NOTICE_REASON],
      )
    ).rows;
  }

  test('keeps the newer text, writes it back to the file and records no notice', async () => {
    await hostWrite(first);
    await hostWrite(second);
    const updates = await updateCount();
    expect(await ingestCopy(first, never)).toMatchObject({
      kind: 'accepted',
      kept: { mergeOutcome: 'kept-live' },
    });
    expect(await updateCount()).toBe(updates);
    expect((await projector.drain()).settled).toBe(1);
    expect(await onDisk()).toBe(second);
    expect(await notices()).toEqual([]);
  });

  test("the file's own text that the host's first write replaced counts as an older copy", async () => {
    await hostWrite(first);
    expect(await ingestCopy(base, never)).toMatchObject({
      kind: 'accepted',
      kept: { mergeOutcome: 'kept-live' },
    });
    expect((await projector.drain()).settled).toBe(1);
    expect(await onDisk()).toBe(first);
  });

  test('an edit still waiting to reach the file keeps its text when an older copy arrives first', async () => {
    await hostWrite(first);
    await hostWrite(second);
    const third = base.replace('First paragraph.', 'Agent third revision.');
    await append(third);
    expect(await ingestCopy(first, never)).toMatchObject({
      kind: 'accepted',
      kept: { mergeOutcome: 'kept-live' },
    });
    expect((await projector.drain()).settled).toBe(1);
    expect(await onDisk()).toBe(third);
  });

  test.each([
    {
      label: 'just inside 30 minutes is kept out',
      after: DISPLACED_VERSION_TTL_MS - 1,
      keptOut: true,
    },
    { label: 'at 30 minutes is taken', after: DISPLACED_VERSION_TTL_MS, keptOut: false },
  ])('a copy arriving $label after the host replaced its text', async ({ after, keptOut }) => {
    await hostWrite(first);
    vi.useFakeTimers({ toFake: ['Date'] });
    await hostWrite(second);
    vi.setSystemTime(Date.now() + after);
    expect(await ingestCopy(first, never)).toMatchObject({
      kind: 'accepted',
      kept: { mergeOutcome: keptOut ? 'kept-live' : 'clean' },
    });
    expect((await projector.drain()).settled).toBe(1);
    expect(await onDisk()).toBe(keptOut ? second : first);
  });

  test.each([
    ['a pass that Git exempts', { exempt: () => true }],
    ['an intake without the older-copy check', undefined],
  ] as const)('%s takes the older copy as an outside edit', async (_, keepNewer) => {
    await hostWrite(first);
    await hostWrite(second);
    const updates = await updateCount();
    expect(await ingestCopy(first, keepNewer)).toMatchObject({
      kind: 'accepted',
      kept: { mergeOutcome: 'clean' },
    });
    expect(await updateCount()).toBe(updates + 1);
    expect(await lastSaveStandsAlone()).toBe(true);
    expect((await projector.drain()).settled).toBe(1);
    expect(await onDisk()).toBe(first);
    expect(await notices()).toEqual([]);
  });

  test.each([
    {
      save: 'renews its time stamp, tidies marks and moves a line',
      pages: [
        'Saved 10:01.',
        'Typed *here*. Saved 10:01.\nThe end.',
        'Typed `here`. Saved 10:02.\nThe end.',
        'The end.\nTyped ~~here~~. Saved 10:02.',
      ],
      startsOne: false,
    },
    {
      save: 'changes its own words, one of them typed elsewhere too, and what stands around a typed one',
      pages: [
        'Feed the cat.\n| 10 | | 20 |',
        'Feed the cat.\n| 10 | ok | 20 |\nTyped the end.\nCall.',
        'Feed the dog.\n| 11 | ok | 21 |\nTyped the end.\nCall.',
        'Feed our dog.\n| 12 | ok | 22 |\nTyped the end.\nPlease Call today.',
      ],
      startsOne: false,
    },
    {
      save: 'takes a line that its save before had moved and tidied',
      pages: [
        'Old.\nLast.',
        'Old.\nLast.\nTyped *here*.',
        'Typed `here`.\nOld.\nLast.',
        'Old.\nLast.',
      ],
      startsOne: true,
    },
    {
      save: 'takes a name that its save before had put behind another',
      pages: [
        'Call Bob.',
        'Call Alice.',
        'Call Alex and Alice today.',
        'Call Alex and Carol today.',
      ],
      startsOne: true,
    },
    {
      save: 'takes a name that was typed into the next cell',
      pages: [
        '| Alice | open |\nAlice helps.',
        '| Bob | Alice |\nAlice helps.',
        '| Bob | Alice |\nAlice helps.\nSaved 10:02.',
        '| Bob | Carol |\nAlice helps.\nSaved 10:02.',
      ],
      startsOne: true,
    },
    {
      save: 'takes a typed date that stood in another field before',
      pages: [
        'Meet on Monday. Due: open.',
        'Meet on Tuesday. Due: on Monday.',
        'Meet on Tuesday. Due: on Monday.\nSaved 10:02.',
        'Meet on Tuesday. Due: on Friday.\nSaved 10:02.',
      ],
      startsOne: true,
    },
    {
      save: 'gives a typed name to something else',
      pages: [
        'Owner open. Reviewer open.',
        'Owner Alice. Reviewer open.',
        'Owner Alice. Reviewer open.\nSaved 10:02.',
        'Owner Bob. Reviewer Alice.\nSaved 10:02.',
      ],
      startsOne: true,
    },
  ])('an outside save that $save', async ({ pages, startsOne }) => {
    const [start, typed, next, last] = pages.map((text) => `${first}\n${text}\n`);
    await ingestCopy(start);
    await hostWrite(typed);
    await ingestCopy(next);
    expect(await lastSaveStandsAlone()).toBe(false);
    await hostWrite(`${next}\nMore.\n`);
    await ingestCopy(`${last}\nMore.\n`);
    expect(await lastSaveStandsAlone()).toBe(startsOne);
  });

  test('an outside save joins as before when the typing it takes away already has an entry of its own', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    await hostWrite(first);
    vi.setSystemTime(Date.now() + CLOUD_IDLE_THRESHOLD_MS + 1);
    await ingestCopy(second);
    expect(await lastSaveStandsAlone()).toBe(false);
  });

  test('an outside edit undone outside OpenKnowledge is taken, because the host never replaced the revision it restores', async () => {
    await hostWrite(first);
    const outside = base.replace('First paragraph.', 'Outside revision.');
    expect(await ingestCopy(outside, never)).toMatchObject({ kind: 'accepted' });
    expect((await projector.drain()).settled).toBe(1);
    expect(await onDisk()).toBe(outside);
    expect(await ingestCopy(first, never)).toMatchObject({
      kind: 'accepted',
      kept: { mergeOutcome: 'clean' },
    });
    expect((await projector.drain()).settled).toBe(1);
    expect(await onDisk()).toBe(first);
  });
});
