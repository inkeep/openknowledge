import type {
  OkBugReportCrashDetectedEvent,
  OkBugReportCreateResult,
  OkBugReportScreenshot,
} from '@inkeep/openknowledge-core/logger-types';
import { act, cleanup } from '@testing-library/react';
import { Activity, type ReactNode, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as driver, page } from 'vitest/browser';
import { createBugReportController } from '@/lib/bug-report-capture';
import { crashInviteStore } from '@/lib/crash-invite-store';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { ReportWindow } from '@/test-utils/report-window.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ReportBugAction } from './ReportBugAction';
import { ReportBugCrashInviteTrigger } from './ReportBugCrashInviteTrigger';

const form = vi.hoisted(() => {
  type State = 'working' | 'loading' | 'broken';
  let state: State = 'working';
  const listeners = new Set<() => void>();
  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    become(next: State) {
      state = next;
      for (const listener of listeners) listener();
    },
  };
});

vi.mock(import('./ReportBugDialog'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    ReportBugDialog(props) {
      const state = useSyncExternalStore(form.subscribe, form.read);
      if (props.capture === null || state === 'working')
        return <actual.ReportBugDialog {...props} />;
      if (state === 'broken') throw new Error('The report form could not render');
      return null;
    },
  };
});

const SCREENSHOT: OkBugReportScreenshot = {
  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  width: 1200,
  height: 800,
};

const report = page.getByRole('button', { name: 'Report a bug' });
const dialog = page.getByRole('dialog', { name: 'Report a bug' });
const address = page.getByRole('link', { name: 'support@openknowledge.com' });
const failure = page.getByText(/Couldn't open the report form/);

function enterDesktop(create: () => Promise<OkBugReportCreateResult> = expect.unreachable) {
  vi.stubGlobal('okDesktop', {
    platform: 'linux',
    config: {},
    bugReport: {
      captureScreenshot: async () => ({ ...SCREENSHOT }),
      create,
      onCrashDetected(invite: (event: OkBugReportCrashDetectedEvent) => void) {
        invite({
          eventId: 'boot:1751871600000',
          kind: 'boot',
          context: { dirtyShutdown: true, newMinidumps: 0 },
          minidumpAvailable: false,
        });
        return () => {};
      },
    },
  });
}

function renderPage(beside?: ReactNode) {
  return renderWithI18n(
    <ReportWindow>
      <button type="button">Keep working</button>
      <ReportBugAction request={{ kind: 'page' }} />
      {beside}
    </ReportWindow>,
  );
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  form.become('working');
  __resetLocalMenuActionBusForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('support contact while the form is unavailable', () => {
  test('every Desktop menu request after the form fails shows the support address again', async () => {
    enterDesktop();
    form.become('broken');
    renderPage();
    act(() => emitLocalMenuAction('report-bug'));
    await expect.element(failure).toBeVisible();
    await page.getByRole('button', { name: 'Close' }).click();
    await expect.element(failure).not.toBeInTheDocument();
    act(() => emitLocalMenuAction('report-bug'));
    await expect.element(failure).toBeVisible();
    await expect.element(address).toBeVisible();
  });

  test('closing the window notice returns focus to where the person was working', async () => {
    enterDesktop();
    form.become('broken');
    renderPage();
    const work = page.getByRole('button', { name: 'Keep working' });
    await work.click();
    act(() => emitLocalMenuAction('report-bug'));
    await expect.element(failure).toBeVisible();
    await page.getByRole('button', { name: 'Close' }).click();
    await expect.element(work).toHaveFocus();
  });

  test.each([
    { asked: 'inside the window notice', keys: '{Tab}{Tab}', at: address, returns: 'Keep working' },
    { asked: 'another part of the page', keys: '{Tab}', at: report, returns: 'Report a bug' },
  ])(
    'asking again from $asked returns focus to where the person last worked',
    async ({ keys, at, returns }) => {
      enterDesktop();
      form.become('broken');
      renderPage();
      await page.getByRole('button', { name: 'Keep working' }).click();
      act(() => emitLocalMenuAction('report-bug'));
      await expect.element(failure).toBeVisible();
      await driver.keyboard(keys);
      await expect.element(at).toHaveFocus();
      act(() => emitLocalMenuAction('report-bug'));
      await expect.element(failure).toBeVisible();
      await page.getByRole('button', { name: 'Close' }).click();
      await expect.element(page.getByRole('button', { name: returns })).toHaveFocus();
    },
  );

  test('the window notice is announced from a live region that was there before it', async () => {
    enterDesktop();
    form.become('broken');
    renderPage();
    const waiting = Array.from(document.querySelectorAll('[aria-live="polite"]'));
    act(() => emitLocalMenuAction('report-bug'));
    await expect.element(failure).toBeVisible();
    expect(waiting).toContain(failure.element().closest('[aria-live]'));
  });

  test('keyboard focus stays on the support address when the form it waits for fails', async () => {
    onTestFinished(enterCloudWebPage());
    form.become('loading');
    renderPage();
    await report.click();
    await expect.element(address).toBeVisible();
    await driver.keyboard('{Tab}');
    await expect.element(address).toHaveFocus();
    act(() => form.become('broken'));
    await expect.element(failure).toBeVisible();
    await expect.element(address).toHaveFocus();
  });

  test('a recovery button hidden with its tab and shown again has one support address', async () => {
    onTestFinished(enterCloudWebPage());
    form.become('loading');
    const tab = (mode: 'visible' | 'hidden') => (
      <ReportWindow>
        <Activity mode={mode}>
          <ReportBugAction request={{ kind: 'page' }} />
        </Activity>
      </ReportWindow>
    );
    const view = renderWithI18n(tab('visible'));
    await report.click();
    await expect.element(address).toBeVisible();
    view.rerender(tab('hidden'));
    await expect.element(report).not.toBeInTheDocument();
    await expect.element(address).toBeVisible();
    view.rerender(tab('visible'));
    await expect.element(report).toBeVisible();
    expect(address.elements()).toHaveLength(1);
  });
});

describe('a press while Desktop is busy with another report', () => {
  test.each([
    { first: 'its screenshot', removed: false },
    { first: 'no screenshot', removed: true },
  ])(
    'opens the form while an earlier report with $first is still being created',
    async ({ removed }) => {
      const reached = Promise.withResolvers<void>();
      const creating = Promise.withResolvers<OkBugReportCreateResult>();
      onTestFinished(() => creating.resolve({ ok: false, error: 'Stopped by the test' }));
      enterDesktop(() => {
        reached.resolve();
        return creating.promise;
      });
      renderPage();
      await report.click();
      if (removed)
        await dialog.getByRole('button', { name: 'Remove automatic screenshot' }).click();
      await dialog.getByRole('button', { name: 'Create report' }).click();
      await reached.promise;
      await driver.keyboard('{Escape}');
      await expect.element(dialog).not.toBeInTheDocument();
      await report.click();
      await expect.element(dialog).toBeVisible();
      expect(
        dialog.getByRole('button', { name: 'Enlarge automatic screenshot' }).elements(),
      ).toHaveLength(removed ? 1 : 0);
      expect(failure.query()).toBeNull();
    },
  );

  test('shows its progress while a report from the app menu is still opening', async () => {
    enterDesktop();
    form.become('loading');
    renderPage();
    act(() => emitLocalMenuAction('report-bug'));
    await report.click();
    await expect.element(page.getByText('Opening the report')).toBeVisible();
    await expect.element(address).toBeVisible();
    act(() => form.become('working'));
    await expect.element(dialog).toBeVisible();
    await driver.keyboard('{Escape}');
    await expect.element(report).toHaveFocus();
    expect(address.query()).toBeNull();
  });

  test('opens the form ahead of a crash invitation that is not on screen yet', async () => {
    enterDesktop();
    const { okDesktop: bridge } = window;
    if (bridge === undefined) throw new Error('This test needs the desktop bridge');
    const uninstall = crashInviteStore.install({ bridge });
    if (uninstall === undefined) throw new Error('This test needs crash invitations');
    onTestFinished(uninstall);
    form.become('loading');
    renderPage(<ReportBugCrashInviteTrigger bridge={bridge} />);
    await report.click();
    await expect.element(address).toBeVisible();
    act(() => form.become('working'));
    await expect.element(page.getByRole('textbox', { name: /what happened/i })).toBeVisible();
    await driver.keyboard('{Escape}');
    await expect
      .element(page.getByText('OpenKnowledge quit unexpectedly last time.'))
      .toBeVisible();
  });

  test('does not call the form broken when another report is already open', async () => {
    enterDesktop();
    renderPage();
    const other = createBugReportController(() => {});
    onTestFinished(other.close);
    expect(other.start({ launcherBorne: false })).toBe(true);
    await report.click();
    await expect.element(report).toHaveAttribute('aria-expanded', 'false');
    expect(address.query()).toBeNull();
  });
});
