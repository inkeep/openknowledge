import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  expect,
  placeCaretAtEndOfText,
  test,
  waitForActiveEditor,
  waitForActiveProviderSynced,
} from './_helpers';

test('typing continues inside a callout after an agent edits the paragraph above it', async ({
  api,
  page,
  workerServer,
}) => {
  const name = `outing-${randomUUID()}`;
  const markdown =
    'Morning walk\n\n<Callout type="tip">\n\nPack water\n\n</Callout>\n\nMeet at the gate.\n';
  await api.seedDocs([{ name, markdown }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveEditor(page, name);
  await waitForActiveProviderSynced(page);
  const callout = page.locator('[data-component-name="Callout"]');
  await expect(callout.getByText('Pack water')).toBeVisible();
  await placeCaretAtEndOfText(page, 'Pack water');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__activeProvider?.hasUnsyncedChanges === false);

  await api.patchDoc(name, 'Morning', 'Afternoon');
  await expect(page.getByText('Afternoon walk', { exact: true })).toBeVisible();
  await page.keyboard.type('Bring a map.');
  await expect(callout.getByText('Bring a map.', { exact: true })).toBeVisible();
  await expect
    .poll(() => readFile(join(workerServer.contentDir, `${name}.md`), 'utf8'))
    .toMatch(
      /^Afternoon walk\n\n<Callout type="tip">\n\s*Pack water\n\n +Bring a map\.\n<\/Callout>\n\nMeet at the gate\./,
    );
  await page.reload();
  await waitForActiveProviderSynced(page);
  await expect(callout.getByText('Bring a map.', { exact: true })).toBeVisible();
});
