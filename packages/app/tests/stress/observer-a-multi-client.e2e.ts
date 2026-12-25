import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './_helpers';

const editorOf = (page: Page) =>
  page.locator('.ProseMirror:not(.composer-prosemirror)').filter({ visible: true });

test("an agent's edits, made while you are away and while you type, stand beside your words for you and a teammate", async ({
  browser,
  page: you,
  api,
  baseURL,
  workerServer,
}) => {
  const id = randomUUID().slice(0, 8);
  const plan = `agent-and-you-plan-${id}`;
  const elsewhere = `agent-and-you-elsewhere-${id}`;
  await api.seedDocs([
    {
      name: plan,
      markdown: '# Plan\n\nThe budget is wrong.\n\nThe date is open.\n\nThe last line is plain.\n',
    },
    { name: elsewhere, markdown: 'Another page.\n' },
  ]);
  await using teammateContext = await browser.newContext({ baseURL });
  const teammate = await teammateContext.newPage();
  await Promise.all([you.goto(`/#/${plan}.md`), teammate.goto(`/#/${plan}.md`)]);
  await expect(editorOf(you)).toContainText('The budget is wrong.');
  await expect(editorOf(teammate)).toContainText('The budget is wrong.');

  await you.goto(`/#/${elsewhere}.md`);
  await expect(editorOf(you)).toContainText('Another page.');
  await api.patchDoc(plan, 'The budget is wrong.', 'The budget is right.');
  await expect(editorOf(teammate)).toContainText('The budget is right.');
  await expect
    .poll(
      () =>
        you.evaluate(
          (path) =>
            window.__providerPool?.entries
              .get(path)
              ?.provider.document.getText('source')
              .toString(),
          `${plan}.md`,
        ),
      'the page you left stays open behind the other and hears the edit',
    )
    .toContain('The budget is right.');

  await you.goto(`/#/${plan}.md`);
  await expect(editorOf(you)).toContainText('The budget is right.');
  await editorOf(you).getByText('The last line is plain.').click();
  await you.keyboard.press('End');
  await expect(
    editorOf(teammate).locator('..').locator('.collaboration-cursor__caret'),
  ).toBeVisible();
  await api.patchDoc(plan, 'The last line is plain.', 'The last line is short.');
  await expect(editorOf(you)).toContainText('The last line is short.');
  await you.keyboard.type(' I start,');
  await Promise.all([
    you.keyboard.type(' keep typing, and finish.', { delay: 40 }),
    api.patchDoc(plan, 'The date is open.', 'The date is the fifth of May.'),
    api.appendDoc(plan, 'Added by the agent.\n'),
  ]);

  const agreed = [
    'Plan',
    'The budget is right.',
    'The date is the fifth of May.',
    'The last line is short. I start, keep typing, and finish.',
    'Added by the agent.',
  ];
  for (const page of [you, teammate])
    await expect(editorOf(page).locator('h1, p')).toHaveText(agreed);
  await expect
    .poll(() => readFileSync(join(workerServer.contentDir, `${plan}.md`), 'utf-8'))
    .toBe(`# ${agreed.join('\n\n')}\n`);
});
