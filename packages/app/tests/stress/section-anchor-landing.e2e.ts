import {
  expect,
  expectReadingPlace,
  test,
  toggleMode,
  waitForActiveProviderSynced,
} from './_helpers';

const PARAGRAPH = 'Synthetic paragraph for a section link. '.repeat(18).trim();
const SECTIONS = Array.from(
  { length: 40 },
  (_, index) => `## Section ${index + 1}\n\n${PARAGRAPH}\n\n${PARAGRAPH}`,
).join('\n\n');
const LONG_PAGE = `---\ntitle: Long page\n---\n\n${SECTIONS}\n`;

test('a section link opens the page at its section and holds it while the page changes above', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'sections', markdown: LONG_PAGE }]);
  const outline = page.getByRole('navigation', { name: 'Document outline' });
  const outlinePanel = page.locator('#panel-outline [data-slot="panel-body"]');
  const outlineScroll = () => outlinePanel.evaluate((panel) => panel.scrollTop);
  const currentRow = outline.locator('button[aria-current="location"]');
  const section20 = outline.getByRole('button', { name: 'Section 20', exact: true });
  const writeAsSomeoneElse = async (markdown: string, headings: number) => {
    await api.replaceDoc('sections', markdown);
    await expect(page.locator('.ProseMirror h2', { hasText: /^Section 20$/ })).toHaveCount(
      headings,
    );
    await expect(section20).toHaveCount(headings);
  };

  await page.goto('/#/sections.md#section-20');
  await expectReadingPlace(page, { block: 'Section 20', top: 0 }, 'opened in the visual editor');
  await expect(currentRow).toHaveText('Section 20');
  await expect(currentRow).toBeInViewport();

  await outlinePanel.hover();
  await page.mouse.wheel(0, 5000);
  await expect
    .poll(() =>
      outlinePanel.evaluate((panel) => panel.scrollHeight - panel.clientHeight - panel.scrollTop),
    )
    .toBeLessThan(1);
  await expect(currentRow).not.toBeInViewport();
  const browsedTo = await outlineScroll();
  await writeAsSomeoneElse(`## Section 20\n\n${PARAGRAPH}\n\n${LONG_PAGE}`, 2);
  await expectReadingPlace(page, { block: 'Section 20', top: 0 }, 'after someone else wrote above');
  await expect(section20.nth(1)).toHaveAttribute('aria-current', 'location');
  expect(await outlineScroll()).toBe(browsedTo);
  await writeAsSomeoneElse(LONG_PAGE, 1);
  await expectReadingPlace(page, { block: 'Section 20', top: 0 }, 'after they removed it again');
  await expect(section20).toHaveAttribute('aria-current', 'location');
  expect(await outlineScroll()).toBe(browsedTo);

  await toggleMode(page, 'source');
  const files = Promise.withResolvers<void>();
  let heldLists = 0;
  await page.route(/\/v1\/brains\/[^/]+\/files\?/, async (route) => {
    heldLists += 1;
    const response = await route.fetch();
    await files.promise;
    await route.fulfill({ response });
  });
  await page.reload();
  await expectReadingPlace(
    page,
    { block: 'Section 20', top: 5 },
    'in Markdown, before the file list',
  );
  await expect(page.locator('.cm-activeLine')).toHaveText('## Section 20');
  expect(heldLists).toBeGreaterThan(0);
  files.resolve();
  await page.unrouteAll({ behavior: 'wait' });
  await expectReadingPlace(
    page,
    { block: 'Section 20', top: 5 },
    'in Markdown, after the file list',
  );
});

test('opening a section address selects its tab as the page loads', async ({ page, api }) => {
  await api.seedDocs([
    {
      name: 'planting',
      markdown: `<Tabs>
  <Tab label="Spring">
    Sow seeds.
  </Tab>
  <Tab label="Summer">
    ## Harvest

    Pick ripe fruit.
  </Tab>
</Tabs>`,
    },
  ]);
  await page.goto('/#/planting.md#harvest');
  await waitForActiveProviderSynced(page);
  const summer = page.getByRole('tabpanel', { name: 'Summer' });
  await expect(summer.getByRole('heading', { name: 'Harvest' })).toBeInViewport();
});

test('after following a section link, Space reads on without editing the link', async ({
  page,
  api,
}) => {
  const markdown = `[Read more](#section-20)\n\n${SECTIONS}\n`;
  await api.seedDocs([{ name: 'reading', markdown }]);
  await page.goto('/#/reading.md');
  await waitForActiveProviderSynced(page);
  const pane = page.getByTestId('editor-scroll-container');
  const link = pane.getByRole('link', { name: 'Read more' });
  await link.click();
  await expectReadingPlace(page, { block: 'Section 20', top: 0 }, 'after following the link');

  const top = await pane.evaluate((node) => node.scrollTop);
  await page.keyboard.press('Space');
  await page.keyboard.press('x');
  await expect(link).toHaveText('Read more');
  await expect.poll(() => pane.evaluate((node) => node.scrollTop)).toBeGreaterThan(top);
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('dialog', { name: 'Workspace Command Palette' })).toBeVisible();
});
