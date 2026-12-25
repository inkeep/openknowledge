import type {
  CloudFolderState,
  CloudFolderTransfer,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeAll, describe, expect, test } from 'vitest';
import {
  FIRST_SYNC_SETTLE_MS,
  type FirstFolderSyncRecord,
  firstFolderSyncShown,
  folderArrival,
  nextFirstFolderSync,
  parseFirstFolderSyncRecord,
} from './first-folder-sync';
import { folderIndicatorFace, folderLinkOfCloud } from './folder-link';
import { i18n } from './i18n';

beforeAll(() => {
  i18n.activate('en');
});

const FOLDER = '/Users/sam/OpenKnowledge/Acme/Field notes';
const BINDING = 'binding-1';

function folder(overrides: Partial<CloudFolderState> = {}): CloudFolderState {
  return {
    projectUrl: 'https://cloud.example/acme/field-notes',
    folder: FOLDER,
    phase: 'up-to-date',
    pauseReason: null,
    safety: { bindingId: BINDING, generation: 1, phase: 'ready', holds: [], rescanRequired: false },
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function firstSync(overrides: Partial<CloudFolderState>): CloudFolderState {
  return folder({ lastSyncedAt: null, ...overrides });
}

function transfer(direction: CloudFolderTransfer['direction'], done: number): CloudFolderTransfer {
  return { direction, documents: { done, total: 10 }, assets: { done: 0, total: 0 } };
}

function boundAs(bindingId: string, overrides: Partial<CloudFolderState>): CloudFolderState {
  const base = folder(overrides);
  const safety = base.safety;
  if (safety == null) throw new Error('the fixture has safety');
  return { ...base, safety: { ...safety, bindingId } };
}

type Step = readonly [at: number, state: CloudFolderState];

function statusOf(state: CloudFolderState) {
  const link = folderLinkOfCloud(state);
  if (link.folder === null) throw new Error('every step needs a linked folder');
  return { link, status: link.status };
}

function faceOf(record: FirstFolderSyncRecord, state: CloudFolderState): string {
  const { link, status } = statusOf(state);
  const face = folderIndicatorFace(link, false, firstFolderSyncShown(record, state, status));
  switch (face?.kind) {
    case undefined:
      return 'nothing';
    case 'icon':
      return 'icon';
    case 'first-sync':
      return `progress: ${face.label}`;
    case 'first-sync-done':
      return 'finished';
    case 'labelled':
      return face.tone;
  }
}

function play(
  steps: readonly Step[],
  from: FirstFolderSyncRecord | null = null,
): { readonly record: FirstFolderSyncRecord; readonly header: readonly string[] } {
  let record = from;
  const header: string[] = [];
  for (const [at, state] of steps) {
    record = nextFirstFolderSync(record, state, statusOf(state).status, at);
    header.push(faceOf(record, state));
  }
  if (record === null) throw new Error('play needs at least one step');
  return { record, header };
}

function finished(): FirstFolderSyncRecord {
  const { record } = play([
    [0, firstSync({ phase: 'syncing', pending: 2 })],
    [100, folder()],
    [100 + FIRST_SYNC_SETTLE_MS, folder()],
  ]);
  expect(record.stage).toBe('settled');
  return record;
}

describe('the first sync of a folder in the header', () => {
  test.each([
    [
      'checking',
      firstSync({ phase: 'starting', progress: { done: 3, total: 10 } }),
      'Checking 3 of 10',
    ],
    [
      'uploading',
      firstSync({ phase: 'downloading', transfer: transfer('upload', 3) }),
      'Uploading',
    ],
    [
      'downloading',
      firstSync({ phase: 'downloading', transfer: transfer('download', 3) }),
      'Downloading',
    ],
    [
      'syncing both ways',
      firstSync({ phase: 'syncing', transfer: transfer('both', 3) }),
      'Syncing',
    ],
    [
      'checking what it transferred',
      firstSync({ phase: 'downloading', transfer: transfer('upload', 10) }),
      'Checking files',
    ],
    [
      'offline partway',
      firstSync({ phase: 'offline', reachable: false, transfer: transfer('upload', 3) }),
      'Offline',
    ],
    ['starting without counts', firstSync({ phase: 'starting' }), 'Finding files'],
  ])('shows its progress while %s', (_case, state, label) => {
    expect(play([[0, state]]).header).toEqual([`progress: ${label}`]);
  });

  test('leaves the header as soon as the folder is in sync, and settles once it has stayed in sync', () => {
    const { record, header } = play([
      [0, firstSync({ phase: 'syncing', pending: 2 })],
      [1_000, folder()],
      [1_000 + FIRST_SYNC_SETTLE_MS - 1, folder()],
      [1_000 + FIRST_SYNC_SETTLE_MS, folder()],
    ]);
    expect(header).toEqual(['progress: Syncing 2', 'nothing', 'nothing', 'nothing']);
    expect(record.stage).toBe('settled');
  });

  test('a brief in-sync moment partway through restarts the settle time', () => {
    const { record, header } = play([
      [0, firstSync({ phase: 'syncing', pending: 9 })],
      [1_000, folder()],
      [2_000, folder({ phase: 'syncing', pending: 3 })],
      [3_000, folder()],
      [1_000 + FIRST_SYNC_SETTLE_MS, folder()],
    ]);
    expect(header).toEqual([
      'progress: Syncing 9',
      'nothing',
      'progress: Syncing 3',
      'nothing',
      'nothing',
    ]);
    expect(record.stage).toBe('running');
    expect(play([[3_000 + FIRST_SYNC_SETTLE_MS, folder()]], record).record.stage).toBe('settled');
  });

  test('once settled, a routine sync never shows first-sync progress', () => {
    const { header } = play(
      [
        [10_000, folder({ phase: 'syncing', pending: 1 })],
        [10_001, folder()],
      ],
      finished(),
    );
    expect(header).toEqual(['nothing', 'nothing']);
  });

  test('once settled, a host restart that clears lastSyncedAt stays quiet', () => {
    const settled = finished();
    const { record, header } = play(
      [
        [20_000, firstSync({ phase: 'starting', progress: { done: 3, total: 10 } })],
        [20_001, firstSync({ phase: 'syncing', pending: 4 })],
        [20_002, folder()],
      ],
      settled,
    );
    expect(header).toEqual(['nothing', 'nothing', 'nothing']);
    expect(record.stage).toBe('settled');
  });

  test('a folder first seen after it has synced is never treated as a first sync', () => {
    const { record, header } = play([
      [0, folder({ phase: 'starting', progress: { done: 3, total: 10 } })],
    ]);
    expect(header).toEqual(['nothing']);
    expect(record.stage).toBe('settled');
  });

  test('a folder seen in sync for the first time settles without showing anything', () => {
    const { record, header } = play([[0, firstSync({})]]);
    expect(header).toEqual(['nothing']);
    expect(record.stage).toBe('settled');
  });

  test('a paused first sync shows its pause, not its progress', () => {
    const { header } = play([
      [0, firstSync({ phase: 'starting' })],
      [1, firstSync({ phase: 'paused', pauseReason: 'signed-out' })],
    ]);
    expect(header).toEqual(['progress: Finding files', 'warning']);
  });
});

describe('what finishes a first sync', () => {
  test('dismissing the last held file does not finish it', () => {
    const held = {
      incidentId: 'held',
      documentPath: 'notes/held',
      relPath: 'notes/held.md',
      reason: 'conflict',
      owner: 'user',
      shape: 'both-modified',
      detail: null,
      attempts: 1,
      since: 1,
      nextRetryAt: null,
    } as const;
    const state = firstSync({ phase: 'up-to-date' });
    const link = folderLinkOfCloud(state, [held]);
    if (link.folder === null) throw new Error('linked');
    expect(link.status.kind).toBe('dismissed-files');
    const running = play([[0, firstSync({ phase: 'syncing', pending: 1 })]]).record;
    const held1 = nextFirstFolderSync(running, state, link.status, 1_000);
    const next = nextFirstFolderSync(held1, state, link.status, 1_000 + FIRST_SYNC_SETTLE_MS);
    expect(next.stage).toBe('running');
    expect(firstFolderSyncShown(next, state, link.status)).toBeNull();
  });
});

describe('whether a synced folder may still bring files', () => {
  test('stays arriving until an import has stayed in sync, then settles even if its files are never listed', () => {
    const uploading = firstSync({ phase: 'downloading', transfer: transfer('upload', 3) });
    const uploaded = folder({ transfer: transfer('upload', 10) });
    const running = play([[0, uploading]]).record;
    expect(folderArrival(running, uploading)).toBe('arriving');

    const landing = play([[1_000, uploaded]], running).record;
    expect(folderArrival(landing, uploaded)).toBe('arriving');

    const settled = play([[1_000 + FIRST_SYNC_SETTLE_MS, uploaded]], landing).record;
    expect(folderArrival(settled, uploaded)).toBe('settled');
  });

  test.each([
    ['the folder that already synced starts again', FOLDER, 'settled'],
    ['another folder is linked in its place', '/Users/sam/Research', 'arriving'],
  ])('before the binding is known, when %s', (_case, started, expected) => {
    const starting = firstSync({ folder: started, phase: 'starting', safety: null });
    expect(folderArrival(finished(), starting)).toBe(expected);
  });
});

describe('which binding a first sync belongs to', () => {
  test('a binding re-enabled after Stop syncing keeps its id and stays quiet', () => {
    const settled = finished();
    const { record, header } = play(
      [
        [
          40_000,
          folder({ lastSyncedAt: null, phase: 'starting', progress: { done: 1, total: 4 } }),
        ],
      ],
      settled,
    );
    expect(header).toEqual(['nothing']);
    expect(record.stage).toBe('settled');
  });

  test('a new binding of the same folder starts its own first sync', () => {
    const settled = finished();
    const { header } = play(
      [[40_000, boundAs('binding-2', { lastSyncedAt: null, phase: 'starting' })]],
      settled,
    );
    expect(header).toEqual(['progress: Finding files']);
  });

  test('Locate on an established binding stays quiet while its id is unknown and after it arrives', () => {
    const settled = finished();
    const moved = '/Users/sam/Moved/Field notes';
    const { record, header } = play(
      [
        [50_000, folder({ folder: moved, safety: null, lastSyncedAt: null, phase: 'starting' })],
        [50_001, folder({ folder: moved, lastSyncedAt: null, phase: 'syncing', pending: 2 })],
      ],
      settled,
    );
    expect(header).toEqual(['nothing', 'nothing']);
    expect(record).toMatchObject({ stage: 'settled', binding: BINDING, folder: moved });
  });

  test('a new binding elsewhere is announced once its id arrives', () => {
    const settled = finished();
    const other = '/Users/sam/Other';
    const { header } = play(
      [
        [60_000, folder({ folder: other, safety: null, lastSyncedAt: null, phase: 'starting' })],
        [
          60_001,
          boundAs('binding-3', { folder: other, lastSyncedAt: null, phase: 'syncing', pending: 2 }),
        ],
      ],
      settled,
    );
    expect(header).toEqual(['nothing', 'progress: Syncing 2']);
  });

  test('a record made before the binding had an id keeps its stage once the id arrives', () => {
    const early = play([[0, firstSync({ phase: 'up-to-date', safety: null })]]).record;
    expect(early).toMatchObject({ binding: null, stage: 'settled' });
    const { record, header } = play([[1, firstSync({ phase: 'syncing', pending: 3 })]], early);
    expect(header).toEqual(['nothing']);
    expect(record).toMatchObject({ binding: BINDING, stage: 'settled' });
  });
});

describe('a stored first sync record', () => {
  test('reads back what was stored', () => {
    const record = play([[0, firstSync({ phase: 'syncing', pending: 5 })]]).record;
    expect(parseFirstFolderSyncRecord(JSON.stringify(record))).toEqual(record);
  });

  test("reads the 'done' stage earlier versions stored as settled, so a restart stays quiet", () => {
    const done = { binding: BINDING, folder: FOLDER, stage: 'done', caughtUpSince: null };
    const stored = parseFirstFolderSyncRecord(JSON.stringify(done));
    const { record, header } = play([[0, firstSync({ phase: 'starting' })]], stored);
    expect(header).toEqual(['nothing']);
    expect(record.stage).toBe('settled');
  });

  test.each([
    ['nothing stored', null],
    ['unreadable text', '{'],
    [
      'an unknown stage',
      JSON.stringify({ binding: null, folder: FOLDER, stage: 'later', caughtUpSince: null }),
    ],
    [
      'a negative time',
      JSON.stringify({ binding: null, folder: FOLDER, stage: 'running', caughtUpSince: -1 }),
    ],
  ])('reads %s as no record', (_case, raw) => {
    expect(parseFirstFolderSyncRecord(raw)).toBeNull();
  });
});
