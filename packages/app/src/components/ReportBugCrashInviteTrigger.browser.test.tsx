import type {
  OkBugReportCrashDetectedEvent,
  OkBugReportCreateResult,
  ReportBundleSummary,
} from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { crashInviteStore } from '@/lib/crash-invite-store';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import {
  beginPageAccountSignOut,
  bindPageAccount,
  endPageAccountSession,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { ReportWindow } from '@/test-utils/report-window.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AppErrorBoundary } from './AppErrorBoundary';
import { ReportBugCrashInviteTrigger } from './ReportBugCrashInviteTrigger';

const ASYNC_TIMEOUT_MS = 10_000;

const INVITE: OkBugReportCrashDetectedEvent = {
  eventId: 'boot:1751871600000',
  kind: 'boot',
  context: { dirtyShutdown: true, newMinidumps: 0 },
  minidumpAvailable: false,
};

const ZIP_PATH = '/Users/tester/.openknowledge/bug-reports/2026-07-10T00-00-00-bugreport.zip';
const SUMMARY: ReportBundleSummary = {
  level: 'full',
  systemWide: false,
  projectSlug: 'demo-project',
  logSelection: 'matched',
  files: ['sysinfo.json'],
  redactions: [],
  redactedLineCount: 0,
  generatedAt: '2026-07-10T00:00:00.000Z',
};
const CREATE_OK: OkBugReportCreateResult = {
  ok: true,
  zipPath: ZIP_PATH,
  zipSizeBytes: 7130316,
  summary: SUMMARY,
};

interface CrashBridgeStub {
  bridge: OkDesktopBridge;
  fire(event: OkBugReportCrashDetectedEvent): void;
  readonly acked: string[];
  readonly sent: string[];
}

function makeCrashBridge(): CrashBridgeStub {
  let captured: ((event: OkBugReportCrashDetectedEvent) => void) | null = null;
  const acked: string[] = [];
  const sent: string[] = [];

  const bridge = {
    config: {},
    bugReport: {
      onCrashDetected: (cb: (event: OkBugReportCrashDetectedEvent) => void) => {
        captured = cb;
        return () => {
          captured = null;
        };
      },
      crashAck: (request: { eventId: string }) => {
        acked.push(request.eventId);
        return Promise.resolve({ ok: true as const });
      },
      create: () => Promise.resolve(CREATE_OK),
      send: (request: { zipPath: string }) => {
        sent.push(request.zipPath);
        return Promise.resolve({ ok: true as const, reference: 'OK-CRASH1' });
      },
    },
  } as unknown as OkDesktopBridge;

  return {
    bridge,
    fire: (event) => {
      act(() => captured?.(event));
    },
    acked,
    sent,
  };
}

function setGlobalBridge(bridge: OkDesktopBridge | undefined) {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value: bridge });
}

function installCrashBridge(stub: CrashBridgeStub): (() => void) | undefined {
  setGlobalBridge(stub.bridge);
  crashInviteStore.install({ bridge: stub.bridge })?.();
  return crashInviteStore.install({ bridge: stub.bridge });
}

async function dialogShown() {
  await waitFor(
    () => {
      expect(screen.queryByRole('dialog')).not.toBeNull();
    },
    { timeout: ASYNC_TIMEOUT_MS },
  );
}

async function dialogGone() {
  await waitFor(
    () => {
      expect(screen.queryByRole('dialog')).toBeNull();
    },
    { timeout: ASYNC_TIMEOUT_MS },
  );
}

function FailedStartup(): never {
  throw new Error('The window could not start');
}

const displayMedia = Object.getOwnPropertyDescriptor(MediaDevices.prototype, 'getDisplayMedia');

describe('ReportBugCrashInviteTrigger', () => {
  let uninstall: (() => void) | undefined;

  beforeEach(() => {
    Object.defineProperty(MediaDevices.prototype, 'getDisplayMedia', {
      configurable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    cleanup();
    uninstall?.();
    uninstall = undefined;
    setGlobalBridge(undefined);
    if (displayMedia !== undefined)
      Object.defineProperty(MediaDevices.prototype, 'getDisplayMedia', displayMedia);
  });

  test('a crash-detected push opens the crash-invite dialog', async () => {
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    renderWithI18n(<ReportBugCrashInviteTrigger bridge={stub.bridge} />);
    expect(screen.queryByRole('dialog')).toBeNull();

    stub.fire(INVITE);

    await dialogShown();
    expect(screen.getByText('OpenKnowledge quit unexpectedly last time.')).not.toBeNull();
  });

  test('signing out closes an invited report without acknowledging the crash', async () => {
    onTestFinished(resetPageAccountForTests);
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    renderWithI18n(<ReportBugCrashInviteTrigger bridge={stub.bridge} />);
    stub.fire(INVITE);
    await dialogShown();
    act(() => {
      beginPageAccountSignOut();
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(stub.acked).toEqual([]);
  });

  test('an invited report goes with an account that ends, and stays when nobody was signed in', async () => {
    onTestFinished(resetPageAccountForTests);
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    renderWithI18n(<ReportBugCrashInviteTrigger bridge={stub.bridge} />);
    stub.fire(INVITE);
    await dialogShown();
    const note = screen.getByRole('textbox', { name: /What were you doing/ });
    await userEvent.type(note, 'Pasting a large table');
    act(() => {
      endPageAccountSession();
    });
    expect(screen.queryByRole('dialog')).not.toBeNull();
    expect(note).toHaveValue('Pasting a large table');

    act(() => {
      resetPageAccountForTests();
      bindPageAccount('account-one');
    });
    expect(note).toHaveValue('Pasting a large table');

    act(() => {
      endPageAccountSession();
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('a crash invite waits for an active menu report and acknowledges only its own dismissal', async () => {
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    renderWithI18n(
      <ReportWindow>
        <ReportBugCrashInviteTrigger bridge={stub.bridge} />
      </ReportWindow>,
    );
    act(() => emitLocalMenuAction('report-bug'));
    await dialogShown();
    const note = screen.getByRole('textbox', { name: /what happened/i });
    await userEvent.type(note, 'Menu report');
    stub.fire(INVITE);
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.queryByText('OpenKnowledge quit unexpectedly last time.')).toBeNull();
    expect(note).toHaveValue('Menu report');
    await userEvent.keyboard('{Escape}');
    await screen.findByText('OpenKnowledge quit unexpectedly last time.');
    expect(stub.acked).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await dialogGone();
    expect(stub.acked).toEqual([INVITE.eventId]);
  });

  test('a menu report waits its turn while a crash invite is on screen', async () => {
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    renderWithI18n(
      <ReportWindow>
        <ReportBugCrashInviteTrigger bridge={stub.bridge} />
      </ReportWindow>,
    );
    stub.fire(INVITE);
    await dialogShown();
    act(() => emitLocalMenuAction('report-bug'));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByText('OpenKnowledge quit unexpectedly last time.')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await dialogGone();
    act(() => emitLocalMenuAction('report-bug'));
    await screen.findByRole('textbox', { name: /what happened/i });
  });

  test('an invite that a failed window never showed does not block reporting that failure', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    stub.fire(INVITE);
    renderWithI18n(
      <ReportWindow>
        <AppErrorBoundary>
          <FailedStartup />
        </AppErrorBoundary>
      </ReportWindow>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Report a bug' }));
    await screen.findByRole('textbox', { name: /what happened/i });
    expect(screen.queryByText(/Couldn't open the report form/)).toBeNull();
  });

  test('an invitation delivered before the component mounts is buffered, not dropped', async () => {
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    stub.fire(INVITE);

    renderWithI18n(<ReportBugCrashInviteTrigger bridge={stub.bridge} />);

    await dialogShown();
  });

  test('a superseding crash restarts the dialog instead of reusing the previous crash state', async () => {
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    renderWithI18n(<ReportBugCrashInviteTrigger bridge={stub.bridge} />);

    stub.fire(INVITE);
    await dialogShown();
    expect(screen.queryByRole('checkbox', { name: 'Crash dump' })).toBeNull();
    const noteBox = screen.getByRole('textbox', { name: /what were you doing/i });
    await userEvent.type(noteBox, 'I was editing a spec when the window blinked');

    stub.fire({
      eventId: 'crash:render:1751871900000:0',
      kind: 'render-process-gone',
      context: { reason: 'crashed', exitCode: 5 },
      minidumpAvailable: true,
    });

    await waitFor(
      () => {
        expect(screen.getByRole('checkbox', { name: 'Crash dump' })).not.toBeNull();
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(
      screen.getByRole<HTMLTextAreaElement>('textbox', { name: /what were you doing/i }).value,
    ).toBe('');
  });

  test('Not now acks the crash event and closes the invitation', async () => {
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    renderWithI18n(<ReportBugCrashInviteTrigger bridge={stub.bridge} />);
    stub.fire(INVITE);
    await dialogShown();

    await userEvent.click(screen.getByRole('button', { name: 'Not now' }));

    await dialogGone();
    expect(stub.acked).toEqual(['boot:1751871600000']);
  });

  test('sending the report acks the crash event, so the invitation cannot re-prompt', async () => {
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    renderWithI18n(<ReportBugCrashInviteTrigger bridge={stub.bridge} />);
    stub.fire(INVITE);
    await dialogShown();

    await userEvent.click(screen.getByRole('button', { name: 'Create report' }));
    await screen.findByRole('heading', { name: 'Review your report' });
    await userEvent.click(screen.getByRole('button', { name: 'Send report' }));

    await waitFor(
      () => {
        expect(stub.sent).toEqual([ZIP_PATH]);
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(stub.acked).toEqual(['boot:1751871600000']);
    await dialogGone();
  });

  test('dismissing via Escape also counts as the answer and acks', async () => {
    const stub = makeCrashBridge();
    uninstall = installCrashBridge(stub);
    renderWithI18n(<ReportBugCrashInviteTrigger bridge={stub.bridge} />);
    stub.fire(INVITE);
    await dialogShown();

    await userEvent.keyboard('{Escape}');

    await dialogGone();
    expect(stub.acked).toEqual(['boot:1751871600000']);
  });
});
