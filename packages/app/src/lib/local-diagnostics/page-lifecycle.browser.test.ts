import { CLOUD_WEB_BUILD_META_NAME } from '@inkeep/openknowledge-core/launcher-shell';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { browserDeviceSettings } from '@/settings/root/browser-device-settings';
import { chooseRecording } from '@/settings/root/browser-device-settings.test-helper';
import { enterBrain, switchBrainScope } from '../brain-scope';
import type { LocalDiagnosticEntry } from './diagnostic-entry';
import { installLocalDiagnosticRecorder } from './install-recorder';
import { DIAGNOSTIC_PAGE, noteFindForDiagnostics } from './page-lifecycle';
import { localDiagnosticRecording, recordPageRoute } from './recorder';
import {
  leaveSignedInCloudPage,
  SIGNED_IN_ACCOUNT,
  showSignedInCloudPage,
} from './signed-in-cloud-page.test-helper';

type EntryOf<K extends LocalDiagnosticEntry['kind']> = Extract<LocalDiagnosticEntry, { kind: K }>;

const MARKER_BASE = 'ok-diagnostics-page-alive';
const SAMPLE_EVERY_MS = 30_000;
const HEARTBEAT_EVERY_MS = 5_000;
const T0 = Date.UTC(2026, 11, 3, 15, 0, 0);
const BRAIN_ID = parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');

let uninstall: (() => void) | null = null;

function install(): void {
  uninstall = installLocalDiagnosticRecorder(browserDeviceSettings.follow);
}

function stop(): void {
  uninstall?.();
  uninstall = null;
}

function showBrain(): void {
  if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: SIGNED_IN_ACCOUNT,
      workspaceId: 'wsp_9z8y',
      brainId: BRAIN_ID,
    },
    name: 'notes',
  });
}

beforeEach(async () => {
  showSignedInCloudPage();
  switchBrainScope({ brainPath: null });
  await chooseRecording(true);
});

afterEach(async () => {
  vi.useRealTimers();
  stop();
  await chooseRecording(true);
  await localDiagnosticRecording.clear();
  switchBrainScope({ brainPath: null });
  leaveSignedInCloudPage();
});

async function entriesOf<K extends LocalDiagnosticEntry['kind']>(kind: K): Promise<EntryOf<K>[]> {
  const parsed: { entries: LocalDiagnosticEntry[] } = JSON.parse(
    await (await localDiagnosticRecording.export()).text(),
  );
  return parsed.entries.filter((entry): entry is EntryOf<K> => entry.kind === kind);
}

async function lifecycleEvents(): Promise<string[]> {
  return (await entriesOf('lifecycle')).map((entry) => entry.event);
}

function markerKey(): string | undefined {
  return Object.keys(sessionStorage).find((key) => key.includes(MARKER_BASE));
}

function marker(): string {
  const key = markerKey();
  const value = key === undefined ? null : sessionStorage.getItem(key);
  if (key === undefined || value === null) throw new Error('the page wrote no tab marker');
  return value;
}

function seemHidden(): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
  onTestFinished(() => {
    Reflect.deleteProperty(document, 'visibilityState');
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

const PREVIOUS_PAGE = 7;

async function crashWithoutPagehide(): Promise<void> {
  const key = markerKey();
  const left = JSON.stringify({ ...JSON.parse(marker()), page: PREVIOUS_PAGE });
  stop();
  await localDiagnosticRecording.clear();
  if (key !== undefined) sessionStorage.setItem(key, left);
}

async function crashAndReload(): Promise<void> {
  await crashWithoutPagehide();
  install();
}

const CRASH_CONTEXT_KEY = 'ok-page-health';

function fakeCrashReportContext(): Map<string, string> {
  const values = new Map<string, string>();
  const context = {
    initialize: async () => {},
    set: (key: string, value: string) => {
      values.set(key, value);
    },
    delete: (key: string) => {
      values.delete(key);
    },
  };
  Object.defineProperty(window, 'crashReport', { configurable: true, get: () => context });
  onTestFinished(() => {
    Reflect.deleteProperty(window, 'crashReport');
  });
  return values;
}

type PreviousPage = Extract<
  EntryOf<'lifecycle'>,
  { readonly event: 'previous-page-ended-uncleanly' }
>;

async function previousPageReport(): Promise<PreviousPage | undefined> {
  return (await entriesOf('lifecycle')).find(
    (entry): entry is PreviousPage => entry.event === 'previous-page-ended-uncleanly',
  );
}

describe('the page lifecycle recording', () => {
  test('a page start is recorded with its page, how it was reached and whether it was discarded', async () => {
    install();

    expect(await entriesOf('lifecycle')).toContainEqual({
      at: expect.any(Number),
      kind: 'lifecycle',
      page: DIAGNOSTIC_PAGE,
      event: 'started',
      navigation: expect.stringMatching(/^(navigate|reload|back_forward|prerender|unknown)$/),
      wasDiscarded: false,
    });
  });

  test('a memory sample is recorded every 30 seconds, with the JavaScript heap in Chromium', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    install();
    vi.advanceTimersByTime(SAMPLE_EVERY_MS - 1);
    expect(await entriesOf('memory')).toEqual([]);

    vi.advanceTimersByTime(1);
    vi.advanceTimersByTime(SAMPLE_EVERY_MS);

    const samples = await entriesOf('memory');
    expect(samples).toHaveLength(2);
    expect(samples[0]).toEqual({
      at: expect.any(Number),
      kind: 'memory',
      page: DIAGNOSTIC_PAGE,
      domElements: document.getElementsByTagName('*').length,
      cachedVisualEditors: expect.any(Number),
      cachedSourceEditors: expect.any(Number),
      jsHeap: { used: expect.any(Number), total: expect.any(Number), limit: expect.any(Number) },
    });
    expect(samples[0]?.jsHeap?.used).toBeGreaterThan(0);
  });

  test('freezing, resuming, leaving and a back-forward restore are recorded, and an ordinary pageshow is no restore', async () => {
    install();

    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    document.dispatchEvent(new Event('freeze'));
    document.dispatchEvent(new Event('resume'));
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(markerKey()).toBeDefined();

    const events = (await entriesOf('lifecycle')).map(
      ({ at: _at, kind: _kind, page: _page, ...facts }) => facts,
    );
    expect(events).toEqual([
      expect.objectContaining({ event: 'started' }),
      { event: 'freeze' },
      { event: 'resume' },
      { event: 'pagehide', persisted: true },
      { event: 'restored' },
    ]);
  });

  test('hiding a page that is still open records a memory sample and when it was last seen', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: T0 });
    const crashContext = fakeCrashReportContext();
    install();
    await vi.waitFor(() => expect(crashContext.has(CRASH_CONTEXT_KEY)).toBe(true));
    vi.advanceTimersByTime(2500);
    const hiddenAt = Date.now();
    expect(hiddenAt).toBeLessThan(T0 + HEARTBEAT_EVERY_MS);
    expect(JSON.parse(marker()).lastSeenAt).toBeLessThan(hiddenAt);

    seemHidden();

    expect(await entriesOf('memory')).toHaveLength(1);
    await crashAndReload();
    expect(await previousPageReport()).toMatchObject({ startedAt: T0, lastSeenAt: hiddenAt });
  });

  test('the tab marker is refreshed every 5 seconds, and the next page in the tab reports from it a page that ended without pagehide', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: T0 });
    install();
    vi.advanceTimersByTime(HEARTBEAT_EVERY_MS - 1);
    expect(JSON.parse(marker())).toMatchObject({ lastSeenAt: T0 });
    vi.advanceTimersByTime(1);
    expect(JSON.parse(marker())).toMatchObject({ lastSeenAt: T0 + HEARTBEAT_EVERY_MS });
    expect(await entriesOf('memory')).toEqual([]);

    await crashAndReload();

    const report = await previousPageReport();
    expect(report).toEqual({
      at: T0 + HEARTBEAT_EVERY_MS,
      kind: 'lifecycle',
      page: DIAGNOSTIC_PAGE,
      event: 'previous-page-ended-uncleanly',
      previousPage: PREVIOUS_PAGE,
      startedAt: T0,
      lastSeenAt: T0 + HEARTBEAT_EVERY_MS,
      lastJsHeapUsed: expect.any(Number),
    });
    expect(report?.lastJsHeapUsed).toBeGreaterThan(0);
  });

  test('a page that dies is reported with its last Find, unfinished, or finished with its match count', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: T0 });
    install();
    const finished = noteFindForDiagnostics({ queryLength: 2, docSize: 23_966 });
    vi.advanceTimersByTime(25);
    finished(1505);
    noteFindForDiagnostics({ queryLength: 3, docSize: 23_966 });
    finished(9);
    await crashAndReload();

    expect((await previousPageReport())?.lastFind).toEqual({
      queryLength: 3,
      docSize: 23_966,
      startedAt: T0 + 25,
    });

    const next = noteFindForDiagnostics({ queryLength: 1, docSize: 50 });
    vi.advanceTimersByTime(10);
    next(4);
    await crashAndReload();

    expect((await previousPageReport())?.lastFind).toEqual({
      queryLength: 1,
      docSize: 50,
      startedAt: T0 + 25,
      finishedAt: T0 + 35,
      matches: 4,
    });
  });

  test("while recording, the browser's crash report carries the page's health, its last Find and the build it was served with", async () => {
    const build = document.createElement('meta');
    build.name = CLOUD_WEB_BUILD_META_NAME;
    build.content = 'c964fa0c3b20';
    document.head.append(build);
    onTestFinished(() => build.remove());
    const crashContext = fakeCrashReportContext();
    install();
    await vi.waitFor(() => expect(crashContext.has(CRASH_CONTEXT_KEY)).toBe(true));

    noteFindForDiagnostics({ queryLength: 1, docSize: 23_966 });

    const kept = JSON.parse(marker());
    expect(kept).toEqual({
      page: DIAGNOSTIC_PAGE,
      startedAt: expect.any(Number),
      lastSeenAt: expect.any(Number),
      lastJsHeapUsed: expect.any(Number),
      lastFind: { queryLength: 1, docSize: 23_966, startedAt: expect.any(Number) },
    });
    expect(JSON.parse(crashContext.get(CRASH_CONTEXT_KEY) ?? '{}')).toEqual({
      ...kept,
      build: 'c964fa0c3b20',
    });
  });

  test("switching recording off or leaving the page takes the page's health out of the browser's crash report", async () => {
    const crashContext = fakeCrashReportContext();
    install();
    await vi.waitFor(() => expect(crashContext.has(CRASH_CONTEXT_KEY)).toBe(true));
    await chooseRecording(false);
    expect(crashContext.has(CRASH_CONTEXT_KEY)).toBe(false);

    await chooseRecording(true);
    expect(crashContext.has(CRASH_CONTEXT_KEY)).toBe(true);
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    expect(crashContext.has(CRASH_CONTEXT_KEY)).toBe(false);
  });

  test('a Find run while recording is off, or before a Clear, reaches neither the marker nor the crash report', async () => {
    const crashContext = fakeCrashReportContext();
    install();
    await vi.waitFor(() => expect(crashContext.has(CRASH_CONTEXT_KEY)).toBe(true));
    const health = () => JSON.parse(crashContext.get(CRASH_CONTEXT_KEY) ?? '{}');

    const beforeClear = noteFindForDiagnostics({ queryLength: 5, docSize: 100 });
    await localDiagnosticRecording.clear();
    beforeClear(12);
    expect(health()).not.toHaveProperty('lastFind');
    expect(JSON.parse(marker())).not.toHaveProperty('lastFind');

    await chooseRecording(false);
    const whileOff = noteFindForDiagnostics({ queryLength: 6, docSize: 100 });
    whileOff(3);
    await chooseRecording(true);
    expect(health()).not.toHaveProperty('lastFind');
    expect(JSON.parse(marker())).not.toHaveProperty('lastFind');

    noteFindForDiagnostics({ queryLength: 2, docSize: 100 });
    expect(health().lastFind).toEqual({
      queryLength: 2,
      docSize: 100,
      startedAt: expect.any(Number),
    });
  });

  test('a page restored from the back-forward cache reports its last Find again', async () => {
    const crashContext = fakeCrashReportContext();
    install();
    await vi.waitFor(() => expect(crashContext.has(CRASH_CONTEXT_KEY)).toBe(true));
    noteFindForDiagnostics({ queryLength: 1, docSize: 23_966 })(1505);

    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    expect(crashContext.has(CRASH_CONTEXT_KEY)).toBe(false);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));

    expect(JSON.parse(crashContext.get(CRASH_CONTEXT_KEY) ?? '{}').lastFind).toMatchObject({
      queryLength: 1,
      matches: 1505,
    });
    expect(JSON.parse(marker()).lastFind).toMatchObject({ queryLength: 1, matches: 1505 });
  });

  test('a tab marker the page cannot read is not reported as a previous page', async () => {
    install();
    const key = markerKey();
    stop();
    await localDiagnosticRecording.clear();
    if (key !== undefined) sessionStorage.setItem(key, '7 1796335276244 1796335276244');

    install();

    expect(await lifecycleEvents()).toEqual(['started']);
  });

  test('a page reports when it froze, unless it resumed before it ended', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: T0 });
    install();
    vi.advanceTimersByTime(1000);
    document.dispatchEvent(new Event('freeze'));
    await crashAndReload();
    expect(await previousPageReport()).toMatchObject({
      startedAt: T0,
      lastSeenAt: T0 + 1000,
      frozenAt: T0 + 1000,
    });

    document.dispatchEvent(new Event('freeze'));
    vi.advanceTimersByTime(1000);
    document.dispatchEvent(new Event('resume'));
    await crashAndReload();
    const report = await previousPageReport();
    expect(report).toMatchObject({ startedAt: T0 + 1000, lastSeenAt: T0 + 2000 });
    expect(report).not.toHaveProperty('frozenAt');
  });

  test('leaving the page in the real unload order, pagehide then hidden, leaves no marker', async () => {
    install();
    expect(markerKey()).toBeDefined();

    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    seemHidden();

    expect(markerKey()).toBeUndefined();
    expect(await lifecycleEvents()).toEqual(['started', 'pagehide', 'hidden']);
  });

  test('the page start waits until the page knows whose recording it belongs to', async () => {
    leaveSignedInCloudPage();
    install();
    showSignedInCloudPage();

    recordPageRoute('/acme/notes/-/plan', undefined);

    expect(await lifecycleEvents()).toEqual(['started']);
  });

  test('the page start reaches the brain recording even when the account recording got an entry first', async () => {
    install();
    recordPageRoute('/acme', undefined);

    showBrain();
    recordPageRoute('/acme/notes/-/plan', undefined);

    expect(await lifecycleEvents()).toEqual(['started']);
  });

  test('clearing the recording drops the page start a recording has not received yet', async () => {
    install();
    recordPageRoute('/acme', undefined);
    await localDiagnosticRecording.clear();

    showBrain();
    recordPageRoute('/acme/notes/-/plan', undefined);

    expect(await lifecycleEvents()).toEqual([]);
  });

  test.for<[string, () => Promise<unknown>]>([
    [
      'cleared',
      async () => {
        vi.advanceTimersByTime(HEARTBEAT_EVERY_MS);
        await localDiagnosticRecording.clear();
      },
    ],
    [
      'turned off and then on again',
      async () => {
        await chooseRecording(false);
        vi.advanceTimersByTime(HEARTBEAT_EVERY_MS);
        await chooseRecording(true);
      },
    ],
  ])('a page whose recording was %s is reported from then on', async ([, startOver]) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: T0 });
    install();

    await startOver();
    await crashAndReload();

    expect(await previousPageReport()).toMatchObject({
      startedAt: T0 + HEARTBEAT_EVERY_MS,
      lastSeenAt: T0 + HEARTBEAT_EVERY_MS,
    });
  });

  test('nothing about a page is recorded, kept for the next page or given to the crash report while recording is off', async () => {
    const crashContext = fakeCrashReportContext();
    await chooseRecording(false);
    install();
    expect(markerKey()).toBeUndefined();
    expect(await lifecycleEvents()).toEqual([]);
    expect(crashContext.size).toBe(0);

    await chooseRecording(true);
    expect(crashContext.has(CRASH_CONTEXT_KEY)).toBe(true);
    recordPageRoute('/acme/notes/-/plan', undefined);

    expect(await lifecycleEvents()).toEqual([]);
  });

  test('switching recording off drops the page start still waiting for a recording, and the marker', async () => {
    leaveSignedInCloudPage();
    install();
    expect(markerKey()).toBeDefined();

    await chooseRecording(false);
    expect(markerKey()).toBeUndefined();
    await chooseRecording(true);
    showSignedInCloudPage();
    recordPageRoute('/acme/notes/-/plan', undefined);

    expect(await lifecycleEvents()).toEqual([]);
  });

  test('a window whose recording switch is read after the page starts reports the previous page, and is reported with its start if it ends at once', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'], now: T0 });
    install();
    await crashWithoutPagehide();
    let applySwitch = () => {};
    uninstall = installLocalDiagnosticRecorder((_name, apply) => {
      applySwitch = () => apply(undefined);
      return () => {};
    });
    expect(markerKey()).toBeUndefined();

    vi.advanceTimersByTime(2000);
    applySwitch();
    recordPageRoute('/acme/notes/-/plan', undefined);
    expect(await lifecycleEvents()).toEqual(['started', 'previous-page-ended-uncleanly']);

    await crashAndReload();
    expect(await previousPageReport()).toEqual({
      at: T0 + 2000,
      kind: 'lifecycle',
      page: DIAGNOSTIC_PAGE,
      event: 'previous-page-ended-uncleanly',
      previousPage: PREVIOUS_PAGE,
      startedAt: T0,
      lastSeenAt: T0 + 2000,
      lastJsHeapUsed: expect.any(Number),
    });
  });
});
