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
  const sentence = `Delphinium${run} grows by the gate.`;
  const alex = { userId: `usr_a001${run}`, displayName: `Alex Rivera ${run}` };
  const namesake = { userId: `usr_b002${run}`, displayName: alex.displayName };
  const alexPages = Array.from({ length: 7 }, (_, index) => `alex-${index}-${run}.md`);
  const namesakePage = `namesake-${run}.md`;
  await api.seedDocs([
    { name: home, markdown: '# Start\n' },
    { name: sibling, markdown: '# Sibling\n\nMarigold.\n' },
    { name: handbook, markdown: `# Handbook\n\n${sentence}\n` },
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
