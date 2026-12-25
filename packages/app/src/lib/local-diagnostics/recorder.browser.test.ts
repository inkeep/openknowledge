import {
  parseCloudBrainId,
  type ScopedStorageScope,
  storageName,
  storageNameBase,
} from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { browserDeviceSettings } from '@/settings/root/browser-device-settings';
import {
  chooseRecording,
  installBrowserRecorder,
} from '@/settings/root/browser-device-settings.test-helper';
import { enterBrain, getBrainScopeGeneration, switchBrainScope } from '../brain-scope';
import { endAccountSession } from '../data/end-account-session';
import { mark } from '../perf/mark';
import { cloudAccountRef } from '../storage-scope';
import type { LocalDiagnosticEntry } from './diagnostic-entry';
import {
  clearLocalDiagnosticRecordings,
  deleteLocalDiagnosticRecordingsForSwitchOff,
  documentNames,
  endLocalDiagnosticRecordingForPage,
  flushLocalDiagnostics,
  LOCAL_DIAGNOSTIC_BOUNDS,
  LOCAL_DIAGNOSTIC_RECORDING_BASE,
  LocalDiagnosticDeletionStalled,
  localDiagnosticRecording,
  noteDocumentLineage,
  pruneLocalDiagnosticRecordings,
  recordLocalDiagnostic,
  recordRemoteUpdate,
} from './recorder';
import {
  SIGNED_IN_ACCOUNT as ACCOUNT,
  leaveSignedInCloudPage,
  showSignedInCloudPage,
} from './signed-in-cloud-page.test-helper';

interface ExportedRecording {
  readonly format: string;
  readonly version: number;
  readonly bounds: typeof LOCAL_DIAGNOSTIC_BOUNDS;
  readonly entries: readonly LocalDiagnosticEntry[];
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const BRAINS = {
  'project-a': '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  'project-b': '6fa459ea-ee8a-4ca4-894e-db77e160355e',
} as const;
type BrainName = keyof typeof BRAINS;

function brainScope(brain: BrainName): ScopedStorageScope {
  return {
    per: 'brain',
    brain: { host: 'cloud', account: ACCOUNT, brainId: issued(parseCloudBrainId(BRAINS[brain])) },
  };
}

function recordingIn(scope: ScopedStorageScope): string {
  return issued(storageName(LOCAL_DIAGNOSTIC_RECORDING_BASE, scope));
}

const ACCOUNT_RECORDING = recordingIn({
  per: 'account',
  account: cloudAccountRef(ACCOUNT.accountId),
});

function showBrain(brain: BrainName | null): void {
  switchBrainScope({ brainPath: null });
  if (brain === null) return;
  enterBrain({
    brain: {
      host: 'cloud',
      account: ACCOUNT,
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(BRAINS[brain])),
    },
    name: brain,
  });
}

let uninstall: () => void = () => {};

beforeEach(async () => {
  fakeStart = Date.now() + A_DAY_MS;
  showSignedInCloudPage();
  showBrain(null);
  await chooseRecording(true);
  uninstall = installBrowserRecorder();
});

afterEach(async () => {
  uninstall();
  vi.useRealTimers();
  showBrain(null);
  await chooseRecording(true);
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
});

async function exported(): Promise<ExportedRecording> {
  const blob = await localDiagnosticRecording.export();
  expect(blob.type).toBe('application/json');
  return JSON.parse(await blob.text()) as ExportedRecording;
}

const PROBE = 'probe: ';
const A_DAY_MS = 24 * 60 * 60 * 1000;
let fakeStart = 0;

async function recordingNames(): Promise<string[]> {
  return (await indexedDB.databases()).flatMap(({ name }) =>
    name !== undefined && storageNameBase(name) === LOCAL_DIAGNOSTIC_RECORDING_BASE ? [name] : [],
  );
}

function openDatabase(name: string, version?: number): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

async function storedMessages(name: string): Promise<string[]> {
  const database = await openDatabase(name);
  try {
    const stored = await new Promise<{ entry: LocalDiagnosticEntry }[]>((resolve, reject) => {
      const request = database.transaction('entries').objectStore('entries').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return stored.flatMap(({ entry }) =>
      entry.kind === 'log' && entry.message.startsWith(PROBE)
        ? [entry.message.slice(PROBE.length)]
        : [],
    );
  } finally {
    database.close();
  }
}

function realClockNow(): number {
  return Math.round(performance.timeOrigin + performance.now());
}

function logEntry(message: string): LocalDiagnosticEntry {
  return { at: Date.now(), kind: 'log', level: 'info', message: `${PROBE}${message}` };
}

const BIG_ENTRY_CHARS = 100_000;

function bigEntry(index: number): LocalDiagnosticEntry {
  return logEntry(`#${index} ${'x'.repeat(BIG_ENTRY_CHARS)}`);
}

function bigEntryNumber(message: string): number {
  return Number.parseInt(message.slice(1), 10);
}

function newestOf(written: number, count: number): number[] {
  return Array.from({ length: count }, (_, index) => written - count + index);
}

const SLOW_INPUT_MS = 40;

function holdMainThread(ms: number): void {
  const start = performance.now();
  let now = start;
  while (now - start < ms) now = performance.now();
}

function inputs(recording: ExportedRecording): LocalDiagnosticEntry[] {
  return recording.entries.filter((entry) => entry.kind === 'input');
}

function messages(recording: ExportedRecording): string[] {
  return recording.entries.flatMap((entry) =>
    entry.kind === 'log' && entry.message.startsWith(PROBE)
      ? [entry.message.slice(PROBE.length)]
      : [],
  );
}

describe('the local diagnostic recording', () => {
  test('what was recorded is exported in order, and counted and previewed the same', async () => {
    for (const level of ['debug', 'log', 'info'] as const) console[level](`${PROBE}${level}`);
    recordLocalDiagnostic({
      at: Date.now(),
      kind: 'edit',
      editor: 'source',
      doc: documentNames.id('notes/plan'),
      origin: 'user',
      op: 'insert',
      pos: 4,
      length: 0,
      inserted: 1,
      steps: 1,
    });
    for (const level of ['warn', 'error'] as const) console[level](`${PROBE}${level}`);
    await flushLocalDiagnostics();
    uninstall();

    const recording = await exported();
    const summary = await localDiagnosticRecording.summary();

    expect(recording).toMatchObject({
      format: 'openknowledge-local-diagnostics',
      version: 1,
      bounds: LOCAL_DIAGNOSTIC_BOUNDS,
    });
    expect(
      recording.entries.filter(
        (entry) =>
          entry.kind === 'edit' || (entry.kind === 'log' && entry.message.startsWith(PROBE)),
      ),
    ).toEqual([
      expect.objectContaining({ kind: 'log', level: 'debug', message: `${PROBE}debug` }),
      expect.objectContaining({ kind: 'log', level: 'log', message: `${PROBE}log` }),
      expect.objectContaining({ kind: 'log', level: 'info', message: `${PROBE}info` }),
      expect.objectContaining({
        kind: 'edit',
        editor: 'source',
        op: 'insert',
        pos: 4,
        inserted: 1,
      }),
      expect.objectContaining({ kind: 'log', level: 'warn', message: `${PROBE}warn` }),
      expect.objectContaining({ kind: 'log', level: 'error', message: `${PROBE}error` }),
    ]);
    expect(summary).toEqual({
      entries: recording.entries.length,
      bytes: recording.entries.reduce(
        (bytes, entry) => bytes + new TextEncoder().encode(JSON.stringify(entry)).byteLength,
        0,
      ),
      oldestAt: recording.entries[0]?.at,
    });
    expect(await localDiagnosticRecording.preview(2)).toEqual(recording.entries.slice(-2));
    expect(await localDiagnosticRecording.preview(0)).toEqual([]);
  });

  test('clicks and keys leave after ten minutes and the rest after thirty, from what is read and from the device', async () => {
    const minutesIn = (minutes: number) => vi.setSystemTime(fakeStart + minutes * 60 * 1000 + 1000);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fakeStart);
    recordLocalDiagnostic({ at: Date.now(), kind: 'click', tag: 'button' });
    recordLocalDiagnostic({ at: Date.now(), kind: 'shortcut', shortcut: 'command-palette' });
    recordLocalDiagnostic(logEntry('at the start'));
    await flushLocalDiagnostics();

    minutesIn(10);
    const recording = await exported();
    expect(recording.entries).toEqual([expect.objectContaining({ kind: 'log' })]);
    expect(await localDiagnosticRecording.summary()).toMatchObject({
      entries: 1,
      oldestAt: fakeStart,
    });
    expect(await localDiagnosticRecording.preview(5)).toEqual(recording.entries);

    recordLocalDiagnostic(logEntry('ten minutes in'));
    await flushLocalDiagnostics();
    minutesIn(30);
    recordLocalDiagnostic(logEntry('half an hour in'));

    expect(messages(await exported())).toEqual(['ten minutes in', 'half an hour in']);
    expect(await storedMessages(ACCOUNT_RECORDING)).toEqual(['ten minutes in', 'half an hour in']);
  });

  test('the oldest entries leave once the recording passes its size bound', async () => {
    const written = 110;
    for (let index = 0; index < written; index += 1) {
      recordLocalDiagnostic(bigEntry(index));
      if (index === written / 2) await flushLocalDiagnostics();
    }

    const summary = await localDiagnosticRecording.summary();
    const kept = messages(await exported());

    expect(summary.bytes).toBeLessThanOrEqual(LOCAL_DIAGNOSTIC_BOUNDS.maxBytes);
    expect(summary.bytes).toBeGreaterThan(LOCAL_DIAGNOSTIC_BOUNDS.maxBytes - 2 * BIG_ENTRY_CHARS);
    expect(kept.map(bigEntryNumber)).toEqual(newestOf(written, kept.length));
  });

  test('each brain keeps its own recording, an entry still waiting at the switch included, and clear empties only the open one', async () => {
    showBrain('project-a');
    recordLocalDiagnostic(logEntry('in project a'));

    showBrain('project-b');
    recordLocalDiagnostic(logEntry('in project b'));
    expect(messages(await exported())).toEqual(['in project b']);

    await localDiagnosticRecording.clear();
    expect(messages(await exported())).toEqual([]);

    showBrain('project-a');
    expect(messages(await exported())).toEqual(['in project a']);
  });

  test('ending the account session clears every recording and records nothing more on this page', async () => {
    showBrain('project-a');
    recordLocalDiagnostic(logEntry('in project a'));
    await localDiagnosticRecording.summary();
    showBrain(null);
    recordLocalDiagnostic(logEntry('outside a brain'));
    await localDiagnosticRecording.summary();

    await endAccountSession();
    recordLocalDiagnostic(logEntry('after the session ended'));
    console.warn('[recorder-test] after the session ended');
    await localDiagnosticRecording.summary();

    expect(await recordingNames()).toEqual([]);
    expect(await localDiagnosticRecording.summary()).toEqual({
      entries: 0,
      bytes: 0,
      oldestAt: null,
    });
  });

  test('turning the switch off stops recording and clears what was recorded', async () => {
    recordLocalDiagnostic(logEntry('while on'));
    expect(messages(await exported())).toEqual(['while on']);

    await chooseRecording(false);
    recordLocalDiagnostic(logEntry('while off'));
    console.warn('[recorder-test] while off');

    expect(
      (await browserDeviceSettings.place.client.read()).settings['diagnostics.record']?.value,
    ).toBe(false);
    expect(await localDiagnosticRecording.summary()).toEqual({
      entries: 0,
      bytes: 0,
      oldestAt: null,
    });

    await chooseRecording(true);
    recordLocalDiagnostic(logEntry('on again'));
    expect(messages(await exported())).toEqual(['on again']);
  });

  test('a console call still reaches the console, and is recorded with its message and operational fields but not the names it was given', async () => {
    uninstall();
    const shown = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => shown.mockRestore());
    uninstall = installBrowserRecorder();
    const call = [
      '[recorder-test] could not open',
      'Quarterly Secret Plan.md',
      {
        documentPath: 'Quarterly Secret Plan',
        attempt: 2,
        reason: 'timeout',
        title: 'Quarterly Secret Plan',
      },
    ];
    console.warn(...call);
    expect(shown).toHaveBeenCalledWith(...call);
    console.error(new Error('the sync stalled'));
    console.info('[recorder-test] Quarterly Secret Plan resolved');

    const recording = await exported();
    const text = JSON.stringify(recording);
    const [warning, error, resolved] = recording.entries.filter((entry) => entry.kind === 'log');

    expect(text).not.toContain('Quarterly Secret Plan');
    expect(warning).toEqual(
      expect.objectContaining({
        level: 'warn',
        message: '[recorder-test] could not open [string:24] [object]',
        fields: {
          doc: expect.stringMatching(/^name-[0-9a-f]{16}$/),
          attempt: 2,
          reason: 'timeout',
          title: '[string:21]',
        },
      }),
    );
    expect(error).toEqual(
      expect.objectContaining({
        level: 'error',
        message: 'Error: the sync stalled',
        stack: expect.stringContaining('the sync stalled'),
      }),
    );
    expect(resolved?.message).toMatch(/^\[recorder-test\] name-[0-9a-f]{16} resolved$/);
  });

  test('a request is recorded by the kind of address it went to, never its path or query', async () => {
    await fetch('/acme/Quarterly-brain/api/pages/Quarterly%20Secret%20Plan?name=Quarterly');

    await expect
      .poll(async () =>
        (await exported()).entries.filter(
          (entry) => entry.kind === 'fetch' && entry.route === '/project/api/pages',
        ),
      )
      .toEqual([expect.objectContaining({ status: expect.any(Number) })]);
    expect(JSON.stringify(await exported())).not.toContain('Quarterly');
  });

  test('an entry still waiting to be written is deleted with the recording', async () => {
    recordLocalDiagnostic(logEntry('waiting before clear'));
    await clearLocalDiagnosticRecordings();
    await flushLocalDiagnostics();
    expect(messages(await exported())).toEqual([]);

    recordLocalDiagnostic(logEntry('waiting before this brain is cleared'));
    await localDiagnosticRecording.clear();
    await flushLocalDiagnostics();
    expect(messages(await exported())).toEqual([]);

    recordLocalDiagnostic(logEntry('waiting before the switch turns off'));
    await chooseRecording(false);
    await flushLocalDiagnostics();
    await expect.poll(() => recordingNames()).toEqual([]);
    await chooseRecording(true);

    recordLocalDiagnostic(logEntry('waiting before the session ends'));
    await endLocalDiagnosticRecordingForPage();
    await flushLocalDiagnostics();
    expect(await recordingNames()).toEqual([]);
  });

  test('input that began before a clear is not recorded after it, and input after it is', async () => {
    const button = document.createElement('button');
    button.textContent = 'Slow to respond';
    document.body.append(button);
    const cleared = Promise.withResolvers<number>();
    let clicks = 0;
    button.addEventListener('click', () => {
      holdMainThread(SLOW_INPUT_MS);
      clicks += 1;
      if (clicks > 1) return;
      cleared.resolve(realClockNow());
      void clearLocalDiagnosticRecordings();
    });
    try {
      await userEvent.click(button);
      await userEvent.click(button);
      const clearedAt = await cleared.promise;

      await expect
        .poll(async () => inputs(await exported()))
        .toContainEqual(expect.objectContaining({ event: 'click' }));
      expect(inputs(await exported()).filter((entry) => entry.at < clearedAt)).toEqual([]);
    } finally {
      button.remove();
    }
  });

  test('turning the switch off again while the last deletion runs deletes what was recorded in between', async () => {
    recordLocalDiagnostic(logEntry('before the first switch-off'));
    await flushLocalDiagnostics();
    const holder = await openDatabase(ACCOUNT_RECORDING);
    const deleting = Promise.withResolvers<void>();
    holder.addEventListener('versionchange', () => deleting.resolve(), { once: true });
    let secondDeletion: Promise<void>;
    try {
      await chooseRecording(false);
      await deleting.promise;
      await chooseRecording(true);
      recordLocalDiagnostic(logEntry('recorded between two switch-offs'));
      const applied = await chooseRecording(false);
      const entry = applied.settings['diagnostics.record'];
      if (!entry) throw new Error('The browser did not apply Off.');
      secondDeletion = deleteLocalDiagnosticRecordingsForSwitchOff(entry);
    } finally {
      holder.close();
    }
    await secondDeletion;
    await flushLocalDiagnostics();

    expect(messages(await exported())).toEqual([]);
  });

  test('pruning takes a brain’s expired recording off the device, keeps a live one, and names one it cannot open, which no recording repeats', async () => {
    const broken = recordingIn({
      per: 'account',
      account: { server: ACCOUNT.server, accountId: 'usr_unreadable' },
    });
    (await openDatabase(broken, 2)).close();
    onTestFinished(() => deleteDatabase(broken));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fakeStart);
    showBrain('project-a');
    recordLocalDiagnostic(logEntry('in project a'));
    await flushLocalDiagnostics();
    const brainA = recordingIn(brainScope('project-a'));
    expect(await recordingNames()).toContain(brainA);
    vi.setSystemTime(fakeStart + LOCAL_DIAGNOSTIC_BOUNDS.maxAgeMs + 1000);
    showBrain('project-b');
    recordLocalDiagnostic(logEntry('in project b'));
    await flushLocalDiagnostics();

    const failures = await pruneLocalDiagnosticRecordings();

    expect(failures.map((failure) => failure.name)).toEqual([broken]);
    expect(await recordingNames()).not.toContain(brainA);
    expect(messages(await exported())).toEqual(['in project b']);

    uninstall();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    uninstall = installBrowserRecorder();
    await expect
      .poll(() => warn.mock.calls.map(([message]) => String(message)))
      .toContainEqual(expect.stringContaining(broken));
    recordLocalDiagnostic(logEntry('after the warning'));
    const recording = await exported();
    expect(messages(recording)).toContain('after the warning');
    expect(JSON.stringify(recording)).not.toContain('could not be removed');
  });

  test('ending the account session gives up waiting when the deletion stalls', async () => {
    recordLocalDiagnostic(logEntry('held open'));
    await flushLocalDiagnostics();
    const holder = await openDatabase(ACCOUNT_RECORDING);
    try {
      await expect(endLocalDiagnosticRecordingForPage(50)).rejects.toBeInstanceOf(
        LocalDiagnosticDeletionStalled,
      );
    } finally {
      holder.close();
    }
    await expect.poll(() => recordingNames()).toEqual([]);
  });

  test('a store that falls behind keeps the newest entries it can hold and says how many it let go', async () => {
    recordLocalDiagnostic(logEntry('before the store stalls'));
    await flushLocalDiagnostics();
    const holder = await openDatabase(ACCOUNT_RECORDING);
    const stalled = clearLocalDiagnosticRecordings();
    const written = 200;
    try {
      for (let index = 0; index < written; index += 1) {
        recordLocalDiagnostic(bigEntry(index));
        if (index % 10 === 9) void flushLocalDiagnostics();
      }
    } finally {
      holder.close();
    }
    await stalled;
    await flushLocalDiagnostics();
    recordLocalDiagnostic(logEntry('after the store caught up'));

    const recording = await exported();
    const kept = messages(recording).slice(0, -1);
    const notice = recording.entries.find(
      (entry) => entry.kind === 'log' && entry.message.includes('entries were not recorded'),
    );
    const dropped = Number(
      notice?.kind === 'log' ? /\] (\d+) entries/.exec(notice.message)?.[1] : Number.NaN,
    );

    expect(messages(recording).at(-1)).toBe('after the store caught up');
    expect(kept.map(bigEntryNumber)).toEqual(newestOf(written, kept.length));
    expect(dropped).toBeGreaterThan(0);
    expect(kept.length + dropped).toBeGreaterThanOrEqual(written - 1);
    expect(kept.length + dropped).toBeLessThanOrEqual(written);
    expect((await localDiagnosticRecording.summary()).bytes).toBeLessThanOrEqual(
      LOCAL_DIAGNOSTIC_BOUNDS.maxBytes,
    );
  });

  test('a bundled perf mark reaches the recording once, as a mark', async () => {
    mark('ok/caret-reveal/recorder-probe', { attempt: 1 });

    const entries = (await exported()).entries.filter((entry) =>
      JSON.stringify(entry).includes('recorder-probe'),
    );

    expect(entries).toEqual([
      expect.objectContaining({ kind: 'mark', name: 'ok/caret-reveal/recorder-probe' }),
    ]);
  });

  test('uncaught errors and unhandled rejections are recorded with their messages, but not the page they name', async () => {
    const id = documentNames.id('plans/Quarterly');
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'boom',
        error: new TypeError('plans/Quarterly is not open'),
      }),
    );
    window.dispatchEvent(
      new PromiseRejectionEvent('unhandledrejection', {
        promise: Promise.resolve(),
        reason: new RangeError('plans/Quarterly is out of range'),
      }),
    );

    const errors = (await exported()).entries.filter(
      (entry) => entry.kind === 'error' || entry.kind === 'rejection',
    );

    expect(errors).toEqual([
      expect.objectContaining({ kind: 'error', message: `TypeError: ${id} is not open` }),
      expect.objectContaining({ kind: 'rejection', message: `RangeError: ${id} is out of range` }),
    ]);
    expect(JSON.stringify(errors)).not.toContain('Quarterly');
  });

  test("a previous brain's late sync events reach neither the ids nor the counts of the next one", async () => {
    const name = 'plans/README';
    showBrain('project-a');
    const previous = getBrainScopeGeneration();
    recordRemoteUpdate(name, 40, previous);

    showBrain('project-b');
    noteDocumentLineage(name, '0f2f8a0e-7a51-4e0b-8d3f-5a0e7c2d9b11', previous);
    recordRemoteUpdate(name, 900, previous);
    recordRemoteUpdate(name, 5, getBrainScopeGeneration());

    expect(documentNames.id(name)).toMatch(/^name-[0-9a-f]{16}$/);
    const remote = (await exported()).entries.filter((entry) => entry.kind === 'remote-updates');
    expect(remote).toEqual([expect.objectContaining({ updates: 1, bytes: 5 })]);
  });

  test('remote updates are summed per document for each second', async () => {
    const scope = getBrainScopeGeneration();
    recordRemoteUpdate('plans/remote-a', 120, scope);
    recordRemoteUpdate('plans/remote-a', 30, scope);
    recordRemoteUpdate('plans/remote-b', 7, scope);

    const remote = (await exported()).entries.filter((entry) => entry.kind === 'remote-updates');
    expect(remote).toEqual([
      expect.objectContaining({ doc: documentNames.id('plans/remote-a'), updates: 2, bytes: 150 }),
      expect.objectContaining({ doc: documentNames.id('plans/remote-b'), updates: 1, bytes: 7 }),
    ]);
  });

  test('recording, reading, exporting and clearing make no network request', async () => {
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const requests = [
      vi.spyOn(window, 'fetch'),
      vi.spyOn(navigator, 'sendBeacon'),
      vi.spyOn(XMLHttpRequest.prototype, 'open'),
      vi.spyOn(window, 'WebSocket'),
    ];
    const sent = () => requests.reduce((count, request) => count + request.mock.calls.length, 0);
    const loaded = () => performance.getEntriesByType('resource').length;
    performance.clearResourceTimings();
    const loadedBefore = loaded();

    console.warn('[recorder-test] network probe');
    recordLocalDiagnostic(logEntry('network probe'));
    await localDiagnosticRecording.summary();
    await localDiagnosticRecording.preview(10);
    await exported();
    await localDiagnosticRecording.clear();

    expect(sent()).toBe(0);
    expect(loaded()).toBe(loadedBefore);

    await window.fetch(new URL('/', window.location.origin));
    expect(sent()).toBe(1);
    await expect.poll(loaded).toBeGreaterThan(loadedBefore);
  });
});
