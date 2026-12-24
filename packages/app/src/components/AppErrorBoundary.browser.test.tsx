import type { OkBugReportCreateResult } from '@inkeep/openknowledge-core';
import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as driver, page } from 'vitest/browser';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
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
import { DocumentErrorBoundary } from './DocumentErrorBoundary';
import { RegionErrorBoundary } from './RegionErrorBoundary';

const FRIENDLY_SUMMARY = 'Try again.';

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
  throw new TypeError('Failed to fetch dynamically imported module: /assets/Editor-abc123.js');
}

type CreateRequest = { level: 'standard' | 'full'; note?: string };

function setDesktopBridge(value: unknown): void {
  Object.defineProperty(window, 'okDesktop', { configurable: true, writable: true, value });
}

function installBugReportBridge(mode: 'editor' | 'navigator' = 'editor'): CreateRequest[] {
  const createCalls: CreateRequest[] = [];
  setDesktopBridge({
    config: { mode },
    bugReport: {
      create: (request: CreateRequest) => {
        createCalls.push(request);
        const result: OkBugReportCreateResult = {
          ok: true,
          zipPath: '/tmp/report.zip',
          zipSizeBytes: 1024,
          summary: {
            level: request.level,
            systemWide: mode === 'navigator',
            projectSlug: undefined,
            files: [],
            redactions: [],
            redactedLineCount: 0,
            generatedAt: '2026-07-10T00:00:00.000Z',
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

describe('AppErrorBoundary', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    shouldThrow = false;
    resetTabSessionRestoreSuppression();
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    setDesktopBridge(undefined);
    resetTabSessionRestoreSuppression();
    consumeHashNavigationSuppression();
    consoleErrorSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  test('renders children when no throw', () => {
    renderWithI18n(
      <AppErrorBoundary>
        <MaybeThrow label="shell" />
      </AppErrorBoundary>,
    );
    expect(screen.getByTestId('payload').textContent).toBe('shell');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a shell crash shows a friendly summary, keeps the raw message behind Show details, and focuses Try again', async () => {
    installBugReportBridge();
    renderWithI18n(
      <AppErrorBoundary>
        <ThrowMinified />
      </AppErrorBoundary>,
    );

    const alert = screen.getByRole('alert');
    expect(alert.getAttribute('data-slot')).toBe('app-error-boundary');
    expect(screen.getByRole('heading', { name: "Couldn't display this window" })).toBeTruthy();
    expect(screen.getByText(FRIENDLY_SUMMARY)).toBeTruthy();
    expect(screen.queryByText('t is not iterable')).toBeNull();
    expect(alert.textContent).toBe(`Couldn't display this window${FRIENDLY_SUMMARY}`);
    expect(within(alert).queryByRole('button')).toBeNull();

    const tryAgain = screen.getByRole('button', { name: 'Try again' });
    expect(document.activeElement).toBe(tryAgain);
    expect(screen.getByRole('button', { name: 'Report a bug' })).toBeTruthy();

    const showDetails = screen.getByRole('button', { name: 'Show details' });
    expect(showDetails.getAttribute('aria-expanded')).toBe('false');
    await userEvent.setup().click(showDetails);

    expect(showDetails.getAttribute('aria-expanded')).toBe('true');
    expect(showDetails.textContent).toBe('Hide details');
    const details = await screen.findByText('t is not iterable');
    expect(details.checkVisibility()).toBe(true);
    expect(alert.contains(details)).toBe(false);

    await userEvent.setup().click(screen.getByRole('button', { name: 'Hide details' }));
    expect(showDetails.getAttribute('aria-expanded')).toBe('false');
    expect(showDetails.textContent).toBe('Show details');

    const sawBoundaryError = consoleErrorSpy.mock.calls.some((call: unknown[]) => {
      const message = call[0];
      return typeof message === 'string' && message.includes('[AppErrorBoundary]');
    });
    expect(sawBoundaryError).toBe(true);
  });

  test('a stale-chunk crash keeps its reload copy and shows no details disclosure', () => {
    renderWithI18n(
      <AppErrorBoundary>
        <ThrowStaleChunk />
      </AppErrorBoundary>,
    );

    expect(screen.getByRole('heading', { name: "Couldn't load part of the app" })).toBeTruthy();
    expect(
      screen.getByText('A newer version may have been deployed since this tab opened.'),
    ).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Reload' }));
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show details' })).toBeNull();
    expect(screen.queryByText(FRIENDLY_SUMMARY)).toBeNull();
  });

  test('Try again after an ordinary crash resets the boundary and re-renders the shell', async () => {
    shouldThrow = true;
    installBugReportBridge();
    renderWithI18n(
      <AppErrorBoundary>
        <MaybeThrow label="shell" />
      </AppErrorBoundary>,
    );
    expect(screen.getByRole('alert')).toBeTruthy();

    shouldThrow = false;
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(screen.getByTestId('payload').textContent).toBe('shell');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a repeat crash on the same error stops Try again from replaying the persisted tab session', async () => {
    function RestoringWorkspace() {
      if (shouldSuppressTabSessionRestore()) {
        return <span data-testid="recovered-empty">recovered without the last document</span>;
      }
      throw new Error('restored-document boom');
    }

    renderWithI18n(
      <AppErrorBoundary>
        <RestoringWorkspace />
      </AppErrorBoundary>,
    );
    const user = userEvent.setup();

    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('recovered-empty')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('recovered-empty')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByTestId('recovered-empty')).toBeTruthy();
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
    'after a crash of $place, Report a bug opens the report dialog with full detail and the crash in the note',
    async ({ boundary: Boundary }) => {
      shouldThrow = true;
      const createCalls = installBugReportBridge('navigator');
      renderWithI18n(
        <ReportWindow>
          <Boundary>
            <MaybeThrow label="shell" />
          </Boundary>
        </ReportWindow>,
      );

      const user = userEvent.setup();
      await user.click(screen.getByRole('button', { name: 'Report a bug' }));

      const dialog = await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 3000 });
      const checkbox = screen.getByRole('checkbox', { name: 'Detailed diagnostics' });
      expect(checkbox.getAttribute('aria-checked')).toBe('false');
      expect(checkbox.closest('[data-consent-item]')?.textContent).toContain('Recommended');
      await user.click(within(dialog).getByRole('button', { name: "What's sent" }));
      const included = await screen.findByRole('dialog', { name: 'Sent with every report' });
      expect(
        within(included).getByText(/No brain is open, so brain server logs are not included\./),
      ).toBeTruthy();
      await user.keyboard('{Escape}');
      await user.click(checkbox);
      expect(checkbox.getAttribute('aria-checked')).toBe('true');

      await user.click(screen.getByRole('button', { name: 'Create report' }));
      await screen.findByRole('heading', { name: 'Review your report' });

      expect(createCalls).toHaveLength(1);
      expect(createCalls[0]?.level).toBe('full');
      const note = createCalls[0]?.note ?? '';
      expect(note).toContain('Crash source: app shell');
      expect(note).toContain('Error: MaybeThrow boom: shell');
      expect(note).toContain('Component stack:');
      expect(note).toContain('at MaybeThrow');
      expect(note).not.toContain('/Users/');
    },
  );

  test('does not intercept errors the per-document boundary already handles', () => {
    shouldThrow = true;
    installBugReportBridge();
    renderWithI18n(
      <AppErrorBoundary>
        <DocumentErrorBoundary activePath="alpha.md" onRecycle={vi.fn(() => {})}>
          <MaybeThrow label="alpha" />
        </DocumentErrorBoundary>
      </AppErrorBoundary>,
    );

    const alert = screen.getByRole('alert');
    expect(alert.closest('[data-slot="document-error-boundary"]')).not.toBeNull();
    expect(screen.queryByRole('heading', { name: "Couldn't display this window" })).toBeNull();
  });

  describe('reporting from a browser recovery screen', () => {
    withAppStylesheet();

    const report = page.getByRole('button', { name: 'Report a bug', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Report a bug', exact: true });
    const retry = page.getByRole('button', { name: 'Try again' });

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
      await driver.keyboard('{Escape}');
      await expect.element(report).toHaveFocus();
      await driver.keyboard('{Enter}');
      await expect.element(note).toHaveValue('My draft');
      await expect.element(note).toBeVisible();
      expect(dialog.elements()).toHaveLength(1);
      await driver.keyboard('{Escape}');
      await expect.element(report).toHaveFocus();
      shouldThrow = false;
      await retry.click();
      await expect.element(page.getByTestId('payload')).toHaveTextContent('shell');
    });

    test.each([
      { message: 'Cloud root failed', remedy: 'Try again' },
      {
        message: 'Failed to fetch dynamically imported module: /assets/cloud.js',
        remedy: 'Reload',
      },
    ])(
      'a rejected lazy Cloud root keeps $remedy and opens a report',
      async ({ message, remedy }) => {
        onTestFinished(enterCloudWebPage());
        const Root = lazyWithPreload(async () => {
          throw new TypeError(message);
        });
        renderWithI18n(
          <ReportWindow>
            <AppErrorBoundary>
              <Suspense fallback={null}>
                <Root />
              </Suspense>
            </AppErrorBoundary>
          </ReportWindow>,
        );
        const primary = page.getByRole('button', { name: remedy });
        await expect.element(primary).toHaveFocus();
        expect(report.element().getBoundingClientRect().top).toBeGreaterThan(
          primary.element().getBoundingClientRect().bottom,
        );
        await report.click();
        await expect.element(dialog.getByRole('button', { name: 'Send report' })).toBeVisible();
        expect(dialog.elements()).toHaveLength(1);
        await driver.keyboard('{Escape}');
        await expect.element(report).toHaveFocus();
      },
    );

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
});

describe('CrashReportingBoundary', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    shouldThrow = false;
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    consoleErrorSpy.mockRestore();
  });

  test('passes a healthy crash-reporting subtree through untouched', () => {
    renderWithI18n(
      <CrashReportingBoundary>
        <MaybeThrow label="invite" />
      </CrashReportingBoundary>,
    );
    expect(screen.getByTestId('payload').textContent).toBe('invite');
  });

  test('a throwing crash-invite subtree renders nothing and leaves the app alive', () => {
    shouldThrow = true;
    renderWithI18n(
      <div>
        <CrashReportingBoundary>
          <MaybeThrow label="invite" />
        </CrashReportingBoundary>
        <span data-testid="app-shell">still rendering</span>
      </div>,
    );

    expect(screen.queryByTestId('payload')).toBeNull();
    expect(screen.getByTestId('app-shell').textContent).toBe('still rendering');

    const sawBoundaryError = consoleErrorSpy.mock.calls.some((call: unknown[]) => {
      const message = call[0];
      return typeof message === 'string' && message.includes('[CrashReportingBoundary]');
    });
    expect(sawBoundaryError).toBe(true);
  });
});
