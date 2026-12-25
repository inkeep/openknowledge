import type { OkBugReportCreateResult } from '@inkeep/openknowledge-core';
import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  consumeHashNavigationSuppression,
  resetTabSessionRestoreSuppression,
  shouldSuppressTabSessionRestore,
} from '@/lib/tab-session-restore-suppression';
import {
  announceCloudReporter,
  enterCloudWebPage,
  forgetCloudReporter,
} from '@/test-utils/cloud-reporter.test-helper';
import { ReportWindow } from '@/test-utils/report-window.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { AppErrorBoundary, CrashReportingBoundary } from './AppErrorBoundary';
import { RegionErrorBoundary } from './RegionErrorBoundary';

let shouldThrow = false;

function MaybeThrow({ label }: { label: string }) {
  if (shouldThrow) {
    throw new Error(`MaybeThrow boom: ${label}`);
  }
  return <span data-testid="payload">{label}</span>;
}

function ThrowMinified(): never {
  throw new TypeError('t is not iterable');
}

function ThrowStaleChunk(): never {
  throw new TypeError('Failed to fetch dynamically imported module: /assets/cloud.js');
}

type CreateRequest = { level: 'standard' | 'full'; note?: string };

function setDesktopBridge(value: unknown): void {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value });
}

function installBugReportBridge(): CreateRequest[] {
  const createCalls: CreateRequest[] = [];
  setDesktopBridge({
    config: {},
    bugReport: {
      create: (request: CreateRequest) => {
        createCalls.push(request);
        const result: OkBugReportCreateResult = {
          ok: true,
          zipPath: '/tmp/report.zip',
          zipSizeBytes: 1024,
          summary: {
            level: request.level,
            systemWide: true,
            projectSlug: null,
            files: [],
            redactions: [],
            redactedLineCount: 0,
            generatedAt: '2026-07-10T00:00:00.000Z',
            logSelection: 'matched',
          },
        };
        return Promise.resolve(result);
      },
      send: () => Promise.resolve({ ok: true as const, reference: 'OK-TEST01' }),
    },
    shell: {
      showItemInFolder: () => Promise.resolve(),
      openExternal: () => Promise.resolve(),
    },
  });
  return createCalls;
}

const report = page.getByRole('button', { name: 'Report a bug', exact: true });
const dialog = page.getByRole('dialog', { name: 'Report a bug', exact: true });
const retry = page.getByRole('button', { name: 'Try again' });

beforeEach(() => {
  shouldThrow = false;
  resetTabSessionRestoreSuppression();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  setDesktopBridge(undefined);
  resetTabSessionRestoreSuppression();
  consumeHashNavigationSuppression();
  vi.restoreAllMocks();
});

test('a crash of the window says so in plain words, starts on Try again and keeps the raw message behind Show details', async () => {
  installBugReportBridge();
  renderWithI18n(
    <AppErrorBoundary>
      <ThrowMinified />
    </AppErrorBoundary>,
  );

  const alert = screen.getByRole('alert');
  expect(alert.textContent).toBe("Couldn't display this windowTry again.");
  const raw = page.getByText('t is not iterable');
  expect(raw.query()).toBeNull();
  expect(retry.element()).toHaveFocus();

  await page.getByRole('button', { name: 'Show details' }).click();
  await expect.element(raw).toBeVisible();
  expect(alert.contains(raw.element())).toBe(false);

  await page.getByRole('button', { name: 'Hide details' }).click();
  await expect.element(raw).not.toBeInTheDocument();
});

test('a repeat crash on the same error stops Try again from replaying the persisted tab session', async () => {
  function RestoringWorkspace() {
    if (shouldSuppressTabSessionRestore()) return <p>Recovered without the last document</p>;
    throw new Error('restored-document boom');
  }
  renderWithI18n(
    <AppErrorBoundary>
      <RestoringWorkspace />
    </AppErrorBoundary>,
  );
  const recovered = page.getByText('Recovered without the last document');

  await retry.click();
  expect(screen.getByRole('alert')).toBeVisible();
  expect(recovered.query()).toBeNull();

  await retry.click();
  await expect.element(recovered).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
});

test.each([
  { place: 'the whole window', boundary: AppErrorBoundary },
  {
    place: 'one region of it',
    boundary: ({ children }: { children: ReactNode }) => (
      <RegionErrorBoundary title="Couldn't display this panel">{children}</RegionErrorBoundary>
    ),
  },
])(
  'after a crash of $place, a bug report with detailed diagnostics carries the crash in its note',
  async ({ boundary: Boundary }) => {
    shouldThrow = true;
    const createCalls = installBugReportBridge();
    renderWithI18n(
      <ReportWindow>
        <Boundary>
          <MaybeThrow label="shell" />
        </Boundary>
      </ReportWindow>,
    );

    await report.click();
    await dialog.getByRole('checkbox', { name: 'Detailed diagnostics' }).click();
    await dialog.getByRole('button', { name: 'Create report' }).click();
    await expect.element(page.getByRole('heading', { name: 'Review your report' })).toBeVisible();

    expect(createCalls).toEqual([{ level: 'full', note: expect.any(String) }]);
    const note = createCalls[0]?.note;
    expect(note).toContain('Crash source: app shell');
    expect(note).toContain('Error: MaybeThrow boom: shell');
    expect(note).toMatch(/Component stack:.*at MaybeThrow/s);
    expect(note).not.toContain('/Users/');
  },
);

describe('reporting from a browser recovery screen', () => {
  withAppStylesheet();

  test('the Cloud tab opens one report by pointer and keyboard on successive attempts and still recovers', async () => {
    onTestFinished(enterCloudWebPage());
    shouldThrow = true;
    renderWithI18n(
      <ReportWindow>
        <AppErrorBoundary>
          <MaybeThrow label="shell" />
        </AppErrorBoundary>
      </ReportWindow>,
    );
    await expect.element(retry).toHaveFocus();
    expect(report.element().getBoundingClientRect().top).toBeGreaterThan(
      retry.element().getBoundingClientRect().bottom,
    );
    expect(screen.getByRole('alert').textContent).not.toMatch(/report/i);
    expect(screen.getByRole('heading', { name: "Couldn't display this tab" })).toBeVisible();
    await report.click();
    const note = dialog.getByRole('textbox', { name: /what happened/i });
    await expect.element(note).toBeVisible();
    expect(dialog.elements()).toHaveLength(1);
    await note.fill('My draft');
    await userEvent.keyboard('{Escape}');
    await expect.element(report).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(note).toHaveValue('My draft');
    await expect.element(note).toBeVisible();
    expect(dialog.elements()).toHaveLength(1);
    await userEvent.keyboard('{Escape}');
    await expect.element(report).toHaveFocus();
    shouldThrow = false;
    await retry.click();
    await expect.element(page.getByTestId('payload')).toHaveTextContent('shell');
  });

  test('a Cloud tab whose code can no longer be fetched starts on Reload and can still be reported', async () => {
    onTestFinished(enterCloudWebPage());
    renderWithI18n(
      <ReportWindow>
        <AppErrorBoundary>
          <ThrowStaleChunk />
        </AppErrorBoundary>
      </ReportWindow>,
    );
    await expect.element(page.getByRole('button', { name: 'Reload' })).toHaveFocus();
    expect(screen.getByRole('alert').textContent).toBe(
      "Couldn't load part of the appA newer version may have been deployed since this tab opened.",
    );
    expect(page.getByRole('button', { name: 'Show details' }).query()).toBeNull();
    await report.click();
    await expect.element(dialog.getByRole('button', { name: 'Send report' })).toBeVisible();
    expect(dialog.elements()).toHaveLength(1);
    await userEvent.keyboard('{Escape}');
    await expect.element(report).toHaveFocus();
  });

  test('without a host the address is selectable, keeps the remedy still and hands off only on a new press', async () => {
    shouldThrow = true;
    const open = vi.fn();
    window.addEventListener(CLOUD_REPORT_OPEN_EVENT, open);
    onTestFinished(() => window.removeEventListener(CLOUD_REPORT_OPEN_EVENT, open));
    onTestFinished(forgetCloudReporter);
    renderWithI18n(
      <ReportWindow>
        <AppErrorBoundary>
          <MaybeThrow label="local" />
        </AppErrorBoundary>
      </ReportWindow>,
    );
    await expect.element(retry).toHaveFocus();
    const before = retry.element().getBoundingClientRect().toJSON();
    expect(report.element()).toBeVisible();
    await report.click();
    await expect.element(report).toHaveAttribute('aria-expanded', 'true');
    expect(report.element()).toHaveFocus();
    const address = page.getByRole('link', { name: 'support@openknowledge.com' });
    await expect.element(address).toBeVisible();
    const email = address.element();
    expect(email.closest('[role="alert"], [role="status"]')).toBeNull();
    expect(getComputedStyle(email).userSelect).toBe('text');
    expect(email.closest('bdi')?.dir).toBe('ltr');
    expect(email.getAttribute('href')).toBe('mailto:support@openknowledge.com');
    expect(retry.element().getBoundingClientRect().toJSON()).toEqual(before);
    expect(open).not.toHaveBeenCalled();
    announceCloudReporter();
    expect(open).not.toHaveBeenCalled();
    await report.click();
    expect(open).toHaveBeenCalledTimes(1);
    shouldThrow = false;
    await retry.click();
    await expect.element(page.getByTestId('payload')).toHaveTextContent('local');
  });
});

test('a crash inside the crash-reporting windows leaves the app they sit in working', () => {
  shouldThrow = true;
  renderWithI18n(
    <>
      <CrashReportingBoundary>
        <MaybeThrow label="invite" />
      </CrashReportingBoundary>
      <p>Still working</p>
    </>,
  );

  expect(screen.getByText('Still working')).toBeVisible();
  expect(screen.queryByText('invite')).toBeNull();
});
