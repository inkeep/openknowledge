import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DocumentContentSchema } from '@inkeep/openknowledge-core/schemas/api';
import {
  documentContentUrl,
  expect,
  focusEditor,
  test,
  waitForActiveEditor,
  waitForActiveProviderSynced,
} from './_helpers';
import { testDocumentPath } from './_helpers/test-document-path.ts';

const EMPTY_SCENE = JSON.stringify({
  type: 'excalidraw',
  version: 2,
  elements: [],
  appState: {},
  files: {},
});

test('a board put in a page from the slash menu is picked from the folder or made beside the page, opens, and is there on the way back', async ({
  page,
  api,
  workerServer,
}) => {
  const folder = `boards-${randomUUID().slice(0, 8)}`;
  const plan = `${folder}/plan.mdx`;
  const drawn = `${folder}/plan-board.excalidraw`;
  const made = `${folder}/plan-board-2.excalidraw`;
  const onDisk = (path: string) => join(workerServer.contentDir, path);
  const savedPage = async () => {
    const response = await page.request.get(
      documentContentUrl(testDocumentPath(plan), workerServer.baseURL),
      { headers: { 'openknowledge-connection-type': 'browser' } },
    );
    return DocumentContentSchema.parse(await response.json()).content;
  };

  try {
    await api.seedDocs([{ name: plan, markdown: '' }]);
    writeFileSync(onDisk(drawn), EMPTY_SCENE);
    await page.goto(`/#/${testDocumentPath(plan)}`);
    await waitForActiveEditor(page, plan);
    await waitForActiveProviderSynced(page);
    await focusEditor(page);

    await page.keyboard.type('/excalidraw');
    await expect(page.getByRole('option', { name: 'Excalidraw', selected: true })).toBeVisible();
    await page.keyboard.press('Enter');
    const panel = page.getByRole('dialog', { name: 'Excalidraw Properties' });
    const src = panel.getByRole('combobox', { name: 'Src' });
    await src.click();
    await page
      .getByRole('listbox', { name: 'Board suggestions' })
      .getByRole('option', { name: /plan-board\.excalidraw/ })
      .click();
    await expect(src).toHaveValue(`/${drawn}`);
    await expect.poll(savedPage).toContain(`<Excalidraw src="/${drawn}" />`);

    const addProperties = page.getByRole('button', { name: 'Add properties' });
    await expect(addProperties).toBeVisible();
    await panel.getByRole('button', { name: 'New board' }).click();
    await expect(page).toHaveURL((url) => url.hash === `#/${made}`);
    await expect(page.getByRole('region', { name: 'Excalidraw canvas' })).toBeVisible({
      timeout: 30_000,
    });
    await expect(addProperties).toHaveCount(0);
    await expect.poll(savedPage).toContain(`<Excalidraw src="/${made}" />`);

    const zoomAndUndo = page.locator('[data-excalidraw-doc-editor] .layer-ui__wrapper__footer');
    const askAi = page.getByTestId('ask-ai-composer-card');
    await expect(zoomAndUndo).toBeVisible();
    await expect(askAi).toBeVisible();
    await expect
      .poll(async () => {
        const [controls, card] = await Promise.all([
          zoomAndUndo.boundingBox(),
          askAi.boundingBox(),
        ]);
        return controls && card?.height ? card.y - (controls.y + controls.height) : Number.NaN;
      })
      .toBeGreaterThanOrEqual(0);

    await page.goBack();
    const embed = page.locator('.excalidraw-embed');
    await expect(embed).toContainText('Empty board');
    await embed.getByRole('link', { name: 'Open board' }).click();
    await expect(page).toHaveURL((url) => url.hash === `#/${made}`);
  } finally {
    rmSync(onDisk(folder), { recursive: true, force: true });
  }
});
