import { NodeSelection } from '@tiptap/pm/state';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { withEmptyFileList } from '../../../tests/browser/editor-files.test-helper';
import { textPosition } from '../editor-rig.test-helper';
import { openMarkdownPage } from '../open-markdown-page.test-helper';
import { isShownSelection } from '../selection/place-caret';

withEmptyFileList();

const CALLOUT = '> [!NOTE]\n> Bring a coat.';
const PREVIEW = '```html preview\n<h1>Sing</h1>\n```';
const TABLE = '| Day | Place |\n| --- | --- |\n| Mon | Bern |';

function strip(...panels: string[]): string {
  const written = panels.map((words, i) => `<Tab label="Day ${i + 1}">\n\n${words}\n\n</Tab>`);
  return `<Tabs>\n${written.join('\n')}\n</Tabs>`;
}

const tabs = (...panels: string[]) => `Above.\n\n${strip(...panels)}\n\nBelow.\n`;

const flat = (markdown: string) => markdown.replaceAll(/\s+/g, ' ');

test.each([
  {
    what: 'a callout at the end of the first tab',
    source: tabs(`Pack\n\n${CALLOUT}`, 'Drive', 'Swim'),
    gone: CALLOUT,
    keys: '{Delete}{Delete}{Delete}{Delete}x',
  },
  {
    what: 'a table at the end of the first tab, with the key held down,',
    source: tabs(`Pack\n\n${TABLE}`, 'Drive', 'Swim'),
    gone: TABLE,
    keys: '{Delete>6/}x',
  },
  {
    what: 'a table, press by press, at the end of the first tab',
    source: tabs(`Pack\n\n${TABLE}`, 'Drive', 'Swim'),
    gone: TABLE,
    keys: '{Delete}{Delete}{Delete}x',
  },
  {
    what: 'an empty line at the end of a tab in the middle',
    source: tabs('Drive', 'Pack', 'Swim'),
    open: 'Day 2',
    keys: '{Enter}{Delete}{Delete}{Delete}x',
  },
  {
    what: 'a callout cut from the end of the first tab',
    source: tabs(`Pack\n\n${CALLOUT}`, 'Drive'),
    gone: CALLOUT,
    keys: '{Delete}{ControlOrMeta>}x{/ControlOrMeta}{Delete}x',
  },
  {
    what: 'a callout in front of a hidden tab that begins with a divider',
    source: tabs(`Pack\n\n${CALLOUT}`, '---\n\nDrive', 'Swim'),
    gone: CALLOUT,
    keys: '{Delete}{Delete}{Delete}{Delete}x',
  },
  {
    what: 'a callout above tabs of which the first one is hidden',
    source: tabs('Drive', 'Swim').replace('Above.', `Pack\n\n${CALLOUT}`),
    open: 'Day 2',
    gone: CALLOUT,
    keys: '{Delete}{Delete}x',
  },
  {
    what: 'a table above a closed Accordion',
    source: `Pack\n\n${TABLE}\n\n<Accordion title="More">\n\nDrive\n\n</Accordion>\n\nBelow.\n`,
    gone: TABLE,
    keys: '{Delete}{Delete}x',
  },
])(
  'deleting $what leaves the cursor behind the words above it and the hidden ones alone',
  async ({ source, open, gone = '', keys }) => {
    const { saved } = openMarkdownPage(source);
    if (open) await page.getByRole('tab', { name: open }).click();
    await page.getByText('Pack').click();
    await userEvent.keyboard(`{End}${keys}`);
    expect(flat(saved())).toBe(flat(source.replace(gone, '').replace('Pack', 'Packx')));
  },
);

const withPreview = `Above.\n\n${PREVIEW}\n\nBelow.\n`;
const withDefinition = 'Above.\n\n[map]: https://example.org/map\n\nBelow.\n';

test.each([
  { box: 'an HTML preview', source: withPreview, from: 'Above.', key: 'Delete' },
  { box: 'an HTML preview', source: withPreview, from: 'Below.', key: 'Backspace' },
  { box: 'a link definition', source: withDefinition, from: 'Above.', key: 'Delete' },
  { box: 'a link definition', source: withDefinition, from: 'Below.', key: 'Backspace' },
  { box: 'tabs', source: tabs('Drive', 'Swim'), from: 'Above.', key: 'Delete' },
  { box: 'tabs', source: tabs('Drive', 'Swim'), from: 'Below.', key: 'Backspace' },
  {
    box: 'a closed Accordion',
    source: 'Above.\n\n<Accordion title="More">\n\nDrive\n\n</Accordion>\n\nBelow.\n',
    from: 'Above.',
    key: 'Delete',
  },
])(
  'holding $key down from "$from" stops at $box, and a new press deletes it',
  async ({ source, from, key }) => {
    const { saved } = openMarkdownPage(source);
    await page.getByText(from).click();
    await userEvent.keyboard(key === 'Delete' ? '{End}' : '{Home}');

    await userEvent.keyboard(`{${key}>6/}`);
    expect(flat(saved())).toBe(flat(source));
    await userEvent.keyboard(`{${key}}`);
    expect(saved()).toBe('Above.\n\nBelow.\n');
  },
);

test.each([
  {
    line: 'an empty line',
    below: 'Below.',
    keys: '{Home}{Enter}{ArrowUp}{Backspace}',
    becomes: 'Below.',
    selectsPreview: true,
  },
  { line: 'a bullet', below: '- Below.', keys: '{Home}{Backspace}', becomes: 'Below.' },
  { line: 'a quote', below: '> Below.', keys: '{Home}{Backspace}', becomes: 'Below.' },
  {
    line: 'a bullet one has just typed',
    below: 'Below.',
    keys: '{Home}- {Backspace}',
    becomes: '\\- Below.',
  },
  {
    line: 'a heading one has just typed',
    below: 'Below.',
    keys: '{Home}# {Backspace}',
    becomes: '\\# Below.',
  },
])(
  'Backspace right below an HTML preview takes back $line first',
  async ({ below, keys, becomes, selectsPreview = false }) => {
    const { editor, saved } = openMarkdownPage(withPreview.replace('Below.', below));
    await page.getByText('Below.').click();
    await userEvent.keyboard(keys);
    expect(saved()).toBe(withPreview.replace('Below.', becomes));
    expect(editor.state.selection instanceof NodeSelection).toBe(selectsPreview);
  },
);

test.each([
  { where: 'in the only line of a tab', line: 'Pack', key: 'Delete', before: '{Home}' },
  { where: 'in the only line of a tab', line: 'Pack', key: 'Backspace', before: '{End}' },
  { where: 'on an empty line above tabs', line: 'Above.', key: 'Delete', before: '{End}{Enter}' },
])(
  'holding $key down $where empties the open tab and takes none',
  async ({ line, key, before }) => {
    const source = tabs('Pack', 'Drive', 'Swim');
    const { saved } = openMarkdownPage(source);
    await page.getByText(line).click();
    await userEvent.keyboard(`${before}{${key}>30/}`);
    const written = flat(saved()).replace('<Tab label="Day 1" />', '<Tab label="Day 1"> </Tab>');
    expect(written).toBe(flat(source.replace('Pack', '')));
  },
);

const CLOSED = '<Accordion title="More">\n\nSing\n\n</Accordion>';

test.each([
  {
    page: 'the next tab, below a line inside the tabs',
    source: tabs('Pack', 'Drive').replace('<Tabs>', '<Tabs>\nHow to:\n'),
    typedBefore: 'Drive',
  },
  {
    page: 'the next tab, which begins with a closed Accordion',
    source: tabs('Pack', `${CLOSED}\n\nDrive`),
    typedBefore: 'Drive',
  },
  {
    page: 'the tab before it, with a closed Accordion below the tabs',
    source: tabs('Drive', 'Pack').replace('Below.', CLOSED),
    typedBefore: 'Drive',
  },
  {
    page: 'the inner tab before it, with an outer one hidden behind them',
    source: tabs(strip('Drive', 'Pack'), 'Swim'),
    typedBefore: 'Drive',
  },
  {
    page: 'the next tab behind a line between the two',
    source: tabs('Swim', 'Pack', 'Drive').replace('<Tab label="Day 3">', 'How to:\n$&'),
    typedBefore: 'How to:',
  },
  {
    page: 'a callout that stands beside the tabs',
    source: tabs('Swim', 'Pack').replace('</Tabs>', `${CALLOUT}\n$&`),
    typedBefore: 'Bring',
  },
  {
    page: 'a tab that shows only an HTML preview',
    source: tabs('Pack', PREVIEW),
    typedBefore: 'Below.',
  },
])(
  'deleting the open tab leaves the cursor in sight when what opens is $page',
  async ({ source, typedBefore }) => {
    const { editor, saved } = openMarkdownPage(source);
    const label = source.match(/label="(Day \d)">\s+Pack/)?.[1] ?? '';
    await page.getByRole('tab', { name: label }).last().click();
    await page.getByText('Pack').hover();
    await page.getByRole('button', { name: 'Delete Tab', exact: true }).last().click();
    await expect.element(page.getByText('Pack')).not.toBeInTheDocument();
    await expect.poll(() => editor.view.hasFocus()).toBe(true);
    await expect.poll(() => isShownSelection(editor.view, editor.state.selection)).toBe(true);
    const left = flat(saved());
    await userEvent.keyboard('x');
    expect(flat(saved())).toBe(left.replace(typedBefore, `x${typedBefore}`));
  },
);

test.each([
  { what: 'all that the open tab holds', source: tabs(CALLOUT, 'Drive') },
  {
    what: 'a callout above an HTML preview, all else on the page',
    source: `${CALLOUT}\n\n${PREVIEW}\n`,
  },
  {
    what: 'a callout below an HTML preview, all else on the page',
    source: `${PREVIEW}\n\n${CALLOUT}\n`,
  },
])('words typed after deleting $what go to its place', async ({ source }) => {
  const { editor, saved } = openMarkdownPage(source);
  editor
    .chain()
    .setNodeSelection(textPosition(editor, 'Bring') - 2)
    .focus()
    .run();
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard('{Delete}Pack');
  expect(flat(saved())).toBe(flat(source.replace(CALLOUT, 'Pack')));
});

test('deleting a callout by its own button, the first click on the page, leaves a hidden tab alone', async () => {
  const source = `${CLOSED}\n\n${tabs(`Pack\n\n${CALLOUT}`, 'Drive')}`;
  const { editor, saved } = openMarkdownPage(source);
  await page.getByText('Bring a coat.').hover();
  await page.getByRole('button', { name: 'Delete Callout', exact: true }).click();
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard('{Delete}x');
  expect(flat(saved())).toBe(flat(source.replace(CALLOUT, '').replace('Pack', 'Packx')));
});

test('a tab that somebody else deletes later takes the cursor to no other tabs', async () => {
  const evenings = (...panels: string[]) => strip(...panels).replaceAll('Day', 'Evening');
  const { saved, anotherWriterSaves } = openMarkdownPage(
    `${tabs('Pack', 'Drive', 'Swim')}\n${evenings('Red', 'Blue', 'Green')}\n`,
  );
  await page.getByText('Pack').hover();
  await page.getByRole('button', { name: 'Delete Tab', exact: true }).first().click();
  await expect.element(page.getByText('Pack')).not.toBeInTheDocument();
  await page.getByRole('tab', { name: 'Evening 2' }).click();
  await page.getByText('Blue').click();

  const upper = tabs('Drive');
  anotherWriterSaves(`${upper}\n${evenings('Blue', 'Green')}\n`);
  await expect.element(page.getByText('Red')).not.toBeInTheDocument();
  await userEvent.keyboard('x');
  expect(saved()).toContain(upper);
});

test.each([
  ['a divider', '---'],
  ['another preview', PREVIEW.replace('Sing', 'Dance')],
])(
  'Delete stays below %s when a callout above an HTML preview is removed',
  async (_what, above) => {
    const { editor, saved } = openMarkdownPage(
      `Morning\n\n${above}\n\n${CALLOUT}\n\n${PREVIEW}\n\nAfternoon\n`,
    );
    editor
      .chain()
      .setNodeSelection(textPosition(editor, 'Bring') - 2)
      .focus()
      .run();
    await expect.poll(() => editor.view.hasFocus()).toBe(true);
    await userEvent.keyboard('{Delete}{Delete}{Delete}');
    expect(saved()).toBe(`Morning\n\n${above}\n\nAfternoon\n`);
  },
);
