import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import {
  expect,
  placeCaretAtEndOfText,
  test,
  waitForPmCaretAt,
  waitForActiveProviderSynced as waitForProvider,
} from './_helpers';

const visualEditor = (page: Page) => page.locator('.ProseMirror:not(.composer-prosemirror)');
const markdownEditor = (page: Page) => page.locator('.cm-content:visible');

async function showMarkdown(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
  await expect(visualEditor(page)).toBeHidden();
}

async function showVisual(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Markdown editor', pressed: true }).click();
  await expect(visualEditor(page)).toBeVisible();
}

function expectSource(page: Page, markdown: string): Promise<void> {
  return expect
    .poll(
      () =>
        page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? ''),
      { timeout: 10_000 },
    )
    .toBe(markdown);
}

function blankParagraphs(page: Page): Promise<number> {
  return visualEditor(page).evaluate(
    (editor) =>
      [...editor.children].filter(({ tagName, textContent }) => tagName === 'P' && !textContent)
        .length,
  );
}

test('what a person types in both editors, blank lines and a half-written component included, reaches the file and survives a reload', async ({
  page,
  api,
  workerServer,
}) => {
  const documentPath = `qa-author-${randomUUID().slice(0, 8)}.md`;
  await api.createPage(documentPath);
  await page.goto(`/#/${documentPath}`);
  await waitForProvider(page);

  await test.step('a click on the empty page and the first words', async () => {
    await visualEditor(page).click();
    await page.keyboard.type('Above.');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Below.');
    await expectSource(page, 'Above.\n\nBelow.\n');
  });

  const typedVisually = '\n\nAbove.\n\n\n\n\nBelow.\n\n\n';
  await test.step('blank lines typed at the top, in the middle and at the end', async () => {
    await visualEditor(page).getByText('Below.').click();
    await waitForPmCaretAt(page, { text: 'Below.', edge: 'end' });
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await placeCaretAtEndOfText(page, 'Above.');
    for (let line = 0; line < 3; line += 1) await page.keyboard.press('Enter');
    await visualEditor(page)
      .getByText('Above.')
      .click({ position: { x: 1, y: 5 } });
    await waitForPmCaretAt(page, { text: 'Above.', edge: 'start' });
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expectSource(page, typedVisually);
  });

  const halfWritten = `${typedVisually}\n<Steps>\n\n<Step>\n\nStep body.`;
  await test.step('a component left open in Markdown while the visual editor shows', async () => {
    await showMarkdown(page);
    await expect(markdownEditor(page)).toContainText('Below.');
    await markdownEditor(page).click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('<Steps>');
    await page.keyboard.insertText('\n\n<Step>\n\n');
    await page.keyboard.type('Step body.');
    await expectSource(page, halfWritten);
    await showVisual(page);
    for (const text of ['Above.', 'Below.', 'Step body.'])
      await expect(visualEditor(page)).toContainText(text);
    await expect.poll(() => blankParagraphs(page)).toBe(7);
    await expectSource(page, halfWritten);
  });

  await test.step('Undo and Redo still work in Markdown after that look at the visual editor', async () => {
    await showMarkdown(page);
    await markdownEditor(page).click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(markdownEditor(page)).not.toContainText('Step body.');
    await page.keyboard.press('ControlOrMeta+Shift+Z');
    await expectSource(page, halfWritten);
  });

  const closed = `${halfWritten}\n\n</Step>\n\n</Steps>\n\n\n`;
  await test.step('the component finished in Markdown, with blank lines after it', async () => {
    await markdownEditor(page).click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.insertText('\n\n</Step>\n\n</Steps>');
    for (let line = 0; line < 3; line += 1) await page.keyboard.press('Enter');
    await expectSource(page, closed);
  });

  const finished = closed
    .replace('Below.', 'Below. Typed beside it.')
    .replace('Step body.', 'Step body. Typed in it.');
  await test.step('typing beside and inside the component in the visual editor', async () => {
    await showVisual(page);
    await expect.poll(() => blankParagraphs(page)).toBe(9);
    const component = visualEditor(page).locator('[data-jsx-component]:has(.cm-editor)');
    const original = await component.elementHandle();
    await placeCaretAtEndOfText(page, 'Below.');
    for (const letter of ' Typed beside it.') {
      await page.keyboard.type(letter);
      const kept = await component.evaluateAll(([block], before) => block === before, original);
      expect(kept).toBe(true);
    }
    await visualEditor(page).locator('.cm-line', { hasText: 'Step body.' }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Typed in it.');
    await expectSource(page, finished);
  });

  await test.step('Undo back in Markdown leaves everything typed before the switch', async () => {
    await showMarkdown(page);
    await markdownEditor(page).click();
    await page.keyboard.press('ControlOrMeta+z');
    await markdownEditor(page).getByText('Step body.').click();
    await page.keyboard.press('Home');
    await page.keyboard.type('First. ', { delay: 45 });
    await expectSource(page, finished.replace('Step body.', 'First. Step body.'));
    await page.keyboard.press('ControlOrMeta+z');
    await expectSource(page, finished);
    await showVisual(page);
  });

  await expect
    .poll(() => readFileSync(join(workerServer.contentDir, documentPath), 'utf8'), {
      timeout: 10_000,
    })
    .toBe(finished);
  await page.reload();
  await waitForProvider(page);
  await expect(visualEditor(page)).toBeVisible();
  await expect(visualEditor(page)).toContainText('Typed in it.');
  await expectSource(page, finished);
  await expect.poll(() => blankParagraphs(page)).toBe(9);
});
