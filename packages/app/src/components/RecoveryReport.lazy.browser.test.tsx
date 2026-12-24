import { CLOUD_REPORT_APP_ATTRIBUTE } from '@inkeep/openknowledge-core/bug-report-consent';
import { CLOUD_REPORT_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { act, screen } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { PreSyncDisconnectError } from '@/editor/sync-promise';
import {
  announceCloudReporter,
  enterCloudWebPage,
  forgetCloudReporter,
} from '@/test-utils/cloud-reporter.test-helper';
import { ReportWindow } from '@/test-utils/report-window.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AppErrorBoundary } from './AppErrorBoundary';
import { DocumentErrorBoundary } from './DocumentErrorBoundary';

test('a rejected report import after document recovery leaves contact, withdraws the Cloud host and preserves retry', async () => {
  onTestFinished(enterCloudWebPage());
  onTestFinished(forgetCloudReporter);
  const session = cdp();
  const paused = Promise.withResolvers<string>();
  const hold = ({ requestId }: { requestId: string }) => paused.resolve(requestId);
  session.on('Fetch.requestPaused', hold);
  onTestFinished(() => {
    session.off('Fetch.requestPaused', hold);
  });
  await session.send('Network.enable');
  await session.send('Network.setCacheDisabled', { cacheDisabled: true });
  onTestFinished(async () => {
    await session.send('Network.setCacheDisabled', { cacheDisabled: false });
    await session.send('Network.disable');
  });
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*/ReportBugDialogBody.tsx*' }] });
  onTestFinished(async () => {
    await session.send('Fetch.disable');
  });
  const claimed = () => document.documentElement.hasAttribute(CLOUD_REPORT_APP_ATTRIBUTE);
  const report = page.getByRole('button', { name: 'Report a bug' });
  const contact = page.getByRole('link', { name: 'support@openknowledge.com' });
  let disconnected = true;
  let crashed = false;
  function DocumentView() {
    if (disconnected) throw new PreSyncDisconnectError('page.md', 'none');
    return <h1 tabIndex={-1}>Reconnected</h1>;
  }
  function Content() {
    if (crashed) throw new Error('A new crash');
    return (
      <DocumentErrorBoundary activePath="page.md" onRecycle={() => {}}>
        <DocumentView />
      </DocumentErrorBoundary>
    );
  }
  const tree = () => (
    <ReportWindow>
      <AppErrorBoundary>
        <Content />
      </AppErrorBoundary>
    </ReportWindow>
  );
  const view = renderWithI18n(tree());
  expect(claimed()).toBe(true);
  expect(report.element()).toBeVisible();
  await report.click();
  const requestId = await paused.promise;
  await expect.element(contact).toBeVisible();
  expect(screen.getByText('Opening the report')).toBeVisible();
  expect(screen.queryByText(/Couldn't open the report form/)).toBeNull();
  disconnected = false;
  act(() => {
    window.dispatchEvent(new Event('online'));
  });
  await expect.element(page.getByRole('heading', { name: 'Reconnected' })).toBeVisible();
  expect(contact.element()).toBeVisible();
  await session.send('Fetch.failRequest', { requestId, errorReason: 'Failed' });
  await expect.element(page.getByText(/Couldn't open the report form/)).toBeVisible();
  expect(screen.queryByText('Opening the report')).toBeNull();
  expect(claimed()).toBe(false);
  expect(contact.element()).toBeVisible();
  crashed = true;
  view.rerender(tree());
  const retry = page.getByRole('button', { name: 'Try again' });
  await expect.element(retry).toHaveFocus();
  const before = retry.element().getBoundingClientRect().toJSON();
  await report.click();
  expect(report.element()).toHaveAttribute('aria-expanded', 'true');
  expect(contact.element()).toBeVisible();
  expect(retry.element().getBoundingClientRect().toJSON()).toEqual(before);
  const widget = vi.fn();
  window.addEventListener(CLOUD_REPORT_OPEN_EVENT, widget);
  onTestFinished(() => window.removeEventListener(CLOUD_REPORT_OPEN_EVENT, widget));
  announceCloudReporter();
  await report.click();
  expect(widget).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('dialog')).toBeNull();
  crashed = false;
  await retry.click();
  await expect.element(page.getByRole('heading', { name: 'Reconnected' })).toBeVisible();
});
