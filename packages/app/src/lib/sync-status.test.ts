import { describe, expect, test } from 'vitest';
import {
  initialSyncStatus,
  SAVE_STUCK_AFTER_MS,
  SAVING_SLOW_AFTER_MS,
  type ShownSyncStatus,
  SYNC_SUCCESS_SHOWN_MS,
  type SyncDotModel,
  type SyncDotStatus,
  type SyncDotStatusKind,
  type SyncFacts,
  type SyncProblem,
  type SyncTone,
  stepSyncStatus,
  syncAlerts,
  syncStatusTone,
  syncStatusWakeAt,
} from './sync-status';

const HEALTHY: SyncFacts = {
  brain: 'cloud',
  connection: 'synced',
  pending: [],
  unreadable: [],
  creating: [],
  created: [],
  settingUp: false,
  setupFailed: false,
  movingToCloud: false,
  keptPages: [],
  recoveryFailed: false,
  problems: [],
  account: null,
  accessPaused: false,
};

const START = 1_000_000;

const STUCK_ROADMAP: ShownSyncStatus = { kind: 'stuck', pages: ['roadmap'], unreadable: false };
const SAVE_REFUSED: SyncProblem = { kind: 'save-refused', documentPaths: ['pricing'] };
const NO_EDIT_ACCESS: SyncProblem = { kind: 'no-edit-access', documentPaths: ['pricing'] };
const STORAGE_FULL: SyncProblem = { kind: 'storage-full', documentPath: null };
const CREATE_FAILED: SyncProblem = {
  kind: 'create-failed',
  documentPath: 'Untitled 3',
  detail: null,
  keptIn: 'device',
  attempt: 'refused',
};

function rig(initial: Partial<SyncFacts> = {}) {
  let now = START;
  let facts: SyncFacts = { ...HEALTHY, ...initial };
  let model: SyncDotModel = initialSyncStatus(facts, now);
  return {
    get status(): SyncDotStatus {
      return model.status;
    },
    get issues(): readonly ShownSyncStatus[] {
      return model.issues;
    },
    get wakeAt() {
      return syncStatusWakeAt(model);
    },
    set(next: Partial<SyncFacts>) {
      facts = { ...facts, ...next };
      model = stepSyncStatus(model, { kind: 'facts', facts }, now);
    },
    commit(documentPath: string) {
      model = stepSyncStatus(model, { kind: 'committed', documentPath }, now);
    },
    discard(documentPath: string) {
      model = stepSyncStatus(model, { kind: 'discarded', documentPath }, now);
    },
    rename(from: string, to: string) {
      model = stepSyncStatus(model, { kind: 'renamed', from, to }, now);
    },
    advance(ms: number) {
      now += ms;
      model = stepSyncStatus(model, { kind: 'tick' }, now);
    },
    elapse(ms: number) {
      now += ms;
    },
  };
}

describe('hidden states', () => {
  test('a connection still reconnecting with nothing waiting shows nothing', () => {
    const dot = rig();
    dot.set({ connection: 'reconnecting' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a cloud brain still connecting shows nothing until its answer is overdue', () => {
    const dot = rig({ connection: 'connecting' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ connection: 'slow' });
    expect(dot.status).toEqual({ kind: 'connecting' });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });
});

describe('gray states', () => {
  test('saving slowly shows after 3 s unconfirmed while connected, then clears without green', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    expect(dot.wakeAt).not.toBeNull();
    dot.advance(SAVING_SLOW_AFTER_MS - 1);
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(1);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('the grace runs from the newest confirmation for that page, not from its first edit', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.advance(2_000);
    dot.commit('roadmap');
    dot.advance(2_000);
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(1_000);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
  });

  test('reconnecting with edits waiting lists the pages; reconnecting clears it with no green', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.set({ connection: 'reconnecting' });
    expect(dot.status).toEqual({
      kind: 'reconnecting',
      pages: ['roadmap'],
      creating: [],
      lastSyncedAt: START,
    });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('the saving grace restarts on reconnect, so a long outage does not read as stuck', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'], connection: 'reconnecting' });
    dot.advance(SAVE_STUCK_AFTER_MS * 2);
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(SAVING_SLOW_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
  });

  test('coming back online with nothing waiting clears offline with no green', () => {
    const dot = rig();
    dot.set({ connection: 'offline' });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a new brain shows setting up at once and suspends the saving grace', () => {
    const dot = rig({ settingUp: true, pending: ['untitled'] });
    expect(dot.status).toEqual({ kind: 'setting-up' });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'setting-up' });
  });

  test('a local brain server unreachable shows restarting, whatever is pending', () => {
    const dot = rig({ brain: 'local' });
    dot.set({ connection: 'reconnecting' });
    expect(dot.status).toEqual({ kind: 'restarting' });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a brain moving to the cloud shows that while its server is away, instead of restarting or stopped', () => {
    const dot = rig({ brain: 'local', movingToCloud: true });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ connection: 'reconnecting' });
    expect(dot.status).toEqual({ kind: 'moving-to-cloud' });
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    expect(dot.status).toEqual({ kind: 'moving-to-cloud' });
    dot.set({ problems: [{ kind: 'update-required' }] });
    expect(dot.status).toEqual({ kind: 'update-required' });
    dot.set({ problems: [], movingToCloud: false });
    expect(dot.status).toEqual({ kind: 'server-stopped' });
  });
});

describe('a new page whose create is still out', () => {
  const REFUSED = {
    kind: 'create-failed',
    documentPath: 'untitled',
    detail: null,
    keptIn: 'window',
    attempt: 'retrying',
  } as const;
  const UNTITLED = { documentPath: 'untitled', holdId: 'first-hold' };
  const UNTITLED_2 = { documentPath: 'untitled-2', holdId: 'second-hold' };
  const MOVED = { documentPath: 'untitled-2', holdId: UNTITLED.holdId };

  test('reconnecting, it keeps the dot showing even with no other edit waiting', () => {
    const dot = rig();
    dot.set({ connection: 'reconnecting', creating: [UNTITLED] });
    expect(dot.status).toEqual({
      kind: 'reconnecting',
      pages: [],
      creating: ['untitled'],
      lastSyncedAt: START,
    });
  });

  test('connected, it shows once its create has been out for 3 s and never becomes the stuck card', () => {
    const dot = rig();
    dot.set({ creating: [UNTITLED] });
    expect(dot.wakeAt).toBe(START + SAVING_SLOW_AFTER_MS);
    dot.advance(SAVING_SLOW_AFTER_MS - 1);
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(1);
    expect(dot.status).toEqual({ kind: 'creating', documentPaths: ['untitled'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.issues).toEqual([{ kind: 'creating', documentPaths: ['untitled'] }]);
  });

  test('offline with only a new page, then back online and created, it ends saying back online', () => {
    const dot = rig({ connection: 'offline', creating: [UNTITLED] });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ creating: [], created: [UNTITLED] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('offline, a new page created once back online whose text is still saving counts once', () => {
    const dot = rig({ connection: 'offline', creating: [UNTITLED] });
    dot.set({ connection: 'synced' });
    dot.set({ creating: [], created: [UNTITLED], pending: ['untitled'] });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('offline, a new page under the name of a page created earlier, refused and then discarded, ends with nothing saved', () => {
    const reused = { documentPath: 'untitled', holdId: 'later-hold' };
    const dot = rig({ connection: 'offline', creating: [reused], created: [UNTITLED] });
    dot.set({ connection: 'synced', problems: [{ ...REFUSED, attempt: 'refused' }] });
    dot.set({ creating: [], problems: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('offline, a new page that moves and is created between two reads still counts once', () => {
    const dot = rig({ connection: 'offline', creating: [UNTITLED] });
    dot.set({ connection: 'synced' });
    dot.set({ creating: [], created: [MOVED] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test("offline, a new page with a Couldn't create card still counts as waiting", () => {
    const dot = rig({
      connection: 'offline',
      creating: [UNTITLED],
      problems: [{ ...REFUSED, attempt: 'refused' }],
    });
    expect(dot.issues).toEqual([
      { ...REFUSED, attempt: 'refused' },
      { kind: 'offline', pages: [], creating: ['untitled'], lastSyncedAt: null },
    ]);
  });

  test("connected, the gray creating listing leaves out a page its Couldn't create card already shows", () => {
    const dot = rig({ creating: [UNTITLED, UNTITLED_2], problems: [REFUSED] });
    dot.advance(SAVING_SLOW_AFTER_MS);
    expect(dot.issues).toEqual([REFUSED, { kind: 'creating', documentPaths: ['untitled-2'] }]);
  });

  test("a page whose Couldn't create card clears while it is still listed waits 3 s before it shows as creating", () => {
    const dot = rig({ creating: [UNTITLED], problems: [REFUSED] });
    dot.advance(SAVING_SLOW_AFTER_MS);
    expect(dot.issues).toEqual([REFUSED]);
    dot.set({ problems: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
    expect(dot.wakeAt).toBe(START + 2 * SAVING_SLOW_AFTER_MS);
    dot.set({ creating: [], created: [UNTITLED] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });
});

describe('last synced time', () => {
  function lastSyncedAt(status: SyncDotStatus): number | null | undefined {
    return status.kind === 'offline' || status.kind === 'reconnecting'
      ? status.lastSyncedAt
      : undefined;
  }

  test('offline shows at once with every edit saved, says when the connection last left synced, and lists an edit made since', () => {
    const dot = rig();
    dot.advance(5_000);
    dot.set({ connection: 'offline' });
    const offline = { kind: 'offline', creating: [], lastSyncedAt: START + 5_000 };
    expect(dot.status).toEqual({ ...offline, pages: [] });
    dot.advance(60_000);
    dot.set({ pending: ['roadmap'] });
    expect(dot.status).toEqual({ ...offline, pages: ['roadmap'] });
  });

  test('a page waiting for room counts toward the last sync time but only the other stalled save offers a retry', () => {
    const dot = rig({
      pending: ['agenda'],
      atCapacity: [{ documentPath: 'agenda', open: true }],
    });
    dot.advance(1_000);
    dot.set({ pending: ['agenda', 'roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.issues).toContainEqual(STUCK_ROADMAP);

    dot.set({ connection: 'offline' });
    expect(dot.issues).toContainEqual({
      kind: 'offline',
      pages: ['agenda', 'roadmap'],
      creating: [],
      lastSyncedAt: START,
    });
  });

  test('another page has its own minute before it counts as stuck, however long one waits for room', () => {
    const dot = rig({
      pending: ['agenda'],
      atCapacity: [{ documentPath: 'agenda', open: true }],
    });
    dot.advance(10 * SAVE_STUCK_AFTER_MS);
    dot.set({ pending: ['agenda', 'roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    expect(dot.issues.map(({ kind }) => kind)).toEqual(['capacity', 'saving-slow']);
    dot.advance(1);
    expect(dot.issues).toContainEqual(STUCK_ROADMAP);
  });

  test('offline comes before a page that waits for room, and its edits are confirmed once they are in', () => {
    const dot = rig({
      pending: ['agenda'],
      atCapacity: [{ documentPath: 'agenda', open: true }],
    });
    dot.set({ connection: 'offline' });
    expect(dot.status.kind).toBe('offline');
    dot.set({ connection: 'synced' });
    expect(dot.status.kind).toBe('capacity');
    dot.set({ pending: [], atCapacity: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('a page that has no room to open is named once it holds edits', () => {
    const dot = rig({ atCapacity: [{ documentPath: 'agenda', open: false }] });
    expect(dot.issues).toEqual([]);

    dot.set({ pending: ['agenda'] });
    dot.advance(SAVE_STUCK_AFTER_MS);

    expect(dot.issues).toEqual([{ kind: 'capacity', documentPaths: ['agenda'] }]);
  });

  test('edits unsaved past the threshold date the last sync even when no wake ran before the drop', () => {
    const dot = rig();
    dot.advance(1_000);
    dot.set({ pending: ['roadmap'] });
    dot.elapse(SAVE_STUCK_AFTER_MS + 10_000);
    dot.set({ connection: 'reconnecting' });
    expect(lastSyncedAt(dot.status)).toBe(START + 1_000);
  });

  test('an edit still unconfirmed under the threshold leaves the drop time as the last sync', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.advance(500);
    dot.set({ connection: 'reconnecting' });
    expect(lastSyncedAt(dot.status)).toBe(START + 500);
  });

  test('the time holds through an overdue answer and a stretch of reconnecting and offline', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(1_000);
    dot.set({ connection: 'slow' });
    dot.advance(10_000);
    dot.set({ connection: 'reconnecting' });
    expect(lastSyncedAt(dot.status)).toBe(START + 1_000);
    dot.advance(30_000);
    dot.set({ connection: 'offline' });
    expect(dot.status.kind).toBe('offline');
    expect(lastSyncedAt(dot.status)).toBe(START + 1_000);
    dot.advance(30_000);
    dot.set({ connection: 'reconnecting' });
    expect(lastSyncedAt(dot.status)).toBe(START + 1_000);
  });

  test('syncing again replaces the time with the next moment the connection drops', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.set({ connection: 'offline' });
    dot.advance(10_000);
    dot.set({ connection: 'synced' });
    dot.advance(20_000);
    dot.set({ connection: 'reconnecting' });
    expect(dot.status.kind).toBe('reconnecting');
    expect(lastSyncedAt(dot.status)).toBe(START + 30_000);
  });

  test('no time is known when the app started without a connection', () => {
    const offline = rig({ connection: 'offline', pending: ['roadmap'] });
    expect(offline.status.kind).toBe('offline');
    expect(lastSyncedAt(offline.status)).toBeNull();
    const connecting = rig({ connection: 'connecting', pending: ['roadmap'] });
    connecting.advance(1_000);
    connecting.set({ connection: 'reconnecting' });
    expect(connecting.status.kind).toBe('reconnecting');
    expect(lastSyncedAt(connecting.status)).toBeNull();
  });
});

describe('green states', () => {
  test('back online after offline with edits waiting: gray until every edit is confirmed, then green for 3 s', () => {
    const dot = rig();
    dot.set({ connection: 'offline' });
    dot.set({ pending: ['launch', 'roadmap'] });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 2 });
    dot.advance(SYNC_SUCCESS_SHOWN_MS - 1);
    expect(dot.status).toEqual({ kind: 'back-online', pages: 2 });
    dot.advance(1);
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('back online counts every page that waited, through a reconnecting stretch', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    dot.set({ connection: 'reconnecting', pending: ['roadmap', 'launch'] });
    expect(dot.status).toEqual({
      kind: 'reconnecting',
      pages: ['roadmap', 'launch'],
      creating: [],
      lastSyncedAt: START,
    });
    dot.set({ connection: 'synced', pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 2 });
  });

  test('no green while still offline, even once nothing is waiting', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'offline', pages: [], creating: [], lastSyncedAt: START });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('back online after the only page waiting offline was discarded ends with nothing saved when the reconnect arrives before the next read', () => {
    const sampled = ['roadmap'];
    const dot = rig();
    dot.set({ connection: 'offline', pending: sampled });
    dot.discard('roadmap');
    dot.set({ connection: 'synced', pending: sampled });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('back online still counts a page that saved after reconnecting when a later edit to it is discarded', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap', 'launch'] });
    dot.set({ connection: 'synced' });
    dot.set({ pending: ['launch'] });
    dot.set({ pending: ['roadmap', 'launch'] });
    dot.discard('roadmap');
    dot.set({ pending: ['launch'] });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 2 });
  });

  test('back online counts a page that waited offline and saved, but not one discarded once it was back', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap', 'launch'] });
    dot.set({ connection: 'synced' });
    dot.discard('launch');
    dot.set({ pending: ['roadmap'] });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('back online counts a new page saved under the name of one discarded while offline', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    dot.discard('roadmap');
    dot.set({ pending: [] });
    dot.set({ pending: ['roadmap'] });
    dot.set({ connection: 'synced' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('back online after a page renamed and then discarded while offline ends with nothing saved', () => {
    const dot = rig();
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    dot.rename('roadmap', 'plan');
    dot.set({ pending: ['plan'] });
    dot.discard('plan');
    dot.set({ pending: [] });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('brain ready once setup finishes and its pages are confirmed', () => {
    const dot = rig({ settingUp: true, pending: ['untitled'] });
    dot.set({ settingUp: false });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'brain-ready' });
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a setup that failed never says the brain is ready', () => {
    const dot = rig({ settingUp: true });
    dot.set({ settingUp: false, setupFailed: true });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a green is replaced at once by a state that needs showing', () => {
    const dot = rig({ settingUp: true });
    dot.set({ settingUp: false });
    expect(dot.status).toEqual({ kind: 'brain-ready' });
    dot.set({ connection: 'offline', pending: ['roadmap'] });
    expect(dot.status).toEqual({
      kind: 'offline',
      pages: ['roadmap'],
      creating: [],
      lastSyncedAt: START,
    });
  });
});

describe('red states', () => {
  test('edits unconfirmed for 60 s while connected turn red, and a confirmation ends in green', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.advance(1);
    expect(dot.status).toEqual(STUCK_ROADMAP);
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('discarding one waiting page preserves confirmation when another finishes saving', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    dot.set({ pending: ['roadmap', 'launch'] });
    dot.advance(1);
    expect(dot.status.kind).toBe('stuck');

    dot.commit('roadmap');
    dot.discard('launch');
    dot.set({ pending: ['roadmap'] });
    dot.commit('roadmap');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a new draft under the name of a discarded red page ends in green when it saves', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);

    dot.discard('roadmap');
    dot.set({ pending: ['roadmap'] });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);
    dot.commit('roadmap');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a page that finished saving before the other waiting page is discarded still ends in green', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    dot.set({ pending: ['roadmap', 'launch'] });
    dot.advance(1);
    expect(dot.status.kind).toBe('stuck');

    dot.commit('roadmap');
    dot.set({ pending: ['launch'] });
    dot.discard('launch');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a page that saved while another stayed red still ends in green after a save refusal led for a while and the other page is discarded', () => {
    const dot = rig({ pending: ['roadmap', 'launch'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status.kind).toBe('stuck');

    dot.commit('roadmap');
    dot.set({ pending: ['launch'] });
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch'], unreadable: false });
    dot.set({ problems: [{ kind: 'save-refused', documentPaths: ['notes'] }] });
    expect(dot.status).toEqual({ kind: 'save-refused', documentPaths: ['notes'] });
    dot.set({ problems: [] });
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch'], unreadable: false });
    dot.discard('launch');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('a red page renamed and then discarded ends without green', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);

    dot.rename('roadmap', 'plan');
    dot.set({ pending: ['plan'] });
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['plan'], unreadable: false });
    dot.discard('plan');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('a red page confirmed, renamed and then discarded ends without green', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);

    dot.commit('roadmap');
    dot.rename('roadmap', 'plan');
    dot.set({ pending: ['plan'] });
    dot.discard('plan');
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('red edits name every page still waiting, the longest wait first, and a confirmation moves its page to the back', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    dot.advance(10_000);
    dot.set({ pending: ['launch', 'roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 10_000);
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['roadmap', 'launch'], unreadable: false });
    dot.commit('roadmap');
    expect(dot.status.kind).not.toBe('stuck');
    dot.advance(10_000);
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch', 'roadmap'], unreadable: false });
  });

  test('red edits say another window holds them only when every page waiting is one this window cannot read', () => {
    const dot = rig();
    dot.set({ pending: ['launch', 'roadmap'], unreadable: ['launch', 'roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch', 'roadmap'], unreadable: true });
    dot.set({ unreadable: ['launch'] });
    expect(dot.status).toEqual({ kind: 'stuck', pages: ['launch', 'roadmap'], unreadable: false });
  });

  test('a local brain server down for 20 s is stopped, and coming back with edits saved is green', () => {
    const dot = rig({ brain: 'local', pending: ['onboarding'] });
    dot.set({ connection: 'offline' });
    expect(dot.status).toEqual({ kind: 'server-stopped' });
    dot.set({ connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('signing back in while a refusal shows, then dealing with its recovery copies one at a time, ends with no green', () => {
    const both: SyncProblem = { kind: 'save-refused', documentPaths: ['launch', 'pricing'] };
    const dot = rig({ account: 'signed-out', problems: [both] });
    dot.set({ account: null });
    expect(dot.status).toEqual(both);
    dot.set({ problems: [SAVE_REFUSED] });
    expect(dot.status).toEqual(SAVE_REFUSED);
    dot.set({ problems: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('while signed out, unsaved edits stay gray rather than turning red with advice to try again', () => {
    const dot = rig({ account: 'signed-out', pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS * 2);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    expect(syncAlerts(dot.issues, 'signed-out')).toEqual([
      { account: 'signed-out', dismissible: false },
    ]);
  });

  test('signing back in restarts the saving grace, so edits kept while signed out do not turn red at once', () => {
    const dot = rig({ account: 'other-account', pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS * 2);
    dot.set({ account: null });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.advance(1);
    expect(dot.status).toEqual(STUCK_ROADMAP);
  });

  test('signing back in and saving the kept edits ends in green', () => {
    const dot = rig({ account: 'signed-out', pending: ['roadmap'] });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ account: null });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test.for<{ shown: ShownSyncStatus; facts: Partial<SyncFacts>; ends: SyncDotStatusKind }>([
    { shown: STORAGE_FULL, facts: { problems: [STORAGE_FULL] }, ends: 'fixed' },
    { shown: CREATE_FAILED, facts: { problems: [CREATE_FAILED] }, ends: 'fixed' },
    {
      shown: { kind: 'update-required' },
      facts: { problems: [{ kind: 'update-required' }] },
      ends: 'hidden',
    },
    { shown: SAVE_REFUSED, facts: { problems: [SAVE_REFUSED] }, ends: 'hidden' },
    { shown: NO_EDIT_ACCESS, facts: { problems: [NO_EDIT_ACCESS] }, ends: 'hidden' },
    {
      shown: { kind: 'edits-kept', documentPaths: ['plan'] },
      facts: { keptPages: ['plan'] },
      ends: 'hidden',
    },
    { shown: { kind: 'recovery-failed' }, facts: { recoveryFailed: true }, ends: 'hidden' },
  ])('$shown.kind stays until it is dealt with, then ends $ends', ({ shown, facts, ends }) => {
    const dot = rig(facts);
    dot.advance(SAVE_STUCK_AFTER_MS * 5);
    expect(dot.issues).toEqual([shown]);
    dot.set({ problems: [], keptPages: [], recoveryFailed: false });
    expect(dot.status).toEqual({ kind: ends });
    expect(dot.issues).toEqual(ends === 'hidden' ? [] : [{ kind: ends }]);
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.issues).toEqual([]);
  });

  test('edits that save under another red state are not announced once that state ends', () => {
    const dot = rig({ keptPages: ['plan'], pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'edits-kept', documentPaths: ['plan'] });
    dot.set({ keptPages: [] });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('every active state is listed, red ones by urgency and gray ones after, and the dot shows the first', () => {
    const everything: Partial<SyncFacts> = {
      connection: 'offline',
      problems: [
        CREATE_FAILED,
        SAVE_REFUSED,
        STORAGE_FULL,
        NO_EDIT_ACCESS,
        { kind: 'device-save-failed' },
        { kind: 'update-required' },
      ],
      keptPages: ['plan'],
      recoveryFailed: true,
    };
    const problems = [
      'update-required',
      'device-save-failed',
      'no-edit-access',
      'storage-full',
      'save-refused',
      'create-failed',
    ];
    const cloud = rig(everything);
    expect(cloud.issues.map(({ kind }) => kind)).toEqual([
      ...problems,
      'edits-kept',
      'recovery-failed',
      'offline',
    ]);
    expect(cloud.status).toEqual({ kind: 'update-required' });
    const local = rig({ ...everything, brain: 'local' });
    expect(local.issues.map(({ kind }) => kind)).toEqual([
      ...problems,
      'server-stopped',
      'edits-kept',
      'recovery-failed',
    ]);
  });

  test.for<{ tone: SyncTone; kinds: readonly SyncDotStatusKind[] }>([
    { tone: 'none', kinds: ['hidden'] },
    {
      tone: 'gray',
      kinds: [
        'connecting',
        'reconnecting',
        'offline',
        'saving-slow',
        'creating',
        'setting-up',
        'moving-to-cloud',
        'restarting',
        'access-paused',
      ],
    },
    { tone: 'green', kinds: ['back-online', 'brain-ready', 'fixed'] },
    {
      tone: 'red',
      kinds: [
        'stuck',
        'access-paused-unsaved',
        'server-stopped',
        'update-required',
        'recovery-failed',
        'device-save-failed',
        'no-edit-access',
        'save-refused',
        'edits-kept',
        'storage-full',
        'create-failed',
      ],
    },
  ])('the $tone states', ({ tone, kinds }) => {
    expect(kinds.filter((kind) => syncStatusTone(kind) !== tone)).toEqual([]);
  });
});

describe('toasts', () => {
  test('a red state that needs an answer toasts, beside an account that is not this one, and only what stops the work cannot be closed', () => {
    const stopping = [{ kind: 'update-required' }, { kind: 'server-stopped' }] as const;
    const closable = [
      { kind: 'recovery-failed' },
      STUCK_ROADMAP,
      { kind: 'access-paused-unsaved', pages: ['roadmap'] },
      SAVE_REFUSED,
      { kind: 'edits-kept', documentPaths: ['plan'] },
      CREATE_FAILED,
      NO_EDIT_ACCESS,
    ] as const;
    expect(syncAlerts([...stopping, ...closable], 'other-account')).toEqual([
      ...stopping.map((status) => ({ status, dismissible: false })),
      ...closable.map((status) => ({ status, dismissible: true })),
      { account: 'other-account', dismissible: false },
    ]);
  });

  test('a full brain, a failed save on this device that has its own toast, and gray and green states raise none', () => {
    const quiet: readonly SyncDotStatus[] = [
      STORAGE_FULL,
      { kind: 'device-save-failed' },
      { kind: 'hidden' },
      { kind: 'connecting' },
      { kind: 'reconnecting', pages: ['roadmap'], creating: [], lastSyncedAt: null },
      { kind: 'offline', pages: ['roadmap'], creating: [], lastSyncedAt: null },
      { kind: 'saving-slow' },
      { kind: 'creating', documentPaths: ['untitled'] },
      { kind: 'setting-up' },
      { kind: 'moving-to-cloud' },
      { kind: 'restarting' },
      { kind: 'access-paused', pages: ['roadmap'] },
      { kind: 'back-online', pages: 1 },
      { kind: 'brain-ready' },
      { kind: 'fixed' },
    ];
    expect(syncAlerts(quiet, null)).toEqual([]);
  });
});

describe('an overdue answer', () => {
  test('edits unconfirmed for 60 s turn red even while a page or listing answer is overdue', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'], connection: 'slow' });
    expect(dot.status).toEqual({ kind: 'connecting' });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);
  });
});

describe('wake times', () => {
  test('wakes at the saving grace, then at the stuck threshold, then not at all', () => {
    const dot = rig();
    dot.set({ pending: ['roadmap'] });
    const start = dot.wakeAt;
    expect(start).not.toBeNull();
    dot.advance(SAVING_SLOW_AFTER_MS);
    expect(dot.wakeAt).toBe((start ?? 0) - SAVING_SLOW_AFTER_MS + SAVE_STUCK_AFTER_MS);
    dot.set({ pending: [] });
    expect(dot.wakeAt).toBeNull();
  });

  test('wakes when a green should fade', () => {
    const dot = rig({ settingUp: true });
    dot.set({ settingUp: false });
    expect(dot.wakeAt).not.toBeNull();
    dot.advance(SYNC_SUCCESS_SHOWN_MS);
    expect(dot.wakeAt).toBeNull();
  });
});

describe('sync paused because access could not be checked', () => {
  test('shows at once, even with nothing waiting, and clears when the check answers', () => {
    const dot = rig({ accessPaused: true });
    expect(dot.status).toEqual({ kind: 'access-paused', pages: [] });
    dot.set({ accessPaused: false });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('replaces the ordinary stuck warning, whose retry cannot release the pause', () => {
    const dot = rig({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual(STUCK_ROADMAP);
    dot.set({ accessPaused: true });
    expect(dot.status).toEqual({ kind: 'access-paused-unsaved', pages: ['roadmap'] });
  });

  test('turns into an unsaved warning once an edit has waited past the stuck limit, even when the brain never connected', () => {
    const dot = rig({ accessPaused: true, connection: 'connecting' });
    dot.set({ pending: ['roadmap'] });
    expect(dot.status).toEqual({ kind: 'access-paused', pages: ['roadmap'] });
    expect(dot.wakeAt).toBe(START + SAVE_STUCK_AFTER_MS);
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'access-paused-unsaved', pages: ['roadmap'] });
  });

  test('does not warn about an edit discarded before its page leaves the waiting list', () => {
    const dot = rig({ accessPaused: true });
    dot.set({ pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS - 1);
    dot.discard('roadmap');
    dot.advance(1);
    expect(dot.status).toMatchObject({ kind: 'access-paused' });
  });

  test('confirms with All edits saved once the brain connects and saves the edits it warned about', () => {
    const dot = rig({ accessPaused: true, connection: 'connecting', pending: ['roadmap'] });
    dot.advance(SAVE_STUCK_AFTER_MS);
    expect(dot.status).toEqual({ kind: 'access-paused-unsaved', pages: ['roadmap'] });
    dot.set({ accessPaused: false, connection: 'synced' });
    expect(dot.status).toEqual({ kind: 'saving-slow' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual({ kind: 'fixed' });
  });

  test('leaves a signed-out account to its own notice', () => {
    expect(rig({ accessPaused: true, account: 'signed-out' }).status).not.toMatchObject({
      kind: 'access-paused',
    });
  });
});

describe.each([
  ['cloud', { kind: 'back-online', pages: 1 }],
  ['local', { kind: 'fixed' }],
] as const)('words typed offline that are gone after catching up (%s)', (brain, saved) => {
  test('removing the recovery copy never confirms the missing words as saved', () => {
    const dot = rig({ brain, connection: 'offline', pending: ['Plan'] });
    dot.set({ connection: 'synced' });
    dot.set({ keptPages: ['Plan'], missingWords: true });
    dot.set({ pending: [] });
    dot.set({ keptPages: [], missingWords: false });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });

  test('the saved message waits for the recovery write', () => {
    const dot = rig({ brain, connection: 'offline', pending: ['Plan'] });
    dot.set({ connection: 'synced' });
    dot.set({ pending: [], keepingEdits: true });
    expect(dot.status).toEqual({ kind: 'hidden' });
    dot.set({ keepingEdits: false });
    expect(dot.status).toEqual(saved);
  });

  test('a check that begins later takes the saved message down', () => {
    const dot = rig({ brain, connection: 'offline', pending: ['Plan'] });
    dot.set({ connection: 'synced' });
    dot.set({ pending: [] });
    expect(dot.status).toEqual(saved);
    dot.set({ keepingEdits: true });
    expect(dot.status).toEqual({ kind: 'hidden' });
  });
});
