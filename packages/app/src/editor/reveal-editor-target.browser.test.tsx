import { findQuoteRange } from '@inkeep/openknowledge-core/comments/anchor-search';
import { afterEach, assert, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { scrollAnchorIntoView } from '@/comments/scroll-to-anchor';
import { openPropertyPage } from './extensions/property-page.test-helper';
import { startHeadingLanding } from './heading-landing';
import { __resetScrollRestoreCoordination } from './scroll-restore-coordination';

const path = 'garden.md';
const guide = `<Tabs>
  <Tab label="Outside">
    In the garden.
  </Tab>
  <Tab label="Inside">
    <Accordion title="Containers">

    <details>
    <summary>Care</summary>

    ## Watering

    Keep the soil moist.[^tip]

    </details>

    </Accordion>
  </Tab>
</Tabs>

[^tip]: Check daily.
`;

afterEach(__resetScrollRestoreCoordination);

async function openGuide() {
  const { editor, saved } = openPropertyPage(path, guide, (content) => (
    <div style={{ height: 300, overflow: 'auto' }} data-testid="editor-scroll-container">
      <div style={{ height: 900 }} />
      {content}
      <div style={{ height: 900 }} />
    </div>
  ));
  await expect
    .element(page.getByRole('tab', { name: 'Outside' }))
    .toHaveAttribute('aria-selected', 'true');
  const pane = page.getByTestId('editor-scroll-container').element();
  const target = page.getByText('Watering', { exact: true }).element();
  assert(pane instanceof HTMLElement && target instanceof HTMLElement);
  return { editor, saved, pane, target };
}

test.each(['deep-link', 'outline'] as const)(
  '%s navigation opens nested sections and lands at the heading without editing the page',
  async (seam) => {
    const { editor, saved, pane, target } = await openGuide();
    const before = saved();
    startHeadingLanding(path, target, pane, editor.view.dom, seam);
    await expect.element(target).toBeInViewport();
    expect(saved()).toBe(before);
  },
);

test('a comment opens the tab and sections containing its passage before scrolling', async () => {
  const { editor } = await openGuide();
  scrollAnchorIntoView(editor, (doc) => findQuoteRange(doc, 'Keep the soil moist.'), path);
  await expect
    .element(page.getByRole('paragraph').filter({ hasText: 'Keep the soil moist.' }))
    .toBeInViewport();
});

test('a footnote takes the reader back to a citation in a folded tab', async () => {
  await openGuide();
  await page.getByRole('link', { name: 'Back to reference' }).click();
  await expect.element(page.getByRole('link', { name: '[tip]' })).toBeInViewport();
});

test('the back arrow of a footnote opens the tab of the citation the reader came from', async () => {
  openPropertyPage(
    path,
    `<Tabs>
  <Tab label="Sowing">
    Sow shallow.[^depth]
  </Tab>
  <Tab label="Planting">
    Plant deeper.[^depth]
  </Tab>
</Tabs>

[^depth]: Twice the size of the seed.
`,
  );
  const planting = page.getByRole('tab', { name: 'Planting' });
  await planting.click();
  await page.getByRole('link', { name: '[depth]' }).click();
  await page.getByRole('tab', { name: 'Sowing' }).click();
  await expect.element(planting).toHaveAttribute('aria-selected', 'false');

  await userEvent.click(page.getByRole('link', { name: 'Back to reference' }));

  await expect.element(planting).toHaveAttribute('aria-selected', 'true');
  await expect.element(page.getByRole('link', { name: '[depth]' })).toBeInViewport();
});
