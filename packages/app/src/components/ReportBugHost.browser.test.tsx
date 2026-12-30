import type {
  OkBugReportCrashDetectedEvent,
  OkBugReportCreateResult,
  OkBugReportScreenshot,
} from '@inkeep/openknowledge-core/logger-types';
import { act, cleanup } from '@testing-library/react';
import { Activity, type ReactNode, useState, useSyncExternalStore } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as driver, page } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import { createBugReportController } from '@/lib/bug-report-capture';
import { rememberComponentStack } from '@/lib/component-stack-registry';
import { crashInviteStore } from '@/lib/crash-invite-store';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { useReportBug } from '@/lib/report-bug';
import { setReportBugPrefill } from '@/lib/report-bug-prefill';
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

const CREATED: OkBugReportCreateResult = {
  ok: true,
  zipPath: '/reports/2026-12-25-bugreport.zip',
  zipSizeBytes: 4096,
  summary: {
    level: 'standard',
    systemWide: false,
    logSelection: 'matched',
    projectSlug: null,
    files: ['sysinfo.json'],
    redactions: [],
    redactedLineCount: 0,
    generatedAt: '2026-12-25T00:00:00.000Z',
  },
};

const SCREENSHOT: OkBugReportScreenshot = {
  dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  width: 1200,
  height: 800,
};

const report = page.getByRole('button', { name: 'Report a bug' });
const dialog = page.getByRole('dialog', { name: 'Report a bug' });
const address = page.getByRole('link', { name: 'support@openknowledge.com' });
const failure = page.getByText(/Couldn't open the report form/);

function enterDesktop(
  create: (request: { note?: string }) => Promise<OkBugReportCreateResult> = () =>
    expect.unreachable(),
) {
  vi.stubGlobal('okDesktop', {
    platform: 'linux',
    config: {},
    bugReport: {
      captureScreenshot: async () => ({ ...SCREENSHOT }),
      create,
      send: async () => ({ ok: true, reference: 'OK-1234' }),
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

  test('a menu that a report is asked from makes way for the support address each time', async () => {
    function Menu() {
      const { start } = useReportBug();
      const [open, setOpen] = useState(false);
      return open ? (
        <button type="button" onClick={() => start({ launcherBorne: true }, () => setOpen(false))}>
          Report from the menu
        </button>
      ) : (
        <button type="button" onClick={() => setOpen(true)}>
          Open the menu
        </button>
      );
    }
    enterDesktop();
    form.become('broken');
    renderPage(<Menu />);
    const openMenu = page.getByRole('button', { name: 'Open the menu' });
    for (const time of ['first', 'second']) {
      await openMenu.click();
      await page.getByRole('button', { name: 'Report from the menu' }).click();
      await expect.element(failure, { message: time }).toBeVisible();
      await expect.element(openMenu, { message: time }).toBeVisible();
      await page.getByRole('button', { name: 'Close' }).click();
    }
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

describe('a report closed without sending', () => {
  const openMenu = () => act(() => emitLocalMenuAction('report-bug'));
  const note = page.getByRole('textbox', { name: /what happened/i });
  const close = async () => {
    await driver.keyboard('{Escape}');
    await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  };
  const reportSyncProblem = async () => {
    setReportBugPrefill('Cloud sync incident 7');
    openMenu();
    await expect.element(note).toHaveValue('Cloud sync incident 7');
  };

  test.each([
    { other: "a sync problem's own report", openOther: reportSyncProblem },
    { other: 'a report from an error page', openOther: () => report.click() },
  ])('comes back from the menu after $other was opened', async ({ openOther }) => {
    enterDesktop();
    renderPage();
    openMenu();
    await note.fill('Autosave stopped');
    await close();
    await openOther();
    await expect.element(note).not.toHaveValue('Autosave stopped');
    await close();
    openMenu();
    await expect.element(note).toHaveValue('Autosave stopped');
  });

  test("comes back when it began as a sync problem's report, but only with something added", async () => {
    enterDesktop();
    renderPage();
    await reportSyncProblem();
    await close();
    openMenu();
    await expect.element(note).toHaveValue('');
    await close();
    await reportSyncProblem();
    await note.fill('Cloud sync incident 7, since this morning');
    await close();
    openMenu();
    await expect.element(note).toHaveValue('Cloud sync incident 7, since this morning');
  });

  test('keeps the error details it started with, and no others, until it is sent', async () => {
    const create = vi.fn(async (_: { note?: string }) => CREATED);
    enterDesktop(create);
    const crash = (message: string, component: string) => {
      const error = new Error(message);
      rememberComponentStack(error, `at ${component}`);
      return error;
    };
    renderPage(
      <>
        <ReportBugAction
          request={{ kind: 'app-crash', error: crash('Sidebar failed', 'Sidebar') }}
        />
        <ReportBugAction
          request={{ kind: 'document-crash', error: crash('Page failed', 'Page'), path: 'a.md' }}
        />
      </>,
    );
    const [fromPage, fromSidebarCrash, fromDocumentCrash] = [
      report.nth(0),
      report.nth(1),
      report.nth(2),
    ];
    const review = page.getByRole('dialog', { name: 'Review your report' });
    const createdNote = async () => {
      create.mockClear();
      await dialog.getByRole('button', { name: 'Create report' }).click();
      await expect.element(review).toBeVisible();
      expect(create).toHaveBeenCalledOnce();
      return create.mock.lastCall?.[0].note;
    };
    const send = async () => {
      await review.getByRole('button', { name: 'Send report' }).click();
      await expect.element(review).not.toBeInTheDocument();
    };
    const sidebarReport =
      'The sidebar went blank\n\nCrash source: app shell\nError: Sidebar failed\nComponent stack:\nat Sidebar';

    await fromSidebarCrash.click();
    await note.fill('The sidebar went blank');
    await close();
    await fromDocumentCrash.click();
    await note.fill('The page went blank');
    await close();
    await fromPage.click();
    await note.fill('Nothing crashed');
    await close();

    openMenu();
    await expect.element(note).toHaveValue('The sidebar went blank');
    expect(await createdNote()).toBe(sidebarReport);
    await close();
    await fromSidebarCrash.click();
    await expect.element(note).toHaveValue('The sidebar went blank');
    expect(await createdNote()).toBe(sidebarReport);
    await send();

    openMenu();
    await expect.element(note).toHaveValue('The page went blank');
    expect(await createdNote()).toBe(
      'The page went blank\n\nCrash source: document view\nComponent stack:\nat Page',
    );
    await send();

    openMenu();
    await expect.element(note).toHaveValue('Nothing crashed');
    expect(await createdNote()).toBe('Nothing crashed');
  });

  test('is gone after a change of brain, even when the notice of an opening report was closed', async () => {
    switchBrainScope({ brainPath: '/acme/handbook/' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    enterDesktop();
    const tab = (mode: 'visible' | 'hidden') => (
      <ReportWindow>
        <Activity mode={mode}>
          <ReportBugAction request={{ kind: 'page' }} />
        </Activity>
      </ReportWindow>
    );
    const view = renderWithI18n(tab('visible'));
    await report.click();
    await note.fill('About the first brain');
    await close();
    form.become('loading');
    await report.click();
    view.rerender(tab('hidden'));
    await page.getByRole('button', { name: 'Close' }).click();
    await expect.element(address).not.toBeInTheDocument();
    act(() => switchBrainScope({ brainPath: null }));
    form.become('working');

    await reportSyncProblem();
    await note.fill('About the second brain');
    await close();
    openMenu();
    await expect.element(note).toHaveValue('About the second brain');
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
