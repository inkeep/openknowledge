import type { Locator, Page } from '@playwright/test';
import {
  expect,
  landingMarkCount,
  settleFrames,
  test,
  toggleMode,
  waitForActiveProviderSynced,
  waitForLandingSettled,
} from './_helpers';
import { brainFileActions } from './_helpers/brain-mutation-requests.ts';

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
    const places = await text.evaluate(async (element) => {
      const tops: number[] = [];
      while (tops.length < 5) {
        tops.push(element.getBoundingClientRect().top);
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      return tops;
    });
    [place = Number.NaN] = places;
    await settleFrames(page);
    expect([...places, await placeOnScreen(text)]).toEqual(Array(6).fill(place));
  }).toPass({ timeout: 15_000 });
  return place;
}

async function leave(page: Page) {
  await page.goto('about:blank');
  await page.close();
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

for (const mode of ['wysiwyg', 'source'] as const) {
  const heading = (tab: Page, name = READING) =>
    tab.locator(mode === 'source' ? '.source-editor .cm-line' : '.ProseMirror h2', {
      hasText: new RegExp(`${name}$`),
    });

  async function readAndLeave(page: Page, route: string): Promise<number> {
    await page.goto(route);
    await waitForActiveProviderSynced(page);
    if (mode === 'source') {
      await page.getByRole('heading', { name: READING, exact: true }).click();
      const since = await landingMarkCount(page);
      await toggleMode(page, 'source');
      await waitForLandingSettled(page, { since });
      await expect(heading(page)).toBeInViewport();
    }
    await heading(page).evaluate((element) => element.scrollIntoView({ block: 'start' }));
    await expect(heading(page)).toBeInViewport();
    const place = await restingPlace(page, heading(page));
    await leave(page);
    return place;
  }

  test(`reopening a closed tab follows the heading past new text above it (${mode})`, async ({
    api,
    context,
    page,
  }) => {
    const name = `reopen-reading-place-${mode}`;
    const route = `/#/${name}.md`;
    await api.seedDocs([{ name, markdown: `# Long page\n\n${SECTIONS}` }]);
    const before = await readAndLeave(page, route);

    await api.patchDoc(name, '## Section 1\n', `${addedAbove(8)}\n\n## Section 1\n`);
    const reopened = await context.newPage();
    await reopened.goto(route);
    await waitForActiveProviderSynced(reopened);
    await expect(heading(reopened)).toBeInViewport();
    await expect
      .poll(async () => Math.abs((await placeOnScreen(heading(reopened))) - before))
      .toBeLessThan(2);

    const linked = await context.newPage();
    await linked.goto(`${route}#section-12`);
    await waitForActiveProviderSynced(linked);
    await expect(heading(linked, 'Section 12')).toBeInViewport();
    await restingPlace(linked, heading(linked, 'Section 12'));
    await expect(heading(linked, 'Section 12')).toBeInViewport();
  });

  test(`a letter after renaming a reopened page changes nothing until one clicks into it (${mode})`, async ({
    api,
    context,
    page,
  }) => {
    const name = `rename-reading-place-${mode}`;
    const renamed = `renamed-reading-place-${mode}`;
    const text = (tab: Page) =>
      tab.evaluate(() => window.__activeProvider?.document?.getText('source').toString());
    await api.seedDocs([{ name, markdown: `# Long page\n\n${SECTIONS}` }]);
    await readAndLeave(page, `/#/${name}.md`);
    const reopened = await context.newPage();
    await reopened.goto(`/#/${name}.md`);
    await waitForActiveProviderSynced(reopened);
    await expect(heading(reopened)).toBeInViewport();
    const before = await restingPlace(reopened, heading(reopened));
    const written = await text(reopened);

    await reopened
      .getByRole('treeitem', { name: `${name}.md`, exact: true })
      .click({ button: 'right' });
    await reopened.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    const field = reopened.getByRole('textbox', { name: new RegExp(`rename ${name}`, 'i') });
    await field.fill(renamed);
    await field.press('Enter');
    await expect(reopened.locator(`[data-ok-activity-host="${renamed}.md"]`)).toBeVisible();
    await waitForActiveProviderSynced(reopened);
    await expect(
      reopened.getByRole('treeitem', { name: `${renamed}.md`, exact: true }),
    ).toBeFocused();
    await expect(heading(reopened)).toBeInViewport();
    await restingPlace(reopened, heading(reopened));
    await reopened.keyboard.press('x');
    await settleFrames(reopened);

    expect(await text(reopened)).toBe(written);
    const place = await restingPlace(reopened, heading(reopened));
    expect(Math.abs(place - before)).toBeLessThan(2);

    await heading(reopened).click();
    await reopened.keyboard.press('End');
    await reopened.keyboard.type('!');
    await expect
      .poll(() => text(reopened))
      .toBe(written?.replace(`## ${READING}\n`, `## ${READING}!\n`));
  });
}

test('a replacement page opens at the same fraction of the way down', async ({
  api,
  context,
  page,
}) => {
  const name = 'replacement-reading-place';
  const route = `/#/${name}.md`;
  const fraction = (tab: Page) =>
    tab
      .getByTestId('editor-scroll-container')
      .evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight));
  await api.seedDocs([{ name, markdown: `# Long page\n\n${SECTIONS}` }]);
  await page.goto(route);
  await waitForActiveProviderSynced(page);
  const heading = page.getByRole('heading', { name: READING, exact: true });
  await heading.evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await restingPlace(page, heading);
  await page.getByTestId('editor-scroll-container').evaluate((el) => {
    el.scrollTop += 1;
  });
  await page.evaluate((testId) => {
    addEventListener('pagehide', () => {
      const el = document.querySelector(`[data-testid="${testId}"]`);
      if (el)
        localStorage.setItem('left-at', `${el.scrollTop / (el.scrollHeight - el.clientHeight)}`);
    });
  }, 'editor-scroll-container');
  await leave(page);
  await api.replaceDoc(name, `# New page\n\n${addedAbove(20)}`);
  const reopened = await context.newPage();
  await reopened.goto(route);
  await waitForActiveProviderSynced(reopened);
  await expect(reopened.getByText('Added above.', { exact: false }).first()).toBeAttached();
  const leftAt = Number(await reopened.evaluate(() => localStorage.getItem('left-at')));
  expect(leftAt).toBeGreaterThan(0);
  await expect.poll(() => fraction(reopened)).toBeCloseTo(leftAt, 2);
});

test('a moved page keeps its place and a new page at its old address starts at the top', async ({
  api,
  context,
  page,
  workerServer,
}) => {
  const name = 'weekly-plan';
  const fromPath = `${name}.md`;
  const toPath = 'last-week.md';
  const section = (tab: Page) => tab.getByRole('heading', { name: READING, exact: true });
  await api.seedDocs([{ name, markdown: `# Last week\n\n${SECTIONS}` }]);
  await page.goto(`/#/${fromPath}`);
  await waitForActiveProviderSynced(page);
  await section(page).evaluate((el) => el.scrollIntoView({ block: 'start' }));
  const before = await restingPlace(page, section(page));
  await leave(page);

  const moved = await brainFileActions(workerServer.baseURL).move({
    kind: 'file',
    fromPath,
    toPath,
  });
  expect(moved.status).toBe(200);
  await api.createPage(fromPath);
  await api.replaceDoc(name, `# This week\n\n${SECTIONS}`);

  const fresh = await context.newPage();
  await fresh.goto(`/#/${fromPath}`);
  await waitForActiveProviderSynced(fresh);
  const title = fresh.getByRole('heading', { name: 'This week', exact: true });
  await restingPlace(fresh, title);
  await expect.soft(title).toBeInViewport();

  const archive = await context.newPage();
  await archive.goto(`/#/${toPath}`);
  await waitForActiveProviderSynced(archive);
  await expect
    .poll(async () => Math.abs((await placeOnScreen(section(archive))) - before))
    .toBeLessThan(2);
});
