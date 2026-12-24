import { expect, expectReadingPlace, readingPlace, test } from './_helpers';
import { brainFileActions } from './_helpers/brain-mutation-requests.ts';

test.use({ workerServerEnv: { OK_TEST_PRODUCTION_SHELL: '1' } });

const SENTENCE = 'Words that fill the page while someone else renames it. ';
const LONG_PAGE = `# Log\n\n${Array.from(
  { length: 120 },
  (_, index) => `Entry ${index + 1}. ${SENTENCE.repeat(2 + (index % 5) * 3).trim()}`,
).join('\n\n')}\n`;

test('a page renamed by someone else, then left and returned to, stays at the line being read with the caret in place', async ({
  page,
  api,
  workerServer,
}) => {
  await api.seedDocs([
    { name: 'log', markdown: LONG_PAGE },
    { name: 'other', markdown: '# Other page\n\nA short page.' },
  ]);
  const row = (name: string) => page.getByRole('treeitem', { name, exact: true });
  const entry = (index: number) =>
    page.locator('.ProseMirror p', { hasText: new RegExp(`^Entry ${index}\\.`) });
  const readOn = async () => {
    await page.mouse.wheel(0, 4000);
    let read = await readingPlace(page);
    await expect
      .poll(async () => {
        read = await readingPlace(page);
        return read?.block;
      })
      .toMatch(/^Entry [2-4]\d$/);
    if (read === null) throw new Error('the page is not still');
    return read;
  };
  await page.goto('/#/log.md');
  await entry(3).click();
  await page.keyboard.press('End');

  const read = await readOn();
  const renamed = await brainFileActions(workerServer.baseURL).move({
    kind: 'file',
    fromPath: 'log.md',
    toPath: 'renamed.md',
  });
  expect(renamed.status).toBe(200);
  await expect(page).toHaveURL(/#\/renamed\.md$/);
  await expect(row('renamed.md')).toBeVisible();
  await expect(row('log.md')).toHaveCount(0);
  await expectReadingPlace(page, read, 'after the rename');
  await expect(page.locator('[data-ok-activity-host="renamed.md"] .ProseMirror')).toBeFocused();
  await page.keyboard.type(' Typed');
  await expect(entry(3)).toContainText(' Typed');

  const readAgain = await readOn();
  await row('other.md').click();
  await expect(page.getByText('A short page.')).toBeVisible();
  await row('renamed.md').click();
  await expectReadingPlace(page, readAgain, 'after coming back');
});
