import type { OkBugReportSendResult } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from 'vitest';
import {
  type BugReportSendBridge,
  type BugReportSendRequest,
  createBugReportSendManager,
} from '@/lib/bug-report-send-manager';
import { toast, toastId } from '@/lib/toast';

const ZIP_PATH = '/Users/x/Library/ok/reports/ok-report-2026-08-18-120000.zip';
const OPERATION_ID = 'ok-report-2026-08-18-120000.zip';
const OTHER_ZIP_PATH = '/Users/x/Library/ok/reports/ok-report-2026-08-18-130000.zip';
const OTHER_OPERATION_ID = 'ok-report-2026-08-18-130000.zip';

let show: MockInstance<typeof toast.show>;

function mintedIds(): unknown[] {
  return show.mock.calls.map(([notice]) => notice.id);
}

function createDeferredBridge() {
  const resolvers: ((result: OkBugReportSendResult) => void)[] = [];
  const calls: unknown[] = [];
  const bridge: BugReportSendBridge = {
    send(sendRequest) {
      calls.push(sendRequest);
      return new Promise<OkBugReportSendResult>((resolve) => {
        resolvers.push(resolve);
      });
    },
  };
  return {
    bridge,
    calls,
    async settle(result: OkBugReportSendResult, index = resolvers.length - 1) {
      resolvers[index]?.(result);
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

function request(zipPath = ZIP_PATH): BugReportSendRequest {
  return {
    kind: 'created-report',
    report: {
      zipPath,
      zipSizeBytes: 2_048,
      summary: {
        level: 'full',
        systemWide: false,
        projectSlug: 'open-knowledge',
        logSelection: 'matched',
        files: ['logs/app.log'],
        redactions: [],
        redactedLineCount: 0,
        generatedAt: '2026-08-18T12:00:00.000Z',
      },
    },
    note: 'the editor froze',
    includeScreenshot: true,
  };
}

async function setup() {
  const { installBugReportSendToasts } = await import('./install-bug-report-send-toasts');
  const deferred = createDeferredBridge();
  const manager = createBugReportSendManager(() => deferred.bridge);
  const uninstall = installBugReportSendToasts({ manager });
  return { ...deferred, manager, uninstall };
}

describe('installBugReportSendToasts', () => {
  beforeEach(() => {
    show = vi.spyOn(toast, 'show');
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    show.mockRestore();
    toast.clearAll();
  });

  test('a send shows one toast, which its progress leaves alone and its outcome replaces', async () => {
    const { manager, settle, uninstall } = await setup();

    manager.startBugReportSend(request());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(manager.get(OPERATION_ID)?.status).toBe('sending');
    expect(mintedIds()).toEqual([toastId(OPERATION_ID)]);

    await settle({ ok: true, reference: 'OK-1234' });
    expect(mintedIds()).toEqual([toastId(OPERATION_ID), toastId(OPERATION_ID)]);
    uninstall();
  });

  test('retrying a send already in flight shows its toast again at the same id', async () => {
    const { calls, manager, uninstall } = await setup();
    manager.startBugReportSend(request());

    manager.startBugReportSend(request());

    expect(mintedIds()).toEqual([toastId(OPERATION_ID), toastId(OPERATION_ID)]);
    expect(calls).toHaveLength(1);
    uninstall();
  });

  test('each outcome has its tone, and only one that asks something of the reporter holds on screen', async () => {
    const { manager, settle, uninstall } = await setup();
    const held = { kind: 'until-closed' };
    const timed = { kind: 'timed', ms: 8000 };
    const fallback = { mailtoUrl: 'mailto:a' };
    const outcomes: [OkBugReportSendResult, { tone: string; lifetime: object }][] = [
      [
        { ok: true, reference: 'OK-1234' },
        { tone: 'success', lifetime: timed },
      ],
      [
        { ok: false, reason: 'email-draft', fallback },
        { tone: 'info', lifetime: held },
      ],
      [
        { ok: false, reason: 'send-failed', fallback },
        { tone: 'error', lifetime: held },
      ],
      [
        { ok: false, reason: 'send-in-flight', fallback },
        { tone: 'info', lifetime: timed },
      ],
    ];

    for (const [outcome, shown] of outcomes) {
      show.mockClear();
      manager.startBugReportSend(request());
      await settle(outcome);
      expect(show.mock.calls.map(([notice]) => notice)).toMatchObject([
        { tone: 'info', lifetime: held },
        shown,
      ]);
    }
    uninstall();
  });

  test('a second report gets its own toast without replacing the first', async () => {
    const { manager, settle, uninstall } = await setup();
    manager.startBugReportSend(request());
    manager.startBugReportSend(request(OTHER_ZIP_PATH));

    expect(mintedIds()).toEqual([toastId(OPERATION_ID), toastId(OTHER_OPERATION_ID)]);

    await settle({ ok: true, reference: 'OK-5678' }, 1);

    expect(manager.get(OPERATION_ID)?.status).toBe('sending');
    expect(manager.get(OTHER_OPERATION_ID)?.status).toBe('sent');
    expect(mintedIds()).toEqual([
      toastId(OPERATION_ID),
      toastId(OTHER_OPERATION_ID),
      toastId(OTHER_OPERATION_ID),
    ]);
    uninstall();
  });
});
