import { randomUUID } from 'node:crypto';
import type { Locator, Page } from '@playwright/test';
import { fadeLengths } from '../foundation/scroll-fade.test-helper';
import { type ApiHelpers, expect, test } from './_helpers';

const OPENING_HEADING = 'Opening section 1';
const LATER_HEADING = 'Later section 1';
const READING_HEADING = 'Opening section 10';
const PARAGRAPH = 'Reading continues through this section. '.repeat(12).trim();
const SECTION_COUNT = 32;
const MARKDOWN = ['Opening', 'Later']
  .flatMap((part) =>
    Array.from(
      { length: SECTION_COUNT },
      (_, index) => `## ${part} section ${index + 1}\n\n${PARAGRAPH}\n\n${PARAGRAPH}`,
    ),
  )
  .join('\n\n');

test.use({ viewport: { width: 1440, height: 850 }, locale: 'en-US' });

async function openDocumentWithOutline(page: Page, api: ApiHelpers) {
  const name = `reading-outline-${randomUUID()}`;
  await api.seedDocs([{ name, markdown: MARKDOWN }]);
  await page.goto(`/#/${name}.md`);

  const editor = page.getByTestId('editor-scroll-container').filter({ visible: true });
  const outline = page.getByRole('navigation', { name: 'Document outline' });
  const currentHeading = outline.locator('button[aria-current="location"]');
  const laterHeading = outline.getByRole('button', { name: LATER_HEADING, exact: true });

  await expect(
    editor.getByRole('heading', { name: OPENING_HEADING, exact: true }),
  ).toBeInViewport();
  await expect(editor.getByRole('heading', { name: /^(Opening|Later) section / })).toHaveCount(
    SECTION_COUNT * 2,
  );
  await expect(currentHeading).toHaveText(OPENING_HEADING);
  await expect(currentHeading).toBeInViewport();
  await expect(laterHeading).toBeAttached();
  await expect(
    laterHeading,
    'the outline must start with later sections clipped',
  ).not.toBeInViewport();

  return { name, editor, outline, currentHeading };
}

async function wheelThrough(page: Page, scrollport: Locator, share = 1) {
  await scrollport.hover();
  const scroll = await scrollport.evaluateHandle((element) => {
    const position = {
      before: element.scrollTop,
      after: element.scrollTop,
      extent: element.scrollHeight,
    };
    element.addEventListener(
      'scrollend',
      () => {
        position.after = element.scrollTop;
      },
      { once: true },
    );
    return position;
  });
  try {
    await page.mouse.wheel(0, await scroll.evaluate(({ extent }, part) => extent * part, share));
    await expect
      .poll(
        () =>
          scroll.evaluate(({ before, after }, part) => (after - before) * Math.sign(part), share),
        {
          message: 'the wheel gesture must complete a scroll in its target pane',
        },
      )
      .toBeGreaterThan(0);
  } finally {
    await scroll.dispose();
  }
}

async function placementInUnfadedOutline(row: Locator) {
  const { mask, top, bottom, scrollportTop, scrollportBottom } = await row.evaluate((element) => {
    const scrollport = element.closest<HTMLElement>('[data-slot="panel-body"]');
    if (!scrollport) throw new Error('the row is outside the outline scrollport');
    const { top, bottom } = element.getBoundingClientRect();
    const scrollportTop = scrollport.getBoundingClientRect().top + scrollport.clientTop;
    return {
      mask: getComputedStyle(scrollport).maskImage,
      top,
      bottom,
      scrollportTop,
      scrollportBottom: scrollportTop + scrollport.clientHeight,
    };
  });
  const { top: topFade = 0, bottom: bottomFade = 0 } = fadeLengths(mask);
  if (topFade + bottomFade === 0) return `the outline fades at neither edge: ${mask}`;
  const unfadedTop = scrollportTop + topFade;
  const unfadedBottom = scrollportBottom - bottomFade;
  if (top >= unfadedTop && bottom <= unfadedBottom) return 'inside the unfaded band';
  return `row ${top}-${bottom} against unfaded band ${unfadedTop}-${unfadedBottom} (mask ${mask})`;
}

test('reveals the current outline heading when the reader scrolls the document', async ({
  page,
  api,
}) => {
  const { editor, currentHeading } = await openDocumentWithOutline(page, api);

  await wheelThrough(page, editor);

  await expect(currentHeading).toHaveText(/^Later section /);
  await expect(
    currentHeading,
    'the current heading should be in view in the outline',
  ).toBeInViewport();
  await expect
    .poll(() => placementInUnfadedOutline(currentHeading), {
      message: 'the revealed heading must sit clear of the outline fade mask',
    })
    .toBe('inside the unfaded band');
});

test('brings the current outline heading back into view when the reader scrolls back up', async ({
  page,
  api,
}) => {
  const { editor, outline, currentHeading } = await openDocumentWithOutline(page, api);
  const outlineScrollport = page.locator('#panel-outline [data-slot="panel-body"]');

  await wheelThrough(page, editor);
  await expect(currentHeading).toHaveText(/^Later section /);
  await expect(currentHeading).toBeInViewport();
  await expect(
    outline.getByRole('button', { name: LATER_HEADING, exact: true }),
  ).not.toBeInViewport();
  const headingBelow = await currentHeading.innerText();
  const outlinePosition = await outlineScrollport.evaluate((element) => element.scrollTop);

  await wheelThrough(page, editor, -0.5);

  await expect(currentHeading).not.toHaveText(headingBelow);
  await expect
    .poll(() => placementInUnfadedOutline(currentHeading), {
      message: 'the heading the reader returned to must come back clear of the outline fade mask',
    })
    .toBe('inside the unfaded band');
  const rowOffset = await currentHeading.evaluate((element) => {
    const scrollport = element.closest<HTMLElement>('[data-slot="panel-body"]');
    if (!scrollport) return Number.NaN;
    const scrollportTop = scrollport.getBoundingClientRect().top + scrollport.clientTop;
    return element.getBoundingClientRect().top - scrollportTop + scrollport.scrollTop;
  });
  expect(
    rowOffset,
    'the heading the reader returned to must have been above the outline window',
  ).toBeLessThan(outlinePosition);
});

test('lets the reader browse the outline independently of the document', async ({ page, api }) => {
  const { editor, currentHeading } = await openDocumentWithOutline(page, api);
  const outlineScrollport = page.locator('#panel-outline [data-slot="panel-body"]');
  const editorPosition = await editor.evaluate((element) => element.scrollTop);
  const documentUrl = page.url();

  await wheelThrough(page, outlineScrollport);

  await expect(currentHeading).toHaveText(OPENING_HEADING);
  await expect(currentHeading).not.toBeInViewport();
  await expect(editor).toHaveJSProperty('scrollTop', editorPosition);
  await expect(page).toHaveURL(documentUrl);
});

test('keeps the outline where the reader left it when headings change above the current one', async ({
  page,
  api,
}) => {
  const { name, editor, outline, currentHeading } = await openDocumentWithOutline(page, api);
  const outlineScrollport = page.locator('#panel-outline [data-slot="panel-body"]');
  const readingRows = outline.getByRole('button', { name: READING_HEADING, exact: true });
  const readingHeadings = editor.getByRole('heading', { name: READING_HEADING, exact: true });
  const outlineScrollTop = () => outlineScrollport.evaluate((element) => element.scrollTop);

  await readingRows.click();
  await expect(readingHeadings).toBeInViewport();
  await expect(currentHeading).toHaveText(READING_HEADING);
  await wheelThrough(page, outlineScrollport, 0.5);
  await expect(currentHeading).not.toBeInViewport();
  const outlinePosition = await outlineScrollTop();

  await api.replaceDoc(name, `## ${READING_HEADING}\n\n${MARKDOWN}`);

  await expect(readingHeadings).toHaveCount(2);
  await expect(readingRows).toHaveCount(2);
  await expect(
    readingRows.nth(1),
    'the reader must still be in the same section after the other writer added a heading above it',
  ).toHaveAttribute('aria-current', 'location');
  expect(
    await outlineScrollTop(),
    'the outline must stay where the reader left it when a heading like the current one is added above it',
  ).toBe(outlinePosition);

  await api.replaceDoc(name, MARKDOWN);

  await expect(readingHeadings).toHaveCount(1);
  await expect(readingRows).toHaveCount(1);
  await expect(
    readingRows,
    'the reader must still be in the same section after the other writer removed the heading above it',
  ).toHaveAttribute('aria-current', 'location');
  expect(
    await outlineScrollTop(),
    'the outline must stay where the reader left it when that heading is removed again',
  ).toBe(outlinePosition);
  await expect(currentHeading).not.toBeInViewport();
});
