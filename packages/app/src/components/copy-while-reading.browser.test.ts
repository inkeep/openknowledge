import { screen } from '@testing-library/react';
import { assert, beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp, commands, page, userEvent } from 'vitest/browser';
import { applyRemoteChange } from '@/editor/pattern-d-provider.test-helper';
import { JOB_DEADLINE_MS, WORKER_STARTUP_DEADLINE_MS } from '@/lib/diff-presentation/protocol';
import { replaceRawBody } from '../../../server/src/bridge-intake';
import { openBrainWindow } from './brain-window.test-helper';
import { part, versionAnswers } from './side-panel-window.test-helper';
import { openWebWindow } from './web-window.test-helper';

const COMPARISON_IS_DRAWN = { timeout: WORKER_STARTUP_DEADLINE_MS + JOB_DEADLINE_MS };

const selectAll = '{ControlOrMeta>}a{/ControlOrMeta}';
const copy = '{ControlOrMeta>}c{/ControlOrMeta}';
const visual = page.getByRole('textbox', { name: 'Page content' });
const source = page.getByRole('textbox', { name: 'Markdown source' });

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await commands.writeSystemClipboard('before copy');
  const session = cdp();
  const {
    targetInfo: { browserContextId },
  } = await session.send('Target.getTargetInfo');
  onTestFinished(async () => {
    await session.send('Browser.resetPermissions', { browserContextId });
  });
  await session.send('Browser.grantPermissions', {
    browserContextId,
    origin: location.origin,
    permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
  });
});

async function clipboardFormats() {
  const [item] = await navigator.clipboard.read();
  assert(item);
  const text = await (await item.getType('text/plain')).text();
  const html = await (await item.getType('text/html')).text();
  return { text, html };
}

async function openFromSearch(target: string) {
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  const dialog = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await dialog.getByRole('combobox').fill(target);
  await expect.element(page.getByTestId(`command-palette-nav-file-${target}`)).toBeVisible();
  await userEvent.keyboard('{Enter}');
  return page.getByRole('region', { name: target, exact: true });
}

function sourceText(path: string) {
  const provider = window.__activeProvider;
  assert(provider && provider.configuration.name === path);
  return provider.document.getText('source').toString();
}

test('Copy after following a footnote takes its mark', async () => {
  await openWebWindow({
    documents: { 'orchard.md': 'Pears ripen later.[^1]\n\n[^1]: In June.\n' },
  });
  await visual.getByRole('link', { name: '[1]' }).click();
  await userEvent.keyboard(copy);
  expect((await commands.readSystemClipboard()).text).toBe('[^1]\n');
});

test.each([
  { when: 'after Escape', note: 'Pears ripen later.[^1]', keys: '{Escape}' },
  {
    when: 'after Save',
    note: 'Pears ripen later.[^1]',
    keys: '{ControlOrMeta>}s{/ControlOrMeta}',
  },
  { when: 'in a private note', note: '%%Pears ripen later.[^1]%%', keys: '' },
])('Copy leaves the clipboard alone $when of a followed footnote', async ({ note, keys }) => {
  await openWebWindow({ documents: { 'orchard.md': `${note}\n\n[^1]: In June.\n` } });
  await visual.getByRole('link', { name: '[1]' }).click();
  await userEvent.keyboard(keys + copy);
  expect((await commands.readSystemClipboard()).text).toBe('before copy');
});

test('Copy takes the clicked formula unless text is selected in its field', async () => {
  await openWebWindow({ documents: { 'area.md': 'Area $x^2$ in square metres.\n' } });
  await userEvent.click(await screen.findByText('x', { selector: '.katex-html span' }));
  const field = page.getByRole('dialog', { name: 'Inline Math Properties' }).getByRole('textbox');
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard(copy);
  expect((await commands.readSystemClipboard()).text).toBe('$x^2$\n');
  await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}' + copy);
  expect((await commands.readSystemClipboard()).text).toBe('2');
});

test('Copy after Select All takes a private note along from a page that holds nothing else', async () => {
  await openWebWindow({
    documents: { 'home.md': 'Seasonal produce', 'orchard.md': '%%Pears ripen later.%%\n' },
  });
  await visual.getByText('Seasonal produce').click();
  const reader = await openFromSearch('orchard.md');
  await expect.element(reader).toHaveFocus();
  await expect.element(visual).toMatchTextContent('Pears ripen later.');
  await userEvent.keyboard(selectAll);

  const clipboardData = new DataTransfer();
  const event = { clipboardData, bubbles: true, cancelable: true };
  document.activeElement?.dispatchEvent(new ClipboardEvent('copy', event));

  expect(clipboardData.getData('application/x-openknowledge-markdown')).toContain(
    'Pears ripen later.',
  );
});

for (const mode of ['Page content', 'Markdown source']) {
  test(`Select All while reading copies only the page and keeps typing out of ${mode}`, async () => {
    const home = `start-${mode}.md`;
    const target = `produce-${mode}.md`;
    const crates = Array.from({ length: 400 }, (_, index) => `Crate ${index} is packed.`);
    const markdown = `# Harvest notes\n\nPick **ripe** apples first.\n\n${crates.join('\n\n')}\n`;
    await openWebWindow({ documents: { [home]: 'Seasonal produce', [target]: markdown } });
    await expect.element(visual).toMatchTextContent('Seasonal produce');
    if (mode === 'Markdown source')
      await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
    const editor = page.getByRole('textbox', { name: mode });
    await editor.getByText('Seasonal produce').click();
    const reader = await openFromSearch(target);
    await expect.element(reader).toHaveFocus();
    await expect.element(editor).toMatchTextContent('apples first');
    await userEvent.keyboard(selectAll);
    const marked = document.getSelection()?.toString().trim();
    if (mode === 'Markdown source') {
      expect(marked).toMatch(/^# Harvest notes\n\nPick \*\*ripe\*\* apples first\.\n\nCrate 0 /);
      expect(marked).not.toContain(crates.at(-1));
      expect(markdown).toContain(marked);
    } else {
      expect(marked).toBe(`Harvest notes\n${['Pick ripe apples first.', ...crates].join('\n\n')}`);
    }
    await userEvent.keyboard(copy);
    expect((await commands.readSystemClipboard()).text).toBe(markdown);
    await userEvent.keyboard('z');
    await expect.element(reader).toHaveFocus();
    await expect.element(editor).toMatchTextContent('apples first');
    expect(sourceText(target)).toBe(markdown);
  });
}

test('Select All after opening a text file from search copies only the file', async () => {
  await import('./TextDocEditor');
  const target = 'stock.json';
  const text = JSON.stringify({ apples: 12, pears: 7 }, null, 2);
  await openWebWindow({ documents: { 'market.md': 'Market day', [target]: text } });
  await visual.getByText('Market day').click();
  const region = await openFromSearch(target);
  await expect.element(region).toBeVisible();
  const reader = () => region.element().querySelector('.cm-scroller');
  await expect.poll(reader).toHaveFocus();
  await userEvent.keyboard(selectAll);
  const marked = document.getSelection()?.toString();
  await userEvent.keyboard('{Shift>}{ArrowLeft}{/Shift}');
  await userEvent.keyboard(copy);
  expect((await commands.readSystemClipboard()).text).toBe(text);
  expect(marked).toBe(`\n${text}\n`);
  await userEvent.keyboard('z');
  await expect.poll(reader).toHaveFocus();
  expect(sourceText(target)).toBe(text);
});

test('Select All after switching back from Markdown copies the formatted page without editing it', async () => {
  const target = 'stalls.md';
  const markdown = 'Visit **Oak** and [Pine](https://example.com) %%draft%% today.\n';
  await openWebWindow({ documents: { [target]: markdown } });
  const toggle = '{ControlOrMeta>}{Alt>}m{/Alt}{/ControlOrMeta}';
  await visual.getByText('Visit', { exact: false }).click();
  await userEvent.keyboard(toggle);
  await source.getByText('Visit', { exact: false }).click();
  await userEvent.keyboard(toggle);
  await expect.element(visual).toBeVisible();
  await expect.element(document.body).toHaveFocus();

  const copyBoth = async (adjustment = '') => {
    await navigator.clipboard.writeText('before copy');
    await userEvent.keyboard(selectAll);
    if (adjustment) await userEvent.keyboard(adjustment);
    await userEvent.keyboard(copy);
    const { text, html } = await clipboardFormats();
    return { text, html: html.replace(/ data-ok-copy="[^"]+"/, '') };
  };
  const reading = await copyBoth();
  expect(await copyBoth('{Shift>}{ArrowLeft}{/Shift}')).toEqual(reading);
  await userEvent.keyboard('z');
  await expect.element(document.body).toHaveFocus();
  expect(sourceText(target)).toBe(markdown);
  await visual.getByText('Visit', { exact: false }).click();
  const editing = await copyBoth();
  expect(editing.text).toBe('Visit **Oak** and [Pine](https://example.com)  today.\n');
  expect(reading).toEqual(editing);
});

test('Select All after returning from chat in a narrow window copies only the page', async () => {
  const markdown = 'Six **trees** in the grove.\n';
  await openWebWindow({
    documents: { 'grove.md': markdown },
    viewport: { width: 720, height: 790 },
  });
  const text = visual.getByText('Six', { exact: false });
  await text.click();
  await page.getByTestId('header-pane-button-agents').click();
  await expect
    .poll(() => text.query()?.checkVisibility({ visibilityProperty: true }) === true)
    .toBe(false);
  await page.getByTestId('header-pane-button-editor').click();
  await expect.element(text).toBeVisible();
  await expect.element(part('[data-editor-region]')).toHaveFocus();
  await userEvent.keyboard(selectAll);
  await userEvent.keyboard(copy);
  expect((await commands.readSystemClipboard()).text).toBe(markdown);
});

test('copying a page for reading leaves its embedded source box alone', async () => {
  const target = 'varieties.md';
  const home = 'index-of-fruit.md';
  const markdown = '<Varieties>\n\nGala\n\n</Varieties>\n\nMore\n';
  await openWebWindow({ documents: { [target]: markdown, [home]: 'Seasonal produce' } });
  const box = visual.getByText('Gala');
  await box.click();
  expect(part('.raw-mdx-fallback-wrapper .cm-content')).toContainElement(box.element());
  await page.getByRole('treeitem', { name: home, exact: true }).click();
  await visual.getByText('Seasonal produce').click();
  const reader = await openFromSearch(target);
  await expect.element(reader).toHaveFocus();
  await expect.element(box).toBeVisible();
  await userEvent.keyboard(selectAll);
  await userEvent.keyboard(copy);
  expect((await commands.readSystemClipboard()).text).toBe(markdown);
  await expect.element(reader).toHaveFocus();
});

async function openVersion(target: string, markdown: string) {
  await openBrainWindow({
    viewport: { width: 1280, height: 720 },
    documents: [target],
    threads: [],
    documentText: () => markdown,
    ...versionAnswers(target, [markdown]),
  });
  await page.getByRole('treeitem', { name: target }).click();
  await page.getByRole('tab', { name: 'Timeline' }).click();
  await page.getByTestId('timeline-entry-open').first().click();
  return page.getByTestId('timeline-diff-pane');
}

async function changePageUnderVersion(target: string, markdown: string, expected: string) {
  const provider = window.__activeProvider;
  assert(provider && provider.configuration.name === target && provider.isSynced);
  applyRemoteChange(provider.document, (remote) => replaceRawBody(remote, markdown));
  await expect
    .element(page.getByRole('textbox', { name: 'Page content', includeHidden: true }))
    .toMatchTextContent(expected);
}

test('Select All with a version from the Timeline open does not take the page under it', async () => {
  const target = 'recipe.md';
  const code = '```js\nconst weight = 3;\n```';
  const version = await openVersion(target, `Two **pears**.\n\n${code}\n`);
  await expect.element(version.getByText('pears', { exact: true })).toBeVisible();
  const copiedSource = async () => {
    await userEvent.keyboard(selectAll + copy);
    const [item] = await navigator.clipboard.read();
    return { types: item?.types, text: (await navigator.clipboard.readText()).trim() };
  };

  expect(part('[data-timeline-entry-version][aria-pressed="true"]')).toHaveFocus();
  await userEvent.keyboard(selectAll + copy);
  const formatted = await clipboardFormats();
  expect(document.getSelection()?.getRangeAt(0).intersectsNode(version.element())).toBe(true);
  expect(formatted.text.trim()).toMatch(/^Two pears\.\s+const weight = 3;$/);
  expect(formatted.html).toContain('pears');
  expect(formatted.html).not.toContain('JavaScript');
  await changePageUnderVersion(target, 'Three plums.\n', 'Three plums.');
  await version.getByTestId('timeline-diff-render-source').click();
  await version.getByText('Two **pears**.', { exact: false }).click();
  expect(await copiedSource()).toEqual({
    types: ['text/plain'],
    text: `Two **pears**.\n\n${code}`,
  });
  await version.getByTestId('timeline-diff-compare-current').click();
  await expect
    .element(version.getByText('Three plums.', { exact: false }), COMPARISON_IS_DRAWN)
    .toBeVisible();
  expect((await copiedSource()).text).toMatch(
    /^Three plums\.\s+Two \*\*pears\*\*\.\s+```js\s+const weight = 3;\s+```$/,
  );
});

test('dragging and Select All in a Timeline comparison copy only the shown version', async () => {
  const target = 'invoice.md';
  const shown = 'Do send the invoice.';
  const deadline = 'Pay by Friday.';
  const pane = await openVersion(target, `${shown}\n\n${deadline}\n`);
  await expect.element(pane.getByText(shown)).toBeVisible();
  await changePageUnderVersion(
    target,
    `Do not send the invoice.\n\n${deadline}\n\nAn extra paragraph.\n`,
    'Do not',
  );
  await pane.getByTestId('timeline-diff-compare-current').click();
  const line = () =>
    Array.from(pane.element().querySelectorAll('p:has(del)')).find((p) =>
      p.textContent.includes('invoice'),
    );
  await expect.poll(line, COMPARISON_IS_DRAWN).toBeVisible();
  const paragraph = line();
  assert(paragraph);
  const range = new Range();
  range.selectNodeContents(paragraph);
  const rects = Array.from(range.getClientRects());
  const start = rects[0];
  const end = rects.at(-1);
  assert(start && end);
  const left = start.left + 1;
  const y = start.top + start.height / 2;
  await userEvent.pointer([
    { coords: { x: left, y } },
    { keys: '[MouseLeft>]' },
    ...Array.from({ length: 18 }, (_, i) => ({
      coords: { x: left + ((end.right - 1 - left) * (i + 1)) / 18, y },
    })),
    { keys: '[/MouseLeft]' },
  ]);
  expect.soft(document.getSelection()?.toString()).toBe(shown);
  for (const selection of ['drag', 'all']) {
    await navigator.clipboard.writeText('untouched');
    if (selection === 'all') await userEvent.keyboard(selectAll);
    await userEvent.keyboard(copy);
    const copied = await clipboardFormats();
    const expected = selection === 'all' ? [shown, deadline] : [shown];
    expect.soft(copied.text.trim(), selection).toBe(expected.join('\n\n'));
    const richText = new DOMParser()
      .parseFromString(copied.html, 'text/html')
      .body.textContent.trim();
    expect.soft(richText, selection).toBe(expected.join(''));
  }
});
