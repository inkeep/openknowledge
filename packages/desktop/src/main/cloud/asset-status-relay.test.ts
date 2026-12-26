import type { CloudAssetStatusEvent } from '@inkeep/openknowledge-core/desktop-bridge';
import type { DaemonEvent } from '@inkeep/openknowledge-daemon';
import { describe, expect, test } from 'vitest';
import { offlineRenameEvent } from '../../../../../test-support/offline-rename.test-helper.ts';
import { type AssetStatusRelayDeps, createAssetStatusRelay } from './asset-status-relay.ts';

const BRAIN_A = 'https://cloud.example/projects/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const BRAIN_B = 'https://cloud.example/projects/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WINDOW_A = 11;
const SECOND_WINDOW_A = 12;
const WINDOW_B = 21;
const LOCAL_WINDOW = 31;
const ALICE = 'account-alice';
const BOB = 'account-bob';

const BRAIN_OF_WINDOW: ReadonlyMap<number, string> = new Map([
  [WINDOW_A, BRAIN_A],
  [SECOND_WINDOW_A, BRAIN_A],
  [WINDOW_B, BRAIN_B],
]);

function rig(overrides: Partial<AssetStatusRelayDeps> = {}) {
  const received = new Map<number, CloudAssetStatusEvent[]>();
  const open = [WINDOW_A, WINDOW_B, LOCAL_WINDOW];
  const account: { signedIn: string | null } = { signedIn: ALICE };
  const shownUnder = new Map<number, string>();
  const windows = () =>
    open.map((id) => ({
      id,
      send: (event: CloudAssetStatusEvent) => {
        received.set(id, [...(received.get(id) ?? []), event]);
      },
    }));
  const relay = createAssetStatusRelay({
    windows,
    brainOf: (id) => BRAIN_OF_WINDOW.get(id) ?? null,
    signedInAccountOn: () => account.signedIn,
    windowShowsUnder: (id, asked) => (shownUnder.get(id) ?? asked) === asked,
    ...overrides,
  });
  return {
    relay,
    open,
    account,
    shownUnder,
    receivedBy: (id: number) => received.get(id) ?? [],
  };
}

const waiting = (relPath: string): DaemonEvent => ({
  kind: 'upload-status',
  relPath,
  status: { kind: 'waiting-for-connection' },
});

describe('daemon file events reach only their own brain windows', () => {
  test("brain A's file status reaches A's window and never B's window or a local window", () => {
    const { relay, receivedBy } = rig();

    relay.observe(BRAIN_A, waiting('notes/shot.png'), 'folder');

    expect(receivedBy(WINDOW_A)).toEqual([
      {
        kind: 'status',
        root: 'folder',
        relPath: 'notes/shot.png',
        status: { kind: 'waiting-for-connection' },
      },
    ]);
    expect(receivedBy(WINDOW_B)).toEqual([]);
    expect(receivedBy(LOCAL_WINDOW)).toEqual([]);
  });

  test('every open window of the brain receives the event', () => {
    const { relay, open, receivedBy } = rig();
    open.push(SECOND_WINDOW_A);

    relay.observe(BRAIN_A, waiting('shot.png'), 'folder');

    expect(receivedBy(WINDOW_A)).toHaveLength(1);
    expect(receivedBy(SECOND_WINDOW_A)).toEqual(receivedBy(WINDOW_A));
  });

  test('each daemon upload event kind is forwarded in its window shape', () => {
    const { relay, receivedBy } = rig();
    const events: DaemonEvent[] = [
      { kind: 'upload-status', relPath: 'a.png', status: { kind: 'settling' } },
      { kind: 'upload-status', relPath: 'a.png', status: { kind: 'retrying' } },
      {
        kind: 'upload-status',
        relPath: 'a.png',
        status: { kind: 'leg-paused', cause: 'storage-full' },
      },
      {
        kind: 'upload-status',
        relPath: 'b.png',
        status: { kind: 'held', reason: 'cloud-removed-by-member' },
      },
      {
        kind: 'upload-status',
        relPath: 'c.png',
        status: { kind: 'held', reason: 'cloud-rejected', cloudCopyKept: true },
      },
      {
        kind: 'upload-status',
        relPath: 'd.png',
        status: { kind: 'held', reason: 'lost-access', ownsListedUpload: true },
      },
      {
        kind: 'upload-created',
        relPath: 'a.png',
        reservedPath: 'a-1.png',
        uploadId: 'up-1',
        deduped: false,
      },
      { kind: 'upload-settled', relPath: 'a.png', finalPath: 'a-1.png' },
      { kind: 'upload-status', relPath: 'b.png', status: { kind: 'gone' } },
    ];

    for (const event of events) relay.observe(BRAIN_A, event, 'folder');

    expect(receivedBy(WINDOW_A)).toEqual([
      { kind: 'status', root: 'folder', relPath: 'a.png', status: { kind: 'settling' } },
      { kind: 'status', root: 'folder', relPath: 'a.png', status: { kind: 'retrying' } },
      {
        kind: 'status',
        root: 'folder',
        relPath: 'a.png',
        status: { kind: 'leg-paused', cause: 'storage-full' },
      },
      {
        kind: 'status',
        root: 'folder',
        relPath: 'b.png',
        status: { kind: 'held', reason: 'cloud-removed-by-member' },
      },
      {
        kind: 'status',
        root: 'folder',
        relPath: 'c.png',
        status: { kind: 'held', reason: 'cloud-rejected', cloudCopyKept: true },
      },
      {
        kind: 'status',
        root: 'folder',
        relPath: 'd.png',
        status: { kind: 'held', reason: 'lost-access', ownsListedUpload: true },
      },
      {
        kind: 'created',
        root: 'folder',
        relPath: 'a.png',
        reservedPath: 'a-1.png',
        uploadId: 'up-1',
        deduped: false,
      },
      { kind: 'settled', relPath: 'a.png', finalPath: 'a-1.png' },
      { kind: 'removed', relPath: 'b.png' },
    ]);
  });

  test('daemon events about documents, renames and reachability are not forwarded', () => {
    const { relay, receivedBy } = rig();

    relay.observe(BRAIN_A, { kind: 'created', documentPath: 'page', relPath: 'page.md' }, 'folder');
    relay.observe(
      BRAIN_A,
      { kind: 'renamed', from: 'a.png', to: 'b.png', direction: 'remote' },
      'folder',
    );
    relay.observe(BRAIN_A, { kind: 'reachability', reachable: false, detail: null }, 'folder');
    relay.observe(BRAIN_A, waiting('c.png'), 'folder');

    expect(receivedBy(WINDOW_A)).toEqual([
      {
        kind: 'status',
        root: 'folder',
        relPath: 'c.png',
        status: { kind: 'waiting-for-connection' },
      },
    ]);
  });
});

describe('the status seed for a reopened or reloaded window', () => {
  test('a pending rename identifies its cloud source in both the live window and the seed', () => {
    const { relay, receivedBy } = rig();
    relay.observe(BRAIN_A, offlineRenameEvent, 'folder');
    const expected = [
      {
        kind: 'status',
        root: 'folder',
        relPath: offlineRenameEvent.relPath,
        status: offlineRenameEvent.status,
      },
    ];
    expect(receivedBy(WINDOW_A)).toEqual(expected);
    expect(relay.seed(BRAIN_A)).toEqual(expected);
  });

  test("answers only the asked brain's files, and nothing for a window with no brain", () => {
    const { relay } = rig();
    relay.observe(BRAIN_A, waiting('a.png'), 'folder');
    relay.observe(BRAIN_B, waiting('b.png'), 'folder');

    expect(relay.seed(BRAIN_A)).toEqual([
      {
        kind: 'status',
        root: 'folder',
        relPath: 'a.png',
        status: { kind: 'waiting-for-connection' },
      },
    ]);
    expect(relay.seed(BRAIN_B)).toEqual([
      {
        kind: 'status',
        root: 'folder',
        relPath: 'b.png',
        status: { kind: 'waiting-for-connection' },
      },
    ]);
    expect(relay.seed(null)).toEqual([]);
  });

  test('keeps the latest state per file, ordered by path', () => {
    const { relay } = rig();
    relay.observe(BRAIN_A, waiting('z.png'), 'folder');
    relay.observe(BRAIN_A, waiting('a.png'), 'folder');
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-status',
        relPath: 'z.png',
        status: { kind: 'retrying' },
      },
      'folder',
    );
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-created',
        relPath: 'a.png',
        reservedPath: 'pasted-20261005-120000.png',
        uploadId: 'up-1',
        deduped: false,
      },
      'folder',
    );

    expect(relay.seed(BRAIN_A)).toEqual([
      {
        kind: 'created',
        root: 'folder',
        relPath: 'a.png',
        reservedPath: 'pasted-20261005-120000.png',
        uploadId: 'up-1',
        deduped: false,
      },
      { kind: 'status', root: 'folder', relPath: 'z.png', status: { kind: 'retrying' } },
    ]);
  });

  test('a file leaves the seed when it settles, leaves the folder, or is deduped at create', () => {
    const { relay } = rig();
    for (const relPath of ['settled.png', 'gone.png', 'deduped.png', 'kept.png']) {
      relay.observe(BRAIN_A, waiting(relPath), 'folder');
    }

    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-settled',
        relPath: 'settled.png',
        finalPath: 'settled.png',
      },
      'folder',
    );
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-status',
        relPath: 'gone.png',
        status: { kind: 'gone' },
      },
      'folder',
    );
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-created',
        relPath: 'deduped.png',
        reservedPath: 'deduped.png',
        uploadId: null,
        deduped: true,
      },
      'folder',
    );

    expect(relay.seed(BRAIN_A).map((entry) => entry.relPath)).toEqual(['kept.png']);
  });

  test('a file removed through the window leaves the seed and every brain window hears it', () => {
    const { relay, receivedBy } = rig();
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-created',
        relPath: 'a.png',
        reservedPath: 'a.png',
        uploadId: 'up-1',
        deduped: false,
      },
      'folder',
    );

    relay.removed(BRAIN_A, 'a.png', 'folder', ALICE);

    expect(relay.seed(BRAIN_A)).toEqual([]);
    expect(receivedBy(WINDOW_A).at(-1)).toEqual({ kind: 'removed', relPath: 'a.png' });
    expect(receivedBy(WINDOW_B)).toEqual([]);
  });

  test("forgetting an unbound brain's synced folder clears its folder files, tells its windows, and keeps its staged files and other brains'", () => {
    const { relay, receivedBy } = rig();
    relay.observe(BRAIN_A, waiting('a.png'), 'folder');
    relay.observe(BRAIN_A, waiting('b.png'), 'folder');
    relay.observe(BRAIN_A, waiting('staged.png'), 'staging');
    relay.observe(BRAIN_B, waiting('c.png'), 'folder');

    relay.forget(BRAIN_A, 'folder', ALICE);

    expect(relay.seed(BRAIN_A)).toEqual([
      {
        kind: 'status',
        relPath: 'staged.png',
        root: 'staging',
        status: { kind: 'waiting-for-connection' },
      },
    ]);
    expect(receivedBy(WINDOW_A).slice(-2)).toEqual([
      { kind: 'removed', relPath: 'a.png' },
      { kind: 'removed', relPath: 'b.png' },
    ]);
    expect(relay.seed(BRAIN_B).map((entry) => entry.relPath)).toEqual(['c.png']);
    expect(receivedBy(WINDOW_B)).toHaveLength(1);
  });

  test('each file status and created upload names the root its daemon uploads from', () => {
    const { relay, receivedBy } = rig();
    relay.observe(BRAIN_A, waiting('staged.png'), 'staging');
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-created',
        relPath: 'synced.png',
        reservedPath: 'synced.png',
        uploadId: 'up-1',
        deduped: false,
      },
      'folder',
    );

    expect(receivedBy(WINDOW_A)).toEqual([
      {
        kind: 'status',
        relPath: 'staged.png',
        root: 'staging',
        status: { kind: 'waiting-for-connection' },
      },
      {
        kind: 'created',
        relPath: 'synced.png',
        root: 'folder',
        reservedPath: 'synced.png',
        uploadId: 'up-1',
        deduped: false,
      },
    ]);
  });

  test('tracks a file only while the daemon reports it waiting, uploading or held in that brain', () => {
    const { relay } = rig();
    relay.observe(BRAIN_A, waiting('waiting.png'), 'folder');
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-created',
        relPath: 'uploading.png',
        reservedPath: 'uploading.png',
        uploadId: 'up-1',
        deduped: false,
      },
      'folder',
    );
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-status',
        relPath: 'held.png',
        status: { kind: 'held', reason: 'too-large' },
      },
      'folder',
    );
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-created',
        relPath: 'deduped.png',
        reservedPath: 'deduped.png',
        uploadId: null,
        deduped: true,
      },
      'folder',
    );
    relay.observe(BRAIN_A, waiting('settled.png'), 'folder');
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-settled',
        relPath: 'settled.png',
        finalPath: 'settled.png',
      },
      'folder',
    );

    expect(
      ['waiting.png', 'uploading.png', 'held.png', 'deduped.png', 'settled.png'].filter((relPath) =>
        relay.tracked(BRAIN_A, relPath),
      ),
    ).toEqual(['waiting.png', 'uploading.png', 'held.png']);
    expect(relay.tracked(BRAIN_B, 'waiting.png')).toBe(false);
  });
});

describe('telling the write-to-link timer that a window got the reserved path', () => {
  const created = (relPath: string): DaemonEvent => ({
    kind: 'upload-created',
    relPath,
    reservedPath: relPath,
    uploadId: 'up-1',
    deduped: false,
  });

  test('reports a created event once a window of the brain received it', () => {
    const delivered: string[] = [];
    const { relay } = rig({
      onCreatedDelivered: (brainUrl, relPath) => delivered.push(`${brainUrl}|${relPath}`),
    });

    relay.observe(BRAIN_A, created('a.png'), 'folder');
    relay.observe(BRAIN_A, waiting('b.png'), 'folder');

    expect(delivered).toEqual([`${BRAIN_A}|a.png`]);
  });

  test('reports a created event held back while the account was being read once a window receives it', () => {
    const delivered: string[] = [];
    const { relay, account } = rig({
      onCreatedDelivered: (_brainUrl, relPath) => delivered.push(relPath),
    });
    account.signedIn = null;
    relay.observe(BRAIN_A, created('a.png'), 'folder', ALICE);
    expect(delivered).toEqual([]);

    account.signedIn = ALICE;
    relay.accountSettled();

    expect(delivered).toEqual(['a.png']);
  });

  test('reports nothing when no window of the brain is open', () => {
    const delivered: string[] = [];
    const { relay, open } = rig({
      onCreatedDelivered: (brainUrl, relPath) => delivered.push(`${brainUrl}|${relPath}`),
    });
    open.splice(open.indexOf(WINDOW_A), 1);

    relay.observe(BRAIN_A, created('a.png'), 'folder');

    expect(delivered).toEqual([]);
    expect(relay.seed(BRAIN_A).map((entry) => entry.relPath)).toEqual(['a.png']);
  });
});

describe('the files main still shows, for a restarted daemon to answer for', () => {
  test('lists every file the brain tracks, ordered by path, and none of a file that left or of another brain', () => {
    const { relay } = rig();
    relay.observe(BRAIN_A, waiting('z.png'), 'folder');
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-status',
        relPath: 'held.png',
        status: { kind: 'held', reason: 'too-large' },
      },
      'folder',
    );
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-created',
        relPath: 'uploading.png',
        reservedPath: 'uploading.png',
        uploadId: 'up-1',
        deduped: false,
      },
      'folder',
    );
    relay.observe(BRAIN_A, waiting('gone.png'), 'folder');
    relay.observe(
      BRAIN_A,
      {
        kind: 'upload-status',
        relPath: 'gone.png',
        status: { kind: 'gone' },
      },
      'folder',
    );
    relay.observe(BRAIN_B, waiting('b.png'), 'folder');

    expect(relay.trackedPaths(BRAIN_A)).toEqual(['held.png', 'uploading.png', 'z.png']);
    expect(relay.trackedPaths(BRAIN_B)).toEqual(['b.png']);
    expect(relay.trackedPaths('https://cloud.example/projects/none')).toEqual([]);
  });
});

describe('upload file names stay with the account that wrote them', () => {
  const NOTHING_OF_ALICE = expect.not.stringContaining('alice');

  test('neither synced nor staged file names of one account reach the next account on the same brain', () => {
    const { relay, account, receivedBy } = rig();
    relay.observe(BRAIN_A, waiting('alice-staged.png'), 'staging', ALICE);
    relay.observe(BRAIN_A, waiting('alice-synced.png'), 'folder', ALICE);
    expect(relay.seed(BRAIN_A).map((entry) => entry.relPath)).toEqual([
      'alice-staged.png',
      'alice-synced.png',
    ]);

    account.signedIn = null;
    expect(relay.seed(BRAIN_A)).toEqual([]);
    relay.accountSettled();
    expect(receivedBy(WINDOW_A).slice(-2)).toEqual([
      { kind: 'removed', relPath: 'alice-staged.png' },
      { kind: 'removed', relPath: 'alice-synced.png' },
    ]);

    const heardBeforeBob = receivedBy(WINDOW_A).length;
    account.signedIn = BOB;
    relay.accountSettled();
    expect(relay.seed(BRAIN_A)).toEqual([]);
    expect(relay.tracked(BRAIN_A, 'alice-staged.png')).toBe(false);
    expect(relay.trackedPaths(BRAIN_A)).toEqual([]);
    expect(JSON.stringify(receivedBy(WINDOW_A).slice(heardBeforeBob))).toEqual(NOTHING_OF_ALICE);
  });

  test('an upload event sent late by the previous account is kept from the account signed in now', () => {
    const { relay, account, receivedBy } = rig();
    account.signedIn = BOB;

    relay.observe(BRAIN_A, waiting('alice-late.png'), 'staging', ALICE);
    relay.observe(BRAIN_A, waiting('bob.png'), 'staging', BOB);

    expect(relay.seed(BRAIN_A).map((entry) => entry.relPath)).toEqual(['bob.png']);
    expect(JSON.stringify(receivedBy(WINDOW_A))).toEqual(NOTHING_OF_ALICE);
  });

  test('two accounts with a file of the same name each see their own status', () => {
    const { relay, account } = rig();
    relay.observe(BRAIN_A, waiting('shot.png'), 'staging', ALICE);
    account.signedIn = BOB;
    relay.observe(
      BRAIN_A,
      { kind: 'upload-status', relPath: 'shot.png', status: { kind: 'retrying' } },
      'staging',
      BOB,
    );
    expect(relay.seed(BRAIN_A)).toMatchObject([{ status: { kind: 'retrying' } }]);

    account.signedIn = ALICE;
    expect(relay.seed(BRAIN_A)).toMatchObject([{ status: { kind: 'waiting-for-connection' } }]);
  });

  test('a file reported while the account was still being read reaches the window once it is known', () => {
    const { relay, account, receivedBy } = rig();
    account.signedIn = null;
    relay.observe(BRAIN_A, waiting('early.png'), 'staging', ALICE);
    expect(receivedBy(WINDOW_A)).toEqual([]);

    account.signedIn = ALICE;
    relay.accountSettled();

    expect(receivedBy(WINDOW_A)).toEqual([
      {
        kind: 'status',
        relPath: 'early.png',
        root: 'staging',
        status: { kind: 'waiting-for-connection' },
      },
    ]);
  });

  const finishedAs = {
    settled: {
      event: { kind: 'upload-settled', relPath: 'done.png', finalPath: 'img/done-1.png' },
      heard: { kind: 'settled', relPath: 'done.png', finalPath: 'img/done-1.png' },
    },
    deduped: {
      event: {
        kind: 'upload-created',
        relPath: 'done.png',
        reservedPath: 'img/twin.png',
        uploadId: null,
        deduped: true,
      },
      heard: {
        kind: 'created',
        relPath: 'done.png',
        root: 'staging',
        reservedPath: 'img/twin.png',
        uploadId: null,
        deduped: true,
      },
    },
  } as const;

  test.each(['settled', 'deduped'] as const)(
    'a file that finished as %s while the account was being read again gives the window its final path once',
    (how) => {
      const { relay, account, receivedBy } = rig();
      const { event, heard } = finishedAs[how];
      relay.observe(BRAIN_A, waiting('done.png'), 'staging', ALICE);
      account.signedIn = null;
      relay.observe(BRAIN_A, event, 'staging', ALICE);
      expect(receivedBy(WINDOW_A)).toHaveLength(1);

      account.signedIn = ALICE;
      relay.accountSettled();
      relay.accountSettled();

      expect(receivedBy(WINDOW_A).slice(1)).toEqual([heard]);
      expect(relay.seed(BRAIN_A)).toEqual([]);
    },
  );

  test.each([
    { next: null, becomes: 'nobody' },
    { next: BOB, becomes: 'someone else' },
  ])(
    'a file that finished while the account was being read again is only reported removed when $becomes is signed in',
    ({ next }) => {
      const { relay, account, shownUnder, receivedBy } = rig();
      shownUnder.set(WINDOW_A, ALICE);
      relay.observe(BRAIN_A, waiting('done.png'), 'staging', ALICE);
      account.signedIn = null;
      relay.observe(BRAIN_A, finishedAs.settled.event, 'staging', ALICE);

      account.signedIn = next;
      relay.accountSettled();

      expect(receivedBy(WINDOW_A).slice(1)).toEqual([{ kind: 'removed', relPath: 'done.png' }]);
    },
  );

  test('a file dropped again under a name that just finished is reported finished first and then pending', () => {
    const { relay, account, receivedBy } = rig();
    account.signedIn = null;
    relay.observe(BRAIN_A, finishedAs.settled.event, 'staging', ALICE);
    relay.observe(BRAIN_A, waiting('done.png'), 'staging', ALICE);

    account.signedIn = ALICE;
    relay.accountSettled();

    expect(receivedBy(WINDOW_A).map((event) => event.kind)).toEqual(['settled', 'status']);
    expect(relay.tracked(BRAIN_A, 'done.png')).toBe(true);
  });

  test('forgetting the synced folder of one account keeps the files of the other, folder and staged alike', () => {
    const { relay, account, receivedBy } = rig();
    relay.observe(BRAIN_A, waiting('alice.png'), 'folder', ALICE);
    account.signedIn = null;
    relay.observe(BRAIN_A, waiting('bob.png'), 'folder', BOB);
    account.signedIn = BOB;

    relay.forget(BRAIN_A, 'folder', ALICE);
    relay.accountSettled();

    expect(relay.seed(BRAIN_A).map((entry) => entry.relPath)).toEqual(['bob.png']);
    expect(receivedBy(WINDOW_A).slice(1)).toMatchObject([
      { kind: 'removed', relPath: 'alice.png' },
      { kind: 'status', relPath: 'bob.png' },
    ]);
    account.signedIn = ALICE;
    expect(relay.seed(BRAIN_A)).toEqual([]);
  });

  test('an event from a background process that names no account belongs to the signed-in one, and to nobody signed out', () => {
    const { relay, account } = rig();
    relay.observe(BRAIN_A, waiting('mine.png'), 'staging');
    account.signedIn = null;
    relay.observe(BRAIN_A, waiting('unknown.png'), 'staging');

    account.signedIn = ALICE;
    expect(relay.seed(BRAIN_A).map((entry) => entry.relPath)).toEqual(['mine.png']);
    account.signedIn = BOB;
    expect(relay.seed(BRAIN_A)).toEqual([]);
  });
});

describe('two files at one path, one in the holding folder and one in the synced folder', () => {
  const held = (reason: 'name-refused' | 'too-large'): DaemonEvent => ({
    kind: 'upload-status',
    relPath: 'brief.pdf',
    status: { kind: 'held', reason },
  });
  const stagedHold = {
    kind: 'status',
    relPath: 'brief.pdf',
    root: 'staging',
    status: { kind: 'held', reason: 'name-refused' },
  };
  const folderHold = {
    kind: 'status',
    relPath: 'brief.pdf',
    root: 'folder',
    status: { kind: 'held', reason: 'too-large' },
  };

  function bothHeld() {
    const r = rig();
    r.relay.observe(BRAIN_A, held('too-large'), 'folder', ALICE);
    r.relay.observe(BRAIN_A, held('name-refused'), 'staging', ALICE);
    return r;
  }

  test('a reloaded window is given both, ending with the one the open window shows', () => {
    const { relay, receivedBy } = bothHeld();
    expect(relay.seed(BRAIN_A)).toEqual([folderHold, stagedHold]);
    expect(receivedBy(WINDOW_A).at(-1)).toEqual(stagedHold);

    relay.observe(BRAIN_A, held('too-large'), 'folder', ALICE);
    expect(relay.seed(BRAIN_A)).toEqual([stagedHold, folderHold]);
    expect(relay.trackedPaths(BRAIN_A)).toEqual(['brief.pdf']);
  });

  test('one that is held says nothing about the other, which is still uploading', () => {
    const { relay } = rig();
    const uploading: DaemonEvent = {
      kind: 'upload-status',
      relPath: 'brief.pdf',
      status: { kind: 'waiting-for-connection' },
    };
    relay.observe(BRAIN_A, held('name-refused'), 'staging', ALICE);
    relay.observe(BRAIN_A, uploading, 'folder', ALICE);
    expect(relay.held(BRAIN_A, { relPath: 'brief.pdf', root: 'staging' })).toBe(true);
    expect(relay.held(BRAIN_A, { relPath: 'brief.pdf', root: 'folder' })).toBe(false);
  });

  test.each<[string, (relay: ReturnType<typeof rig>['relay']) => void, string]>([
    [
      'finishes',
      (relay) =>
        relay.observe(
          BRAIN_A,
          { kind: 'upload-settled', relPath: 'brief.pdf', finalPath: 'brief-1.pdf' },
          'staging',
          ALICE,
        ),
      'settled',
    ],
    [
      'leaves its folder',
      (relay) =>
        relay.observe(
          BRAIN_A,
          { kind: 'upload-status', relPath: 'brief.pdf', status: { kind: 'gone' } },
          'staging',
          ALICE,
        ),
      'removed',
    ],
    [
      'is removed in Files',
      (relay) => relay.removed(BRAIN_A, 'brief.pdf', 'staging', ALICE),
      'removed',
    ],
    ['loses its root', (relay) => relay.forget(BRAIN_A, 'staging', ALICE), 'removed'],
  ])(
    'when one %s, the window hears that first and then shows the mark of the other',
    (_how, clear, heard) => {
      const { relay, receivedBy } = bothHeld();
      const before = receivedBy(WINDOW_A).length;

      clear(relay);

      const after = receivedBy(WINDOW_A).slice(before);
      expect(after.map(({ kind }) => kind)).toEqual([heard, 'status']);
      expect(after[1]).toEqual(folderHold);
      expect(relay.seed(BRAIN_A)).toEqual([folderHold]);
      expect(relay.tracked(BRAIN_A, 'brief.pdf')).toBe(true);
    },
  );
});

describe('a window hears only of files of the account it shows', () => {
  test('a window still showing the first account hears nothing of the next, and is told its own files are gone', () => {
    const { relay, account, shownUnder, receivedBy } = rig();
    shownUnder.set(WINDOW_A, ALICE);
    relay.observe(BRAIN_A, waiting('alice.png'), 'staging', ALICE);
    account.signedIn = null;
    relay.observe(BRAIN_A, waiting('bob-early.png'), 'staging', BOB);
    account.signedIn = BOB;
    relay.accountSettled();
    relay.observe(BRAIN_A, waiting('bob-late.png'), 'staging', BOB);

    expect(receivedBy(WINDOW_A)).toMatchObject([
      { kind: 'status', relPath: 'alice.png' },
      { kind: 'removed', relPath: 'alice.png' },
    ]);
  });

  test('a window already open under the next account never hears a file name of the first', () => {
    const { relay, open, account, shownUnder, receivedBy } = rig();
    open.push(SECOND_WINDOW_A);
    shownUnder.set(WINDOW_A, ALICE).set(SECOND_WINDOW_A, BOB);
    relay.observe(BRAIN_A, waiting('alice.png'), 'staging', ALICE);
    expect(receivedBy(SECOND_WINDOW_A)).toEqual([]);

    account.signedIn = null;
    relay.observe(BRAIN_A, waiting('bob.png'), 'staging', BOB);
    account.signedIn = BOB;
    relay.accountSettled();

    expect(receivedBy(SECOND_WINDOW_A)).toMatchObject([{ kind: 'status', relPath: 'bob.png' }]);
  });

  test('a window that moves to the next account is sent the files of that account, and no name from before', () => {
    const { relay, account, shownUnder, receivedBy } = rig();
    shownUnder.set(WINDOW_A, ALICE);
    relay.observe(BRAIN_A, waiting('alice.png'), 'staging', ALICE);
    account.signedIn = BOB;
    relay.observe(BRAIN_A, waiting('bob.png'), 'staging', BOB);
    const before = receivedBy(WINDOW_A).length;

    shownUnder.set(WINDOW_A, BOB);
    relay.windowAccountChanged(WINDOW_A);

    expect(receivedBy(WINDOW_A).slice(before)).toMatchObject([
      { kind: 'status', relPath: 'bob.png' },
    ]);
  });

  test('a window that asked for its files is told when they leave with their account, and an asker that is no window changes nothing', () => {
    const { relay, open, account, receivedBy } = rig();
    open.splice(open.indexOf(WINDOW_A), 1);
    relay.observe(BRAIN_A, waiting('shown.png'), 'staging', ALICE);
    open.push(WINDOW_A, SECOND_WINDOW_A);
    relay.seed(BRAIN_A, WINDOW_A);
    relay.seed(BRAIN_A);

    account.signedIn = null;
    relay.accountSettled();

    expect(receivedBy(WINDOW_A)).toEqual([{ kind: 'removed', relPath: 'shown.png' }]);
    expect(receivedBy(SECOND_WINDOW_A)).toEqual([]);
  });
});
