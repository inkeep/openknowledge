import { describe, expect, test } from 'vitest';
import { COMMENT_BODY_MAX_LENGTH } from '../comments/v1-contract.ts';
import { ARCHIVE_MAX_TEXT_BYTES } from '../constants/cloud.ts';
import { SkillLockEntrySchema } from '../skills-catalog/acquire/lockfile.ts';
import {
  IMPORT_BATCH_MAX_RECORDS,
  IMPORT_COMMENT_TARGET_MAX_BYTES,
  ImportBatchSchema,
  ImportManifestSchema,
  type ImportRecordKind,
  publishedImportPathReason,
} from './import-records.ts';

describe('the path reason a refused import publishes', () => {
  test.each([
    ['invalid-path', 'invalid_path'],
    ['reserved-path', 'reserved_path'],
    ['secret-path', 'secret_path'],
    ['ignored-path', 'ignored_path'],
    ['case-clash', 'case_clash'],
    ['name-collision', 'name_collision'],
  ] as const)('a refusal for %s is published as %s', (internal, published) => {
    expect(publishedImportPathReason(internal)).toBe(published);
  });

  test.each([['invalid-name'], ['too-large'], ['invalid-created-at']] as const)(
    'a refusal for %s, which has no published import reason, publishes none',
    (internal) => {
      expect(publishedImportPathReason(internal)).toBeUndefined();
    },
  );
});

const AT = '2026-12-01T09:30:00.000Z';

function commentMessage(body: string) {
  return {
    id: 'msg-1',
    threadId: 'thread-1',
    createdBy: 'local-person',
    body,
    createdAt: AT,
    updatedAt: null,
  };
}

function catalogEvent(summary: string | null) {
  return {
    id: 'event-1',
    documentId: 'doc-1',
    folderId: null,
    symlinkId: null,
    operation: 'create',
    fromName: null,
    toName: 'notes.md',
    session: 'session-1',
    actedAt: AT,
    documentSequence: 1,
    summary,
    createdAt: AT,
  };
}

function commentThread(target: string) {
  return {
    id: 'thread-1',
    documentId: 'doc-1',
    target,
    visibility: 'shared',
    createdBy: 'local-person',
    status: 'open',
    createdAt: AT,
    updatedAt: null,
  };
}

const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;

function textTargetOfBytes(bytes: number, character: string) {
  const empty = utf8Bytes(JSON.stringify({ kind: 'text', quote: '' }));
  const quote = character.repeat((bytes - empty) / utf8Bytes(character));
  const target = JSON.stringify({ kind: 'text', quote });
  expect(utf8Bytes(target)).toBe(bytes);
  return target;
}

function refusedFields(batch: { kind: string; records: unknown[] }) {
  const parsed = ImportBatchSchema.safeParse(batch);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join('.'));
}

const entry = {
  parentFolderId: null,
  nameFold: null,
  sortKey: null,
  sortUnicodeKey: null,
  sortUpperRank: null,
  sortLowerRank: null,
  contentModifiedAt: AT,
  createdAt: AT,
  updatedAt: AT,
};

const document = {
  ...entry,
  id: 'doc-1',
  name: 'notes.md',
  sortExtension: '.md',
  currentEpoch: '11111111-1111-4111-8111-111111111111',
  pathRevision: 0,
};

test('format 4 reads each shipped record shape without losing fields', () => {
  const update = { documentId: document.id, epoch: document.currentEpoch, sequence: 1 };
  const records = {
    principal: { id: 'local-person', displayName: null },
    folder: { ...entry, id: 'folder-1', name: 'notes' },
    directory_revision: { folderId: null, revision: 1, childCount: 2, updatedAt: AT },
    document,
    symlink: {
      id: 'link-1',
      parentFolderId: null,
      name: 'link',
      nameFold: 'link',
      target: 'notes.md',
      targetKind: 'document',
      createdAt: AT,
      updatedAt: AT,
    },
    catalog_event: catalogEvent('Create notes'),
    document_update: {
      ...update,
      bytes: 'AA==',
      byteLength: 2,
      chunkCount: 2,
      session: 'session-1',
      actedAt: AT,
      summary: null,
      principalId: 'local-person',
      actorClientId: null,
      actorConnectionType: 'desktop',
      actorSessionId: null,
      actorSessionName: null,
    },
    document_update_chunk: { ...update, chunkIndex: 1, bytes: 'AA==' },
    comment_thread: commentThread('{"kind":"text","quote":"notes"}'),
    comment_message: commentMessage('Looks good'),
    skill_import: {
      name: 'notes',
      lockEntry: JSON.stringify(
        SkillLockEntrySchema.parse({
          source: 'https://example.com/skills/notes',
          contentHash: 'a'.repeat(64),
          importedAt: AT,
        }),
      ),
      updatedAt: AT,
    },
    skill_baseline: {
      id: 'baseline-1',
      subjectKey: 'notes',
      path: 'notes/SKILL.md',
      metadata: '{}',
      bytes: 'YQ==',
      byteLength: 2,
      chunkCount: 2,
      createdBy: 'local-person',
      createdAt: AT,
    },
    skill_baseline_chunk: { skillBaselineId: 'baseline-1', chunkIndex: 1, bytes: 'Yg==' },
  } satisfies Record<ImportRecordKind, unknown>;
  const manifest = {
    formatVersion: 4,
    migrationTag: 'older',
    migrationCount: 6,
    ownerLocalIds: ['local-person'],
    counts: Object.fromEntries(Object.keys(records).map((kind) => [kind, 1])),
    batches: Object.keys(records).length,
  };
  expect(ImportManifestSchema.parse(manifest)).toEqual(manifest);
  for (const [kind, record] of Object.entries(records)) {
    const batch = { kind, records: [record] };
    expect(ImportBatchSchema.parse(batch), kind).toEqual(batch);
  }
});

test('document import records reject an executable field', () => {
  const batch = { kind: 'document', records: [document] };
  expect(refusedFields({ ...batch, records: [{ ...document, executable: true }] })).toEqual([
    'records.0',
  ]);
  expect(refusedFields(batch)).toEqual([]);
});

describe('an import batch carrying text over the limits the API sets', () => {
  test('limits an entry name to 64 KiB, as it is one path segment', () => {
    const folder = (name: string) => ({
      kind: 'folder',
      records: [
        {
          id: 'folder-1',
          parentFolderId: null,
          name,
          nameFold: null,
          sortKey: null,
          sortUnicodeKey: null,
          sortUpperRank: null,
          sortLowerRank: null,
          contentModifiedAt: AT,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
    });
    expect(refusedFields(folder('n'.repeat(ARCHIVE_MAX_TEXT_BYTES)))).toEqual([]);
    expect(refusedFields(folder('n'.repeat(ARCHIVE_MAX_TEXT_BYTES + 1)))).toEqual([
      'records.0.name',
    ]);
  });

  const OVER_ARCHIVE_LIMIT = 'n'.repeat(ARCHIVE_MAX_TEXT_BYTES + 1);
  const LOCK_ENTRY_WITH_MANY_COMPANIONS = JSON.stringify(
    SkillLockEntrySchema.parse({
      source: 'https://example.com/skills/many-files',
      contentHash: 'a'.repeat(64),
      files: Array.from(
        { length: 300 },
        (_, index) => `references/${'section-'.repeat(25)}${index}.md`,
      ),
      importedAt: AT,
    }),
  );
  test.for([
    {
      field: 'a skill lock entry listing 300 companion files',
      value: LOCK_ENTRY_WITH_MANY_COMPANIONS,
      batch: {
        kind: 'skill_import',
        records: [
          { name: 'many-files', lockEntry: LOCK_ENTRY_WITH_MANY_COMPANIONS, updatedAt: AT },
        ],
      },
    },
    {
      field: 'a principal display name',
      value: OVER_ARCHIVE_LIMIT,
      batch: {
        kind: 'principal',
        records: [{ id: 'local-person', displayName: OVER_ARCHIVE_LIMIT }],
      },
    },
    {
      field: 'a history event session and names',
      value: OVER_ARCHIVE_LIMIT,
      batch: {
        kind: 'catalog_event',
        records: [
          { ...catalogEvent(null), session: OVER_ARCHIVE_LIMIT, toName: OVER_ARCHIVE_LIMIT },
        ],
      },
    },
  ])('accepts $field over 64 KiB, which local storage can hold', ({ batch, value }) => {
    expect(new TextEncoder().encode(value).byteLength).toBeGreaterThan(ARCHIVE_MAX_TEXT_BYTES);
    expect(refusedFields(batch)).toEqual([]);
  });

  test('is refused when a comment message body is longer than a comment can be', () => {
    expect(
      refusedFields({
        kind: 'comment_message',
        records: [commentMessage('a'.repeat(COMMENT_BODY_MAX_LENGTH + 1))],
      }),
    ).toEqual(['records.0.body']);
  });

  test.for([
    ['ASCII', 'a'.repeat(ARCHIVE_MAX_TEXT_BYTES + 1)],
    ['two-byte UTF-8', 'é'.repeat(ARCHIVE_MAX_TEXT_BYTES / 2 + 1)],
  ])('is refused when a history summary in %s is over 64 KiB', ([, summary]) => {
    expect(refusedFields({ kind: 'catalog_event', records: [catalogEvent(summary)] })).toEqual([
      'records.0.summary',
    ]);
  });

  test.for([
    ['ASCII', IMPORT_COMMENT_TARGET_MAX_BYTES + 1, 'a'],
    ['two-byte UTF-8', IMPORT_COMMENT_TARGET_MAX_BYTES + 2, 'é'],
  ] as const)(
    'is refused when a comment thread target in %s is over 256 KiB',
    ([, bytes, character]) => {
      const target = textTargetOfBytes(bytes, character);
      expect(refusedFields({ kind: 'comment_thread', records: [commentThread(target)] })).toEqual([
        'records.0.target',
      ]);
    },
  );

  test('is accepted when every body, summary and target is exactly at its limit', () => {
    const batches = [
      { kind: 'comment_message', records: [commentMessage('a'.repeat(COMMENT_BODY_MAX_LENGTH))] },
      {
        kind: 'catalog_event',
        records: [
          catalogEvent('a'.repeat(ARCHIVE_MAX_TEXT_BYTES)),
          catalogEvent('é'.repeat(ARCHIVE_MAX_TEXT_BYTES / 2)),
          catalogEvent(null),
        ],
      },
      {
        kind: 'comment_thread',
        records: [
          commentThread(textTargetOfBytes(IMPORT_COMMENT_TARGET_MAX_BYTES, 'a')),
          commentThread(textTargetOfBytes(IMPORT_COMMENT_TARGET_MAX_BYTES, 'é')),
        ],
      },
    ];
    expect(batches.map(refusedFields)).toEqual([[], [], []]);
  });
});

describe('the number of records in an import batch', () => {
  const batchOf = (records: readonly unknown[]) =>
    ImportBatchSchema.safeParse({ kind: 'comment_message', records });

  test('can reach the limit', () => {
    const records = Array.from({ length: IMPORT_BATCH_MAX_RECORDS }, () => commentMessage('Hi'));
    expect(batchOf(records).success).toBe(true);
  });

  test('over the limit is refused once, without checking each record', () => {
    const parsed = batchOf(Array(IMPORT_BATCH_MAX_RECORDS + 1).fill(0));
    expect(parsed.error?.issues).toMatchObject([
      { code: 'too_big', path: ['records'], maximum: IMPORT_BATCH_MAX_RECORDS },
    ]);
  });
});
