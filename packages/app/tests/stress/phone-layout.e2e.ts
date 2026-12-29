import type { Page } from '@playwright/test';
import { expect, test } from './_helpers/fixtures.ts';
import {
  blockMarker,
  caretVisible,
  expectReadingPlace,
  generateTallDoc,
  ownsItsCentre,
  scrollWysiwygBlockToTop,
  selectText,
  settleFrames,
} from './_helpers/index.ts';
import { waitForActiveProviderSynced } from './_helpers/provider.ts';

const PHONE = { width: 440, height: 763 } as const;

test.use({ hasTouch: true, isMobile: true, viewport: PHONE });

function keyboard(page: Page, height: number) {
  return page.evaluate((height) => {
    const viewport = window.visualViewport;
    if (!viewport) throw new Error('No visual viewport');
    if (height === window.innerHeight) {
      for (const key of ['height', 'offsetTop', 'pageTop']) Reflect.deleteProperty(viewport, key);
      document.documentElement.style.marginTop = '';
    } else Object.defineProperty(viewport, 'height', { configurable: true, value: height });
    viewport.dispatchEvent(new Event('resize'));
  }, height);
}

function panBy(page: Page, offset: number, measuresFrom: 'the page' | 'its visible part') {
  return page.evaluate(
    ({ offset, shifted }) => {
      const viewport = window.visualViewport;
      if (!viewport) throw new Error('No visual viewport');
      for (const key of ['offsetTop', 'pageTop']) {
        Object.defineProperty(viewport, key, { configurable: true, value: offset });
      }
      document.documentElement.style.marginTop = shifted ? `${-offset}px` : '';
      viewport.dispatchEvent(new Event('scroll'));
    },
    { offset, shifted: measuresFrom === 'its visible part' },
  );
}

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

  const stacked = page.locator('[data-doc-panel-stacked]');
  await editor.getByText('until they pop').tap({ position: { x: 5, y: 5 } });
  await page.keyboard.press('ControlOrMeta+End');
  await expect.poll(() => caretVisible(editor)).toBe(true);
  await settleFrames(page);
  await keyboard(page, 440);
  await settleFrames(page);
  await page.keyboard.type(' Then salt.');
  await expect(editor).toContainText('until they pop. Then salt.');
  await expect(editor).toBeFocused();
  await expect(stacked).toBeVisible();
  await expect(inset).not.toHaveAttribute('inert');
  await expect.poll(() => caretVisible(editor)).toBe(true);
  await keyboard(page, PHONE.height);
  await page.setViewportSize({ width: 568, height: 320 });
  await expect(stacked).toBeHidden();
  await settleFrames(page);
  await page.keyboard.type(' Then serve.');
  await expect(editor).toContainText('Then salt. Then serve.');
  await expect(inset).not.toHaveAttribute('inert');
  await expect.poll(() => caretVisible(editor)).toBe(true);
  await page.getByRole('button', { name: /Show panel/ }).tap();
  await expect(page.getByRole('button', { name: 'Back to editor' })).toBeFocused();
  await page.setViewportSize(PHONE);
  await expect(stacked).toBeVisible();
  await page.getByRole('button', { name: 'More actions' }).tap();
  await page.getByRole('menuitem', { name: 'Find and replace', exact: true }).tap();
  const find = page.getByTestId('find-replace-bar').getByRole('textbox', { name: 'Find' });
  await expect(find).toBeFocused();
  await settleFrames(page);
  await keyboard(page, 440);
  await settleFrames(page);
  await page.keyboard.type('salt');
  await expect(find).toHaveValue('salt');
  await expect(find).toBeFocused();
  await expect(stacked).toBeVisible();
  await page.keyboard.press('Escape');
  await keyboard(page, PHONE.height);

  await page.getByRole('button', { name: /Hide panel/ }).tap();
  await page.setViewportSize({ width: 568, height: 320 });
  await page.reload();
  await waitForActiveProviderSynced(page);
  await page.getByRole('button', { name: 'Open comment', exact: true }).tap();
  const message = card.getByText('Toast or roast?');
  await expect(message).toBeInViewport({ ratio: 1 });
  await expect.poll(() => ownsItsCentre(message)).toBe(true);
  const reply = card.getByRole('textbox', { name: 'Reply', exact: true });
  await reply.tap();
  await page.keyboard.type('Try');
  await page.setViewportSize(PHONE);
  await expect(page.locator('[data-doc-panel-stacked]')).toBeVisible();
  await page.keyboard.type(' both');
  await expect(reply).toHaveText('Try both');
  await page.setViewportSize({ width: 568, height: 320 });
  const back = page.getByRole('button', { name: 'Back to editor' });
  await expect(back).toBeVisible();
  await keyboard(page, 190);
  await expect(page.getByTestId('ask-ai-reopen-badge')).toBeVisible();
  await expect.poll(() => caretVisible(reply)).toBe(true);
  await page.keyboard.type(' ways');
  await expect(reply).toHaveText('Try both ways');
  await expect.poll(() => caretVisible(reply)).toBe(true);
  for (let line = 2; line <= 9; line++) {
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type(`Line ${line}`);
  }
  await keyboard(page, 320);
  await page.setViewportSize(PHONE);
  await expect(page.locator('[data-doc-panel-stacked]')).toBeVisible();
  await expect.poll(() => caretVisible(reply), 'nine lines, upright').toBe(true);
  await keyboard(page, 440);
  await expect.poll(() => caretVisible(reply), 'nine lines, upright, keyboard').toBe(true);
  await keyboard(page, PHONE.height);
  await page.setViewportSize({ width: 568, height: 320 });
  await expect(back).toBeVisible();
  await expect.poll(() => caretVisible(reply), 'nine lines, turned').toBe(true);
  await keyboard(page, 190);
  await expect.poll(() => caretVisible(reply), 'nine lines, turned, keyboard').toBe(true);
  await keyboard(page, 320);
  await back.tap();
  await expect.poll(() => ownsItsCentre(highlight)).toBe(true);

  await page.getByRole('button', { name: /Show panel/ }).tap();
  await reply.tap();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.type('.');
  await page.setViewportSize({ width: 844, height: 340 });
  await expect(page.locator('#doc-panel').getByRole('textbox', { name: 'Reply' })).toBeFocused();
  await expect.poll(() => caretVisible(reply), 'docked').toBe(true);
  const scrolled = await reply.evaluate((field) => {
    const body = field.closest('[data-slot="panel-body"]');
    if (body === null) throw new Error('The reply is not in a panel');
    const before = body.scrollTop;
    body.scrollTop -= 4;
    return before - body.scrollTop;
  });
  expect(scrolled).toBeGreaterThan(0);
  await settleFrames(page);
  await expect.poll(() => caretVisible(reply), 'docked, scrolled a little').toBe(true);
  await keyboard(page, 200);
  await expect.poll(() => caretVisible(reply), 'docked, keyboard').toBe(true);
  await expect(reply).toContainText('Line 9.');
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

test('turning a phone with a panel open leaves the keyboard in the field being written', async ({
  page,
  api,
}) => {
  await api.seedDocs([
    { name: 'Oven', markdown: 'Warm the bowl.\n\n```js title="Heat"\nheat()\n```\n' },
  ]);
  await page.goto('/#/Oven.md');
  await waitForActiveProviderSynced(page);
  const editor = page.getByLabel('Page content', { exact: true });
  const title = editor.getByRole('textbox', { name: 'Title', exact: true });
  const stacked = page.locator('[data-doc-panel-stacked]');
  await page.getByRole('button', { name: /Show panel/ }).tap();
  for (const [width, height, docked] of [
    [568, 320, false],
    [844, 390, true],
  ] as const) {
    for (const [field, target] of [
      [editor, editor.getByText('Warm')],
      [title, title],
    ] as const) {
      await expect(stacked).toBeVisible();
      await target.tap({ position: { x: 5, y: 5 } });
      await expect(field).toBeFocused();
      await page.keyboard.type(`${width}a`);
      await page.setViewportSize({ width, height });
      await expect(stacked).toBeHidden();
      await expect(page.locator('#doc-panel')).toBeVisible({ visible: docked });
      await settleFrames(page);
      await expect(field).toBeFocused();
      await page.keyboard.type('b');
      await expect(field).toContainText(`${width}ab`);
      await page.setViewportSize(PHONE);
      await expect(stacked).toBeVisible();
      await settleFrames(page);
      await expect(field).toBeFocused();
    }
  }

  await page.setViewportSize({ width: 568, height: 320 });
  await expect(stacked).toBeHidden();
  await page.getByRole('button', { name: /Show panel/ }).tap();
  const back = page.getByRole('button', { name: 'Back to editor' });
  await expect(back).toBeFocused();
  await back.tap();
  await page.setViewportSize(PHONE);
  await settleFrames(page);
  await expect(page.getByRole('button', { name: /Show panel/ })).toBeVisible();
  await expect(stacked).toBeHidden();

  const docked = page.locator('#doc-panel');
  await page.getByRole('button', { name: /Show panel/ }).tap();
  await expect(stacked).toBeVisible();
  await editor.getByText('Warm').tap({ position: { x: 5, y: 5 } });
  await expect(editor).toBeFocused();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(docked).toBeVisible();
  await expect(stacked).toBeHidden();
  await page.getByRole('button', { name: /Hide panel/ }).tap();
  await expect(docked).toBeHidden();
  await page.setViewportSize(PHONE);
  await expect(page.getByRole('button', { name: /Show panel/ })).toBeVisible();
  await settleFrames(page);
  await expect(stacked, 'closed while beside the page').toBeHidden();

  await page.getByRole('button', { name: /Show panel/ }).tap();
  await expect(stacked).toBeVisible();
  await editor.getByText('Warm').tap({ position: { x: 5, y: 5 } });
  await expect(editor).toBeFocused();
  await page.setViewportSize({ width: 568, height: 320 });
  await expect(stacked).toBeHidden();
  await page.getByRole('button', { name: /Show Files/ }).tap();
  const files = page.locator('[data-files-cover]');
  await expect(files).toBeVisible();
  await page.setViewportSize(PHONE);
  await settleFrames(page);
  await expect(stacked).toBeHidden();
  await files.locator('[data-files-back]').tap();
  await expect(files).toBeHidden();
  await expect(stacked, 'back after Files').toBeVisible();

  const tablet = { width: 600, height: 1000 };
  await page.setViewportSize(tablet);
  await editor.getByText('Warm').tap({ position: { x: 5, y: 5 } });
  await expect(editor).toBeFocused();
  await page.setViewportSize({ width: tablet.height, height: tablet.width });
  await expect(docked).toBeVisible();
  await expect(stacked).toBeHidden();
  await settleFrames(page);
  await page.setViewportSize(tablet);
  await expect(stacked, 'back on a tablet').toBeVisible();
  await settleFrames(page);
  await expect(stacked, 'still there on a tablet').toBeVisible();
  await expect(editor).toBeFocused();
});

for (const [name, block, line] of [
  ['heading', '## Supper', 'Supper'],
  [
    'callout title',
    '<Callout title="Soup for supper">\n\nWarm it.\n\n</Callout>',
    'Soup for supper',
  ],
] as const) {
  test(`the keyboard leaves a tapped ${name} in sight`, async ({ page, api }) => {
    const before = Array.from({ length: 8 }, (_, step) => `Step ${step + 1}`);
    await api.seedDocs([
      { name: 'Menu', markdown: [...before, block, 'Bring salt.'].join('\n\n') },
    ]);
    await page.goto('/#/Menu.md');
    await waitForActiveProviderSynced(page);
    const target = page.getByLabel('Page content', { exact: true }).getByText(line);
    await target.tap();
    await expect.poll(() => caretVisible(target)).toBe(true);
    await settleFrames(page);
    await keyboard(page, 440);
    await settleFrames(page);
    await expect.poll(() => caretVisible(target)).toBe(true);
  });
}

test('a word that the phone keyboard has not finished goes on in its place when turning leaves the page no height', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'Oven', markdown: 'Warm the bowl.\n\nSet the timer.\n' }]);
  await page.goto('/#/Oven.md');
  await waitForActiveProviderSynced(page);
  const editor = page.getByLabel('Page content', { exact: true });
  const line = editor.getByText('Set the timer.');
  const session = await page.context().newCDPSession(page);
  const underline = (text: string) =>
    session.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });

  await line.tap({ position: { x: 5, y: 5 } });
  await expect(editor).toBeFocused();
  await page.keyboard.press('End');
  for (const [height, word, written] of [
    [60, 'twice', 'Set the timer. twice'],
    [44, 'today', 'Set the timer. twice today'],
  ] as const) {
    await page.keyboard.type(' ');
    await underline(word.slice(0, 2));
    await page.setViewportSize({ width: 844, height });
    await settleFrames(page);
    await underline(word.slice(0, 4));
    await underline(word);
    await session.send('Input.insertText', { text: word });
    await page.setViewportSize(PHONE);
    await settleFrames(page);
    await expect(editor).toBeFocused();
    await expect(line).toHaveText(written);
  }
  await page.keyboard.type(' again');
  await expect(line).toHaveText('Set the timer. twice today again');
});

test('a short window keeps the last line in view and respects manual Ask choices', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'Orders', markdown: 'Apples\n\nOranges\n\nPears\n\nPlums' }]);
  await page.goto('/#/Orders.md');
  await waitForActiveProviderSynced(page);
  const editor = page.getByLabel('Page content', { exact: true });
  const collapse = page.getByTestId('ask-ai-collapse');
  const reopen = page.getByTestId('ask-ai-reopen-badge');
  await expect(collapse).toBeVisible();
  await editor.getByText('Plums').tap();
  await page.keyboard.press('End');
  const lastLine = editor.getByText('Plums');
  const lineTop = () => lastLine.evaluate((el) => el.getBoundingClientRect().top);
  await page.setViewportSize({ ...PHONE, height: 300 });
  await expect
    .poll(async () => {
      const top = await page
        .getByTestId('bottom-composer')
        .evaluate((el) => el.getBoundingClientRect().top);
      return (await lineTop()) < top;
    })
    .toBe(true);
  const beforeFold = await lineTop();
  await page.setViewportSize({ ...PHONE, height: 280 });
  await expect(reopen).toBeVisible();
  await editor.evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations().map((animation) => animation.finished));
  });
  expect(await lineTop()).toBeLessThanOrEqual(beforeFold + 1);

  const low = { width: 852, height: 170 };
  await page.setViewportSize(low);
  await expect(reopen).toBeInViewport();
  await expect(collapse).toBeHidden();
  await expect.poll(() => caretVisible(editor)).toBe(true);
  await page.keyboard.type(' and grapes');
  await expect(editor).toContainText('Plums and grapes');
  await expect.poll(() => caretVisible(editor)).toBe(true);
  await page.setViewportSize(PHONE);
  await expect(collapse).toBeVisible();
  await expect(editor).toBeFocused();
  await collapse.tap();
  await page.setViewportSize(low);
  await page.setViewportSize(PHONE);
  await expect(reopen).toBeVisible();
  await reopen.tap();
  await editor.getByText('Apples').tap();
  await page.setViewportSize(low);
  await expect(collapse).toBeVisible();

  await page.reload();
  await waitForActiveProviderSynced(page);
  await expect(collapse).toBeHidden();
  await reopen.tap();
  await expect(collapse).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Ask AI', exact: true })).toBeFocused();
});

test('a keyboard that shrinks only the visual viewport leaves the page or Ask ready for typing', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'List', markdown: 'Flour\n\nButter\n\nMilk\n\nEggs' }]);
  await page.goto('/#/List.md');
  await waitForActiveProviderSynced(page);
  const editor = page.getByLabel('Page content', { exact: true });
  const ask = page.getByRole('textbox', { name: 'Ask AI', exact: true });
  const appTop = () =>
    page.locator('[data-app-main]').evaluate((el) => el.getBoundingClientRect().top);
  const topBefore = await appTop();
  await ask.tap();
  await page.keyboard.type('How much');
  await keyboard(page, 240);
  await expect
    .poll(() => ask.evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(240);
  await page.keyboard.type(' flour?');
  await expect(ask).toBeFocused();
  await expect(ask).toHaveText('How much flour?');
  await keyboard(page, PHONE.height);
  await editor.getByText('Eggs').tap();
  await expect.poll(() => caretVisible(editor)).toBe(true);
  await settleFrames(page);
  await keyboard(page, 180);
  await expect(page.getByTestId('ask-ai-reopen-badge')).toBeVisible();
  await expect
    .poll(() => editor.getByText('Eggs').evaluate((el) => el.getBoundingClientRect().bottom))
    .toBeLessThanOrEqual(180);
  for (const [measuresFrom, visibleTop] of [
    ['the page', 260],
    ['its visible part', 0],
  ] as const) {
    await panBy(page, 260, measuresFrom);
    await expect.poll(appTop, measuresFrom).toBe(visibleTop);
    await expect
      .poll(async () => {
        const box = await editor.getByText('Eggs').boundingBox();
        return box !== null && box.y >= visibleTop && box.y + box.height <= visibleTop + 180;
      }, measuresFrom)
      .toBe(true);
  }
  await keyboard(page, PHONE.height);
  await expect(ask).toHaveText('How much flour?');
  await expect(editor).toBeFocused();
  await expect.poll(appTop).toBe(topBefore);
});

for (const position of ['above', 'below', 'in sight'] as const) {
  test(`resizing with the cursor ${position} keeps the reading place or the visible line`, async ({
    page,
    api,
  }) => {
    const { markdown } = generateTallDoc({ blockCount: 120 });
    await api.seedDocs([{ name: 'Reading', markdown }]);
    await page.goto('/#/Reading.md');
    await waitForActiveProviderSynced(page);
    const editor = page.getByLabel('Page content', { exact: true });
    await editor.getByText(blockMarker(0)).tap();
    await page.keyboard.press(position === 'above' ? 'ControlOrMeta+Home' : 'ControlOrMeta+End');
    await expect.poll(() => caretVisible(editor)).toBe(true);
    const middle = blockMarker(60);
    if (position !== 'in sight') await scrollWysiwygBlockToTop(page, middle);

    const check = async (when: string, folded: boolean) => {
      await expect(
        page.getByTestId(folded ? 'ask-ai-reopen-badge' : 'ask-ai-collapse'),
      ).toBeVisible();
      if (position === 'in sight') {
        await expect.poll(() => caretVisible(editor), { message: when }).toBe(true);
      } else {
        await expectReadingPlace(page, { block: middle, top: 0 }, when);
      }
    };
    await check('before resizing', false);
    await settleFrames(page);
    await keyboard(page, 240);
    await check('keyboard up', true);
    await keyboard(page, PHONE.height);
    await check('keyboard down', false);
    for (const [width, height, folded] of [
      [568, 320, false],
      [PHONE.width, PHONE.height, false],
      [852, 245, true],
      [PHONE.width, PHONE.height, false],
      [PHONE.width, 212, true],
      [PHONE.width, PHONE.height, false],
    ] as const) {
      await page.setViewportSize({ width, height });
      await check(`${width} × ${height}`, folded);
    }

    if (position !== 'in sight') return;
    await scrollWysiwygBlockToTop(page, middle);
    await page.setViewportSize({ width: 852, height: 245 });
    await expect(page.getByTestId('ask-ai-reopen-badge')).toBeVisible();
    const { top, bottom } = await page
      .getByTestId('editor-scroll-container')
      .evaluate((el) => el.getBoundingClientRect().toJSON());
    await page.touchscreen.tap(300, Math.max(top, bottom - 14));
    await expect.poll(() => caretVisible(editor)).toBe(true);
    await settleFrames(page);
    await page.setViewportSize({ width: 852, height: 320 });
    await check('a line at the end of a low page when Ask AI comes back', false);
  });
}

test('a panel being read returns below the page unless closed while sideways', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'Route', markdown: '# Trail\n\nStop by the lake.' }]);
  await page.goto('/#/Route.md');
  await waitForActiveProviderSynced(page);
  const stacked = page.locator('[data-doc-panel-stacked]');
  const docked = page.locator('#doc-panel');
  const sideways = { width: 852, height: 393 };
  await page.getByRole('button', { name: /Show panel/ }).tap();
  await stacked.getByRole('tab', { name: 'Comments' }).tap();
  await page.setViewportSize(sideways);
  await expect(docked).toBeVisible();
  await expect(docked.getByRole('tab', { name: 'Comments', selected: true })).toBeVisible();
  await page.setViewportSize(PHONE);
  await expect(stacked.getByRole('tab', { name: 'Comments', selected: true })).toBeVisible();
  await page.setViewportSize(sideways);
  await expect(docked).toBeVisible();
  await page.getByRole('button', { name: /Hide panel/ }).tap();
  await expect(docked).toBeHidden();
  await page.setViewportSize(PHONE);
  await settleFrames(page);
  await expect(page.getByRole('button', { name: /Show panel/ })).toBeVisible();
  await expect(stacked).toBeHidden();
});

test('an unfinished word in a reply survives moving beside the page and back', async ({
  page,
  api,
}) => {
  await api.seedDocs([{ name: 'Bread', markdown: 'Slice the loaf.' }]);
  await page.goto('/#/Bread.md');
  await waitForActiveProviderSynced(page);
  await expect(page.getByLabel('Page content', { exact: true })).toContainText('Slice the loaf.');
  await selectText(page, 'the loaf');
  await page.getByTestId('comment-bubble-button').tap();
  await page
    .getByRole('textbox', { name: /add a comment/i })
    .last()
    .tap();
  await page.keyboard.type('When?');
  await page.getByRole('button', { name: 'Add Comment (Enter)' }).tap();
  const card = page.locator('[data-comment-thread-card]:not([data-outbox-card])');
  await card.getByText('When?').tap();
  const reply = card.getByRole('textbox', { name: 'Reply', exact: true });
  await reply.tap();
  await page.keyboard.type('After ');
  const session = await page.context().newCDPSession(page);
  const compose = (text: string) =>
    session.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await compose('co');
  await page.setViewportSize({ width: 852, height: 400 });
  await expect(page.locator('#doc-panel')).toBeVisible();
  await expect(page.locator('[data-doc-panel-cover]')).toBeHidden();
  await expect(page.locator('#doc-panel').getByRole('textbox', { name: 'Reply' })).toBeFocused();
  await compose('cool');
  await expect(reply).toHaveText('After cool');
  await page.setViewportSize({ width: PHONE.width, height: 400 });
  await expect(
    page
      .locator('[data-doc-panel-cover]:not([data-doc-panel-stacked])')
      .getByRole('textbox', { name: 'Reply' }),
  ).toBeFocused();
  await page.setViewportSize(PHONE);
  await expect(
    page.locator('[data-doc-panel-stacked]').getByRole('textbox', { name: 'Reply' }),
  ).toBeFocused();
  await session.send('Input.insertText', { text: 'cooling' });
  await expect(reply).toHaveText('After cooling');
});
