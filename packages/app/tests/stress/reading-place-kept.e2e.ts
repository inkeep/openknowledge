import type { Locator, Page } from '@playwright/test';
import { expect, settleFrames, test, toggleMode, waitForActiveProviderSynced } from './_helpers';

const TEXT = 'Words that fill a paragraph while someone reads further down. '.repeat(10);
const SECTIONS = Array.from(
  { length: 16 },
  (_, index) => `## Section ${index + 1}\n\n${TEXT}\n\n${TEXT}`,
).join('\n\n');
const addedAbove = (paragraphs: number) =>
  Array(paragraphs).fill(`Added above. ${TEXT}`).join('\n\n');
const READING = 'Section 5';

const scrollHeight = (scroller: Locator) => scroller.evaluate((element) => element.scrollHeight);
const placeOnScreen = (text: Locator) =>
  text.evaluate((element) => element.getBoundingClientRect().top);

async function restingPlace(page: Page, text: Locator): Promise<number> {
  let place = Number.NaN;
  await expect(async () => {
    place = await placeOnScreen(text);
    await settleFrames(page);
    expect(await placeOnScreen(text)).toBe(place);
  }).toPass({ timeout: 15_000 });
  return place;
}

for (const { name, mode, line, paragraphs, caret } of [
  { name: 'wysiwyg', mode: 'wysiwyg', line: '.ProseMirror h2', paragraphs: 4, caret: false },
  { name: 'wysiwyg-caret', mode: 'wysiwyg', line: '.ProseMirror h2', paragraphs: 4, caret: true },
  { name: 'source', mode: 'source', line: '.cm-line', paragraphs: 4, caret: false },
  { name: 'source-caret', mode: 'source', line: '.cm-line', paragraphs: 24, caret: true },
] as const) {
  test(`what you are reading stays put when an agent writes above it (${name})`, async ({
    page,
    api,
  }) => {
    const documentPath = `reading-place-${name}`;
    await api.seedDocs([{ name: documentPath, markdown: `# Long page\n\n${SECTIONS}` }]);
    await page.goto(`/#/${documentPath}.md`);
    await waitForActiveProviderSynced(page);
    if (mode === 'source') await toggleMode(page, 'source');
    const scroller = page.getByTestId('editor-scroll-container').filter({ hasText: READING });
    const reading = scroller.locator(line, { hasText: new RegExp(`${READING}$`) });

    await scroller.hover();
    await expect(async () => {
      await page.mouse.wheel(0, 200);
      await expect(reading).toBeInViewport({ ratio: 1, timeout: 500 });
    }).toPass({ timeout: 30_000 });
    if (caret) {
      await reading.evaluate((element) => element.scrollIntoView({ block: 'start' }));
      await reading.click();
    }
    const placeBefore = await restingPlace(page, reading);
    const heightBefore = await scrollHeight(scroller);

    await api.replaceDoc(documentPath, `# Long page\n\n${addedAbove(paragraphs)}\n\n${SECTIONS}`);

    await expect.poll(() => scrollHeight(scroller)).toBeGreaterThan(heightBefore + 200);
    await expect
      .poll(async () => Math.abs((await placeOnScreen(reading)) - placeBefore))
      .toBeLessThanOrEqual(1);
  });
}
