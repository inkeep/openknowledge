import type { Page } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

async function printPage(page: Page) {
  const bytes = await page.pdf({ tagged: true });
  const checkboxes = bytes
    .toString('latin1')
    .split('endobj')
    .filter((field) => field.includes('/Role /cb'))
    .map((field) => field.includes('/checked /on'));
  const pdf = await getDocument({ data: new Uint8Array(bytes) }).promise;
  const text: string[] = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const sheet = await pdf.getPage(n);
    const { items } = await sheet.getTextContent();
    for (const item of items) {
      if ('str' in item) text.push(item.str);
    }
  }
  await pdf.loadingTask.destroy();
  return { sheets: pdf.numPages, checkboxes, text: text.join(' ').replace(/\s+/g, ' ').trim() };
}

test('browser print includes the whole open page and nothing from the workspace', async ({
  page,
  api,
}) => {
  const lines = Array.from({ length: 80 }, (_, i) => `Stop ${i + 1}`);
  const plan = `<Accordion title="Packing">Take a hat.</Accordion>

<Tabs>

<Tab label="South">
Sand and salt.
</Tab>

<Tab label="North">
Snow and ice.
</Tab>

</Tabs>

| Kit | Done |
| --- | --- |
| Map | [x] |
| Hat | [ ] |

![Chart](chart.png)`;
  await api.seedDocs([
    { name: 'Route', markdown: [plan, ...lines].join('\n\n').replace('Stop 80', '**Stop 80**') },
    { name: 'Budget', markdown: 'Other notes' },
  ]);
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.goto('/#/Budget.md');
  await waitForActiveProviderSynced(page);
  await page.getByText('Other notes', { exact: true }).waitFor();
  await page.getByTestId('editor-new-tab-button').click();
  await page.getByRole('treeitem', { name: 'Route.md', exact: true }).dblclick();
  await waitForActiveProviderSynced(page);
  await page.getByText('Stop 80', { exact: true }).waitFor({ state: 'attached' });
  await page.getByRole('button', { name: 'Route.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  const pane = page.getByRole('region', { name: 'pane 2' });
  await pane.getByText('Stop 1', { exact: true }).click();
  await expect(page.getByText('Other notes', { exact: true })).toBeVisible();
  await expect(page.getByText('Take a hat.')).toBeHidden();
  await expect(page.getByText('Snow and ice.')).toBeHidden();
  await page.getByText('Image not found').waitFor();

  await page.setViewportSize({ width: 1800, height: 260 });
  await expect(pane.getByTestId('bottom-composer')).toBeHidden();
  const printed = await printPage(page);
  expect.soft(printed.sheets).toBeGreaterThan(1);
  expect(printed.text.replace(/(Image not found) \S*chart\.png\S*/, '$1')).toBe(
    `Packing Take a hat. South Sand and salt. North Snow and ice. Map Hat Kit Done Image not found ${lines.join(' ')}`,
  );
  expect(printed.checkboxes).toEqual([true, false]);

  const isDrawn = () =>
    pane
      .locator('strong', { hasText: 'Stop 80' })
      .evaluate((stop) => stop.checkVisibility({ contentVisibilityAuto: true }));
  await expect.poll(isDrawn).toBe(false);
  await page.emulateMedia({ media: 'print' });
  expect(await isDrawn(), 'Safari prints only what is drawn').toBe(true);
});

test('browser print leaves a version open in Timeline as the window shows it', async ({
  page,
  api,
}) => {
  const lines = Array.from({ length: 80 }, (_, i) => `Stop ${i + 1}`);
  await api.seedDocs([{ name: 'Route', markdown: lines.join('\n\n') }]);
  const original = await api.newestVersion('Route.md');
  await api.replaceDoc('Route', '');
  await api.restoreVersion('Route.md', original);
  const version = await api.newestVersion('Route.md');
  await api.replaceDoc('Route', 'Stay at home');
  await page.goto('/#/Route.md');
  await waitForActiveProviderSynced(page);
  await page.getByText('Stay at home', { exact: true }).waitFor();
  await page.getByRole('tab', { name: 'Timeline' }).click();
  await page.locator(`[data-timeline-entry-version="${version}"]`).click();
  await page.getByTestId('rendered-diff-view').getByText('Stop 80', { exact: true }).waitFor();

  const printed = await printPage(page);
  expect(printed.sheets).toBe(1);
  expect(printed.text).not.toContain('Stop 80');
});
