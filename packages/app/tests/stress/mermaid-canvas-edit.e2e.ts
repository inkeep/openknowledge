import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DocumentContentSchema } from '@inkeep/openknowledge-core/schemas/api';
import type { Page } from '@playwright/test';
import {
  type ApiHelpers,
  documentContentUrl,
  expect,
  test,
  waitForActiveProviderSynced,
} from './_helpers';

async function openDiagram(page: Page, api: ApiHelpers, documentPath: string, flowchart: string) {
  await api.createPage(`${documentPath}.md`);
  await api.replaceDoc(documentPath, `# Diagram\n\n\`\`\`mermaid\n${flowchart}\n\`\`\`\n`);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page, { timeout: 15_000 });
  return page.locator('[data-component-type="mermaid"].mermaid-ready');
}

const ownedFiles: string[] = [];

test.afterEach(() => {
  for (const file of ownedFiles.splice(0)) rmSync(file, { force: true });
});

for (const surface of ['fence', 'file'] as const) {
  test(`undo straight after submitting a label in a ${surface} takes it back, and redo returns it`, async ({
    page,
    api,
    workerServer,
  }) => {
    const id = `mermaid-undo-${surface}-${randomUUID().slice(0, 8)}`;
    const chart = 'flowchart TD\n  A[Alpha] --> B[Beta]';
    const path = surface === 'file' ? `${id}.mmd` : `${id}.md`;
    const file = join(workerServer.contentDir, path);
    let diagram = page.locator('[data-component-type="mermaid"].mermaid-ready');
    if (surface === 'fence') diagram = await openDiagram(page, api, id, chart);
    else {
      writeFileSync(file, `${chart}\n`);
      ownedFiles.push(file);
      await page.goto(`/#/${path}`);
    }
    const source = async () => {
      const response = await page.request.get(documentContentUrl(path), {
        headers: { 'openknowledge-connection-type': 'browser' },
      });
      expect(response.ok()).toBe(true);
      return DocumentContentSchema.parse(await response.json()).content;
    };

    await diagram.getByText('Beta', { exact: true }).dblclick();
    await expect(diagram.locator('[contenteditable="true"]')).toBeVisible();
    await page.keyboard.type('Brook');
    await page.keyboard.press('Enter');
    await page.keyboard.press('ControlOrMeta+z');

    await expect(diagram.getByText('Beta', { exact: true })).toBeVisible();
    await expect.poll(source, { timeout: 10_000 }).toContain('A[Alpha] --> B[Beta]');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(diagram.getByText('Brook', { exact: true })).toBeVisible();
    await expect
      .poll(() => readFileSync(file, 'utf8'), { timeout: 10_000 })
      .toContain('A[Alpha] --> B[Brook]');
  });
}

test('math, icons and the hand-drawn look are drawn, and MathJax loads only for math', async ({
  page,
  api,
}) => {
  const parts: string[] = [];
  page.on('response', (response) => {
    if (/\/mermaid-part-[a-f0-9]{96}\.js$/.test(response.url())) parts.push(response.url());
  });
  const plain = await openDiagram(
    page,
    api,
    `mermaid-plain-${randomUUID().slice(0, 8)}`,
    '---\nconfig:\n  look: handDrawn\n---\nflowchart LR\n  A[Sketch] --> B[Paper]',
  );
  await expect(plain.getByText('Sketch', { exact: true })).toBeVisible();
  await expect(plain.locator('g.node[data-id="A"] path')).not.toHaveCount(0);
  expect(parts).toEqual([]);

  const drawn = await openDiagram(
    page,
    api,
    `mermaid-plugins-${randomUUID().slice(0, 8)}`,
    'flowchart LR\n  A["Area $$x^2$$"] --> B[fa:fa-car Car]',
  );
  await expect(drawn.locator('g.node[data-id="B"]')).toContainText('Car');
  await expect(drawn.locator('.mw-svg-host > svg')).not.toContainText('$$');
  await expect(drawn.locator('.mw-svg-host > svg')).not.toContainText('fa:');
  await expect(drawn.locator('g.node[data-id="A"] path')).not.toHaveCount(0);
  await expect(drawn.locator('g.node[data-id="B"] path')).not.toHaveCount(0);
  expect(new Set(parts).size).toBe(2);
});

async function closeTabFromTheKeyboard(page: Page) {
  await page.evaluate(async () => {
    const bus = '/src/lib/local-menu-action-bus.ts';
    const { emitLocalMenuAction } = await import(/* @vite-ignore */ bus);
    emitLocalMenuAction('close-active-tab-or-window');
  });
}

test('closing the tab from the keyboard waits once when the typed label cannot be saved', async ({
  page,
  api,
}) => {
  const diagram = await openDiagram(
    page,
    api,
    `mermaid-refused-${randomUUID().slice(0, 8)}`,
    'flowchart TD\n  A[Alpha] --> B[Beta]',
  );
  await diagram.getByText('Beta', { exact: true }).dblclick();
  await expect(diagram.locator('[contenteditable="true"]')).toBeFocused();
  await page.keyboard.insertText('Brook\u0000');

  await closeTabFromTheKeyboard(page);
  await expect(diagram.getByRole('status')).toContainText('Cannot apply this edit safely');
  await expect(diagram.locator('[contenteditable="true"]')).toContainText('Brook');

  await closeTabFromTheKeyboard(page);
  await expect(diagram).toHaveCount(0);
});

for (const surface of ['fence', 'file'] as const) {
  test(`closing the tab from the keyboard saves a label still being typed in a ${surface}`, async ({
    page,
    api,
    workerServer,
  }) => {
    const id = `mermaid-close-${surface}-${randomUUID().slice(0, 8)}`;
    const file = join(workerServer.contentDir, surface === 'file' ? `${id}.mmd` : `${id}.md`);
    if (surface === 'fence')
      await openDiagram(page, api, id, 'flowchart TD\n  A[Alpha] --> B[Beta]');
    else {
      writeFileSync(file, 'flowchart TD\n  A[Alpha] --> B[Beta]\n');
      ownedFiles.push(file);
      await page.goto(`/#/${id}.mmd`);
    }
    const diagram = page.locator('[data-component-type="mermaid"].mermaid-ready');
    await diagram.getByText('Beta', { exact: true }).dblclick();
    await expect(diagram.locator('[contenteditable="true"]')).toBeFocused();
    await page.keyboard.type('Brook');

    await closeTabFromTheKeyboard(page);

    await expect(diagram).toHaveCount(0);
    await expect
      .poll(() => readFileSync(file, 'utf8'), { timeout: 10_000 })
      .toContain('A[Alpha] --> B[Brook]');
  });
}
