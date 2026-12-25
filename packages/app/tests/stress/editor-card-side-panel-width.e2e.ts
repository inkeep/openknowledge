import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import {
  dockUnitRect,
  expect,
  openWebLayout,
  runPaletteCommand,
  setHeaderPane,
  test,
  waitForActiveProviderSynced,
} from './_helpers';
import { routeDocumentConnectionDrop } from './document-connection-drop.test-helper';

const PHONE_WIDTH = { width: 430, height: 700 };

async function boxOf(target: Locator) {
  const box = await target.boundingBox();
  if (box === null) throw new Error('the target has no box');
  return box;
}

async function dragBy(page: Page, from: { x: number; y: number }, dx: number) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + dx, from.y, { steps: 8 });
}

async function centreOf(target: Locator) {
  const box = await boxOf(target);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

const cover = (page: Page) => page.locator('[data-doc-panel-cover]');
const editor = (page: Page) => page.locator('.ProseMirror:not(.composer-prosemirror)').first();

async function openInformation(page: Page, tab: string) {
  await page.locator('[data-doc-panel-toggle]').click();
  await cover(page).getByRole('tab', { name: tab }).click();
}

async function closedCoversStillHeld(page: Page): Promise<number> {
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send('HeapProfiler.collectGarbage');
    const { detachedNodes } = await cdp.send('DOM.getDetachedDomNodes');
    return detachedNodes.filter(({ treeNode }) =>
      (treeNode.attributes ?? []).some(
        (attribute, index) => index % 2 === 0 && attribute === 'data-doc-panel-cover',
      ),
    ).length;
  } finally {
    await cdp.detach();
  }
}

test('sidebar widths, the sides they sit on and a moved Agents pane come back after a reload', async ({
  page,
  api,
}) => {
  const name = `side-panels-arranged-${crypto.randomUUID()}`;
  await api.seedDocs([{ name, markdown: '# Arranged\n\nBody.' }]);
  await openWebLayout(page, name, { width: 1900, height: 800 });
  const files = page.locator('[data-editor-file-list-slot]');
  const information = page.locator('#doc-panel');
  await expect(files).toBeVisible();
  await expect(information).toBeVisible();
  const before = { files: await boxOf(files), information: await boxOf(information) };

  await dragBy(page, await centreOf(files.locator('[data-sidebar="rail"]')), 60);
  await page.mouse.up();
  await expect
    .poll(async () => (await boxOf(files)).width)
    .toBeGreaterThan(before.files.width + 40);
  await dragBy(page, await centreOf(page.locator('[data-doc-panel-handle]')), -140);
  await page.mouse.up();
  await expect
    .poll(async () => (await boxOf(information)).width)
    .toBeGreaterThan(before.information.width + 100);
  await runPaletteCommand(page, 'swap file sidebar', 'swap-editor-sidebars');
  await expect.poll(async () => (await boxOf(files)).x > (await boxOf(information)).x).toBe(true);

  await setHeaderPane(page, 'agents', true);
  const strip = await boxOf(page.locator('[data-dock-unit="agents"] [data-dock-handle]'));
  const target = await dockUnitRect(page, 'editor');
  if (target === null) throw new Error('the editor is not showing');
  const grab = { x: strip.x + strip.width / 2, y: strip.y + strip.height / 2 };
  await dragBy(page, grab, target.x + 40 - grab.x);
  await page.mouse.move(target.x + 40, target.y + target.height / 2, { steps: 4 });
  await expect(page.locator('[data-dock-drag-chip]')).toHaveText('Agents');
  await page.mouse.up();

  const agentsFirst = async () => {
    const agents = await dockUnitRect(page, 'agents');
    const editorUnit = await dockUnitRect(page, 'editor');
    return agents !== null && editorUnit !== null && agents.x + agents.width <= editorUnit.x;
  };
  const sidebars = async () => {
    const [filesBox, informationBox] = [await boxOf(files), await boxOf(information)];
    return {
      filesLast: filesBox.x > informationBox.x,
      files: Math.round(filesBox.width),
      information: Math.round(informationBox.width),
    };
  };
  await expect.poll(agentsFirst).toBe(true);
  await setHeaderPane(page, 'agents', false);
  await expect
    .poll(async () => (await sidebars()).information)
    .toBeGreaterThan(before.information.width + 100);
  const arranged = await sidebars();
  expect(arranged.filesLast).toBe(true);
  expect(arranged.files).toBeGreaterThan(before.files.width + 40);

  await page.reload();
  await waitForActiveProviderSynced(page);
  await expect.poll(sidebars).toEqual(arranged);
  await setHeaderPane(page, 'agents', true);
  await expect.poll(agentsFirst).toBe(true);
});

test('a link picked in the cover waits out a dropped connection, and a page made there is one real file', async ({
  page,
  context,
  api,
  workerServer,
}) => {
  const id = crypto.randomUUID().slice(0, 8);
  const [source, target, missing] = ['source', 'target', 'missing'].map(
    (part) => `side-panels-${part}-${id}`,
  );
  await api.seedDocs([
    { name: source, markdown: `# Source ${id}\n\n[[${target}]] and [[${missing}]]` },
    { name: target, markdown: `# Target ${id}\n\nTarget body.` },
  ]);
  let dropping = true;
  let drops = 0;
  await routeDocumentConnectionDrop(context, (path) => {
    if (!dropping || path !== `${target}.md`) return false;
    drops += 1;
    return true;
  });
  await page.setViewportSize(PHONE_WIDTH);
  await page.goto(`/#/${source}.md`);
  await waitForActiveProviderSynced(page);

  await openInformation(page, 'Links');
  await cover(page)
    .getByRole('link', { name: `Target ${id}` })
    .click();
  await expect(page).toHaveURL(new RegExp(`#/${target}\\.md$`));
  await expect.poll(() => drops).toBeGreaterThan(0);
  await expect(cover(page)).toBeVisible();
  dropping = false;
  await waitForActiveProviderSynced(page);
  await expect(cover(page)).toBeHidden();
  await expect(editor(page)).toContainText('Target body.');
  await expect(editor(page)).toBeFocused();

  await openInformation(page, 'Links');
  await cover(page)
    .getByRole('link', { name: `Source ${id}` })
    .click();
  await expect(cover(page)).toBeHidden();
  await openInformation(page, 'Links');
  await cover(page)
    .getByRole('button', { name: /Missing page:.*Click to create/ })
    .click();
  await expect(cover(page)).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`#/${missing}\\.md$`));
  await waitForActiveProviderSynced(page);
  await expect(editor(page)).toBeFocused();
  await page.keyboard.type('Written on the new page');
  const file = join(workerServer.contentDir, `${missing}.md`);
  await expect
    .poll(() => (existsSync(file) ? readFileSync(file, 'utf-8') : null))
    .toContain('Written on the new page');
  expect(
    readdirSync(workerServer.contentDir).filter(
      (entry) => /^untitled/i.test(entry) || entry.startsWith(missing),
    ),
  ).toEqual([`${missing}.md`]);
  expect(
    await closedCoversStillHeld(page),
    'three covers were opened and closed',
  ).toBeLessThanOrEqual(1);
});

test('a version restored from the Timeline cover is written to disk, and the cover stays for the next choice', async ({
  page,
  api,
  workerServer,
}) => {
  const name = `side-panels-restore-${crypto.randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name, markdown: '# Before restore\n\nOriginal body.' }]);
  await page.setViewportSize(PHONE_WIDTH);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);
  const original = await api.newestVersion(`${name}.md`);
  const agent = { agentId: `restore-${name.slice(-8)}`, agentName: 'Restore' };
  const later = '# After restore\n\nCurrent body.';
  await api.writeAsAgent(name, later, agent);
  await api.restoreVersion(`${name}.md`, original);
  await api.writeAsAgent(name, later, agent);
  const onDisk = () => readFileSync(join(workerServer.contentDir, `${name}.md`), 'utf-8');
  await expect.poll(onDisk).toContain('Current body.');

  await openInformation(page, 'Timeline');
  await cover(page)
    .getByTestId('timeline-entry')
    .nth(1)
    .getByTestId('timeline-entry-restore')
    .click();
  await page.getByTestId('timeline-entry-restore-confirm').click();
  await expect.poll(onDisk).toContain('Original body.');
  expect(onDisk()).not.toContain('Current body.');
  await expect(cover(page)).toBeVisible();
  await cover(page).getByRole('button', { name: 'Back to editor', exact: true }).click();
  await expect(cover(page)).toBeHidden();
  await expect(editor(page)).toContainText('Original body.');
});
