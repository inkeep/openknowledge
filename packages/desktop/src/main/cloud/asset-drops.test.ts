import type { DaemonEvent } from '@inkeep/openknowledge-daemon';
import { beforeEach, describe, expect, test } from 'vitest';
import type { CloudAssetDrop, SavedAssetDrops } from '../state-store.ts';
import {
  ASSET_DROPS_KEPT_PER_ACCOUNT,
  type AssetDropRegistry,
  assetRemoveGate,
  createAssetDropRegistry,
} from './asset-drops.ts';
import { createAssetStatusRelay } from './asset-status-relay.ts';

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const OTHER_BRAIN = 'https://cloud.example/projects/22222222-2222-4222-8222-222222222222';
const DIGEST = 'a'.repeat(64);
const OTHER_DIGEST = 'b'.repeat(64);
const BOUND = '/Users/me/Notes';
const ALICE = 'account-one';
const BOB = 'account-two';
const BOB_BOUND = '/Users/me/Bob Notes';
const NO_DROPS: SavedAssetDrops = { cloudAssetDrops: {}, cloudAssetDropsOfOtherAccounts: {} };

function written(
  relPath: string,
  overrides: { projectUrl?: string; sha256?: string; account?: string } = {},
) {
  return {
    projectUrl: overrides.projectUrl ?? BRAIN,
    account: overrides.account ?? ALICE,
    relPath,
    sha256: overrides.sha256 ?? DIGEST,
    deduped: false,
    root: { kind: 'folder', folder: BOUND } as const,
  };
}

describe('createAssetDropRegistry', () => {
  let stored: SavedAssetDrops;
  let clock: number;
  let drops: AssetDropRegistry;
  let signedIn: string | null;

  function registry(): AssetDropRegistry {
    return createAssetDropRegistry({
      signedInAccountOn: () => signedIn,
      accountRoots: (_brainUrl, account) => [
        { kind: 'folder', folder: account === BOB ? BOB_BOUND : BOUND },
      ],
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      now: () => clock,
      tracked: () => false,
    });
  }

  function saveEarlierDrop(relPath: string, drop: CloudAssetDrop): void {
    const { cloudAssetDrops } = stored;
    stored = {
      ...stored,
      cloudAssetDrops: {
        ...cloudAssetDrops,
        [BRAIN]: { ...cloudAssetDrops[BRAIN], [relPath]: drop },
      },
    };
  }

  beforeEach(() => {
    stored = NO_DROPS;
    clock = 1_000;
    signedIn = ALICE;
    drops = registry();
  });

  test('a file the app wrote is remembered across a relaunch', () => {
    drops.written(written('notes/shot.png'));

    expect(registry().dropAt(BRAIN, 'notes/shot.png')).toEqual({
      sha256: DIGEST,
      writtenMs: 1_000,
      account: ALICE,
      folder: BOUND,
      root: 'folder',
    });
    expect(registry().dropAt(OTHER_BRAIN, 'notes/shot.png')).toBeNull();
    expect(registry().dropAt(BRAIN, 'notes/other.png')).toBeNull();
  });

  test('a write that linked bytes already on disk records nothing', () => {
    drops.written({ ...written('notes/shot.png'), deduped: true });

    expect(drops.dropAt(BRAIN, 'notes/shot.png')).toBeNull();
    expect(stored).toEqual(NO_DROPS);
  });

  test('a later write at the same name replaces the remembered bytes', () => {
    drops.written(written('notes/shot.png'));
    clock = 2_000;
    drops.written(written('notes/shot.png', { sha256: OTHER_DIGEST }));

    expect(drops.dropAt(BRAIN, 'notes/shot.png')).toEqual({
      sha256: OTHER_DIGEST,
      writtenMs: 2_000,
      account: ALICE,
      folder: BOUND,
      root: 'folder',
    });
  });

  test('a drop is forgotten once it settles, leaves the folder, or the cloud already had it', () => {
    drops.written(written('settled.png'));
    drops.written(written('gone.png'));
    drops.written(written('deduped.png'));
    drops.written(written('uploading.png'));

    drops.observe(
      BRAIN,
      { kind: 'upload-settled', relPath: 'settled.png', finalPath: 'x.png' },
      'folder',
    );
    drops.observe(
      BRAIN,
      {
        kind: 'upload-status',
        relPath: 'gone.png',
        status: { kind: 'gone' },
      },
      'folder',
    );
    drops.observe(
      BRAIN,
      {
        kind: 'upload-created',
        relPath: 'deduped.png',
        reservedPath: 'deduped.png',
        uploadId: null,
        deduped: true,
      },
      'folder',
    );
    drops.observe(
      BRAIN,
      {
        kind: 'upload-created',
        relPath: 'uploading.png',
        reservedPath: 'uploading-1.png',
        uploadId: 'upload-1',
        deduped: false,
      },
      'folder',
    );
    drops.observe(
      BRAIN,
      {
        kind: 'upload-status',
        relPath: 'uploading.png',
        status: { kind: 'held', reason: 'name-refused' },
      },
      'folder',
    );

    expect(Object.keys(stored.cloudAssetDrops[BRAIN] ?? {})).toEqual(['uploading.png']);
  });

  test('a kept-both move carries the drop to its sibling name', () => {
    drops.written(written('shot.png'));
    drops.observe(
      BRAIN,
      {
        kind: 'notice',
        reason: 'asset-kept-both',
        doc: 'shot.png',
        detail: 'shot.png.sync-conflict-20261005-123456-peer',
      },
      'folder',
    );

    expect(drops.dropAt(BRAIN, 'shot.png')).toBeNull();
    expect(drops.dropAt(BRAIN, 'shot.png.sync-conflict-20261005-123456-peer')).toEqual({
      sha256: DIGEST,
      writtenMs: 1_000,
      account: ALICE,
      folder: BOUND,
      root: 'folder',
    });
  });

  test('other notices and kept-both moves of files the app never wrote change nothing', () => {
    drops.written(written('shot.png'));
    const before = stored;

    drops.observe(
      BRAIN,
      {
        kind: 'notice',
        reason: 'asset-rename-target-occupied',
        doc: 'shot.png',
        detail: 'Shot.png',
      },
      'folder',
    );
    drops.observe(
      BRAIN,
      {
        kind: 'notice',
        reason: 'asset-kept-both',
        doc: 'finder.png',
        detail: 'finder.png.sync-conflict-20261005-123456-peer',
      },
      'folder',
    );

    expect(stored).toBe(before);
  });

  test('a removed drop is forgotten, and unbinding forgets only that brain’s synced-folder drops, keeping its staged ones', () => {
    const staging = '/Users/me/Library/Application Support/OK/cloud-staging/aaaa/bbbb/files';
    drops.written(written('a.png'));
    drops.written(written('b.png'));
    drops.written({ ...written('staged.png'), root: { kind: 'staging', folder: staging } });
    drops.written(written('a.png', { projectUrl: OTHER_BRAIN }));
    saveEarlierDrop('legacy.png', { sha256: DIGEST, writtenMs: 500 });

    drops.removed(BRAIN, 'a.png', 'folder', ALICE);
    expect(Object.keys(stored.cloudAssetDrops[BRAIN] ?? {})).toEqual([
      'b.png',
      'staged.png',
      'legacy.png',
    ]);

    drops.forget(BRAIN, 'folder', ALICE);
    const kept = { sha256: DIGEST, writtenMs: 1_000, account: ALICE };
    expect(stored).toEqual({
      ...NO_DROPS,
      cloudAssetDrops: {
        [BRAIN]: { 'staged.png': { ...kept, folder: staging, root: 'staging' } },
        [OTHER_BRAIN]: { 'a.png': { ...kept, folder: BOUND, root: 'folder' } },
      },
    });

    drops.forget(BRAIN, 'staging', ALICE);
    expect(Object.keys(stored.cloudAssetDrops)).toEqual([OTHER_BRAIN]);
  });

  test('the pending drops of an account are the ones written into its roots, and drops recorded before roots were kept count as the synced folder’s', () => {
    const staging = '/Users/me/Library/Application Support/OK/cloud-staging/aaaa/bbbb/files';
    const otherStaging = '/Users/me/Library/Application Support/OK/cloud-staging/cccc/bbbb/files';
    drops.written(written('bound.png'));
    drops.written({ ...written('staged.png'), root: { kind: 'staging', folder: staging } });
    drops.written({ ...written('theirs.png'), root: { kind: 'staging', folder: otherStaging } });
    saveEarlierDrop('legacy.png', { sha256: DIGEST, writtenMs: 500 });

    expect(
      [
        ...drops.pendingIn(BRAIN, [
          { kind: 'folder', folder: BOUND },
          { kind: 'staging', folder: staging },
        ]),
      ].sort(),
    ).toEqual(['bound.png', 'legacy.png', 'staged.png']);
    expect(drops.pendingIn(BRAIN, [{ kind: 'staging', folder: staging }])).toEqual(['staged.png']);
    expect(drops.pendingIn(BRAIN, [])).toEqual([]);
    expect(drops.pendingIn(OTHER_BRAIN, [{ kind: 'folder', folder: BOUND }])).toEqual([]);
  });

  test('each pending drop is placed in the one root it was written into, carrying whatever that root is labelled with, and a drop recorded before roots were kept goes to the first synced folder only', () => {
    const staging = '/Users/me/Library/Application Support/OK/cloud-staging/aaaa/bbbb/files';
    const shared = '/Users/me/Documents/Shared';
    drops.written(written('bound.png'));
    drops.written({ ...written('staged.png'), root: { kind: 'staging', folder: staging } });
    drops.written({ ...written('elsewhere.png'), root: { kind: 'folder', folder: '/nowhere' } });
    saveEarlierDrop('legacy.png', { sha256: DIGEST, writtenMs: 500 });
    const roots = [
      { kind: 'staging', folder: staging, account: 'aaaa' },
      { kind: 'folder', folder: shared, account: null },
      { kind: 'folder', folder: BOUND, account: 'cccc' },
    ] as const;

    expect(
      drops
        .pendingAt(BRAIN, roots)
        .map(({ relPath, root }) => [relPath, root.account])
        .sort(),
    ).toEqual([
      ['bound.png', 'cccc'],
      ['legacy.png', null],
      ['staged.png', 'aaaa'],
    ]);
  });

  describe('a drop in the holding folder and one in the synced folder at the same path', () => {
    const staging = '/Users/me/Library/Application Support/OK/cloud-staging/aaaa/bbbb/files';
    const roots = [{ kind: 'staging', folder: staging }] as const;
    const staged = { ...written('brief.pdf'), root: { kind: 'staging', folder: staging } } as const;
    const synced = written('brief.pdf', { sha256: OTHER_DIGEST });

    test.each([
      ['last', [staged, synced]],
      ['first', [synced, staged]],
    ])(
      'with the synced one written %s, the one in the holding folder is removable and outlives it',
      (_when, files) => {
        for (const file of files) drops.written(file);
        expect(drops.pendingIn(BRAIN, roots)).toEqual(['brief.pdf']);
        expect(drops.dropAt(BRAIN, 'brief.pdf')?.sha256).toBe(DIGEST);
        const settled: DaemonEvent = {
          kind: 'upload-settled',
          relPath: 'brief.pdf',
          finalPath: 'brief.pdf',
        };

        drops.observe(BRAIN, settled, 'folder');
        expect(drops.pendingIn(BRAIN, roots)).toEqual(['brief.pdf']);

        drops.observe(BRAIN, settled, 'staging');
        expect(drops.pendingIn(BRAIN, roots)).toEqual([]);
      },
    );

    test('moving the synced one aside leaves the one in the holding folder at its path', () => {
      drops.written(staged);
      drops.written(synced);
      const aside = 'brief.pdf.sync-conflict-20261005-123456-peer';
      drops.observe(
        BRAIN,
        { kind: 'notice', reason: 'asset-kept-both', doc: 'brief.pdf', detail: aside },
        'folder',
      );
      expect(drops.dropAt(BRAIN, 'brief.pdf')?.sha256).toBe(DIGEST);
      expect(drops.dropAt(BRAIN, aside)?.sha256).toBe(OTHER_DIGEST);
    });
  });

  describe('two accounts with a drop at the same path', () => {
    function bothDropped() {
      drops.written(written('shot.png'));
      signedIn = BOB;
      drops.written({
        ...written('shot.png', { account: BOB, sha256: OTHER_DIGEST }),
        root: { kind: 'folder', folder: BOB_BOUND },
      });
    }
    const dropOf = (account: string) => {
      signedIn = account;
      return registry().dropAt(BRAIN, 'shot.png')?.sha256 ?? null;
    };

    test('each keeps its own bytes and its own folder across a relaunch, with one saved beside the record earlier builds read', () => {
      bothDropped();
      const saved = { sha256: OTHER_DIGEST, writtenMs: 1_000, account: BOB, root: 'folder' };
      expect(stored).toEqual({
        cloudAssetDrops: { [BRAIN]: { 'shot.png': { ...saved, folder: BOB_BOUND } } },
        cloudAssetDropsOfOtherAccounts: {
          [BRAIN]: {
            'shot.png': [{ ...saved, sha256: DIGEST, account: ALICE, folder: BOUND }],
          },
        },
      });
      expect([dropOf(ALICE), dropOf(BOB), dropOf('account-three')]).toEqual([
        DIGEST,
        OTHER_DIGEST,
        null,
      ]);
      signedIn = null;
      expect(drops.dropAt(BRAIN, 'shot.png')).toBeNull();
      const roots = [
        { kind: 'folder', folder: BOUND, account: ALICE },
        { kind: 'folder', folder: BOB_BOUND, account: BOB },
      ] as const;
      expect(drops.pendingAt(BRAIN, roots).map(({ root }) => root.account)).toEqual([ALICE, BOB]);
    });

    const LATE_FILE_EVENTS: readonly { how: string; event: DaemonEvent }[] = [
      {
        how: 'finishes',
        event: { kind: 'upload-settled', relPath: 'shot.png', finalPath: 'shot.png' },
      },
      {
        how: 'leaves its folder',
        event: { kind: 'upload-status', relPath: 'shot.png', status: { kind: 'gone' } },
      },
      {
        how: 'turns out to be in the cloud',
        event: {
          kind: 'upload-created',
          relPath: 'shot.png',
          reservedPath: 'shot.png',
          uploadId: null,
          deduped: true,
        },
      },
      {
        how: 'is kept beside another',
        event: { kind: 'notice', reason: 'asset-kept-both', doc: 'shot.png', detail: 'other.png' },
      },
    ];

    test.each(LATE_FILE_EVENTS)(
      'the file of the first that $how late leaves the drop of the second removable',
      ({ event }) => {
        bothDropped();
        drops.observe(BRAIN, event, 'folder', ALICE);
        expect(dropOf(ALICE)).toBeNull();
        expect(dropOf(BOB)).toBe(OTHER_DIGEST);
        signedIn = null;
        drops.observe(BRAIN, event, 'folder');
        expect(dropOf(BOB)).toBe(OTHER_DIGEST);
      },
    );

    test('removing, unlinking and many later drops of the second leave the drop of the first', () => {
      bothDropped();
      drops.removed(BRAIN, 'shot.png', 'folder', BOB);
      expect(dropOf(BOB)).toBeNull();
      drops.forget(BRAIN, 'folder', BOB);
      signedIn = BOB;
      for (let index = 0; index <= ASSET_DROPS_KEPT_PER_ACCOUNT; index += 1) {
        clock += 1;
        drops.written(written(`bob-${index}.png`, { account: BOB }));
      }
      expect(dropOf(ALICE)).toBe(DIGEST);
    });

    test.each(LATE_FILE_EVENTS)(
      'a drop saved before accounts were kept belongs to the account whose folder holds it, and stays when the file of another account at its path $how',
      ({ event }) => {
        saveEarlierDrop('shot.png', { sha256: DIGEST, writtenMs: 1, folder: BOUND });
        expect([dropOf(ALICE), dropOf(BOB)]).toEqual([DIGEST, null]);
        signedIn = BOB;
        drops.written({
          ...written('shot.png', { account: BOB, sha256: OTHER_DIGEST }),
          root: { kind: 'folder', folder: BOB_BOUND },
        });
        expect([dropOf(BOB), dropOf(ALICE)]).toEqual([OTHER_DIGEST, DIGEST]);

        drops.observe(BRAIN, event, 'folder', BOB);
        expect([dropOf(BOB), dropOf(ALICE)]).toEqual([null, DIGEST]);

        drops.observe(BRAIN, event, 'folder', ALICE);
        expect(dropOf(ALICE)).toBeNull();
      },
    );

    test('a drop saved before accounts were kept goes only when the folder that holds it is unlinked', () => {
      saveEarlierDrop('shot.png', { sha256: DIGEST, writtenMs: 1, folder: BOUND });
      drops.forget(BRAIN, 'folder', BOB, BOB_BOUND);
      expect(dropOf(ALICE)).toBe(DIGEST);
      drops.forget(BRAIN, 'folder', ALICE, BOUND);
      expect(stored).toEqual(NO_DROPS);
    });
  });

  test('only the newest drops of a brain are kept', () => {
    for (let index = 0; index <= ASSET_DROPS_KEPT_PER_ACCOUNT; index += 1) {
      clock = 10_000 - index;
      drops.written(written(`drop-${index}.png`));
    }

    const kept = Object.keys(stored.cloudAssetDrops[BRAIN] ?? {});
    expect(kept).toHaveLength(ASSET_DROPS_KEPT_PER_ACCOUNT);
    expect(kept).not.toContain(`drop-${ASSET_DROPS_KEPT_PER_ACCOUNT}.png`);
    expect(kept).toContain('drop-0.png');
  });

  test('a drop the daemon still reports as pending stays removable however many newer drops follow it', () => {
    const relay = createAssetStatusRelay({
      windows: () => [],
      brainOf: () => null,
      signedInAccountOn: () => 'account-one',
      windowShowsUnder: () => true,
    });
    drops = createAssetDropRegistry({
      signedInAccountOn: () => ALICE,
      accountRoots: () => [],
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      now: () => clock,
      tracked: relay.tracked,
    });
    const gate = assetRemoveGate({ relay, drops, signedInAccountOn: () => ALICE });
    drops.written(written('offline/first.png'));
    relay.observe(
      BRAIN,
      {
        kind: 'upload-status',
        relPath: 'offline/first.png',
        status: { kind: 'waiting-for-connection' },
      },
      'folder',
    );

    for (let index = 0; index <= ASSET_DROPS_KEPT_PER_ACCOUNT; index += 1) {
      clock += 1;
      drops.written(written(`settled-unseen-${index}.png`));
    }

    expect(gate(BRAIN, 'offline/first.png')).toEqual({
      kind: 'drop',
      sha256: DIGEST,
      account: ALICE,
    });
    const kept = Object.keys(stored.cloudAssetDrops[BRAIN] ?? {});
    expect(kept).toHaveLength(ASSET_DROPS_KEPT_PER_ACCOUNT + 1);
    expect(kept).not.toContain('settled-unseen-0.png');
    expect(kept).toContain(`settled-unseen-${ASSET_DROPS_KEPT_PER_ACCOUNT}.png`);
  });
});

describe('assetRemoveGate', () => {
  test('a remembered drop the daemon still reports is removable with its remembered bytes', () => {
    let stored: SavedAssetDrops = NO_DROPS;
    const relay = createAssetStatusRelay({
      windows: () => [],
      brainOf: () => null,
      signedInAccountOn: () => 'account-one',
      windowShowsUnder: () => true,
    });
    const drops = createAssetDropRegistry({
      signedInAccountOn: () => ALICE,
      accountRoots: () => [],
      load: () => stored,
      save: (next) => {
        stored = next;
      },
      tracked: relay.tracked,
    });
    const gate = assetRemoveGate({ relay, drops, signedInAccountOn: () => ALICE });
    drops.written(written('shot.png'));

    expect(gate(BRAIN, 'shot.png')).toEqual({ kind: 'refused', reason: 'not-pending' });

    relay.observe(
      BRAIN,
      {
        kind: 'upload-status',
        relPath: 'shot.png',
        status: { kind: 'retrying' },
      },
      'folder',
    );
    relay.observe(
      BRAIN,
      {
        kind: 'upload-status',
        relPath: 'finder.png',
        status: { kind: 'retrying' },
      },
      'folder',
    );

    expect(gate(BRAIN, 'shot.png')).toEqual({
      kind: 'drop',
      sha256: DIGEST,
      account: ALICE,
    });
    expect(gate(BRAIN, 'finder.png')).toEqual({ kind: 'refused', reason: 'not-a-drop' });
    expect(gate(OTHER_BRAIN, 'shot.png')).toEqual({ kind: 'refused', reason: 'not-pending' });
  });
});
