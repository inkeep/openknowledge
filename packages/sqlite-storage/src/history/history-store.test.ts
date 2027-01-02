import { CLOUD_TRASH_LIFETIME_MS } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { createBrainDocumentsPublicApi } from '@inkeep/openknowledge-server/brain-public-api';
import { personActor, SYSTEM_ACTOR } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { NULL_ARCHIVE } from '../archive/archive.ts';
import { ArchivedReadGate } from '../doclog/archived-reads.ts';
import {
  appendEdit,
  appendOpaqueRows,
  createSealDoc,
  openSealFixture,
  type SealFixture,
} from '../doclog/seal.test-helper.ts';
import { RESIDUAL_DERIVE_SESSION } from '../writer-sessions.ts';
import { SqliteHistoryStore } from './history-store.ts';
import { LOCAL_HISTORY_LINEAGE } from './lineage-policy.ts';
import { encodeSqliteVersionId } from './version-id.ts';

const attribution = { actor: 'tester', session: 'history-holder', summary: undefined };
const T0 = 1_800_000_000_000;
const NEVER_HELD_ID = 'doc_01jcx3r7m8e9fq2v5w6yz0zzzz';

let fixture: SealFixture | undefined;

afterEach(() => {
  fixture?.close();
  fixture = undefined;
});

function versionsApi(opened: SealFixture) {
  const handler = createBrainDocumentsPublicApi({
    projectId: opened.brainId,
    history: new SqliteHistoryStore({
      archivedReads: new ArchivedReadGate(),
      archive: NULL_ARCHIVE,
      db: opened.db,
      registry: opened.registry,
      lineage: LOCAL_HISTORY_LINEAGE,
    }),
    documents: {
      exists: (name) => opened.registry.lookupForLoad(name) !== undefined,
      readDoc: async () => ({ ok: false, reason: 'not-found' }),
    },
    registry: opened.registry,
    authorize: async () => ({
      outcome: 'resolved',
      context: { workspaceId: opened.brainId, actor: { kind: 'principal', id: 'tester' } },
    }),
  });
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://project.example',
    validation: 'full',
    fetch: (url, init) => handler(new Request(url, init)),
  });
}

test('a trashed page that was never written keeps an empty history under its ID, unlike an ID no page ever had', async () => {
  const opened = await openSealFixture({ now: () => T0, trashLifetimeMs: CLOUD_TRASH_LIFETIME_MS });
  fixture = opened;
  const page = await createSealDoc(opened, storedDocumentPath('draft.md'));
  expect(
    await opened.registry.delete({
      scope: 'doc',
      path: storedDocumentPath('draft.md'),
      attribution,
    }),
  ).toMatchObject({
    ok: true,
  });
  const api = versionsApi(opened);
  const version = encodeSqliteVersionId(page.epoch, 1);

  const trashed = { brainId: opened.brainId, documentId: page.docId };
  expect(await api.brains.documents.versions.list(trashed)).toMatchObject({ items: [] });
  await expect(api.brains.documents.versions.get({ ...trashed, version })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'version' },
  });

  const neverHeld = { brainId: opened.brainId, documentId: NEVER_HELD_ID };
  await expect(api.brains.documents.versions.list(neverHeld)).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'document' },
  });
  await expect(api.brains.documents.versions.get({ ...neverHeld, version })).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'document' },
  });
});

test.for([
  { by: 'a command', connectionType: 'cli', earlier: 0 },
  { by: 'a command', connectionType: 'cli', earlier: 9998 },
  { by: 'a script that names no program', connectionType: null, earlier: 0 },
] as const)(
  'an edit by $by on the same account leaves the preceding page edit available after $earlier earlier updates',
  async ({ connectionType, earlier }, { onTestFinished }) => {
    fixture = await openSealFixture({ now: () => T0 });
    const page = await createSealDoc(fixture, storedDocumentPath('schedule.md'));
    onTestFinished(() => page.source.destroy());
    await appendOpaqueRows(fixture, page, Array<number>(earlier).fill(2));
    const author = personActor('editor');
    await appendEdit(fixture, page, (doc) => doc.getText('source').insert(0, 'Date: '), {
      writer: { ...author, connectionType: 'browser' },
    });
    await appendEdit(
      fixture,
      page,
      (doc) => doc.getXmlFragment('default').insert(0, [new Y.XmlText('Friday')]),
      {
        writer: { ...author, connectionType: 'browser' },
      },
    );
    await appendEdit(fixture, page, (doc) => doc.getText('source').insert(6, 'Friday'), {
      writer: SYSTEM_ACTOR,
      session: RESIDUAL_DERIVE_SESSION,
    });
    await appendEdit(fixture, page, (doc) => doc.getText('source').delete(6, 6), {
      writer: { ...author, connectionType },
    });

    const versions = versionsApi(fixture).brains.documents.versions;
    const query = { brainId: fixture.brainId, documentId: page.docId };
    const before = encodeSqliteVersionId(page.epoch, earlier + 3);
    const after = encodeSqliteVersionId(page.epoch, earlier + 4);
    const { items, nextCursor } = await versions.list({ ...query, limit: 2 });
    const rest =
      nextCursor === null ? [] : (await versions.list({ ...query, cursor: nextCursor })).items;
    const expected = [after, before];
    if (earlier > 0) expected.push(encodeSqliteVersionId(page.epoch, earlier + 2));
    expect.soft([...items, ...rest].map((item) => item.version)).toEqual(expected);
    expect
      .soft(await versions.get({ ...query, version: after }))
      .toMatchObject({ previousVersion: before });
  },
);

test('people who delete by hand leave one entry, as their corrections do', async ({
  onTestFinished,
}) => {
  fixture = await openSealFixture({ now: () => T0 });
  const page = await createSealDoc(fixture, storedDocumentPath('route.md'));
  onTestFinished(() => page.source.destroy());
  const author = { ...personActor('planner'), connectionType: 'browser' } as const;
  const reviewer = { ...personActor('reviewer'), connectionType: 'desktop' } as const;
  await appendEdit(fixture, page, (doc) => doc.getText('source').insert(0, 'Exit Bx'), {
    writer: author,
  });
  for (const writer of [reviewer, author, reviewer])
    await appendEdit(fixture, page, (doc) => doc.getText('source').delete(0, 1), { writer });

  const { items } = await versionsApi(fixture).brains.documents.versions.list({
    brainId: fixture.brainId,
    documentId: page.docId,
  });
  expect(items.map((item) => item.version)).toEqual([encodeSqliteVersionId(page.epoch, 4)]);
});

test('a page lists the same versions whichever length its history is read in', async ({
  onTestFinished,
}) => {
  const open = await openSealFixture({ now: () => T0 });
  fixture = open;
  const page = await createSealDoc(open, storedDocumentPath('walk.md'));
  onTestFinished(() => page.source.destroy());
  const writer = { ...personActor('planner'), connectionType: 'cli' } as const;
  await appendEdit(open, page, (doc) => doc.getText('source').insert(0, 'Walk.'), { writer });
  await appendEdit(open, page, (doc) => doc.getText('source').insert(5, ' Meet Sam.'), {
    writer,
    at: 70_002,
  });
  await appendEdit(open, page, (doc) => doc.getText('source').delete(0, 5), {
    writer,
    at: 70_003,
  });

  const listed = async (scanCeiling: number) => {
    const { entries } = await new SqliteHistoryStore({
      db: open.db,
      registry: open.registry,
      archive: NULL_ARCHIVE,
      archivedReads: new ArchivedReadGate(),
      scanCeiling,
    }).listHistory({ docId: page.docId, limit: 3, offset: 0 });
    return entries.map((entry) => entry.version);
  };

  const versions = [3, 1].map((seq) => encodeSqliteVersionId(page.epoch, seq));
  expect(await listed(10)).toEqual(versions);
  expect(await listed(2)).toEqual(versions);
});

test('a deletion by a tool at the scan boundary keeps the draft and the last synced version', async ({
  onTestFinished,
}) => {
  fixture = await openSealFixture({ now: () => T0 });
  const page = await createSealDoc(fixture, storedDocumentPath('route.md'));
  onTestFinished(() => page.source.destroy());
  await appendOpaqueRows(fixture, page, Array<number>(9998).fill(2));
  await appendEdit(fixture, page, (doc) => doc.getText('source').insert(0, 'Train B'), {
    writer: { ...personActor('planner'), connectionType: 'browser' },
  });
  await appendEdit(fixture, page, (doc) => doc.getText('source').delete(6, 1), {
    writer: { ...personActor('editor'), connectionType: 'cloud_mcp' },
  });
  await appendEdit(
    fixture,
    page,
    (doc) => doc.getXmlFragment('default').insert(0, [new Y.XmlText('Train ')]),
    {
      writer: SYSTEM_ACTOR,
      session: RESIDUAL_DERIVE_SESSION,
    },
  );
  const { items } = await versionsApi(fixture).brains.documents.versions.list({
    brainId: fixture.brainId,
    documentId: page.docId,
  });
  expect(items.map((item) => item.version)).toEqual(
    [10001, 10000, 9999].map((seq) => encodeSqliteVersionId(page.epoch, seq)),
  );
});

test('one chat can edit its own text over the command line and MCP in one entry', async ({
  onTestFinished,
}) => {
  fixture = await openSealFixture({ now: () => T0 });
  const page = await createSealDoc(fixture, storedDocumentPath('agenda.md'));
  onTestFinished(() => page.source.destroy());
  const chat = { ...personActor('editor'), sessionId: 'planning' };
  await appendEdit(fixture, page, (d) => d.getText('source').insert(0, 'Topic A'), {
    writer: { ...chat, connectionType: 'cli' },
  });
  await appendEdit(fixture, page, (d) => d.getText('source').delete(5, 2), {
    writer: { ...chat, connectionType: 'cloud_mcp' },
  });

  const { items } = await versionsApi(fixture).brains.documents.versions.list({
    brainId: fixture.brainId,
    documentId: page.docId,
  });
  expect(items.map((item) => item.version)).toEqual([encodeSqliteVersionId(page.epoch, 2)]);
});

test.for(['folder_sync', 'cloud_mcp'] as const)(
  'successive deletions by one %s writer keep just the draft before the first deletion',
  async (connectionType, { onTestFinished }) => {
    fixture = await openSealFixture({ now: () => T0 });
    const page = await createSealDoc(fixture, storedDocumentPath('review.md'));
    onTestFinished(() => page.source.destroy());
    const author = personActor('editor');
    await appendEdit(fixture, page, (d) => d.getText('source').insert(0, 'Notes'), {
      writer: { ...author, connectionType: 'browser' },
    });
    const writer =
      connectionType === 'folder_sync'
        ? { ...author, connectionType, sessionId: 'folder' }
        : { ...personActor('reviewer'), connectionType };
    for (const index of [4, 3, 2]) {
      await appendEdit(fixture, page, (d) => d.getText('source').delete(index, 1), { writer });
    }
    const { items } = await versionsApi(fixture).brains.documents.versions.list({
      brainId: fixture.brainId,
      documentId: page.docId,
    });
    expect(items.map((item) => item.version)).toEqual(
      [4, 1].map((seq) => encodeSqliteVersionId(page.epoch, seq)),
    );
  },
);
