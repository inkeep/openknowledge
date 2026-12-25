import { clearSignedOutAccount } from '@inkeep/openknowledge-core/cloud-constants';
import { type CloudServer, parseCloudServer } from '@inkeep/openknowledge-core/names';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type MockInstance,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { openPage } from '@/test-utils/page-realm.test-helper';
import { installClients } from './data/clients/installed-clients';
import { createWebClients } from './data/clients/web-clients';
import { sweepPersistedResources } from './data/persisted-resources';
import { bindPageAccount, resetPageAccountForTests } from './page-account';
import {
  discardPendingBrain,
  holdsPendingBrainCopy,
  markPendingBrainFailed,
  markPendingBrainReady,
  markPendingBrainSynced,
  notePageMadeDuringSetup,
  notePendingWriting,
  type PendingBrainIdentity,
  pagesMadeDuringSetup,
  pendingBrainAt,
  pendingBrainRoute,
  readPendingBrains,
  recordAcceptedBrain,
  resetPendingBrainsForTests,
  signedInAccountHoldsUnacknowledgedWriting,
  signedInAccountUnacknowledgedWritingNames,
  subscribePendingBrains,
  takesPendingWriting,
} from './pending-brain-record';

type PendingBrainRecordModule = typeof import('./pending-brain-record');

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER: CloudServer = issued(parseCloudServer(location.origin));
const ENCODED_SERVER = encodeURIComponent(location.origin);
const RECORDS_OF_USR_1A2B = `ok@${ENCODED_SERVER}/a/usr_1a2b:pending-brains-v1`;
const RECORDS_OF_USR_1 = `ok@${ENCODED_SERVER}/a/usr_1:pending-brains-v1`;
const RECORDS_OF_USR_12 = `ok@${ENCODED_SERVER}/a/usr_12:pending-brains-v1`;

const roadmap: PendingBrainIdentity = {
  brainId: 'brain-roadmap',
  workspaceId: 'w1',
  workspaceAlias: 'acme',
  alias: 'roadmap',
  name: 'Roadmap',
  description: '',
  createdAt: 1_000,
  audience: 'team',
};
const roadmapStored = { ...roadmap, operationId: roadmap.brainId };
const at = { workspaceAlias: 'acme', alias: 'roadmap' };

const frames: HTMLIFrameElement[] = [];

function anotherWindow(): Window {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  frames.push(frame);
  const view = frame.contentWindow;
  if (view === null) throw new Error('the second window did not open');
  return view;
}

function fillStorage(): () => void {
  let held = '';
  for (let size = 2 ** 23; size >= 1; size /= 2) {
    const more = held + 'x'.repeat(size);
    try {
      localStorage.setItem('filler', more);
      held = more;
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;
    }
  }
  return () => localStorage.removeItem('filler');
}

function signInAs(accountId: string): void {
  resetPageAccountForTests();
  bindPageAccount(accountId);
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
  onTestFinished(enterCloudWebPage());
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const frame of frames.splice(0)) frame.remove();
  resetPendingBrainsForTests();
  resetPageAccountForTests();
  localStorage.clear();
});

describe('the stored pending Brain record', () => {
  test("is kept in this browser under its account's own name, and read back after the module forgets it", () => {
    recordAcceptedBrain('usr_1a2b', roadmap);
    notePendingWriting('usr_1a2b', roadmap.brainId, 42);
    resetPendingBrainsForTests();

    const stored = [{ ...roadmapStored, phase: 'accepted', wroteAt: 42 }];
    expect(Object.keys(localStorage)).toEqual([RECORDS_OF_USR_1A2B]);
    expect(JSON.parse(localStorage.getItem(RECORDS_OF_USR_1A2B) ?? 'null')).toEqual(stored);
    expect(readPendingBrains('usr_1a2b')).toEqual(stored);
    expect(holdsPendingBrainCopy('usr_1a2b', roadmap.brainId)).toBe(true);
    expect(pendingBrainAt('usr_1a2b', at)).toEqual(stored[0]);
  });

  test("is not read for an account whose id another account's id begins with", () => {
    recordAcceptedBrain('usr_12', roadmap);
    notePendingWriting('usr_12', roadmap.brainId, 42);
    signInAs('usr_1');

    expect(Object.keys(localStorage)).toEqual([RECORDS_OF_USR_12]);
    expect(readPendingBrains('usr_1')).toEqual([]);
    expect(holdsPendingBrainCopy('usr_1', roadmap.brainId)).toBe(false);
    expect(pendingBrainAt('usr_1', at)).toBeUndefined();
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(false);
  });

  test('is not kept or read on a page that is not a shell page, which has no Cloud account', async () => {
    localStorage.setItem(
      RECORDS_OF_USR_1A2B,
      JSON.stringify([{ ...roadmapStored, phase: 'accepted', wroteAt: 42 }]),
    );
    const localWebPage = await openPage('/notes.md');
    const pending = await localWebPage.load<PendingBrainRecordModule>(
      '/src/lib/pending-brain-record.ts',
    );

    expect(pending.holdsPendingBrainCopy('usr_1a2b', roadmap.brainId)).toBe(false);
    expect(pending.readPendingBrains('usr_1a2b')).toEqual([]);
    pending.recordAcceptedBrain('usr_9z9z', roadmap);
    expect(Object.keys(localStorage)).toEqual([RECORDS_OF_USR_1A2B]);
  });

  test('leaves nothing in storage once its writing is synced or it is discarded', () => {
    recordAcceptedBrain('account-a', roadmap);
    markPendingBrainReady('account-a', roadmap.brainId);
    markPendingBrainSynced('account-a', roadmap.brainId, []);
    expect(localStorage.length).toBe(0);
    expect(holdsPendingBrainCopy('account-a', roadmap.brainId)).toBe(false);
    recordAcceptedBrain('account-a', roadmap);
    expect(localStorage.length).toBe(1);
    discardPendingBrain('account-a', roadmap.brainId);
    expect(localStorage.length).toBe(0);
  });

  test('keeps the writing of a Brain that another one replaced on the server, to offer it back', () => {
    recordAcceptedBrain('account-a', roadmap);
    notePendingWriting('account-a', roadmap.brainId, 42);
    const displaced = { ...roadmapStored, phase: 'failed', wroteAt: 42, failure: 'brain-replaced' };

    expect(
      pendingBrainRoute('account-a', at, { kind: 'served', brainId: 'brain-other', ready: true }),
    ).toEqual({ kind: 'server', displaced });
    resetPendingBrainsForTests();
    expect(readPendingBrains('account-a')).toEqual([displaced]);
  });

  test('tells subscribers about each change it saves, and nothing after they unsubscribe', () => {
    let calls = 0;
    const unsubscribe = subscribePendingBrains(() => {
      calls += 1;
    });
    recordAcceptedBrain('account-a', roadmap);
    markPendingBrainReady('account-a', roadmap.brainId);
    markPendingBrainReady('account-a', roadmap.brainId);
    expect(calls).toBe(2);
    unsubscribe();
    discardPendingBrain('account-a', roadmap.brainId);
    expect(calls).toBe(2);
  });

  test('a stored value it cannot read counts as no records, and the next change replaces it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    recordAcceptedBrain('account-a', roadmap);
    const key = localStorage.key(0);
    if (key === null) throw new Error('expected a stored record');
    localStorage.setItem(key, '{not json');
    resetPendingBrainsForTests();
    expect(readPendingBrains('account-a')).toEqual([]);
    localStorage.setItem(key, JSON.stringify([{ brainId: 'only-an-id' }]));
    expect(readPendingBrains('account-a')).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(2);
    recordAcceptedBrain('account-a', roadmap);
    expect(readPendingBrains('account-a')).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: null },
    ]);
  });

  test('a stored record it cannot read does not hide the records it can, and a write keeps them', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    recordAcceptedBrain('account-a', roadmap);
    const key = localStorage.key(0);
    if (key === null) throw new Error('expected a stored record');
    const readable = JSON.parse(localStorage.getItem(key) ?? '[]');
    localStorage.setItem(key, JSON.stringify([{ brainId: 'only-an-id' }, ...readable]));
    resetPendingBrainsForTests();
    expect(readPendingBrains('account-a')).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: null },
    ]);

    notePendingWriting('account-a', roadmap.brainId, 123);

    resetPendingBrainsForTests();
    expect(readPendingBrains('account-a')).toEqual([
      { ...roadmapStored, phase: 'accepted', wroteAt: 123 },
    ]);
  });

  test('survives the cache sweep that runs on every cached read, and is cleared when its account signs out', async () => {
    signInAs('usr_1a2b');
    recordAcceptedBrain('usr_1a2b', roadmap);
    sweepPersistedResources();
    expect(readPendingBrains('usr_1a2b')).toHaveLength(1);
    await clearSignedOutAccount({ server: SERVER, accountId: 'usr_1a2b' });
    expect(readPendingBrains('usr_1a2b')).toEqual([]);
  });
});

describe('a change another window makes to the pending Brain records', () => {
  test("reaches subscribers when it is the signed-in account's record, following the account as it changes", async () => {
    const written = JSON.stringify([{ ...roadmapStored, phase: 'accepted', wroteAt: null }]);
    signInAs('usr_1');
    let calls = 0;
    const unsubscribe = subscribePendingBrains(() => {
      calls += 1;
    });
    const delivered: string[] = [];
    const witness = (event: StorageEvent) => {
      if (event.key !== null) delivered.push(event.key);
    };
    window.addEventListener('storage', witness);
    const other = anotherWindow();

    other.localStorage.setItem(RECORDS_OF_USR_12, written);
    other.localStorage.setItem(RECORDS_OF_USR_1, written);
    await vi.waitFor(() => expect(delivered).toEqual([RECORDS_OF_USR_12, RECORDS_OF_USR_1]));
    expect(calls).toBe(1);

    signInAs('usr_12');
    other.localStorage.removeItem(RECORDS_OF_USR_12);
    await vi.waitFor(() => expect(calls).toBe(2));

    other.localStorage.removeItem(RECORDS_OF_USR_1);
    other.localStorage.setItem(RECORDS_OF_USR_12, written);
    await vi.waitFor(() => expect(delivered).toHaveLength(5));
    expect(calls).toBe(3);

    unsubscribe();
    other.localStorage.removeItem(RECORDS_OF_USR_12);
    await vi.waitFor(() => expect(delivered).toHaveLength(6));
    window.removeEventListener('storage', witness);
    expect(calls).toBe(3);
  });
});

test('the signed-in account holds unacknowledged writing from its first writing in a Brain being set up until that is synced or the setup fails', () => {
  const holds = signedInAccountHoldsUnacknowledgedWriting;
  signInAs('account-a');
  recordAcceptedBrain('account-a', roadmap);
  expect(holds()).toBe(false);
  notePendingWriting('account-a', roadmap.brainId);
  expect(holds()).toBe(true);
  signInAs('account-b');
  expect(holds()).toBe(false);
  signInAs('account-a');
  pendingBrainRoute('account-a', at, { kind: 'served', brainId: roadmap.brainId, ready: true });
  expect(holds()).toBe(true);
  markPendingBrainSynced('account-a', roadmap.brainId, []);
  expect(holds()).toBe(false);

  recordAcceptedBrain('account-a', roadmap);
  notePendingWriting('account-a', roadmap.brainId);
  markPendingBrainFailed('account-a', roadmap.brainId, 'setup-failed');
  expect(holds()).toBe(false);
});

describe('a change the browser has no room to store', () => {
  const WROTE_AT = Date.parse('2026-12-25T07:54:00Z');
  const storedNow = () => JSON.parse(localStorage.getItem(RECORDS_OF_USR_1A2B) ?? '[]');
  let warn: MockInstance<typeof console.warn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    signInAs('usr_1a2b');
  });

  function writeWithStorageFull(): () => void {
    recordAcceptedBrain('usr_1a2b', roadmap);
    const makeRoom = fillStorage();
    notePendingWriting('usr_1a2b', roadmap.brainId, WROTE_AT);
    expect(storedNow()).toEqual([{ ...roadmapStored, phase: 'accepted', wroteAt: null }]);
    expect(warn).toHaveBeenCalledWith('[pending-brain] records could not be saved');
    return makeRoom;
  }

  test('counts here until the writing is synced, while storage stays full', () => {
    let told = 0;
    onTestFinished(
      subscribePendingBrains(() => {
        told += 1;
      }),
    );
    writeWithStorageFull();
    expect(told).toBe(2);
    expect(signedInAccountUnacknowledgedWritingNames()).toEqual(['Roadmap']);
    expect(pendingBrainAt('usr_1a2b', at)).toMatchObject({ phase: 'accepted', wroteAt: WROTE_AT });

    markPendingBrainReady('usr_1a2b', roadmap.brainId);
    expect(readPendingBrains('usr_1a2b')).toEqual([
      { ...roadmapStored, phase: 'ready', wroteAt: WROTE_AT },
    ]);
    expect(readPendingBrains('usr_1a2b')).toBe(readPendingBrains('usr_1a2b'));
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(true);

    markPendingBrainSynced('usr_1a2b', roadmap.brainId, []);
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(false);
    expect(readPendingBrains('usr_1a2b')).toEqual([]);
    expect(localStorage.getItem(RECORDS_OF_USR_1A2B)).toBeNull();
  });

  test('offers the writing back when setup fails while storage stays full, until it is discarded', () => {
    writeWithStorageFull();
    markPendingBrainFailed('usr_1a2b', roadmap.brainId, 'setup-failed');
    expect(readPendingBrains('usr_1a2b')).toEqual([
      { ...roadmapStored, phase: 'failed', wroteAt: WROTE_AT, failure: 'setup-failed' },
    ]);
    discardPendingBrain('usr_1a2b', roadmap.brainId);
    expect(readPendingBrains('usr_1a2b')).toEqual([]);
  });

  test.each([
    {
      change: 'the brain is ready',
      apply: () => markPendingBrainReady('usr_1a2b', roadmap.brainId),
      stored: { ...roadmapStored, phase: 'ready', wroteAt: WROTE_AT },
    },
    {
      change: 'setup failed',
      apply: () => markPendingBrainFailed('usr_1a2b', roadmap.brainId, 'setup-failed'),
      stored: { ...roadmapStored, phase: 'failed', wroteAt: WROTE_AT, failure: 'setup-failed' },
    },
    {
      change: 'more is written',
      apply: () => notePendingWriting('usr_1a2b', roadmap.brainId, WROTE_AT + 1),
      stored: { ...roadmapStored, phase: 'accepted', wroteAt: WROTE_AT },
    },
  ])(
    'is stored with the next change once there is room, here when $change',
    ({ apply, stored }) => {
      const makeRoom = writeWithStorageFull();
      makeRoom();
      apply();
      expect(storedNow()).toEqual([stored]);
    },
  );

  test('still counts after another window changes the stored records', () => {
    writeWithStorageFull();
    anotherWindow().localStorage.setItem(
      RECORDS_OF_USR_1A2B,
      JSON.stringify([{ ...roadmapStored, phase: 'ready', wroteAt: null }]),
    );
    expect(readPendingBrains('usr_1a2b')).toEqual([
      { ...roadmapStored, phase: 'ready', wroteAt: WROTE_AT },
    ]);
  });

  test('is forgotten once the account signs out', async () => {
    writeWithStorageFull();
    await clearSignedOutAccount({ server: SERVER, accountId: 'usr_1a2b' });
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(false);
    expect(readPendingBrains('usr_1a2b')).toEqual([]);
  });

  test('does not count when it is the record of a new brain, so its creation waits for setup', () => {
    fillStorage();
    recordAcceptedBrain('usr_1a2b', roadmap);
    expect(warn).toHaveBeenCalledWith('[pending-brain] records could not be saved');
    expect(takesPendingWriting('usr_1a2b', roadmap.brainId)).toBe(false);
  });

  test('does not count when it is a new page, so making the page is refused', () => {
    writeWithStorageFull();
    notePageMadeDuringSetup('usr_1a2b', roadmap.brainId, 'plan.md');
    expect(pagesMadeDuringSetup('usr_1a2b', roadmap.brainId)).toEqual([]);
    expect(signedInAccountHoldsUnacknowledgedWriting()).toBe(true);
  });
});
