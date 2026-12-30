import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import {
  documentContentUrl,
  expect,
  settleFrames,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

const paneTabs = (page: Page) => page.locator('[data-editor-header-tabs] [data-editor-pane-tabs]');
const pane = (page: Page, position: number) =>
  page.getByRole('region', { name: `pane ${position}`, exact: true });
const editorIn = (region: Locator) => region.locator('.ProseMirror:not(.composer-prosemirror)');

async function openBesideRightEdge(page: Page, documentPath: string): Promise<void> {
  const panes = await paneTabs(page).count();
  await page
    .locator('[data-editor-pane-focused] [data-editor-pane-tabs]')
    .getByTestId('editor-new-tab-button')
    .click();
  await page
    .locator('[data-slot="sidebar-container"]')
    .getByRole('treeitem', { name: documentPath, exact: true })
    .dblclick();
  await waitForActiveProviderSynced(page);
  const tab = page.locator(`[data-editor-tab-sortable][data-editor-tab-id="${documentPath}"]`);
  await expect(tab).toBeVisible();
  const from = await tab.boundingBox();
  if (from === null) throw new Error('The tab has no box');
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2 + 12, from.y + from.height / 2, { steps: 2 });
  const edge = pane(page, panes).locator('[data-pane-edge="right"]');
  await expect(edge).toBeAttached();
  const to = await edge.boundingBox();
  if (to === null) throw new Error('The pane edge has no box');
  await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 8 });
  await expect(edge).toHaveAttribute('data-pane-drop-side', 'right');
  await page.mouse.up();
  await expect(paneTabs(page)).toHaveCount(panes + 1);
}

async function readDocument(page: Page, documentPath: string): Promise<string> {
  const response = await page.request.get(documentContentUrl(documentPath), {
    headers: { 'openknowledge-connection-type': 'browser' },
  });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { content: string }).content;
}

const paneWidths = (page: Page) =>
  page
    .locator('section[data-editor-pane-id]')
    .evaluateAll((panes) =>
      panes.map((region) => Math.round(region.getBoundingClientRect().width)),
    );

const lineAtTop = (region: Locator) =>
  region.getByTestId('editor-scroll-container').evaluate((port) => {
    const top = port.getBoundingClientRect().top + 100;
    return [...port.querySelectorAll('.ProseMirror p')].findIndex(
      (line) => line.getBoundingClientRect().bottom > top,
    );
  });

test('pages dragged into panes save apart, come back after a reload, and take an agent’s write while a narrow window hides them', async ({
  page,
  api,
  workerServer,
}) => {
  const id = randomUUID().slice(0, 8);
  const pages = ['alpha', 'bravo', 'charlie'].map((label) => ({
    name: `${label}-${id}.md`,
    markdown: Array.from({ length: 60 }, (_, line) => `${label} line ${line}`).join('\n\n'),
  }));
  const [alpha, bravo, charlie] = pages;
  await api.seedDocs(pages);
  await page.setViewportSize({ width: 2400, height: 900 });
  await page.goto(`/#/${alpha.name}`);
  await waitForActiveProviderSynced(page);
  await openBesideRightEdge(page, bravo.name);
  await openBesideRightEdge(page, charlie.name);

  await pane(page, 2).getByText('bravo line 0', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' typed here');
  await expect.poll(() => readDocument(page, bravo.name)).toContain('bravo line 0 typed here');
  expect(await readDocument(page, alpha.name)).not.toContain('typed here');
  expect(await readDocument(page, charlie.name)).not.toContain('typed here');

  const opened = await paneWidths(page);
  const divider = await page
    .locator('[data-editor-workspace] [data-editor-pane-resize-handle]')
    .first()
    .boundingBox();
  if (divider === null) throw new Error('The divider has no box');
  await page.mouse.move(divider.x + divider.width / 2, divider.y + divider.height / 2);
  await page.mouse.down();
  await page.mouse.move(divider.x + 110, divider.y + divider.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect.poll(async () => (await paneWidths(page))[0]).toBeGreaterThan(opened[0] + 60);
  const resized = await paneWidths(page);

  await page.reload();
  await waitForActiveProviderSynced(page);
  await expect(editorIn(pane(page, 1))).toContainText('alpha line 0');
  await expect(editorIn(pane(page, 2))).toContainText('bravo line 0 typed here');
  await expect(editorIn(pane(page, 3))).toContainText('charlie line 0');
  await expect(pane(page, 2)).toHaveAttribute('data-editor-pane-focused', 'true');
  await expect
    .poll(async () =>
      Math.max(...(await paneWidths(page)).map((width, index) => Math.abs(width - resized[index]))),
    )
    .toBeLessThanOrEqual(2);

  await page.context().grantPermissions(['clipboard-read'], { origin: workerServer.baseURL });
  await expect(page.locator('body')).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Shift+ArrowDown');
  await page.keyboard.press('ControlOrMeta+c');
  expect(
    (await page.evaluate(() => navigator.clipboard.readText())).trim(),
    'Select All and Copy after a reload take the page of the active pane',
  ).toBe((await readDocument(page, bravo.name)).trim());

  await pane(page, 1)
    .getByTestId('editor-scroll-container')
    .evaluate((port) => port.scrollTo({ top: 400, behavior: 'instant' }));
  await settleFrames(page);
  const place = await lineAtTop(pane(page, 1));
  expect(place).toBeGreaterThan(5);
  await page.setViewportSize({ width: 767, height: 800 });
  await expect(editorIn(pane(page, 2))).toBeVisible();
  await expect(pane(page, 1)).toHaveCount(0);
  await api.writeAsAgent(alpha.name, `${alpha.markdown}\n\nadded by an agent`, {
    agentId: `split-${id}`,
    agentName: 'Split agent',
  });
  await expect(page.locator('.ProseMirror', { hasText: 'added by an agent' })).toHaveCount(1);
  await page.getByRole('combobox', { name: 'Editor pane' }).click();
  await page.getByRole('option', { name: 'Pane 1' }).click();
  await expect(editorIn(pane(page, 1))).toBeVisible();
  await expect.poll(() => lineAtTop(pane(page, 1))).toBe(place);
});
