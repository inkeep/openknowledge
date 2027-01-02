import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { User } from '@inkeep/openknowledge-core/public-api/schemas';
import { personActor, SYSTEM_ACTOR } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { ARCHIVE_UNAVAILABLE, type ArchiveStore } from '../archive/archive.ts';
import { PAYLOAD_CHUNK_BYTES } from '../db/storage-limits.ts';
import { pruneArchive } from '../doclog/archive-prune.ts';
import { sealArchive } from '../doclog/archive-seal.ts';
import { ArchivedReadGate } from '../doclog/archived-reads.ts';
import { writeReplayedKeyframe } from '../doclog/keyframes.ts';
import {
  appendEdit,
  appendOpaqueRows,
  createSealDoc,
  openSealFixture,
  type SealDoc,
  type SealFixture,
} from '../doclog/seal.test-helper.ts';
import { RESIDUAL_ACTOR, RESIDUAL_ECHO_SESSIONS } from '../writer-sessions.ts';
import { SqliteHistoryStore } from './history-store.ts';
import { encodeSqliteVersionId } from './version-id.ts';

const T0 = Date.UTC(2026, 11, 10, 9, 0, 0);
const ADA = 'usr_ada000000001';
const ada: User = { id: ADA, name: 'Ada Lovelace', image: null, email: 'ada@example.com' };

interface Written {
  readonly principalId: string;
  readonly actorConnectionType: string;
  readonly actorSessionId: string | null;
  readonly actorSessionName: string | null;
}

let fixture: SealFixture;

beforeEach(async () => {
  fixture = await openSealFixture();
  await fixture.db.query(
    'INSERT INTO principals(principal_id, display_name, display_email, source) VALUES(?, ?, ?, ?)',
    [ada.id, ada.name, ada.email, 'test'],
  );
});

afterEach(() => {
  fixture.close();
});

async function write(doc: SealDoc, at: number, written: Written, summary?: string) {
  await appendEdit(
    fixture,
    doc,
    (source) => {
      const text = source.getText('source');
      text.insert(text.length, `${at} `);
    },
    {
      actor: written.principalId,
      session: 'tab',
      at,
      ...(summary === undefined ? {} : { summary }),
    },
  );
  await fixture.db.query(
    `UPDATE doc_updates SET principal_id = ?, actor_connection_type = ?, actor_session_id = ?,
       actor_session_name = ? WHERE doc_id = ? AND epoch = ? AND actor_timestamp = ?`,
    [
      written.principalId,
      written.actorConnectionType,
      written.actorSessionId,
      written.actorSessionName,
      doc.docId,
      doc.epoch,
      at,
    ],
  );
}

function historyOver(archive: ArchiveStore = fixture.archive): SqliteHistoryStore {
  return new SqliteHistoryStore({
    archivedReads: new ArchivedReadGate(),
    db: fixture.db,
    registry: fixture.registry,
    fence: { assertFenceTokenSync: () => undefined },
    archive,
  });
}

const directly = {
  principalId: ADA,
  actorConnectionType: 'browser',
  actorSessionId: null,
  actorSessionName: null,
};

const claudeChat = {
  principalId: ADA,
  actorConnectionType: 'local_mcp',
  actorSessionId: 'chat-1',
  actorSessionName: 'claude-code',
};

async function seal(doc: SealDoc) {
  const sealed = await sealArchive({
    db: fixture.db,
    archive: fixture.archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    now: () => T0,
  });
  expect(sealed.outcome).toBe('committed');
}

async function sealAndCut(doc: SealDoc, seq: number) {
  await seal(doc);
  await fixture.db.transaction((tx) => writeReplayedKeyframe(tx, doc.docId, doc.epoch, seq));
  const pruned = await pruneArchive({
    db: fixture.db,
    archive: fixture.archive,
    leaseKey: fixture.brainId,
    docId: doc.docId,
    epoch: doc.epoch,
    overBudget: true,
    now: () => T0,
  });
  expect(pruned).toMatchObject({ outcome: 'truncated', attempt: { cut: seq } });
}

test('a version whose period was pruned is credited from the writer values the archive kept', async () => {
  const history = historyOver();
  const doc = await createSealDoc(fixture, storedDocumentPath('credited.md'));
  await write(doc, T0, directly, 'Outlined the intro');
  await write(doc, T0 + 1_000, claudeChat, 'Fixed typos');
  await write(doc, T0 + 2_000, claudeChat);
  await write(doc, T0 + 200_000, directly);
  const version = encodeSqliteVersionId(doc.epoch, 3);
  const read = () =>
    history.readVersionContent({
      doc: storedDocumentPath('credited.md'),
      version,
      withEntry: true,
    });
  const before = await read();
  expect(before).toMatchObject({
    ok: true,
    entry: {
      previousVersion: null,
      contributors: [
        { createdBy: ada, actor: { name: 'Claude' } },
        { createdBy: ada, actor: null },
      ],
      summaries: ['Fixed typos', 'Outlined the intro'],
    },
  });

  await sealAndCut(doc, 3);

  expect(await read()).toEqual(before);
});

test('a version above the cut whose earlier writes the archive cannot give keeps its content and is credited to its own row', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('outage.md'));
  await write(doc, T0, directly, 'Outlined the intro');
  await write(doc, T0 + 1_000, directly);
  await write(doc, T0 + 2_000, directly);
  await write(doc, T0 + 3_000, claudeChat, 'Fixed typos');
  await sealAndCut(doc, 3);
  const down: ArchiveStore = {
    state: 'on',
    put: (key, bytes, metadata, options) => fixture.archive.put(key, bytes, metadata, options),
    head: (key) => fixture.archive.head(key),
    get: async () => ARCHIVE_UNAVAILABLE,
  };

  const read = await historyOver(down).readVersionContent({
    doc: storedDocumentPath('outage.md'),
    version: encodeSqliteVersionId(doc.epoch, 4),
    withEntry: true,
  });

  expect(read).toMatchObject({
    ok: true,
    content: `${T0} ${T0 + 1_000} ${T0 + 2_000} ${T0 + 3_000} `,
    entry: {
      previousVersion: encodeSqliteVersionId(doc.epoch, 3),
      startedAt: new Date(T0 + 3_000).toISOString(),
      contributors: [{ createdBy: ada, actor: { name: 'Claude' } }],
      summaries: ['Fixed typos'],
    },
  });
});

test('a period of a write and two OpenKnowledge echoes a minute apart is credited the same after pruning', async () => {
  const history = historyOver();
  const doc = await createSealDoc(fixture, storedDocumentPath('echoes.md'));
  await write(doc, T0, directly);
  for (const at of [T0 + 10_000, T0 + 100_000]) {
    await appendEdit(
      fixture,
      doc,
      (source) => {
        const text = source.getText('source');
        text.insert(text.length, `${at} `);
      },
      { actor: RESIDUAL_ACTOR, session: RESIDUAL_ECHO_SESSIONS[0], at, writer: SYSTEM_ACTOR },
    );
  }
  await write(doc, T0 + 300_000, directly);
  const version = encodeSqliteVersionId(doc.epoch, 3);
  const read = () =>
    history.readVersionContent({ doc: storedDocumentPath('echoes.md'), version, withEntry: true });
  const before = await read();
  expect(before).toMatchObject({ ok: true, entry: { version } });

  await sealAndCut(doc, 1);

  expect(await read()).toEqual(before);
});

function failingAfter(gets: number): ArchiveStore & { gets(): number } {
  let made = 0;
  return {
    state: 'on',
    put: (key, bytes, metadata, options) => fixture.archive.put(key, bytes, metadata, options),
    head: (key) => fixture.archive.head(key),
    get: async (key, range) => {
      made += 1;
      return made > gets ? ARCHIVE_UNAVAILABLE : fixture.archive.get(key, range);
    },
    gets: () => made,
  };
}

test('a pruned OpenKnowledge echo whose earlier writes the archive cannot give is still credited to OpenKnowledge', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('pruned-echo.md'));
  await write(doc, T0, directly, 'Outlined the intro');
  for (const at of [T0 + 10_000, T0 + 20_000]) {
    await appendEdit(
      fixture,
      doc,
      (source) => {
        const text = source.getText('source');
        text.insert(text.length, `${at} `);
      },
      { actor: RESIDUAL_ACTOR, session: RESIDUAL_ECHO_SESSIONS[0], at, writer: SYSTEM_ACTOR },
    );
  }
  await write(doc, T0 + 300_000, directly);
  await sealAndCut(doc, 4);
  const version = encodeSqliteVersionId(doc.epoch, 3);
  const contentOnly = failingAfter(Number.MAX_SAFE_INTEGER);
  const plain = await historyOver(contentOnly).readVersionContent({
    doc: storedDocumentPath('pruned-echo.md'),
    version,
  });
  expect(plain.ok).toBe(true);

  const read = await historyOver(failingAfter(contentOnly.gets())).readVersionContent({
    doc: storedDocumentPath('pruned-echo.md'),
    version,
    withEntry: true,
  });

  expect(read).toMatchObject({
    ok: true,
    content: `${T0} ${T0 + 10_000} ${T0 + 20_000} `,
    entry: {
      previousVersion: encodeSqliteVersionId(doc.epoch, 2),
      startedAt: new Date(T0 + 20_000).toISOString(),
      endedAt: new Date(T0 + 20_000).toISOString(),
      contributors: [{ createdBy: null, actor: { name: 'OpenKnowledge' } }],
    },
  });
});

test('the version at the prune cut, whose earlier writes the archive cannot give, keeps its own writer and reports no summary', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('at-cut.md'));
  await write(doc, T0, directly, 'Outlined the intro');
  await write(doc, T0 + 1_000, claudeChat, 'Fixed typos');
  await write(doc, T0 + 300_000, directly);
  await sealAndCut(doc, 2);

  const version = encodeSqliteVersionId(doc.epoch, 2);
  const contentOnly = failingAfter(Number.MAX_SAFE_INTEGER);
  expect(
    (
      await historyOver(contentOnly).readVersionContent({
        doc: storedDocumentPath('at-cut.md'),
        version,
      })
    ).ok,
  ).toBe(true);

  const read = await historyOver(failingAfter(contentOnly.gets())).readVersionContent({
    doc: storedDocumentPath('at-cut.md'),
    version,
    withEntry: true,
  });

  expect(read).toMatchObject({
    ok: true,
    content: `${T0} ${T0 + 1_000} `,
    entry: {
      previousVersion: encodeSqliteVersionId(doc.epoch, 1),
      contributors: [{ createdBy: ada, actor: { name: 'Claude' } }],
      summaries: [],
    },
  });
});

test('the version at the prune cut keeps the summary the archive gave before its earlier writes could not be read', async () => {
  const doc = await createSealDoc(fixture, storedDocumentPath('split-packs.md'));
  await write(doc, T0, directly, 'Outlined the intro');
  await seal(doc);
  await write(doc, T0 + 1_000, claudeChat, 'Fixed typos');
  await write(doc, T0 + 300_000, directly);
  await sealAndCut(doc, 2);
  const read = (archive: ArchiveStore) =>
    historyOver(archive).readVersionContent({
      doc: storedDocumentPath('split-packs.md'),
      version: encodeSqliteVersionId(doc.epoch, 2),
      withEntry: true,
    });
  const answering = failingAfter(Number.MAX_SAFE_INTEGER);
  expect(await read(answering)).toMatchObject({
    ok: true,
    entry: { summaries: ['Fixed typos', 'Outlined the intro'] },
  });

  expect(await read(failingAfter(answering.gets() - 1))).toMatchObject({
    ok: true,
    content: `${T0} ${T0 + 1_000} `,
    entry: {
      previousVersion: encodeSqliteVersionId(doc.epoch, 1),
      startedAt: new Date(T0 + 1_000).toISOString(),
      contributors: [{ createdBy: ada, actor: { name: 'Claude' } }],
      summaries: ['Fixed typos'],
    },
  });
});

test('archiving keeps the draft in front of what a tool takes out', async ({ onTestFinished }) => {
  const doc = await createSealDoc(fixture, storedDocumentPath('itinerary.md'));
  onTestFinished(() => doc.source.destroy());
  const writer = { ...personActor('reviewer'), connectionType: 'cloud_mcp' } as const;
  await appendEdit(fixture, doc, (d) => d.getText('source').insert(0, 'Keep the booking.'), {
    writer: { ...personActor(ADA), connectionType: 'browser' },
    summary: 'Set meeting point',
  });
  await appendEdit(fixture, doc, (d) => d.getText('source').insert(17, ' Call Mia.'), { writer });
  await appendEdit(fixture, doc, (d) => d.getText('source').delete(0, 17), {
    writer,
    summary: 'Remove the booking',
  });
  const [draft, last] = [2, 3].map((seq) => encodeSqliteVersionId(doc.epoch, seq));
  const read = (version: string) =>
    historyOver().readVersionContent({ docId: doc.docId, version, withEntry: true });
  const before = [await read(draft), await read(last)];
  expect(before).toMatchObject([
    { ok: true, content: 'Keep the booking. Call Mia.', entry: { previousVersion: null } },
    { ok: true, entry: { previousVersion: draft } },
  ]);

  await sealAndCut(doc, 1);

  const { entries } = await historyOver().listHistory({ docId: doc.docId, limit: 3, offset: 0 });
  expect
    .soft(entries)
    .toMatchObject([{ version: last, previousVersion: draft }, { version: draft }]);
  expect([await read(draft), await read(last)]).toEqual(before);
});

test('archiving keeps which version comes before one where a tool has written a very long text at once', async ({
  onTestFinished,
}) => {
  const doc = await createSealDoc(fixture, storedDocumentPath('manifest.md'));
  onTestFinished(() => doc.source.destroy());
  const writer = { ...personActor('reviewer'), connectionType: 'cloud_mcp' } as const;
  await appendEdit(fixture, doc, (d) => d.getText('source').insert(0, 'Keep the booking.'), {
    writer: { ...personActor(ADA), connectionType: 'browser' },
  });
  await appendEdit(
    fixture,
    doc,
    (d) => d.getText('source').insert(17, ' '.repeat(PAYLOAD_CHUNK_BYTES)),
    { writer },
  );
  await appendEdit(fixture, doc, (d) => d.getText('source').delete(0, 17), { writer });
  const read = () =>
    historyOver().readVersionContent({
      docId: doc.docId,
      version: encodeSqliteVersionId(doc.epoch, 3),
      withEntry: true,
    });
  const before = await read();
  expect(before).toMatchObject({
    ok: true,
    entry: { previousVersion: encodeSqliteVersionId(doc.epoch, 1) },
  });

  await sealAndCut(doc, 3);

  expect(await read()).toEqual(before);
});

test('version 10,001 still points to 10,000 after both have moved into the archive', async ({
  onTestFinished,
}) => {
  const doc = await createSealDoc(fixture, storedDocumentPath('log.md'));
  onTestFinished(() => doc.source.destroy());
  await appendOpaqueRows(fixture, doc, Array<number>(9999).fill(2));
  await write(doc, T0, directly);
  await write(doc, T0 + 1, directly);
  const read = () =>
    historyOver().readVersionContent({
      docId: doc.docId,
      version: encodeSqliteVersionId(doc.epoch, 10001),
      withEntry: true,
    });
  const before = await read();
  expect(before).toMatchObject({
    ok: true,
    entry: { previousVersion: encodeSqliteVersionId(doc.epoch, 10000) },
  });

  await sealAndCut(doc, 10001);

  expect(await read()).toEqual(before);
});

test.for([
  { edge: 'where the archive begins', cut: 1, ownEditsOfTheServer: 0 },
  { edge: 'where the archive begins', cut: 2, ownEditsOfTheServer: 2 },
  { edge: 'at the end of a scan', cut: 3, ownEditsOfTheServer: 0 },
  { edge: 'after 10,000 edits', cut: 10000, ownEditsOfTheServer: 0 },
  { edge: 'after 10,000 edits', cut: 10000, ownEditsOfTheServer: 1 },
])(
  'the draft before a deletion stays in the list and behind the version $edge, with $ownEditsOfTheServer edits of OpenKnowledge in between',
  async ({ edge, cut, ownEditsOfTheServer }, { onTestFinished }) => {
    const doc = await createSealDoc(fixture, storedDocumentPath('stops.md'));
    onTestFinished(() => doc.source.destroy());
    const isPruned = edge === 'where the archive begins';
    const writer = { ...personActor('reviewer'), connectionType: 'cloud_mcp' } as const;
    const adas = isPruned ? 1 : cut;
    await appendOpaqueRows(fixture, doc, Array<number>(adas - 1).fill(2));
    await appendEdit(fixture, doc, (d) => d.getText('source').insert(0, 'Stop A'), {
      writer: { ...personActor(ADA), connectionType: 'desktop' },
    });
    for (let i = 0; i < ownEditsOfTheServer; i += 1)
      await appendEdit(fixture, doc, (d) => d.getText('source').insert(6, '.'), {
        actor: RESIDUAL_ACTOR,
        session: RESIDUAL_ECHO_SESSIONS[0],
        writer: SYSTEM_ACTOR,
      });
    await appendEdit(fixture, doc, (d) => d.getText('source').insert(6, ' at noon'), { writer });
    await appendEdit(fixture, doc, (d) => d.getText('source').delete(5, 1), { writer });
    if (isPruned) await sealAndCut(doc, cut);
    const storeOver = (archive: ArchiveStore) =>
      new SqliteHistoryStore({
        db: fixture.db,
        registry: fixture.registry,
        archive,
        archivedReads: new ArchivedReadGate(),
        ...(edge === 'at the end of a scan' ? { scanCeiling: cut } : {}),
      });
    const draft = adas + ownEditsOfTheServer + 1;
    const version = encodeSqliteVersionId(doc.epoch, draft + 1);
    const previousVersion = encodeSqliteVersionId(doc.epoch, draft);

    const { entries } = await storeOver(failingAfter(0)).listHistory({
      docId: doc.docId,
      limit: 2,
      offset: 0,
    });

    expect
      .soft(entries)
      .toMatchObject([{ version, previousVersion }, { version: previousVersion }]);
    expect(
      await storeOver(fixture.archive).readVersionContent({
        docId: doc.docId,
        version,
        withEntry: true,
      }),
    ).toMatchObject({
      ok: true,
      entry: { previousVersion },
    });
  },
);

test('a tool that works alone and comes back after a pause gets no draft more where the archive begins', async ({
  onTestFinished,
}) => {
  const doc = await createSealDoc(fixture, storedDocumentPath('solo.md'));
  onTestFinished(() => doc.source.destroy());
  const writer = { ...personActor(ADA), connectionType: 'cli' } as const;
  await appendEdit(fixture, doc, (d) => d.getText('source').insert(0, 'A'), { writer });
  await appendEdit(fixture, doc, (d) => d.getText('source').insert(1, 'B'), { writer, at: 70002 });
  await appendEdit(fixture, doc, (d) => d.getText('source').delete(0, 1), { writer, at: 70003 });
  await sealAndCut(doc, 1);

  const { entries } = await historyOver().listHistory({ docId: doc.docId, limit: 2, offset: 0 });

  expect(entries.map((e) => e.version)).toEqual([encodeSqliteVersionId(doc.epoch, 3)]);
});
