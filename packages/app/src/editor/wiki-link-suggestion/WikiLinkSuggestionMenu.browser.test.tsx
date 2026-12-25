import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { type WikiLinkSuggestionItem, wikiLinkItemKey } from '../extensions/wiki-link-suggestion';
import { suggestionMenuProps } from '../suggestion-menu/suggestion-menu-props.test-helper';
import { WikiLinkSuggestionMenu } from './WikiLinkSuggestionMenu';

withAppStylesheet();

const LONG = 'specs/2026-06-22-some-very-long-feature-name-with-a-wrapped-path';

function showMenu(items: WikiLinkSuggestionItem[], active = 0) {
  renderWithI18n(
    <WikiLinkSuggestionMenu {...suggestionMenuProps(items, wikiLinkItemKey, { active })} />,
  );
}

test.each<[string, WikiLinkSuggestionItem]>([
  [`${LONG}/SPEC`, { kind: 'page', documentPath: `${LONG}/SPEC`, title: 'SPEC' }],
  [
    `${LONG}/diagram.png`,
    {
      kind: 'asset',
      target: `/${LONG}/diagram.png`,
      path: `${LONG}/diagram.png`,
      title: 'diagram.png',
    },
  ],
  [
    `${LONG}/new-doc.md`,
    {
      kind: 'create',
      documentPath: `${LONG}/new-doc`,
      title: 'new doc',
      actionLabel: 'Insert unresolved link "new doc"',
    },
  ],
])('a long path can be read to its end: %s', async (path, item) => {
  showMenu([item]);
  const label = page.getByText(path, { exact: true });
  await expect.element(label).toBeVisible();
  await document.fonts.ready;
  const { scrollWidth, clientWidth, scrollHeight, clientHeight } = label.element();
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
  expect(scrollHeight).toBeLessThanOrEqual(clientHeight);
});

test('two pages with one title are told apart by their files, also by a screen reader', async () => {
  showMenu(
    ['plan.md', 'plan.mdx'].map((documentPath) => ({ kind: 'page', documentPath, title: 'Plan' })),
    1,
  );
  await expect.element(page.getByText('plan.md', { exact: true })).toBeVisible();
  await expect.element(page.getByText('plan.mdx', { exact: true })).toBeVisible();
  await expect
    .element(page.getByRole('option', { selected: true }))
    .toHaveAccessibleName(/plan\.mdx/);
});

test('a heading shows its level, and no result says so', async () => {
  showMenu([
    { kind: 'anchor', documentPath: 'notes', level: 2, text: 'A heading', slug: 'a-heading' },
  ]);
  await expect.element(page.getByRole('option')).toHaveTextContent('H2A heading');
  showMenu([]);
  await expect.element(page.getByText('No pages found')).toBeVisible();
});
