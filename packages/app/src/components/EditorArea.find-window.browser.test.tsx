import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openBrainWindow } from './brain-window.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const FIND = '{ControlOrMeta>}f{/ControlOrMeta}';
const ask = page.getByTestId('bottom-composer');
const query = page.getByRole('textbox', { name: 'Find', exact: true });

const paragraphs = Array.from({ length: 80 }, (_, i) => `Line ${i}`);
paragraphs[20] = 'A pear tree';
paragraphs[60] = 'Another pear tree';
const PAGE = paragraphs.join('\n\n');
const TABLE = [
  '| Fruit | Note |',
  '| - | - |',
  ...paragraphs.map((line) => `| ${line} | Note |`),
].join('\n');

function searchRows(): Element {
  const rows = query.element().closest('search, .cm-search');
  assert(rows !== null);
  return rows;
}

function pane(): Element {
  return page.getByTestId('editor-scroll-container').element();
}

function roomAroundMatch(): number {
  const match = document.querySelector('.ok-find-match-active, .cm-searchMatch-selected');
  if (match === null) return Number.NEGATIVE_INFINITY;
  const hit = match.getBoundingClientRect();
  const port = pane().getBoundingClientRect();
  const rows = searchRows().getBoundingClientRect();
  const isAbove = rows.top < port.top;
  const header = match.closest('table')?.querySelector('th')?.getBoundingClientRect();
  const isAskShown = ask.element().checkVisibility({ visibilityProperty: true });
  const top = Math.max(port.top, isAbove ? rows.bottom : port.top, header?.bottom ?? port.top);
  const bottom = Math.min(
    port.bottom,
    isAbove ? port.bottom : rows.top,
    isAskShown ? ask.element().getBoundingClientRect().top : port.bottom,
  );
  return Math.min(hit.top - top, bottom - hit.bottom) / hit.height;
}

function openPagesInTheEditor() {
  vi.stubGlobal('__OK_EDITOR_MODE__', 'wysiwyg');
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
}

async function openNote(documentText: string) {
  openPagesInTheEditor();
  await openPaneWindow({ documentText: () => documentText });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).dblClick();
  await expect.element(page.getByText('Line 0', { exact: true })).toBeVisible();
}

async function openMarkdown() {
  await userEvent.keyboard('{ControlOrMeta>}{Alt>}m{/Alt}{/ControlOrMeta}');
  await page.getByRole('textbox', { name: 'Markdown source' }).click();
}

test.each([
  ['on the page', PAGE, false],
  ['in a table under its pinned header', TABLE, false],
  ['in the Markdown', PAGE, true],
])(
  'Find keeps the word it stands on in sight %s in a short window, and the Ask AI draft with it',
  async (_where, text, isMarkdown) => {
    await openNote(text);
    const draft = ask.getByRole('textbox');
    await draft.click();
    await userEvent.keyboard('My draft');
    if (isMarkdown) await openMarkdown();
    await userEvent.keyboard(FIND);
    await expect.element(query).toHaveFocus();
    await userEvent.keyboard('pear');
    if (isMarkdown) await userEvent.keyboard('{Enter}');
    await expect.poll(roomAroundMatch).toBeGreaterThan(1);

    await page.viewport(640, 360);
    if (!isMarkdown) {
      await page.getByRole('button', { name: 'Show replace' }).click();
      await query.click();
    }
    await userEvent.keyboard('{Enter}');
    await expect
      .poll(() => document.querySelector('.ok-find-match-active, .cm-searchMatch-selected'))
      .toHaveTextContent('pear');
    await expect.poll(roomAroundMatch).toBeGreaterThan(0.4);

    await userEvent.keyboard('{Escape}');
    await page.viewport(1600, 900);
    await expect.element(draft).toBeVisible();
    await expect.element(draft).toHaveTextContent('My draft');
  },
);

test.each([
  ['on the page', false, 'Replace all matches'],
  ['in the Markdown', true, 'Replace all'],
])(
  'the search rows %s leave half of a short pane free and scroll to the last button',
  async (_where, isMarkdown, lastButton) => {
    await openNote(PAGE);
    if (isMarkdown) await openMarkdown();
    else await page.getByText('Line 0', { exact: true }).click();
    await userEvent.keyboard(FIND);
    await expect.element(query).toHaveFocus();
    if (!isMarkdown) await page.getByRole('button', { name: 'Show replace' }).click();
    await page.viewport(400, 260);
    const last = page.getByRole('button', { name: lastButton, exact: true });
    const isLastButtonInRows = () => {
      const button = last.element().getBoundingClientRect();
      const rows = searchRows().getBoundingClientRect();
      return button.top >= rows.top && button.bottom <= rows.bottom;
    };
    await expect.poll(isLastButtonInRows).toBe(false);
    await userEvent.wheel(searchRows(), { delta: { y: 1000 } });
    await expect.poll(isLastButtonInRows).toBe(true);
    if (isMarkdown) {
      const half = pane().getBoundingClientRect().height / 2;
      expect(searchRows().getBoundingClientRect().height).toBeLessThanOrEqual(half + 1);
    }
  },
);

test('Replace and the word it is for are both in sight on a laptop at 200%', async () => {
  openPagesInTheEditor();
  await openBrainWindow({
    viewport: { width: 640, height: 316 },
    documents: ['note.md'],
    documentText: () => PAGE,
    address: storedDocumentPath('note.md'),
    threads: [],
  });
  await page
    .getByRole('textbox', { name: 'Page content' })
    .getByText('Line 0', { exact: true })
    .click();
  await userEvent.keyboard(FIND);
  await userEvent.keyboard('pear');
  await page.getByRole('button', { name: 'Show replace' }).click();
  const replacement = page.getByRole('textbox', { name: 'Replace', exact: true });
  await expect.element(replacement).toBeInViewport({ ratio: 1 });
  await expect.poll(roomAroundMatch).toBeGreaterThan(0);

  await query.click();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByText('Another pear tree')).toBeVisible();
  await expect.poll(roomAroundMatch).toBeGreaterThan(0.4);
});

test('Find shows the word in a text file in a short window', async () => {
  await openPaneWindow({
    documents: ['note.txt'],
    documentText: () => paragraphs.join('\n'),
    viewport: { width: 1600, height: 900 },
  });
  await page.getByRole('treeitem', { name: 'note.txt', exact: true }).dblClick();
  await page.getByText('Line 0', { exact: true }).click();
  await page.viewport(640, 360);
  await userEvent.keyboard(FIND);
  await userEvent.keyboard('pear{Enter}');
  await expect.poll(roomAroundMatch).toBeGreaterThan(1);
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByText('Another pear tree')).toBeVisible();
  await expect.poll(roomAroundMatch).toBeGreaterThan(1);
});
