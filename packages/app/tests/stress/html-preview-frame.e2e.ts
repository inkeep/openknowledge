import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

function previewMarkdown(version: string): string {
  return [
    '# Preview',
    '',
    '```html preview',
    '<div id="probe" style="height: 300px">before</div>',
    '<img src="http://example.invalid/blocked.png" alt="">',
    `<script>document.getElementById('probe').textContent = '${version} in origin ' + self.origin;</script>`,
    '```',
    '',
  ].join('\n');
}

test('an html preview runs in the frame page of the app, apart from it, sizes itself, reports a blocked request and shows edits', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `html-preview-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: previewMarkdown('first') }]);
  const contentAssets = join(workerServer.contentDir, 'assets');
  mkdirSync(contentAssets, { recursive: true });
  writeFileSync(join(contentAssets, 'preview-frame.html'), '<!doctype html><p>content file</p>');
  try {
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);

    const probe = page.frameLocator('iframe[title="HTML preview"]').locator('#probe');
    await expect(probe).toHaveText('first in origin null');

    const preview = page.locator('.ok-codeblock-preview');
    const previewHeight = async () => (await preview.boundingBox())?.height ?? 0;
    await expect.poll(previewHeight, { timeout: 10_000 }).toBeGreaterThan(290);
    await expect.poll(previewHeight, { timeout: 10_000 }).toBeLessThan(400);

    await expect(
      page.getByRole('status').filter({ hasText: 'http://example.invalid/blocked.png' }),
    ).toBeVisible();

    await api.replaceDoc(documentPath, previewMarkdown('second'));
    await expect(probe).toHaveText('second in origin null');
  } finally {
    rmSync(contentAssets, { recursive: true, force: true });
  }
});

test('open previews follow the page into dark mode without clearing form fields', async ({
  page,
  api,
}) => {
  const name = `preview-colors-${randomUUID()}`;
  const markdown = [
    '```html preview',
    '<label style="color:var(--foreground);background:var(--chart-1)">Sales<input></label>',
    '```',
  ].join('\n');
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await api.seedDocs([{ name, markdown }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const inline = page.frameLocator('.ok-codeblock-preview iframe');
  const field = inline.getByRole('textbox', { name: 'Sales' });
  await field.click();
  await field.fill('42');
  await page.locator('.ok-codeblock').hover();
  await page.getByRole('button', { name: 'Edit source' }).click();
  const dialog = page.getByRole('dialog').frameLocator('iframe');
  const draft = dialog.getByRole('textbox', { name: 'Sales' });
  await draft.click();
  await draft.fill('51');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForFunction(() => {
    const root = document.documentElement;
    return root.classList.contains('dark') && root.getAnimations().length === 0;
  });
  const colors = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return ['--foreground', '--chart-1'].map((token) => style.getPropertyValue(token).trim());
  });
  for (const frame of [inline, dialog]) {
    await expect
      .configure({ soft: true })
      .poll(() =>
        frame.locator('label').evaluate((label) => {
          const style = getComputedStyle(label);
          return [style.color, style.backgroundColor];
        }),
      )
      .toEqual(colors);
  }
  await expect.soft(field).toHaveValue('42');
  await expect.soft(draft).toHaveValue('51');
});
