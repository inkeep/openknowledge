import { randomUUID } from 'node:crypto';
import { commentMentionToken } from '@inkeep/openknowledge-core/comments-api';
import type { Page } from '@playwright/test';
import { expect, test } from './_helpers';

test.use({ locale: 'en-US' });

async function indexedPaths(page: Page, query: string): Promise<string[] | 'building'> {
  const response = await page.request.fetch('/v1/brains/local/search', {
    headers: { 'openknowledge-connection-type': 'browser' },
    method: 'QUERY',
    data: { query, intent: 'full_text', ranking: 'relevance', scopes: ['content'], limit: 20 },
  });
  if (response.status() === 503) {
    const { data } = (await response.json()) as { data?: { reason?: string } };
    if (data?.reason === 'index_building') return 'building';
  }
  expect(response.status()).toBe(200);
  const { items } = (await response.json()) as { items: { path: string }[] };
  return items.map(({ path }) => path).sort();
}

test('search opens the exact page whose text matches, reopens it from recents after a reload, and lists the pages that mention a picked person', async ({
  page,
  api,
}) => {
  const run = randomUUID().slice(0, 8);
  const home = `search-home-${run}.md`;
  const sibling = `notes-${run}/handbook.md`;
  const handbook = `notes-${run}/handbook.md.md`;
  const beds = 'The path runs between the flower beds.\n\n'.repeat(80);
  const sentence = `Delphinium${run} grows by the gate.`;
  const alex = { userId: `usr_a001${run}`, displayName: `Alex Rivera ${run}` };
  const namesake = { userId: `usr_b002${run}`, displayName: alex.displayName };
  const alexPages = Array.from({ length: 7 }, (_, index) => `alex-${index}-${run}.md`);
  const namesakePage = `namesake-${run}.md`;
  await api.seedDocs([
    { name: home, markdown: '# Start\n' },
    { name: sibling, markdown: '# Sibling\n\nMarigold.\n' },
    { name: handbook, markdown: `# Handbook\n\n${beds}${sentence}\n\n${beds}` },
    { name: namesakePage, markdown: `Ask <@${namesake.userId}> about the launch.\n` },
    ...alexPages.map((name) => ({
      name,
      markdown: `Ask <@${alex.userId}> about the launch.\n`,
    })),
  ]);
  await page.route('**/v1/local/comments/mention-candidates*', (route) =>
    route.fulfill({
      json: {
        items: [alex, namesake].map((person) => ({
          ...person,
          email: null,
          mentionToken: commentMentionToken(person.userId),
        })),
        nextCursor: null,
        people: [alex, namesake].map((person) => ({ ...person, removed: false })),
        peopleComplete: true,
      },
    }),
  );
  await expect.poll(() => indexedPaths(page, `Delphinium${run}`)).toEqual([handbook]);
  await expect.poll(() => indexedPaths(page, alex.userId)).toEqual(alexPages);

  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const input = palette.getByRole('combobox');
  const openPalette = () =>
    page
      .getByRole('banner')
      .getByRole('button', { name: /^Search(\s|$)/ })
      .click();

  await page.goto(`/#/${home}`);
  await openPalette();
  await input.fill(home);
  await expect(palette.getByTestId(`command-palette-nav-file-${home}`)).toBeVisible();
  await expect(palette.getByText(/^Search matches file names, .*page contents\./)).toBeVisible();
  await input.fill(`Delphinium${run}`);
  await palette.getByRole('option').filter({ hasText: sentence }).click();
  await expect(page).toHaveURL((url) => url.hash === `#/${handbook}`);
  await expect(page.getByText(sentence, { exact: true })).toBeVisible();
  await expect(page.getByText(sentence, { exact: true })).toBeInViewport({ ratio: 1 });
  const marked = page
    .getByRole('textbox', { name: 'Page content' })
    .locator('.ok-find-match-active');
  await expect(marked).toHaveText(`Delphinium${run}`);
  await page.keyboard.press('ArrowRight');
  await expect(marked).toHaveCount(0);

  await page.goto(`/#/${home}`);
  await page.reload();
  await openPalette();
  await expect(input).toHaveValue('');
  await palette
    .getByRole('group', { name: 'Recently opened' })
    .getByTestId(`command-palette-nav-file-${handbook}`)
    .click();
  await expect(page).toHaveURL((url) => url.hash === `#/${handbook}`);
  await expect(page.getByText(sentence, { exact: true })).toBeVisible();

  await expect.poll(() => indexedPaths(page, `gate delphinium${run}`)).toEqual([handbook]);
  await openPalette();
  await input.fill(`gate delphinium${run}`);
  await palette.getByRole('option').filter({ hasText: sentence }).click();
  await expect(marked).toHaveText(`Delphinium${run}`);
  await expect(marked).toBeInViewport();

  await openPalette();
  await input.fill(`@${alex.displayName}`);
  await expect(palette.getByTestId(`command-palette-mention-${namesake.userId}`)).toBeVisible();
  await palette.getByTestId(`command-palette-mention-${alex.userId}`).click();
  const mentioning = palette.getByTestId(/^command-palette-mention-doc-/);
  await expect(mentioning).toHaveCount(alexPages.length);
  await expect(mentioning.filter({ hasText: namesakePage })).toHaveCount(0);
  await palette.getByTestId(`command-palette-mention-doc-${alexPages[3]}`).click();
  await expect(page).toHaveURL((url) => url.hash === `#/${alexPages[3]}`);
});

async function holdSearchModule(page: Page) {
  const loading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route('**/CommandPalette.tsx*', async (route) => {
    loading.resolve();
    await release.promise;
    await route.continue();
  });
  return { loading: loading.promise, release: release.resolve };
}

test('typing while search loads leaves the page alone and keeps the whole query', async ({
  page,
  api,
}) => {
  const name = `schedule-${randomUUID()}.md`;
  const sentence = 'Depart at noon.';
  const target = `City café-${randomUUID()}.md`;
  await api.seedDocs([
    { name, markdown: sentence },
    { name: target, markdown: '# Menu' },
  ]);
  const { loading, release } = await holdSearchModule(page);
  await page.goto(`/#/${name}`);
  const editor = page.getByRole('textbox', { name: 'Page content' });
  await editor.getByText(sentence).click();
  await expect(editor).toBeFocused();
  const focusReturns = await editor.evaluateHandle((element) => {
    let count = 0;
    element.addEventListener('focus', () => count++);
    return () => count;
  });
  await page.keyboard.press('ControlOrMeta+k');
  await loading;
  await page.keyboard.type('City cafx');
  await page.keyboard.press('Backspace');
  await page.keyboard.insertText('é');
  release();

  const input = page
    .getByRole('dialog', { name: 'Workspace Command Palette' })
    .getByRole('combobox');
  await expect(page.getByTestId(`command-palette-nav-file-${target}`)).toBeVisible();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('City café');
  expect(await focusReturns.evaluate((count) => count())).toBe(0);
  await page.keyboard.press('Escape');
  await expect(editor).toBeFocused();
  expect(await focusReturns.evaluate((count) => count())).toBe(1);
  expect(await editor.textContent()).toBe(sentence);
});

test('cancelling while search loads drops the draft, and the next search opens its page', async ({
  page,
  api,
}) => {
  const home = `outline-${randomUUID()}.md`;
  const target = `harbor-${randomUUID().slice(0, 8)}.md`;
  await api.seedDocs([
    { name: home, markdown: 'Itinerary' },
    { name: target, markdown: 'Pier' },
  ]);
  const { loading, release } = await holdSearchModule(page);
  await page.goto(`/#/${home}`);
  const editor = page.getByRole('textbox', { name: 'Page content' });
  await editor.getByText('Itinerary').click();
  await page.keyboard.press('ControlOrMeta+p');
  await loading;
  await page.keyboard.type('discard');
  await page.keyboard.press('ControlOrMeta+p');
  await expect(editor).toBeFocused();
  expect(await editor.textContent()).toBe('Itinerary');
  await page.keyboard.press('ControlOrMeta+k');
  await page.keyboard.type(target);
  release();
  await expect(page.getByTestId(`command-palette-nav-file-${target}`)).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL((url) => url.hash === `#/${target}`);
});
