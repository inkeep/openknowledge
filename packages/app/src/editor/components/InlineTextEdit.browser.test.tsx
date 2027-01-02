import { describe, expect, test, vi } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { pasteShopPrice } from '@/lib/paste-raised-figures.test-helper';
import { toast } from '@/lib/toast';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { openMarkdownPage } from '../open-markdown-page.test-helper';

const titleField = page.getByRole('textbox', { name: 'Title' });
const tabField = page.getByRole('textbox', { name: 'Tab label' });
const after = page.getByText('After.');
const CHANGED = 'This component changed. Try again.';
const REMOVED = 'This component was removed.';

function shownTitles() {
  return shownNotices().map(({ title }) => title);
}

async function replaceText(field: Locator, text: string) {
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  await userEvent.keyboard(text === '' ? '{Backspace}' : text);
}

function hidePage() {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  visibility.mockRestore();
}

const LEAVES = [
  ['beforeunload', () => window.dispatchEvent(new Event('beforeunload'))],
  ['pagehide', () => window.dispatchEvent(new PageTransitionEvent('pagehide'))],
  ['visibilitychange', hidePage],
] as const;

function detailsOf(title: string): HTMLDetailsElement {
  const details = page.getByText(title).element().closest('details');
  if (!details) throw new Error(`"${title}" is not in a <details>`);
  return details;
}

const TITLES = `<Callout type="note" title="Old title">
Body line.
</Callout>

> [!TIP] Old tip
>
> Tip body.

\`\`\`ts title="old.ts"
const a = 1;
\`\`\`

<Callout type="note">
Plain body.
</Callout>

After.
`;

test('a title typed in its header is saved in that title and nowhere else, and a page that takes no edits offers no field', async () => {
  const { editor, saved, stopTakingEdits } = openMarkdownPage(TITLES);
  let expected = TITLES;
  for (const [nth, from, to] of [
    [0, 'Old title', 'New title'],
    [1, 'Old tip', 'New tip'],
    [2, 'old.ts', 'new.ts'],
  ] as const) {
    const title = titleField.nth(nth);
    await expect.element(title).toHaveTextContent(from);
    await title.click();
    await replaceText(title, to);
    await userEvent.keyboard('{Enter}');

    expected = expected.replace(from, to);
    expect(saved()).toBe(expected);
    await expect.element(title).toHaveTextContent(to);
    expect(editor.view.hasFocus()).toBe(true);
  }

  await titleField.nth(3).click();
  await replaceText(titleField.nth(3), 'Fresh title');
  await after.click();

  expect(saved()).toBe(
    expected.replace('type="note">\nPlain', 'type="note" title="Fresh title">\nPlain'),
  );

  stopTakingEdits();
  await expect.element(titleField).toHaveLength(0);
  for (const title of ['New title', 'New tip', 'new.ts', 'Fresh title'])
    await expect.element(page.getByText(title, { exact: true })).toBeVisible();
});

test('a picture without text cannot clear the selected title', async () => {
  openMarkdownPage(TITLES);
  const title = titleField.nth(0);
  await title.click();
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File(['image'], 'coast.png', { type: 'image/png' }));
  const paste = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
  title.element().dispatchEvent(paste);
  expect(paste.defaultPrevented).toBe(true);
});

test('a shop price pasted into a title keeps its small raised cents and the spaces around it, and one Undo takes it out', async () => {
  const markdown = '> [!NOTE] Setuptoday\n> Fee\n\nAfter.\n';
  const { saved } = openMarkdownPage(markdown);
  await titleField.click();
  await userEvent.keyboard('{Home}{ArrowRight>5/}');
  const paste = () =>
    pasteShopPrice(titleField.element(), '<b>&nbsp;29<sup>99 €</sup>&nbsp;</b>', ' 2999 € ');
  paste();
  await expect.element(titleField).toHaveTextContent('Setup 29⁹⁹ € today');

  await userEvent.keyboard('{ControlOrMeta>}z{/ControlOrMeta}');
  expect(titleField.element().textContent).toBe('Setuptoday');

  paste();
  await userEvent.keyboard('{Enter}');
  expect(saved()).toBe('> [!NOTE] Setup 29⁹⁹ € today\n> Fee\n\nAfter.\n');
});

test('Escape puts a title back, and an emptied one is removed or, where a title is required, put back', async () => {
  const markdown = `<Callout type="note" title="Old title">
Body line.
</Callout>

<Accordion title="Old heading" defaultOpen>
Inside.
</Accordion>

After.
`;
  const { editor, saved } = openMarkdownPage(markdown);
  await titleField.click();
  await replaceText(titleField, 'Discarded');
  await userEvent.keyboard('{Escape}');

  await expect.element(titleField).toHaveTextContent('Old title');
  expect(editor.view.hasFocus()).toBe(true);
  expect(saved()).toBe(markdown);

  await titleField.click();
  await replaceText(titleField, '');
  await userEvent.keyboard('{Enter}');

  const withoutTitle = markdown.replace(' title="Old title"', '');
  expect(saved()).toBe(withoutTitle);
  await expect.element(titleField).toHaveTextContent('');

  for (const finish of [() => userEvent.keyboard('{Enter}'), () => after.click()]) {
    await page.getByText('Old heading').dblClick();
    await replaceText(titleField.nth(1), '');
    await finish();
    await expect.element(page.getByText('Old heading')).toBeVisible();
    expect(saved()).toBe(withoutTitle);
  }
});

test('leaving a title untouched keeps the one another writer gave it meanwhile', async () => {
  const markdown = '<Callout type="note" title="Old title">\nBody line.\n</Callout>\n\nAfter.\n';
  const { saved, anotherWriterSaves } = openMarkdownPage(markdown);
  await titleField.click();
  await expect.element(titleField).toHaveFocus();

  const fromWriter = markdown.replace('Old title', 'Their title');
  anotherWriterSaves(fromWriter);
  await expect.element(titleField).toHaveFocus();
  await expect.element(titleField).toHaveTextContent('Old title');
  await after.click();

  await expect.element(titleField).toHaveTextContent('Their title');
  expect(saved()).toBe(fromWriter);
});

test.each(LEAVES)(
  'a title is saved with the cursor still in it each time the page sends %s',
  async (_signal, leave) => {
    const markdown = '> [!NOTE] Old tip\n> Tip body.\n\nAfter.\n';
    const { saved } = openMarkdownPage(markdown);
    await titleField.click();
    await replaceText(titleField, 'New');
    expect(saved()).toBe(markdown);

    leave();
    expect(saved()).toBe(markdown.replace('Old tip', 'New'));

    await userEvent.keyboard(' tip');
    leave();
    expect(saved()).toBe(markdown.replace('Old tip', 'New tip'));

    await replaceText(titleField, 'Old tip');
    await userEvent.keyboard('{Enter}');
    expect(saved()).toBe(markdown);
  },
);

test('hiding the page writes no title for the name that stands in for a missing one', async () => {
  const markdown = '<Accordion defaultOpen>\nInside.\n</Accordion>\n\nAfter.\n';
  const { saved } = openMarkdownPage(markdown);
  await page.getByText('Accordion', { exact: true }).dblClick();
  await expect.element(titleField).toHaveFocus();
  await expect.element(titleField).toHaveTextContent('Accordion');

  hidePage();

  expect(saved()).toBe(markdown);
});

test('a title that is emptied to be typed anew keeps its name and its field when the page is hidden', async () => {
  const markdown = '```ts title="old.ts"\nconst a = 1;\n```\n\nAfter.\n';
  const { saved } = openMarkdownPage(markdown);
  await titleField.click();
  await replaceText(titleField, '');

  hidePage();
  expect(saved()).toBe(markdown);

  await userEvent.keyboard('new.ts{Enter}');
  expect(saved()).toBe(markdown.replace('old.ts', 'new.ts'));
});

test.each([
  ['before', () => {}],
  ['after', hidePage],
])(
  'the title another writer gave %s ours was saved on the way stays when the page is hidden, and Enter decides for ours',
  async (_when, leaveFirst) => {
    const { saved, anotherWriterSaves } = openMarkdownPage(
      '> [!NOTE] Old tip\n> Tip body.\n\nAfter.\n',
    );
    await titleField.click();
    await replaceText(titleField, 'Ours');
    leaveFirst();
    const theirs = '> [!WARNING] Shutdown\n> Stop all servers.\n\nAfter.\n';
    anotherWriterSaves(theirs);
    await expect.element(page.getByText('Stop all servers.')).toBeVisible();

    hidePage();
    expect(saved()).toBe(theirs);

    await userEvent.keyboard('{Enter}');
    expect(saved()).toBe(theirs.replace('Shutdown', 'Ours'));
  },
);

test('a title that was saved when its window lost the cursor stays as another writer puts it back', async () => {
  const markdown = '> [!NOTE] Old tip\n> Tip body.\n\nAfter.\n';
  const { saved, anotherWriterSaves } = openMarkdownPage(markdown);
  await titleField.click();
  await replaceText(titleField, 'Ours');
  titleField.element().dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
  expect(saved()).toBe(markdown.replace('Old tip', 'Ours'));
  const theirs = markdown.replace('Tip body', 'Their body');
  anotherWriterSaves(theirs);
  await expect.element(page.getByText('Their body.')).toBeVisible();

  hidePage();

  expect(saved()).toBe(theirs);
});

test('a click on a collapsible title opens and closes it, and a double click edits it as it was', async () => {
  const markdown = `<Accordion title="Old heading" description="Old note">
Inside.
</Accordion>

<Callout type="note" title="Old title" collapsible>
Body line.
</Callout>

After.
`;
  const { saved } = openMarkdownPage(markdown);
  await expect.element(page.getByText('Old heading')).toBeVisible();
  const accordion = detailsOf('Old heading');
  const callout = detailsOf('Old title');
  expect([accordion.open, callout.open]).toEqual([false, true]);

  await page.getByText('Old heading').click();
  await page.getByText('Old title').click();
  expect([accordion.open, callout.open]).toEqual([true, false]);
  await expect.element(titleField).not.toBeInTheDocument();
  expect(saved()).toBe(markdown);

  await page.getByText('Old heading').dblClick();
  await expect.element(titleField).toHaveFocus();
  await userEvent.keyboard('New heading{Enter}');
  await page.getByText('Old note').dblClick();
  await expect.element(page.getByRole('textbox', { name: 'Description' })).toHaveFocus();
  await userEvent.keyboard('New note{Enter}');
  await page.getByText('Old title').dblClick();
  await expect.element(titleField).toHaveFocus();
  await userEvent.keyboard('New title{Enter}');

  expect(saved()).toBe(markdown.replaceAll('Old', 'New'));
  expect([accordion.open, callout.open]).toEqual([true, false]);
});

test('a double click on a title of an Accordion group edits it and leaves the open one open', async () => {
  const markdown = `<Accordion title="First" name="faq" defaultOpen>
One.
</Accordion>

<Accordion title="Second" name="faq">
Two.
</Accordion>

After.
`;
  const { saved } = openMarkdownPage(markdown);
  await expect.element(page.getByText('One.')).toBeVisible();
  const first = detailsOf('First');
  const second = detailsOf('Second');
  const closedTop = second.getBoundingClientRect().top;

  await page.getByText('Second').dblClick({ force: true, position: { x: 8, y: 8 } });
  await expect.element(titleField).toHaveFocus();
  await userEvent.keyboard('Renamed{Enter}');

  const renamed = markdown.replace('"Second"', '"Renamed"');
  expect(saved()).toBe(renamed);
  expect([first.open, second.open]).toEqual([true, false]);
  expect(second.getBoundingClientRect().top).toBe(closedTop);

  await userEvent.keyboard('Z');
  expect(saved()).toBe(renamed.replace('After.', 'ZAfter.'));
});

test('typing goes on right after the block whose title Enter closed, and never in hidden code', async () => {
  const markdown = `- item

  <Callout type="note" title="Listed title">
    Body line.
  </Callout>

- next

<Callout type="note" title="Old title">
Body line.
</Callout>

<Accordion title="Next">
Inside.
</Accordion>

\`\`\`html title="old.html" preview
<p>Hi</p>
\`\`\`

<Accordion title="Last">
Inside.
</Accordion>

\`\`\`ts title="old.ts"
const a = 1;
\`\`\`
`;
  const { editor, saved } = openMarkdownPage(markdown);
  await titleField.nth(0).click();
  await replaceText(titleField.nth(0), 'New listed title');
  await userEvent.keyboard('{Enter}Z');
  let expected = markdown.replace('Listed title', 'New listed title').replace('- next', '- Znext');
  await expect.poll(saved).toBe(expected);

  await titleField.nth(1).click();
  await replaceText(titleField.nth(1), 'New title');
  await userEvent.keyboard('{Enter}Z');
  expected = expected
    .replace('Old title', 'New title')
    .replace('</Callout>\n\n<Accordion', '</Callout>\n\nZ\n\n<Accordion');
  await expect.poll(saved).toBe(expected);

  await titleField.nth(2).click();
  await replaceText(titleField.nth(2), 'new.html');
  await userEvent.keyboard('{Enter}');
  expected = expected.replace('old.html', 'new.html');
  expect(saved()).toBe(expected);
  expect(editor.view.hasFocus()).toBe(false);

  await titleField.nth(3).click();
  await replaceText(titleField.nth(3), 'new.ts');
  await userEvent.keyboard('{Enter}Z');
  await expect
    .poll(saved)
    .toBe(expected.replace('old.ts', 'new.ts').replace('const a = 1;', 'const a = 1;Z'));
});

interface TabSeed {
  readonly label: string;
  readonly body: string;
}

function tabsPage(tabs: readonly TabSeed[], last = 'After.'): string {
  const blocks = tabs.map(({ label, body }) => `<Tab label="${label}">\n\n${body}\n\n</Tab>`);
  return `<Tabs>\n${blocks.join('\n\n')}\n</Tabs>\n\n${last}\n`;
}

const FIRST = { label: 'First', body: 'One.' };
const SECOND = { label: 'Second', body: 'Two.' };
const THIRD = { label: 'Third', body: 'Three.' };

const pills = page.getByRole('tablist').getByRole('tab');

function tab(name: string) {
  return page.getByRole('tab', { name, exact: true });
}

test('a double click on a tab renames it where the page takes edits, and a single click only shows it', async () => {
  const { saved, stopTakingEdits } = openMarkdownPage(tabsPage([FIRST, SECOND]));
  await tab('Second').click();
  await tab('Second').click();
  await expect.element(tab('Second')).toHaveAttribute('aria-selected', 'true');
  await expect.element(tabField).not.toBeInTheDocument();

  await tab('Second').dblClick();
  await expect.element(tabField).toHaveFocus();
  expect(document.querySelector('[data-prop-panel]')).toBeNull();
  await emulateForcedColors('light');
  expect(getComputedStyle(tabField.element()).outlineStyle).toBe('solid');
  await userEvent.keyboard('Renamd{ArrowLeft}e{Enter}');

  expect(saved()).toBe(tabsPage([FIRST, { ...SECOND, label: 'Renamed' }]));
  await expect.element(tab('Renamed')).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('Z');
  expect(saved()).toBe(tabsPage([FIRST, { ...SECOND, label: 'Renamed' }], 'ZAfter.'));

  stopTakingEdits();
  await expect.element(page.getByRole('button', { name: 'Add tab' })).not.toBeInTheDocument();
  await tab('First').dblClick();
  await expect.element(tab('First')).toHaveAttribute('aria-selected', 'true');
  await expect.element(tabField).not.toBeInTheDocument();
});

test('a click on another tab during a rename keeps the new label and shows that tab', async () => {
  const { saved } = openMarkdownPage(tabsPage([FIRST, SECOND]));
  await tab('First').dblClick();
  await expect.element(tabField).toHaveFocus();
  await userEvent.keyboard('Renamed');

  await tab('Second').click();

  await expect.element(tabField).not.toBeInTheDocument();
  expect(saved()).toBe(tabsPage([{ ...FIRST, label: 'Renamed' }, SECOND]));
  await expect.element(tab('Second')).toHaveAttribute('aria-selected', 'true');
  await expect.element(tab('Renamed')).toHaveAttribute('aria-selected', 'false');
});

test('a tab name is saved when the page is hidden, and typing goes on in it', async () => {
  const { saved } = openMarkdownPage(tabsPage([FIRST, SECOND]));
  await tab('First').dblClick();
  await expect.element(tabField).toHaveFocus();
  await userEvent.keyboard('Re');

  hidePage();
  expect(saved()).toBe(tabsPage([{ ...FIRST, label: 'Re' }, SECOND]));

  await userEvent.keyboard('named{Enter}');
  expect(saved()).toBe(tabsPage([{ ...FIRST, label: 'Renamed' }, SECOND]));
});

function shownLabels(): (string | null)[] {
  return [...document.querySelectorAll('.tab-panel')].map((panel) =>
    panel.getAttribute('data-tab-label'),
  );
}

const tabProperties = page.getByRole('dialog', { name: 'Tab Properties' });
const labelProperty = tabProperties.getByRole('textbox', { name: 'Label' });

async function openTabProperties(label: string) {
  await tab(label).click();
  await expect.element(tab(label)).toHaveAttribute('aria-selected', 'true');
  await page.getByRole('tabpanel', { name: label, exact: true }).getByRole('paragraph').hover();
  await page.getByRole('button', { name: 'Tab properties' }).click();
  await expect.element(labelProperty).toHaveValue(label);
}

describe('while another writer changes the same Tabs block', () => {
  test('a tab rename stays on its own tab as tabs come and go around it', async () => {
    const mine = { label: 'Tab', body: 'Mine.' };
    const twin = { label: 'Tab', body: 'Twin.' };
    const [one, two, three] = ['One.', 'Two.', 'Three.'].map((body) => ({ label: 'Tab', body }));
    const { editor, saved, anotherWriterSaves } = openMarkdownPage(tabsPage([mine, twin]));
    await pills.nth(0).dblClick();
    await expect.element(tabField).toHaveFocus();
    await userEvent.keyboard('Renamed');

    for (const [tabs, last] of [
      [[one, two, mine, twin], 'After.'],
      [[two, mine, twin], 'After.'],
      [[three, two, mine, twin], 'After.'],
      [[three, two, mine, twin, one], 'Later.'],
    ] as const) {
      anotherWriterSaves(tabsPage(tabs, last));
      await expect.poll(shownLabels).toHaveLength(tabs.length);
      await expect.element(tabField).toHaveFocus();
      await expect.element(tabField).toHaveTextContent('Renamed');
      expect([...document.querySelectorAll('.tabs-strip-pill')].indexOf(tabField.element())).toBe(
        tabs.indexOf(mine),
      );
    }
    await userEvent.keyboard('{Enter}');

    expect(saved()).toBe(
      tabsPage([three, two, { ...mine, label: 'Renamed' }, twin, one], 'Later.'),
    );
    await expect.element(tab('Renamed')).toHaveAttribute('aria-selected', 'true');
    expect(editor.view.hasFocus()).toBe(true);
    expect(shownTitles()).toEqual([]);
  });

  test('a tab rename gives way when its own tab was rewritten, relabeled or removed', async () => {
    const { editor, saved, anotherWriterSaves } = openMarkdownPage(
      tabsPage([FIRST, SECOND, THIRD]),
    );
    const rewritten = { ...SECOND, body: 'Rewritten.' };
    const relabeled = { ...rewritten, label: 'Theirs' };
    const nextRewritten = { ...THIRD, body: 'Rewritten.' };
    for (const { from, tabs, notice } of [
      { from: SECOND, tabs: [FIRST, rewritten, THIRD], notice: CHANGED },
      { from: rewritten, tabs: [FIRST, relabeled, THIRD], notice: CHANGED },
      { from: relabeled, tabs: [FIRST, nextRewritten], notice: CHANGED },
      { from: nextRewritten, tabs: [FIRST], notice: REMOVED },
    ]) {
      await tab(from.label).dblClick();
      await expect.element(tabField).toHaveFocus();
      await userEvent.keyboard('Renamed');

      anotherWriterSaves(tabsPage(tabs));

      await expect.poll(shownTitles).toEqual([notice]);
      await expect.element(tabField).not.toBeInTheDocument();
      expect(shownLabels()).toEqual(tabs.map(({ label }) => label));
      expect(editor.view.hasFocus()).toBe(true);
      expect(saved()).toBe(tabsPage(tabs));
      toast.clearAll();
    }
  });

  test('a tab rename that was saved on the way gives way to the name another writer gives it then', async () => {
    const { saved, anotherWriterSaves } = openMarkdownPage(tabsPage([FIRST, SECOND]));
    await tab('First').dblClick();
    await expect.element(tabField).toHaveFocus();
    await userEvent.keyboard('Re');
    hidePage();
    expect(saved()).toBe(tabsPage([{ ...FIRST, label: 'Re' }, SECOND]));
    await userEvent.keyboard('named');
    const theirs = tabsPage([{ ...FIRST, label: 'Theirs' }, SECOND]);

    anotherWriterSaves(theirs);

    await expect.poll(shownTitles).toEqual([CHANGED]);
    await expect.element(tabField).not.toBeInTheDocument();
    expect(saved()).toBe(theirs);
    toast.clearAll();
  });

  test('Tab Properties stay open on their tab while the writer changes its body or other parts', async () => {
    const { saved, anotherWriterSaves } = openMarkdownPage(tabsPage([FIRST, SECOND]));
    await openTabProperties('Second');

    const rewritten = { ...SECOND, body: 'Rewritten.' };
    anotherWriterSaves(tabsPage([FIRST, rewritten]));
    await expect.element(page.getByText('Rewritten.')).toBeVisible();
    anotherWriterSaves(tabsPage([FIRST, rewritten, THIRD], 'Later.'));
    await expect.poll(shownLabels).toHaveLength(3);
    const twin = { ...SECOND, body: 'Twin.' };
    anotherWriterSaves(tabsPage([FIRST, twin, rewritten, THIRD], 'Later.'));
    await expect.poll(shownLabels).toHaveLength(4);
    await labelProperty.fill('Edited');

    expect(saved()).toBe(
      tabsPage([FIRST, twin, { ...rewritten, label: 'Edited' }, THIRD], 'Later.'),
    );
    await expect.element(tabProperties).toBeVisible();
    expect(shownTitles()).toEqual([]);
  });

  test('Tab Properties close with a notice when they would edit another tab or an outdated label', async () => {
    const { saved, anotherWriterSaves } = openMarkdownPage(tabsPage([FIRST, SECOND, THIRD]));
    const relabeled = { ...SECOND, label: 'Theirs' };
    const rewritten = { ...THIRD, body: 'Rewritten.' };
    for (const { open, tabs } of [
      { open: SECOND, tabs: [FIRST, relabeled, THIRD] },
      { open: relabeled, tabs: [FIRST, rewritten] },
    ]) {
      await openTabProperties(open.label);

      anotherWriterSaves(tabsPage(tabs));

      await expect.poll(shownTitles).toEqual([CHANGED]);
      await expect.element(tabProperties).not.toBeInTheDocument();
      expect(shownLabels()).toEqual(tabs.map(({ label }) => label));
      expect(saved()).toBe(tabsPage(tabs));
      toast.clearAll();
    }
  });
});

test('the callout line and section fold sit beside right-to-left titles', async () => {
  const { editor } = openMarkdownPage(
    '<Callout title="تنبيه">\n\nBody\n\n</Callout>\n\n<Accordion title="פרטים">\n\nBody\n\n</Accordion>\n\n<Callout collapsible>\n\n- فارسی\n\n</Callout>\n\n<Callout>\n\n- First\n\nسلام\n\n</Callout>\n\n<Callout>\n\nFirst\n\n<Accordion title="More">\n\n- سلام\n\n</Accordion>\n\n</Callout>',
  );
  await expect.element(titleField.first()).toHaveTextContent('تنبيه');
  const lines = [...editor.view.dom.querySelectorAll('.callout')].map((callout) =>
    getComputedStyle(callout, '::before'),
  );
  expect(lines.map((line) => parseFloat(line.right) < parseFloat(line.left))).toEqual([
    true,
    true,
    false,
    false,
  ]);
  const fold = detailsOf('פרטים').querySelector('svg');
  if (!fold) throw new Error('Missing fold');
  expect(fold.getBoundingClientRect().left).toBeGreaterThan(
    page.getByText('פרטים').element().getBoundingClientRect().right,
  );
});

test('code, a table and tabs in a right-to-left callout still run from left to right', async () => {
  const { editor } = openMarkdownPage(
    '<Callout title="تنبيه">\n\n```js\nrun();\n```\n\n| One | Two |\n| --- | --- |\n| 1 | 2 |\n\n<Tabs>\n<Tab label="macOS">\n\nMac\n\n</Tab>\n<Tab label="Linux">\n\nPenguin\n\n</Tab>\n</Tabs>\n\n</Callout>',
  );
  const tabs = page.getByRole('tab');
  await expect.element(tabs).toHaveLength(2);
  const leftOf = (element: Element) => element.getBoundingClientRect().left;
  const [firstTab, secondTab] = tabs.elements().map(leftOf);
  expect(firstTab).toBeLessThan(secondTab);
  const [firstColumn, secondColumn] = [...editor.view.dom.querySelectorAll('th')].map(leftOf);
  expect(firstColumn).toBeLessThan(secondColumn);
  const code = editor.view.dom.querySelector('pre code');
  if (!code) throw new Error('Missing code');
  expect(getComputedStyle(code).direction).toBe('ltr');
});
