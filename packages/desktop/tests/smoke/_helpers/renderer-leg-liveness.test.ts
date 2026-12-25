import { EventEmitter } from 'node:events';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BOOT_HEARTBEAT_EVENTS,
  DESKTOP_BOOT_EVENT,
  startupMarkLine,
} from '../../../src/shared/boot-narration.ts';
import {
  BOOT_LOG_CAP_MS,
  BOOT_LOG_HEARTBEAT_MS,
  BOOT_LOG_POLL_MS,
  BOOT_LOG_STALL_MS,
  bootGapLineFor,
  bootLogDirFor,
  bootNarrationFor,
  formatBootGapLine,
  readBootLog,
  readyWaitsFor,
  tryBootLogFor,
  tryFirstWaitFor,
  type WaitForWindowOptions,
  waitForWindowByMode,
} from './launch-readiness.ts';

const homes: string[] = [];

class ConsolePage extends EventEmitter {
  mode = Promise.withResolvers<string | undefined>();
  evaluateCalls = 0;

  evaluate(): Promise<string | undefined> {
    this.evaluateCalls += 1;
    return this.mode.promise;
  }

  reportActivity(): void {
    this.emit('console', { type: () => 'log', text: () => 'renderer active' });
  }

  resetMode(): void {
    this.mode = Promise.withResolvers<string | undefined>();
  }
}

afterEach(() => {
  vi.useRealTimers();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

const stageAt = BOOT_LOG_CAP_MS - BOOT_LOG_STALL_MS / 2;
const firstRendererEventAt = stageAt + BOOT_LOG_STALL_MS - BOOT_LOG_POLL_MS;
const lateModeAnswerAt = stageAt + BOOT_LOG_STALL_MS + BOOT_LOG_HEARTBEAT_MS;
const startupMarkAt = { appReady: BOOT_LOG_HEARTBEAT_MS, loadUrlResolved: stageAt } as const;

function launchFixture(
  marks: readonly (keyof typeof startupMarkAt)[] = ['appReady', 'loadUrlResolved'],
) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-01T00:00:00.000Z'));
  const home = mkdtempSync(join(tmpdir(), 'ok-renderer-liveness-'));
  homes.push(home);
  mkdirSync(bootLogDirFor(home), { recursive: true });
  const log = join(bootLogDirFor(home), 'desktop.renderer-leg.log');
  const write = (fields: Record<string, unknown>) =>
    appendFileSync(log, `${JSON.stringify({ time: new Date().toISOString(), ...fields })}\n`);
  const at = (when: number, action: () => void) => setTimeout(action, when);
  write({ event: DESKTOP_BOOT_EVENT });
  for (const mark of marks) {
    at(startupMarkAt[mark], () => write(startupMarkLine(mark, startupMarkAt[mark])));
  }

  let pages: { evaluate(): Promise<string | undefined> }[] = [];
  const app = { windows: () => pages };
  const setPages = (next: typeof pages) => {
    pages = next;
  };
  const wait = (options: Omit<WaitForWindowOptions, 'home'> = {}) =>
    waitForWindowByMode(app, 'editor', { home, ...options }).then(
      (page) => ({ kind: 'ready' as const, page }),
      (error: Error) => ({ kind: 'gave-up' as const, message: error.message }),
    );
  const lastWait = () => readyWaitsFor(app)?.at(-1);
  return { app, at, home, lastWait, setPages, wait, write };
}

type LaunchFixture = ReturnType<typeof launchFixture>;

function gaveUpLines(outcome: Awaited<ReturnType<LaunchFixture['wait']>>): string[] {
  return outcome.kind === 'gave-up' ? outcome.message.split('\n') : [];
}

function triageTokensOf(fixture: LaunchFixture): string[] {
  const firstWait = tryFirstWaitFor(fixture.app);
  return formatBootGapLine(
    bootGapLineFor({
      slot: 0,
      narration: bootNarrationFor(tryBootLogFor(fixture.app), readBootLog(fixture.home)),
      readyWaitCount: readyWaitsFor(fixture.app)?.length ?? 0,
      ...(firstWait === undefined ? {} : { firstWait }),
      homeShared: false,
    }),
  ).split(' ');
}

function scheduleMainHeartbeat(fixture: ReturnType<typeof launchFixture>, until: number): void {
  for (let at = BOOT_LOG_HEARTBEAT_MS; at < until; at += BOOT_LOG_HEARTBEAT_MS) {
    fixture.at(at, () =>
      fixture.write({
        event: BOOT_HEARTBEAT_EVENTS.boot,
        lastPhase: at >= stageAt ? 'loadUrlResolved' : 'appReady',
      }),
    );
  }
}

describe('renderer activity during first-window readiness', () => {
  it('keeps the pending mode probe alive while the renderer reports activity', async () => {
    const fixture = launchFixture();
    const editor = new ConsolePage();
    scheduleMainHeartbeat(fixture, lateModeAnswerAt);
    fixture.at(stageAt, () => fixture.setPages([editor]));
    fixture.at(firstRendererEventAt, () => editor.reportActivity());
    fixture.at(firstRendererEventAt + BOOT_LOG_POLL_MS * 2, () => editor.reportActivity());
    fixture.at(lateModeAnswerAt, () => editor.mode.resolve('editor'));

    const pending = fixture.wait();
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ kind: 'ready', page: editor });
  });

  it('gives up on a pending renderer after a startup stage past the cap, when only main keeps narrating', async () => {
    const fixture = launchFixture();
    scheduleMainHeartbeat(fixture, lateModeAnswerAt);
    fixture.at(stageAt, () => fixture.setPages([new ConsolePage()]));
    fixture.at(firstRendererEventAt, () =>
      fixture.write(startupMarkLine('windowCreated', firstRendererEventAt)),
    );

    const pending = fixture.wait();
    await vi.runAllTimersAsync();
    expect({ outcome: await pending, record: fixture.lastWait() }).toMatchObject({
      outcome: {
        kind: 'gave-up',
        message: expect.stringContaining('The last probe had not answered'),
      },
      record: { gaveUp: true, reason: 'cap', capMs: BOOT_LOG_CAP_MS + BOOT_LOG_STALL_MS },
    });
  });
});

describe('page-owned renderer activity', () => {
  it('does not borrow activity from a page already identified as another mode', async () => {
    const fixture = launchFixture();
    const navigator = new ConsolePage();
    const editor = new ConsolePage();
    navigator.mode.resolve('navigator');
    editor.mode.resolve('editor');
    fixture.setPages([navigator]);
    fixture.at(firstRendererEventAt, () => navigator.reportActivity());
    fixture.at(firstRendererEventAt + BOOT_LOG_POLL_MS * 2, () => navigator.reportActivity());
    fixture.at(lateModeAnswerAt, () => fixture.setPages([navigator, editor]));

    const pending = fixture.wait();
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ kind: 'gave-up' });
    expect(fixture.lastWait()).toMatchObject({ gaveUp: true, reason: 'stall' });
  });

  it('reaches a late editor from Page activity before the initial cap without a later startup stage', async () => {
    const fixture = launchFixture(['appReady']);
    const editor = new ConsolePage();
    fixture.setPages([editor]);
    const modeAnswersAt = BOOT_LOG_CAP_MS + BOOT_LOG_HEARTBEAT_MS;
    for (let at = BOOT_LOG_HEARTBEAT_MS; at < modeAnswersAt; at += BOOT_LOG_HEARTBEAT_MS) {
      fixture.at(at, () =>
        fixture.write({ event: BOOT_HEARTBEAT_EVENTS.boot, lastPhase: 'appReady' }),
      );
    }
    fixture.at(BOOT_LOG_CAP_MS - BOOT_LOG_POLL_MS, () => editor.reportActivity());
    fixture.at(modeAnswersAt, () => editor.mode.resolve('editor'));

    const pending = fixture.wait();
    await vi.runAllTimersAsync();
    expect(await pending).toEqual({ kind: 'ready', page: editor });
  });
});

describe('renderer observation bounds and lifetime', () => {
  it('ends recurring renderer activity one stall bound past the cap', async () => {
    const fixture = launchFixture();
    const editor = new ConsolePage();
    fixture.setPages([editor]);
    const packagedBound = BOOT_LOG_CAP_MS + BOOT_LOG_STALL_MS;
    for (let at = BOOT_LOG_HEARTBEAT_MS; at <= packagedBound; at += BOOT_LOG_HEARTBEAT_MS) {
      fixture.at(at, () => editor.reportActivity());
    }

    const pending = fixture.wait();
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ kind: 'gave-up' });
    expect(fixture.lastWait()).toMatchObject({
      gaveUp: true,
      reason: 'cap',
      capMs: packagedBound,
    });
  });

  it('does not credit Page activity when liveness is none', async () => {
    const fixture = launchFixture();
    const editor = new ConsolePage();
    fixture.setPages([editor]);
    let listenersDuringWait = -1;
    fixture.at(firstRendererEventAt, () => {
      listenersDuringWait = editor.listenerCount('console');
      editor.reportActivity();
    });
    fixture.at(lateModeAnswerAt, () => editor.mode.resolve('editor'));

    const pending = fixture.wait({ liveness: 'none' });
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ kind: 'gave-up' });
    expect(editor.evaluateCalls).toBe(1);
    expect(listenersDuringWait).toBe(0);
  });

  it('removes Page listeners after success and does not inherit old activity on a later wait', async () => {
    const fixture = launchFixture();
    const editor = new ConsolePage();
    fixture.setPages([editor]);
    let registered = 0;
    fixture.at(BOOT_LOG_POLL_MS * 2, () => {
      registered = editor.listenerCount('console');
    });
    fixture.at(firstRendererEventAt, () => editor.reportActivity());
    fixture.at(lateModeAnswerAt, () => editor.mode.resolve('editor'));

    const first = fixture.wait();
    await vi.runAllTimersAsync();
    expect(await first).toEqual({ kind: 'ready', page: editor });
    expect(registered).toBeGreaterThan(0);
    expect(editor.listenerCount('console')).toBe(0);

    editor.resetMode();
    const second = fixture.wait();
    setTimeout(() => editor.mode.resolve('editor'), BOOT_LOG_CAP_MS + BOOT_LOG_HEARTBEAT_MS);
    await vi.runAllTimersAsync();
    expect(await second).toMatchObject({ kind: 'gave-up' });
    expect(editor.listenerCount('console')).toBe(0);
  });

  it('drops old-launch credit without starting another evaluation on a pending Page', async () => {
    const fixture = launchFixture();
    const editor = new ConsolePage();
    fixture.setPages([editor]);
    let registered = 0;
    fixture.at(BOOT_LOG_POLL_MS * 2, () => {
      registered = editor.listenerCount('console');
    });
    fixture.at(firstRendererEventAt, () => editor.reportActivity());
    fixture.at(firstRendererEventAt + BOOT_LOG_POLL_MS, () =>
      fixture.write({ event: DESKTOP_BOOT_EVENT }),
    );
    fixture.at(lateModeAnswerAt, () => editor.mode.resolve('editor'));

    const pending = fixture.wait();
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ kind: 'gave-up' });
    expect(registered).toBeGreaterThan(0);
    expect(editor.evaluateCalls).toBe(1);
    expect(fixture.lastWait()).not.toHaveProperty('rendererActivityMs');
  });
});

describe('renderer activity attribution in the ready-wait record', () => {
  it('records the credited Page receipt when the cap fires with the mode probe pending', async () => {
    const fixture = launchFixture();
    const editor = new ConsolePage();
    fixture.setPages([editor]);
    fixture.at(firstRendererEventAt, () => editor.reportActivity());

    const pending = fixture.wait();
    await vi.runAllTimersAsync();
    const outcome = await pending;
    expect({ outcome, record: fixture.lastWait() }).toMatchObject({
      outcome: {
        kind: 'gave-up',
        message: expect.stringContaining('The last probe had not answered'),
      },
      record: { gaveUp: true, reason: 'cap' },
    });
    expect({
      record: fixture.lastWait(),
      lines: gaveUpLines(outcome),
      triage: triageTokensOf(fixture),
    }).toMatchObject({
      record: { rendererActivityMs: firstRendererEventAt },
      lines: expect.arrayContaining([
        `Last credited Page console activity: ${firstRendererEventAt}ms into the wait.`,
      ]),
      triage: expect.arrayContaining([`firstWaitRendererActivityMs=${firstRendererEventAt}`]),
    });
  });
});
