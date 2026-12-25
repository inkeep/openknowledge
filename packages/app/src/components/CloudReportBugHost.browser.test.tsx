import {
  CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY,
  CLOUD_REPORT_APP_ATTRIBUTE,
  initialBugReportSelection,
} from '@inkeep/openknowledge-core/bug-report-consent';
import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { act, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as driver, page } from 'vitest/browser';
import { installCloudBugReportSendToasts } from '@/components/CloudBugReportSendToast';
import { BaseToaster } from '@/components/ui/base-toast';
import { switchBrainScope } from '@/lib/brain-scope';
import { createCloudBugReportSendManager } from '@/lib/cloud-bug-report-send';
import {
  beginPageAccountSignOut,
  bindPageAccount,
  endPageAccountSession,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { setReportBugPrefill, takeReportBugPrefill } from '@/lib/report-bug-prefill';
import { toast } from '@/lib/toast';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { CloudReportBugHost } from './CloudReportBugHost';
import { HelpPopover } from './HelpPopover';

vi.mock('@inkeep/openknowledge-core/utils/github-stars', () => ({
  getGitHubStars: async () => 1234,
}));

function syntheticPage(): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = 4;
  canvas.height = 3;
  const context = canvas.getContext('2d');
  if (context === null) return Promise.resolve(null);
  context.fillStyle = '#3366ff';
  context.fillRect(0, 0, 4, 3);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

function renderCloudApp() {
  return renderWithI18n(
    <>
      <HelpPopover />
      <CloudReportBugHost />
    </>,
  );
}

function showFailedReport(text: string) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const reports = createCloudBugReportSendManager({
    prepare: () => Promise.reject(new Error('synthetic: not put together')),
    send: () => expect.unreachable(),
    subscribeSessionEnd: () => {},
  });
  renderWithI18n(<BaseToaster />);
  const stopToasts = installCloudBugReportSendToasts(reports);
  onTestFinished(() => {
    stopToasts();
    toast.clearAll();
  });
  act(() => {
    reports.start({
      note: text,
      consent: initialBugReportSelection(),
      screenshot: null,
      images: [],
      recording: null,
      email: null,
      document: null,
      detailedDiagnostics: null,
    });
  });
  const failure = page.getByRole('dialog', { name: "Couldn't put the report together" });
  const reopen = failure.getByRole('button', { name: 'Open the report again' });
  return { reports, failure, reopen };
}

describe('the Cloud web app answers bug reports itself', () => {
  beforeEach(() => {
    onTestFinished(enterCloudWebPage());
    Reflect.set(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY, {
      snapshot: () => ({ route: '/project', events: [], console: [] }),
      capture: syntheticPage,
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY);
  });

  test('claims the page for as long as it is mounted, so the widget hands reports over', () => {
    const claimed = () => document.documentElement.hasAttribute(CLOUD_REPORT_APP_ATTRIBUTE);
    const { unmount } = renderCloudApp();
    expect(claimed()).toBe(true);
    unmount();
    expect(claimed()).toBe(false);
  });

  test('Help > Report a bug opens the app dialog with a removable screenshot of the page', async () => {
    renderCloudApp();
    await userEvent.click(screen.getByRole('button', { name: 'Resources' }));
    const nav = screen.getByRole('navigation', { name: 'Resources' });
    await userEvent.click(within(nav).getByRole('button', { name: 'Report a bug' }));

    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 });
    expect(
      within(dialog).getByRole('button', { name: 'Enlarge automatic screenshot' }),
    ).not.toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Send report' })).not.toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Create report' })).toBeNull();
  });

  test('the widget launcher and shortcut, which dispatch the open event, open the same dialog', async () => {
    renderCloudApp();
    act(() => {
      window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
    });
    expect(
      await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 }),
    ).not.toBeNull();
  });

  test('a page capture that finishes after the dialog has opened still attaches to the report', async () => {
    const pending = Promise.withResolvers<Blob | null>();
    let captures = 0;
    Reflect.set(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY, {
      snapshot: () => ({ route: '/project', events: [], console: [] }),
      capture: () => {
        captures += 1;
        return pending.promise;
      },
    });
    renderCloudApp();
    act(() => {
      window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
    });

    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 });
    expect(captures, 'the page capture had started when the dialog opened').toBe(1);
    expect(
      within(dialog).queryByRole('button', { name: 'Enlarge automatic screenshot' }),
    ).toBeNull();

    pending.resolve(await syntheticPage());

    expect(
      await within(dialog).findByRole(
        'button',
        { name: 'Enlarge automatic screenshot' },
        { timeout: 15_000 },
      ),
    ).not.toBeNull();
  });

  test('a report reopened from its failure message comes back with its description', async () => {
    renderCloudApp();
    setReportBugPrefill('Synthetic description to send again');
    act(() => {
      window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
    });
    const dialog = await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 });
    expect(
      (within(dialog).getByRole('textbox', { name: /what happened/i }) as HTMLTextAreaElement)
        .value,
    ).toBe('Synthetic description to send again');
  });

  test('a failed report reopened over another open report keeps its notice and its text until it can open', async () => {
    renderCloudApp();
    const note = page.getByRole('textbox', { name: /what happened/i });
    act(() => {
      window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
    });
    await note.fill('The second report');
    const { reports, failure, reopen } = showFailedReport('The first report');

    await reopen.click();

    expect(reports.getSnapshot()).toMatchObject([
      { status: 'unassembled', note: 'The first report' },
    ]);
    await expect.element(failure).toBeVisible();
    await expect.element(note).toHaveValue('The second report');

    await page
      .getByRole('dialog', { name: 'Report a bug' })
      .getByRole('button', { name: 'Cancel' })
      .click();
    await expect.element(note).not.toBeInTheDocument();
    await reopen.click();

    await expect.element(note).toHaveValue('The first report');
    await expect.element(failure).not.toBeInTheDocument();
    expect(reports.getSnapshot()).toEqual([]);
  });

  test('a failed report whose form closes before it appears keeps its notice and its text', async () => {
    switchBrainScope({ brainPath: '/acme/handbook/' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    const capture = vi.fn(async () => {
      act(() => switchBrainScope({ brainPath: null }));
      return null;
    });
    Reflect.set(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY, {
      snapshot: () => ({ route: '/project', events: [], console: [] }),
      capture,
    });
    renderCloudApp();
    const { reports, failure, reopen } = showFailedReport('Written once');

    await reopen.click();
    await vi.waitFor(() => expect(capture).toHaveBeenCalledOnce());

    expect(reports.getSnapshot()).toMatchObject([{ status: 'unassembled', note: 'Written once' }]);
    await reopen.click();

    await expect
      .element(page.getByRole('textbox', { name: /what happened/i }))
      .toHaveValue('Written once');
    await expect.element(failure).not.toBeInTheDocument();
    expect(reports.getSnapshot()).toEqual([]);
  });

  test('a report closed without sending waits while a failed one is opened again, then both come back', async () => {
    renderCloudApp();
    const open = () => {
      window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
    };
    const dialog = page.getByRole('dialog', { name: 'Report a bug' });
    const note = dialog.getByRole('textbox', { name: /what happened/i });
    const image = dialog.getByRole('button', { name: 'Remove sidebar.png' });
    const cancel = async () => {
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect.element(dialog).not.toBeInTheDocument();
    };
    act(open);
    await note.fill('The unsent report');
    const picker = dialog.element().querySelector<HTMLInputElement>('input[type="file"]');
    if (picker === null) throw new Error('the form has no image picker');
    await driver.upload(picker, new File(['image'], 'sidebar.png', { type: 'image/png' }));
    await expect.element(image).toBeVisible();
    await cancel();

    await showFailedReport('The failed report').reopen.click();
    await expect.element(note).toHaveValue('The failed report');
    expect(image.query()).toBeNull();
    await cancel();

    act(open);
    await expect.element(note).toHaveValue('The unsent report');
    await expect.element(image).toBeVisible();
    await note.fill('');
    await cancel();

    act(open);
    await expect.element(image).toBeVisible();
    await expect.element(note).toHaveValue('');
    await image.click();
    await cancel();

    act(open);
    await expect.element(note).toHaveValue('The failed report');
  });

  test('a report asked for over an open one says to finish that first, without replacing it or seeding the next launch', async () => {
    onTestFinished(() => {
      takeReportBugPrefill();
      toast.clearAll();
    });
    renderCloudApp();
    renderWithI18n(<BaseToaster />);
    const open = () => {
      window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
    };
    act(open);
    const note = page.getByRole('textbox', { name: /what happened/i });
    await note.fill('Still writing');
    setReportBugPrefill('Unrelated report');
    act(open);
    expect(takeReportBugPrefill()).toBeNull();
    await expect
      .element(page.getByText('Finish the bug report you have open first.'))
      .toBeVisible();
    expect.soft(note.element()).toHaveValue('Still writing');
    await driver.keyboard('{Escape}');
    await expect.element(note).not.toBeInTheDocument();
    act(open);
    await expect.element(note).toBeVisible();
    expect(note.element()).toHaveValue('Still writing');
  });

  test.each([
    { change: 'leaving the brain', apply: () => switchBrainScope({ brainPath: null }) },
    { change: 'an ended session', apply: endPageAccountSession },
    { change: 'a sign-out that has begun', apply: beginPageAccountSignOut },
  ])('$change retires the open report and the one closed before it', async ({ apply }) => {
    bindPageAccount('first');
    onTestFinished(resetPageAccountForTests);
    switchBrainScope({ brainPath: '/acme/handbook/' });
    onTestFinished(() => switchBrainScope({ brainPath: null }));
    renderCloudApp();
    const open = () => {
      window.dispatchEvent(new Event(CLOUD_REPORT_OPEN_EVENT));
    };
    act(open);
    const note = page.getByRole('textbox', { name: /what happened/i });
    await note.fill('Closed by a previous account');
    await driver.keyboard('{Escape}');
    await expect.element(note).not.toBeInTheDocument();
    setReportBugPrefill('Another report');
    act(open);
    await note.fill('A previous account');
    act(() => {
      apply();
    });
    expect(note.query()).toBeNull();
    act(open);
    await expect.element(note).toBeVisible();
    expect(note.element()).toHaveValue('');
  });
});
