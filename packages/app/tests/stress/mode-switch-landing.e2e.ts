import {
  blockMarker,
  caretVisible,
  expect,
  expectReadingPlace,
  generateTallDoc,
  scrollWysiwygBlockToTop,
  selectText,
  settleFrames,
  test,
  toggleMode,
} from './_helpers';

test('switching to Markdown and back keeps the block being read, and View in source opens the selected one', async ({
  page,
  api,
}) => {
  const { markdown } = generateTallDoc({ blockCount: 400 });
  await api.seedDocs([{ name: 'tall', markdown }]);
  await page.goto('/#/tall.md');
  const target = blockMarker(150);
  await expect(page.getByText(target)).toBeAttached();

  await page.getByText(blockMarker(1)).click();
  await scrollWysiwygBlockToTop(page, target);
  await expectReadingPlace(page, { block: target, top: 0 }, 'where the reader starts');
  for (const [height, width] of [
    [560, 1280],
    [640, 1000],
    [720, 1280],
  ]) {
    await page.setViewportSize({ width, height });
    await expectReadingPlace(
      page,
      { block: target, top: 0 },
      `in a window of ${width} × ${height}`,
    );
  }
  await toggleMode(page, 'source');
  await expectReadingPlace(page, { block: target, top: 0 }, 'in Markdown');
  await toggleMode(page, 'wysiwyg');
  await expectReadingPlace(page, { block: target, top: 0 }, 'back in the visual editor');

  await selectText(page, target);
  await page.getByTestId('view-in-source-bubble-button').click();
  const highlight = page.locator('.cm-editor .ok-landing-flash');
  await expect(highlight.first()).toBeVisible();
  expect((await highlight.allTextContents()).join('')).toContain(target);
  const line = page.locator('.cm-activeLine');
  await expect(line).toContainText(target);
  const fromCentre = () =>
    line.evaluate((element) => {
      const view = element
        .closest('[data-testid="editor-scroll-container"]')
        ?.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return view === undefined
        ? null
        : Math.abs(box.top + box.height / 2 - (view.top + view.height / 2)) / view.height;
    });
  await expect.poll(fromCentre).toBeLessThan(0.1);
  await expect(page.locator('.cm-content')).toBeFocused();
  await expect(highlight).toHaveCount(0);
  await page.keyboard.type('Typed ');
  await expect(line).toHaveText(new RegExp(`^\\*\\*Typed ${target}`));
  await expect.poll(() => caretVisible(page.locator('.cm-content'))).toBe(true);
  await settleFrames(page);
  await page.setViewportSize({ width: 1280, height: 330 });
  await expect
    .poll(() => caretVisible(page.locator('.cm-content')), 'the line written in a lower window')
    .toBe(true);
});
