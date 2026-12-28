import { expect, test, waitForActiveProviderSynced } from './_helpers';

async function recoveryCopy({ keep }: { keep: boolean }) {
  const storagePath = '/src/lib/storage-scope.ts';
  const recoveryPath = '/src/editor/recovered-edits.ts';
  const storage: typeof import('../../src/lib/storage-scope') = await import(storagePath);
  const recovery: typeof import('../../src/editor/recovered-edits') = await import(recoveryPath);
  const scope = { namespace: null, storageScope: storage.brainStorageScope() };
  if (!keep) return (await recovery.readRecoveredEdits(scope))[0];
  return recovery.saveRecoveredEdit(scope, {
    documentPath: 'Plan.md',
    branch: 'main',
    markdown: 'North',
    reason: 'document-changed',
    editorKind: 'markdown',
  });
}

test('reopening after an untouched notice keeps the copy under the dot without repeating the notice', async ({
  page,
}) => {
  await page.goto('/#/test-doc.md');
  await waitForActiveProviderSynced(page);
  const original = await page.evaluate(recoveryCopy, { keep: true });
  await page.reload();
  await waitForActiveProviderSynced(page);
  const notice = page.getByRole('dialog', { name: 'Kept unsent edits to Plan' });
  await expect(notice).toBeVisible();
  await expect
    .poll(() => page.evaluate(recoveryCopy, { keep: false }))
    .toMatchObject({ id: original.id, announced: true });
  await page.reload();
  await waitForActiveProviderSynced(page);
  await page.getByTestId('sync-status-dot').click();
  await expect(page.getByRole('button', { name: 'Download recovery copy of Plan' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Discard recovery copy of Plan' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(notice).toHaveCount(0);
  expect(await page.evaluate(recoveryCopy, { keep: true })).toMatchObject({
    id: original.id,
    announced: true,
  });
});
