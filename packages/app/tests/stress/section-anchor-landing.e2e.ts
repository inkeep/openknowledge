import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, landingMarkCount, test, waitForLandingSettled } from './_helpers';

const DELAYED_IMAGE_URL = 'https://example.test/section-late.svg';

const CLOCK_PAUSE_LEAD_MS = 60_000;
const FRAME_MS = 16;
const HELD_IMAGE_MS = 1100;
const SETTLED_MS = 500;

type ClockedWindow = Window & { browserPerformance: Performance };

async function stopClockKeepingLandingMarks(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as ClockedWindow).browserPerformance = performance;
  });
  await page.clock.install({ time: Date.now() - CLOCK_PAUSE_LEAD_MS });
  await page.addInitScript(() => {
    const { browserPerformance } = window as unknown as ClockedWindow;
    performance.measure = browserPerformance.measure.bind(browserPerformance);
    performance.getEntriesByName = browserPerformance.getEntriesByName.bind(browserPerformance);
  });
  await page.clock.pauseAt(Date.now());
}

const PARAGRAPH = 'Synthetic paragraph for cold visual section landing. '.repeat(18);
const LONG_DOCUMENT = [
  '---',
  'title: Long section links',
  '---',
  '',
  ...Array.from({ length: 50 }, (_, index) => [
    `## Heading ${index + 1}`,
    '',
    PARAGRAPH,
    '',
    PARAGRAPH,
    '',
  ]).flat(),
].join('\n');

async function stableHeadingTop(page: Page, selector: string): Promise<number> {
  const top = await page.evaluate(async (headingSelector) => {
    const deadline = performance.now() + 5000;
    let previous: number | null = null;
    let stableFrames = 0;
    while (stableFrames < 3) {
      if (performance.now() > deadline) throw new Error('Section heading geometry did not settle');
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      const heading = document.querySelector(headingSelector);
      if (!heading) throw new Error('Section heading disappeared before geometry settled');
      const current = heading.getBoundingClientRect().top;
      stableFrames = previous !== null && Math.abs(current - previous) < 1 ? stableFrames + 1 : 0;
      previous = current;
    }
    return previous;
  }, selector);
  if (top === null) throw new Error('No settled heading geometry was observed');
  return top;
}

test('cold and warm section navigation settles on a long visual document without layout priming', async ({
  page,
  api,
}) => {
  const documentPath = `section-landing-${randomUUID().slice(0, 8)}`;
  await api.seedDocs([{ name: documentPath, markdown: LONG_DOCUMENT }]);
  await page.goto(`/#/${documentPath}.md#heading-35`);
  await page.waitForFunction(() => Boolean(window.__activeProvider?.isSynced));
  await expect(page.locator('.ProseMirror #heading-35')).toBeAttached();
  const cold = await waitForLandingSettled(page, { since: 0 });
  expect(cold.kind).toBe('land');
  expect(Math.abs(cold.delta)).toBeLessThanOrEqual(2);
  const coldTop = await stableHeadingTop(page, '.ProseMirror #heading-35');
  expect(coldTop).toBeGreaterThan(80);
  expect(coldTop).toBeLessThan(150);
  const beforeFirstHeading = await landingMarkCount(page);
  await page
    .locator('#panel-outline')
    .getByRole('button', { name: 'Heading 1', exact: true })
    .click();
  const firstHeading = await waitForLandingSettled(page, { since: beforeFirstHeading });
  expect(firstHeading.kind).toBe('land');
  expect(Math.abs(firstHeading.delta)).toBeLessThanOrEqual(2);
  const since = await landingMarkCount(page);
  await page
    .locator('#panel-outline')
    .getByRole('button', { name: 'Heading 35', exact: true })
    .click();
  const warm = await waitForLandingSettled(page, { since });
  expect(warm.kind).toBe('land');
  expect(Math.abs(warm.delta)).toBeLessThanOrEqual(2);
  const warmTop = await stableHeadingTop(page, '.ProseMirror #heading-35');
  expect(warmTop).toBeGreaterThan(80);
  expect(warmTop).toBeLessThan(150);
});

for (const { interrupt, error } of [
  { interrupt: null, error: false },
  { interrupt: null, error: true },
  { interrupt: 'wheel', error: false },
  { interrupt: 'touchstart', error: false },
  { interrupt: 'keydown', error: false },
] as const) {
  test(`a delayed image ${error ? 'error' : 'load'} settles the duplicate section link unless interrupted by ${interrupt ?? 'nothing'}`, async ({
    page,
    api,
  }) => {
    const documentPath = `section-media-${randomUUID().slice(0, 8)}`;
    const { promise: ready, resolve: release } = Promise.withResolvers<void>();
    await page.route('**/section-late.svg', async (route) => {
      await ready;
      await route.fulfill({
        status: error ? 404 : 200,
        contentType: 'image/svg+xml',
        body: error
          ? 'not an image'
          : '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000"><rect width="800" height="1000" fill="teal"/></svg>',
      });
    });
    try {
      await page.addInitScript(() => {
        document.addEventListener(
          'error',
          (event) => {
            if (event.target instanceof HTMLImageElement)
              document.documentElement.dataset.sectionImageError = 'true';
          },
          true,
        );
      });
      await stopClockKeepingLandingMarks(page);
      await api.seedDocs([
        {
          name: documentPath,
          markdown: [
            '# Same',
            '',
            `![Synthetic delayed image](${DELAYED_IMAGE_URL})`,
            '',
            '## Same',
            '',
            ...Array.from({ length: 15 }, () => [PARAGRAPH, '']).flat(),
          ].join('\n'),
        },
      ]);
      await page.goto(`/#/${documentPath}.md#same-1`);
      const target = page.locator('.ProseMirror #same-1');
      const image = page.locator('.ProseMirror img:not(.ProseMirror-separator)');
      await expect
        .poll(
          async () => {
            await page.clock.runFor(FRAME_MS);
            return [await target.count(), await image.count()];
          },
          { intervals: [1] },
        )
        .toEqual([1, 1]);
      const readableMarks = await page.evaluate(() => {
        performance.measure('landing-mark-control');
        return performance.getEntriesByName('landing-mark-control').length;
      });
      expect(readableMarks).toBe(1);
      await page.clock.runFor(HELD_IMAGE_MS);
      expect(await image.evaluate((element: HTMLImageElement) => element.complete)).toBe(false);
      expect(await landingMarkCount(page)).toBe(0);
      const scroller = page.locator('[data-testid="editor-scroll-container"]').first();
      if (interrupt) {
        await scroller.dispatchEvent(
          interrupt,
          interrupt === 'keydown' ? { key: 'Home' } : { deltaY: -500 },
        );
        await scroller.evaluate((element) => {
          element.scrollTop = 0;
        });
      }
      release();
      await expect
        .poll(() => image.evaluate((element: HTMLImageElement) => element.complete))
        .toBe(true);
      if (error)
        await expect(page.locator('html')).toHaveAttribute('data-section-image-error', 'true');
      await page.clock.runFor(SETTLED_MS);
      await page.clock.resume();
      if (interrupt) {
        await stableHeadingTop(page, '.ProseMirror #same-1');
        expect(await landingMarkCount(page)).toBe(0);
        expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0);
        expect(
          await target.evaluate((element) => element.getBoundingClientRect().top),
        ).toBeGreaterThan(500);
      } else {
        const outcome = await waitForLandingSettled(page, { since: 0 });
        expect(outcome.kind).toBe('land');
        expect(Math.abs(outcome.delta)).toBeLessThanOrEqual(2);
        const top = await stableHeadingTop(page, '.ProseMirror #same-1');
        expect(top).toBeGreaterThan(80);
        expect(top).toBeLessThan(150);
      }
    } finally {
      release();
      await page.unrouteAll({ behavior: 'wait' });
    }
  });
}
