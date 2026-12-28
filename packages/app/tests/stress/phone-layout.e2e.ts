import { expect, test } from './_helpers/fixtures.ts';
import { ownsItsCentre, selectText } from './_helpers/index.ts';
import { waitForActiveProviderSynced } from './_helpers/provider.ts';

const PHONE = { width: 440, height: 763 } as const;

test.use({ hasTouch: true, isMobile: true, viewport: PHONE });

test('on a phone a comment marker stays beside the text, and opening the comment shows its passage above the comments without moving the page sideways', async ({
  page,
  api,
}) => {
  const passage = 'toast the pepitas';
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await api.seedDocs([
    { name: 'Commented page', markdown: `Warm the bowl, then ${passage} until they pop.\n` },
  ]);
  await page.goto('/#/Commented page.md');
  await waitForActiveProviderSynced(page);
  await expect(editor).toContainText(passage);

  await selectText(page, passage);
  await page.getByTestId('comment-bubble-button').tap();
  await page
    .getByRole('textbox', { name: /add a comment/i })
    .last()
    .tap();
  await page.keyboard.type('Toast or roast?');
  await page.getByRole('button', { name: 'Add Comment (Enter)' }).tap();
  const card = page.locator('[data-comment-thread-card]');
  await expect(card).toBeVisible();
  const marker = page.locator('button[data-comment-thread]');
  await expect(marker).toBeVisible();
  const markerPastText = () =>
    marker.evaluate((button) => {
      const text = document.querySelector('.ProseMirror:not(.composer-prosemirror)');
      if (text === null) throw new Error('The page shows no text');
      const textRight =
        text.getBoundingClientRect().right - Number.parseFloat(getComputedStyle(text).paddingRight);
      return button.getBoundingClientRect().left - textRight;
    });
  await expect.poll(markerPastText).toBeGreaterThanOrEqual(0);

  const inset = page.locator('[data-files-inset]');
  const scrolls = await inset.evaluateHandle((element) => {
    const seen: number[][] = [];
    element.addEventListener('scroll', () => seen.push([element.scrollLeft, element.scrollTop]));
    return seen;
  });
  const highlight = editor.getByText(passage, { exact: true });
  await card.getByText('Toast or roast?').tap();
  await expect(card).toBeInViewport();
  await expect(card.getByRole('textbox', { name: 'Reply', exact: true })).toBeVisible();
  await expect(page.locator('[data-doc-panel-stacked]')).toBeVisible();
  await expect.poll(() => ownsItsCentre(highlight)).toBe(true);
  await expect(inset).toBeInViewport();
  await expect(inset).not.toHaveAttribute('inert');
  expect(await inset.evaluate((element) => [element.scrollLeft, element.scrollTop])).toEqual([
    0, 0,
  ]);
  expect(await scrolls.jsonValue()).toEqual([]);
  const header = await page.locator('[data-stacked-pane-header]').boundingBox();
  if (header === null) throw new Error('The stacked page has no header');
  expect(header.x).toBeGreaterThanOrEqual(0);
  expect(header.x + header.width).toBeLessThanOrEqual(PHONE.width);
});

test('reloading the empty page that plus opened on a phone leaves no empty page behind for Back', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'Notes', markdown: 'Buy flour.\n' }]);
  await page.goto('/#/Notes.md');
  await waitForActiveProviderSynced(page);
  const notes = page.getByLabel('Page content', { exact: true }).filter({ hasText: 'Buy flour.' });
  await page.getByRole('button', { name: 'New tab', exact: true }).tap();
  await expect(page.getByTestId('empty-editor-state')).toBeVisible();
  await expect(page).not.toHaveURL(/#/);
  await page.reload();
  await waitForActiveProviderSynced(page);
  await expect(notes).toBeVisible();
  await expect(page).toHaveURL(/#\/Notes\.md$/);

  await page.goBack();
  await expect(page).toHaveURL(/#\/Notes\.md$/);
  await expect(notes).toBeVisible();
});

test('spreading two fingers over a sentence zooms the page', async ({ page, api }) => {
  const sentence = 'Leave the bread to cool on a rack.';
  await api.seedDocs([{ name: 'Bread', markdown: sentence }]);
  await page.goto('/#/Bread.md');
  await waitForActiveProviderSynced(page);
  const line = page.getByLabel('Page content', { exact: true }).getByText(sentence);
  await expect(line).toBeInViewport();
  const y = await line.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return rect.top + rect.height / 2;
  });
  const session = await page.context().newCDPSession(page);
  for (let step = 0; step <= 9; step++) {
    await session.send('Input.dispatchTouchEvent', {
      type: step === 0 ? 'touchStart' : 'touchMove',
      touchPoints: [
        { id: 0, x: 150 - step * 12, y },
        { id: 1, x: 250 + step * 12, y },
      ],
    });
  }
  await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => page.evaluate(() => window.visualViewport?.scale)).toBeGreaterThan(1);
});
