import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { Editor } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { pushRoute } from '@/lib/app-route';
import { initializeBrainScope } from '@/lib/brain-scope';
import { requestRepeatAnchorNavigation } from '../anchor-navigation-event';
import { documentIndexOf } from '../document-index';
import { openMarkdownPage } from '../open-markdown-page.test-helper';
import { __resetPageListCacheForTests, setPageListCache } from '../page-list-cache';
import { replayIntoProseMirror } from '../rename-focus-held-input';
import { revealEditorTarget } from '../reveal-editor-target';

vi.mock('@/lib/brain-listing', () => ({
  listBrainEntries: async () => ({ entries: [], truncated: false }),
}));

function tab(name: string) {
  return page.getByRole('tab', { name, exact: true });
}

async function expectSelected(name: string) {
  await expect.element(tab(name)).toHaveAttribute('aria-selected', 'true');
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

describe('a link into a Tabs block', () => {
  const SOURCE = `${'Above the tabs.\n\n'.repeat(60)}<Tabs id="example-tabs">
  <Tab label="First" id="first-panel">
    First panel content.
  </Tab>
  <Tab label="Second" id="second-panel">
    Second panel content.
  </Tab>
</Tabs>
`;
  const TO_PANEL = '#/tabs-example.md#first-panel';
  const TO_SECOND_PANEL = '#/tabs-example.md#second-panel';
  const TO_GROUP = '#/tabs-example.md#example-tabs';
  const testAddress = `${window.location.pathname}${window.location.search}`;

  beforeEach(() => {
    const paths = new Set(['tabs-example.md', 'other-document.md'].map(storedDocumentPath));
    setPageListCache({
      pages: paths,
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(paths, true),
    });
  });

  afterEach(() => {
    __resetPageListCacheForTests();
    initializeBrainScope({ brainPath: null });
    history.replaceState(null, '', testAddress);
  });

  async function followTo(hash: string): Promise<void> {
    const followed = new Promise((resolve) =>
      window.addEventListener('hashchange', resolve, { once: true }),
    );
    window.location.hash = hash;
    await followed;
  }

  const firstPanel = page.getByRole('tabpanel', { name: 'First' });

  async function chooseSecond() {
    await tab('Second').click();
    await expectSelected('Second');
    await expect.element(page.getByText('Second panel content.')).toBeVisible();
  }

  test('it selects its panel each time it is followed, and a tab chosen afterwards stays', async () => {
    openMarkdownPage(SOURCE, 'tabs-example.md');
    await chooseSecond();

    await followTo(TO_PANEL);
    await expectSelected('First');
    await expect.element(firstPanel).toBeInViewport();
    await chooseSecond();
    requestRepeatAnchorNavigation();
    await expectSelected('First');
    await chooseSecond();
    await followTo('#/tabs-example.md#intro');
    await followTo(TO_PANEL);
    await expectSelected('First');
    await chooseSecond();
    await followTo(TO_GROUP);
    await expectSelected('First');

    await chooseSecond();
    await followTo('#/other-document.md#first-panel');
    await nextFrame();
    await expectSelected('Second');
  });

  test('followed while another document is shown, it selects the panel once its document is back', async () => {
    const { show } = openMarkdownPage(SOURCE, 'tabs-example.md');
    await chooseSecond();
    for (const link of [TO_PANEL, TO_GROUP]) {
      show(false);
      await followTo(link);
      show(true);
      await expectSelected('First');
      await expect.element(page.getByText('First panel content.')).toBeVisible();
      await chooseSecond();
    }
  });

  test.each([
    [TO_SECOND_PANEL, 'Second'],
    [TO_GROUP, 'First'],
  ])('a document opened through %s shows the %s panel', async (link, panel) => {
    await followTo(link);
    openMarkdownPage(SOURCE, 'tabs-example.md');

    await expectSelected(panel);
    await expect.element(page.getByText(`${panel} panel content.`)).toBeVisible();
  });

  test('it selects its panel at the address of a brain too, on opening and later', async () => {
    initializeBrainScope({ brainPath: '/acme/handbook' });
    history.replaceState(null, '', '/acme/handbook/~/tabs-example.md#second-panel');
    openMarkdownPage(SOURCE, 'tabs-example.md');
    await expectSelected('Second');

    pushRoute('#/tabs-example.md');
    await expectSelected('Second');
    pushRoute(TO_PANEL);
    await expectSelected('First');
  });
});

test('a strip of tabs is announced in the language of the app, with the name its page gave it', async () => {
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  const block = (id: string) => `<Tabs${id}>\n<Tab label="First">\n\nText.\n\n</Tab>\n</Tabs>`;
  openMarkdownPage(`${block('')}\n\n${block(' id="setup"')}\n`);

  for (const name of ['Pestañas', 'Pestañas: setup'])
    await expect.element(page.getByRole('tablist', { name, exact: true })).toBeVisible();
});

test("a page opens on the first tab, a tab this person adds is the one shown, and one another person adds leaves this person's choice", async () => {
  const markdown = (...labels: string[]) =>
    `<Tabs>\n${labels.map((label) => `<Tab label="${label}">\n\n${label} text.\n\n</Tab>`).join('\n\n')}\n</Tabs>\n`;
  const { anotherWriterSaves } = openMarkdownPage(markdown('First', 'Second'));
  await expectSelected('First');
  await expect.element(page.getByText('First text.')).toBeVisible();
  await tab('Second').click();
  anotherWriterSaves(markdown('First', 'Second', 'Third'));
  await expect.element(tab('Third')).toBeVisible();
  await expectSelected('Second');

  tab('Second').element().focus();
  await userEvent.keyboard('{ArrowRight}');
  await expectSelected('Third');
  await userEvent.keyboard('{Home}');
  await expectSelected('First');
  await expect.element(tab('First')).toHaveFocus();
  await page.getByRole('button', { name: 'Add tab' }).click();
  await expect.element(page.getByRole('tab').nth(3)).toHaveAttribute('aria-selected', 'true');
  await expect.element(tab('First')).toHaveAttribute('aria-selected', 'false');

  await tab('First').click();
  await page.getByRole('tablist').hover();
  await page.getByRole('button', { name: 'Add block below' }).click();
  await expect.element(page.getByRole('tab').nth(4)).toHaveAttribute('aria-selected', 'true');
  await tab('First').click();
  await nextFrame();
  await nextFrame();
  await expectSelected('First');
});

test('a jump into the tab shown in place of a deleted one stays there when another tab is added', async () => {
  const markdown = (...labels: string[]) =>
    `<Tabs>\n${labels.map((label) => `<Tab label="${label}">\n\n${label} text.\n\n</Tab>`).join('\n\n')}\n</Tabs>\n`;
  const { editor, anotherWriterSaves } = openMarkdownPage(markdown('First', 'Second', 'Third'));
  await tab('Third').click();
  anotherWriterSaves(markdown('First', 'Second'));
  await expect.element(tab('Third')).not.toBeInTheDocument();
  await expectSelected('Second');

  revealEditorTarget(page.getByText('Second text.').element(), editor.view.dom);
  anotherWriterSaves(markdown('First', 'Second', 'Fourth'));

  await expect.element(tab('Fourth')).toBeVisible();
  await expectSelected('Second');
});

test('each block inside Tabs has one pill, blocks deeper down have none, and the pill of a block that is not a Tab opens its settings', async () => {
  const callout = '<Callout type="info">\nBring a laptop.\n</Callout>';
  const steps = '<Steps>\n<Step>\nInstall it.\n</Step>\n<Step>\nOpen it.\n</Step>\n</Steps>';
  const inner =
    '<Tabs>\n<Tab label="Intel">\nFor Intel.\n</Tab>\n<Tab label="Apple">\nFor Apple.\n</Tab>\n</Tabs>';
  const web = '<Tab label="Web">\nIn a browser.\n</Tab>';
  openMarkdownPage(`<Tabs>
<Tab label="Mac">
${callout}

${steps}
</Tab>
${web}
</Tabs>

<Tabs>
<Tab label="Mac">
${inner}
</Tab>
${web}
</Tabs>

<Tabs>
<Tab label="Mac">
On a Mac.
</Tab>
${callout}
</Tabs>
`);
  const strips = () =>
    Array.from(document.querySelectorAll('[role="tablist"]'), (strip) =>
      Array.from(strip.querySelectorAll('[role="tab"]'), (pill) => pill.textContent),
    );
  const expected = [
    ['Mac', 'Web'],
    ['Mac', 'Web'],
    ['Intel', 'Apple'],
    ['Mac', 'Tab 2'],
  ];
  await expect.element(page.getByText('For Apple.')).toBeInTheDocument();
  await expect.poll(strips).toEqual(expected);
  await nextFrame();
  await nextFrame();
  expect(strips()).toEqual(expected);

  await tab('Tab 2').click();
  await expectSelected('Tab 2');
  await tab('Tab 2').click();
  await expect
    .element(page.getByRole('button', { name: 'Callout properties', includeHidden: true }).last())
    .toHaveAttribute('aria-expanded', 'true');
});

const TWO_TABS = `Before the tabs.

<Tabs>

<Tab label="macOS">

Install the macOS app.

</Tab>

<Tab label="Windows">

Install the Windows app.

</Tab>

</Tabs>

After the tabs.
`;

const NESTED = `Before the tabs.

<Tabs>

<Tab label="Guide">

<Tabs>

<Tab label="Inner one">

Inner one text.

</Tab>

<Tab label="Inner two">

Inner two text.

</Tab>

</Tabs>

</Tab>

<Tab label="Setup">

<Accordion title="Details">

Accordion body.

</Accordion>

After the accordion.

</Tab>

</Tabs>

After the tabs.
`;

function lines(editor: Editor): string[] {
  const found: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isTextblock) found.push(node.textContent);
  });
  return found;
}

function putCaret(editor: Editor, text: string, edge: 'start' | 'end'): void {
  let caret: number | null = null;
  editor.state.doc.descendants((node, pos) => {
    if (caret === null && node.isTextblock && node.textContent === text)
      caret = pos + 1 + (edge === 'end' ? node.content.size : 0);
    return caret === null;
  });
  if (caret === null) throw new Error(`No textblock reads "${text}"`);
  editor.commands.setTextSelection(caret);
  editor.view.focus();
}

function caretIsShown(): boolean {
  return document.getSelection()?.focusNode?.parentElement?.checkVisibility() ?? false;
}

type Move = readonly [
  open: readonly string[],
  from: string,
  key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight',
  typed: string,
];

const BETWEEN_TABS_AND_LINES: readonly Move[] = [
  [['Windows'], 'Install the Windows app.', 'ArrowUp', 'Before the tabs.X'],
  [['Windows'], 'Install the Windows app.', 'ArrowLeft', 'Before the tabs.X'],
  [['macOS'], 'Install the macOS app.', 'ArrowDown', 'XAfter the tabs.'],
  [['macOS'], 'Install the macOS app.', 'ArrowRight', 'XAfter the tabs.'],
  [['macOS'], 'Before the tabs.', 'ArrowDown', 'XInstall the macOS app.'],
  [['Windows'], 'Before the tabs.', 'ArrowDown', 'XInstall the Windows app.'],
  [['Windows'], 'After the tabs.', 'ArrowUp', 'Install the Windows app.X'],
  [['macOS'], 'After the tabs.', 'ArrowUp', 'Install the macOS app.X'],
];

const PAST_HIDDEN_CONTENT: readonly Move[] = [
  [['Guide', 'Inner two'], 'Before the tabs.', 'ArrowDown', 'XInner two text.'],
  [['Guide', 'Inner one'], 'After the tabs.', 'ArrowUp', 'Inner one text.X'],
  [['Setup'], 'Before the tabs.', 'ArrowDown', 'XAfter the accordion.'],
];

test.each([
  ['between the open tab and the lines around the block', TWO_TABS, BETWEEN_TABS_AND_LINES],
  ['past nested tabs and a closed Accordion that are hidden', NESTED, PAST_HIDDEN_CONTENT],
] as const)('an arrow key takes the caret %s', async (_route, markdown, moves) => {
  const { editor } = openMarkdownPage(markdown);
  const before = lines(editor);
  for (const [open, from, key, typed] of moves) {
    const move = `${key} from "${from}" with ${open.join(' and ')} open`;
    for (const label of open) {
      const tab = page.getByRole('tab', { name: label });
      await tab.click();
      await expect.element(tab).toHaveAttribute('aria-selected', 'true');
    }
    putCaret(editor, from, key === 'ArrowUp' || key === 'ArrowLeft' ? 'start' : 'end');
    await userEvent.keyboard(`{${key}}`);
    await expect.poll(caretIsShown, { message: move }).toBe(true);
    await userEvent.keyboard('X');

    expect(lines(editor), move).toEqual(
      before.map((line) => (line === typed.replace('X', '') ? typed : line)),
    );
    for (const label of open) {
      const tab = page.getByRole('tab', { name: label });
      await expect.element(tab).toHaveAttribute('aria-selected', 'true');
    }
    await userEvent.keyboard('{Backspace}');
    expect(lines(editor), move).toEqual(before);
  }
});

test('an ArrowUp held during a rename and replayed at the start of the open panel leaves the Tabs block upward, as a pressed one does', async () => {
  const { editor, saved } = openMarkdownPage(TWO_TABS);
  await page.getByRole('tab', { name: 'Windows' }).click();
  await expect.element(page.getByText('Install the Windows app.')).toBeVisible();
  putCaret(editor, 'Install the Windows app.', 'start');

  replayIntoProseMirror(editor.view, [
    { kind: 'key', key: 'ArrowUp', code: 'ArrowUp', shiftKey: false, altKey: false },
    { kind: 'text', text: 'X' },
  ]);

  expect(editor.state.selection).toBeInstanceOf(TextSelection);
  expect(saved()).toBe(TWO_TABS.replace('Before the tabs.', 'Before the tabs.X'));
});
