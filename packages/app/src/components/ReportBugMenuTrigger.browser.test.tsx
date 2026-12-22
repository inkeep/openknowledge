import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, test } from 'vitest';
import { userEvent as driver, page } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  __resetLocalMenuActionBusForTests,
  emitLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { setReportBugPrefill, takeReportBugPrefill } from '@/lib/report-bug-prefill';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ReportBugMenuTrigger } from './ReportBugMenuTrigger';

const NO_BRAIN_SERVER_LOGS = /No brain is open, so brain server logs are not included\./;

function installDesktopBridge(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      bugReport: {
        create: () => Promise.reject(new Error('not created in this test')),
        send: () => Promise.reject(new Error('not sent in this test')),
      },
      shell: { showItemInFolder: () => Promise.resolve() },
    },
  });
}

async function reportFromTheMenu(): Promise<HTMLElement> {
  renderWithI18n(<ReportBugMenuTrigger />);
  act(() => emitLocalMenuAction('report-bug'));
  const dialog = await screen.findByRole('dialog', { name: 'Report a bug' }, { timeout: 15_000 });
  await userEvent.click(within(dialog).getByRole('button', { name: "What's sent" }));
  return screen.findByRole('dialog', { name: 'Sent with every report' });
}

afterEach(() => {
  cleanup();
  __resetLocalMenuActionBusForTests();
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
});

test('a report from a window showing no brain says no brain server logs are included', async () => {
  installDesktopBridge();

  const included = await reportFromTheMenu();

  expect(within(included).getByText(NO_BRAIN_SERVER_LOGS)).not.toBeNull();
});

test("a report from a window showing a local brain is that brain's report", async () => {
  installDesktopBridge();
  enterListedBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:5200',
    name: 'synthetic-brain',
    folder: '/tmp/synthetic-brain',
  });

  const included = await reportFromTheMenu();

  expect(within(included).getByText(/OpenKnowledge logs from this computer/)).not.toBeNull();
  expect(within(included).queryByText(NO_BRAIN_SERVER_LOGS)).toBeNull();
});

test('a rejected menu prefill cannot overwrite the note or be reused on the next open', async ({
  onTestFinished,
}) => {
  installDesktopBridge();
  onTestFinished(() => {
    takeReportBugPrefill();
  });
  renderWithI18n(<ReportBugMenuTrigger />);
  act(() => emitLocalMenuAction('report-bug'));
  const note = page.getByRole('textbox', { name: /what happened/i });
  await note.fill('Working draft');
  setReportBugPrefill('Not this report');
  act(() => emitLocalMenuAction('report-bug'));
  expect(takeReportBugPrefill()).toBeNull();
  expect.soft(note.element()).toHaveValue('Working draft');
  await driver.keyboard('{Escape}');
  await expect.element(note).not.toBeInTheDocument();
  act(() => emitLocalMenuAction('report-bug'));
  await expect.element(note).toBeVisible();
  expect(note.element()).toHaveValue('Working draft');
});
