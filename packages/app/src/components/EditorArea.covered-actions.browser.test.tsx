import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { closeTimelineDiff, openTimelineDiff } from '@/lib/timeline-diff-store';
import { documentVersion } from '@/test-utils/document-versions-fetch.test-helper';
import { openBrainWindowWithTabs } from './brain-window-tabs.test-helper';

test('Timeline diff blocks keyboard access only to the covered page until dismissed', async () => {
  const version = 'a'.repeat(40);
  const timestamp = '2026-12-01T12:00:00Z';
  await openBrainWindowWithTabs(
    {
      viewport: { width: 1800, height: 900 },
      documents: ['other.md', 'notes.md'],
      answerRequest(url, init, files) {
        const documentId = files.idAt('notes.md');
        if (
          (init.method ?? 'GET') === 'GET' &&
          url.pathname.endsWith(`/documents/${documentId}/versions/${version}`)
        )
          return Response.json({
            ...documentVersion('notes.md', version, 'Revision text'),
            documentId,
          });
      },
    },
    ['other.md'],
    'other.md',
    [],
    ['notes.md'],
  );
  await page.getByRole('button', { name: 'notes.md', exact: true }).click();
  const exportButton = { name: 'Copy page', exact: true };
  const otherPage = page
    .getByRole('group', { name: 'pane 1 other' })
    .getByRole('button', exportButton);
  const exportPage = page
    .getByRole('group', { name: 'pane 2 notes' })
    .getByRole('button', exportButton);
  await expect.element(otherPage).toBeVisible();
  await expect.element(exportPage).toBeVisible();
  const trigger = exportPage.element();
  trigger.focus();
  expect(trigger).toHaveFocus();

  onTestFinished(closeTimelineDiff);
  openTimelineDiff({
    documentPath: 'notes.md',
    version,
    parentVersion: null,
    laterEdits: 0,
    authorLabel: 'Editor',
    timestamp,
  });

  const close = page.getByRole('button', { name: 'Close diff', exact: true });
  await expect.element(close).toBeVisible();
  trigger.focus();
  expect(trigger).not.toHaveFocus();
  expect(exportPage.query()).toBeNull();
  await expect.element(otherPage, { timeout: 0 }).toBeVisible();
  await close.click();
  await expect.element(close).not.toBeInTheDocument();
  await expect.element(exportPage).toBeVisible();
  exportPage.element().focus();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('menuitem', { name: 'Copy as Markdown' })).toBeVisible();
});
