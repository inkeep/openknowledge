import { EditorView } from '@codemirror/view';
import type { TiptapEditorHTMLElement } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { assert, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { getSelectionContext } from '@/editor/selection-context';
import { persistMode } from '@/editor/use-editor-mode';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { dragPointer } from '../../tests/foundation/native-pointer.test-helper';
import { openPaneWindow } from './pane-window.test-helper';

const quote = page.getByTestId('composer-selection-pill');
const markdown = page.getByRole('textbox', { name: 'Markdown source' });
const CUT = '{ControlOrMeta>}x{/ControlOrMeta}';

async function openNote(text: string, mode: 'source' | 'wysiwyg') {
  persistMode(mode);
  await openPaneWindow({ documentText: () => text });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
}

function dropAfter(line: Element, text: string) {
  const source = EditorView.findFromDOM(line as HTMLElement);
  if (source) {
    const at = source.posAtDOM(line, line.childNodes.length);
    source.dispatch({
      changes: { from: at, insert: text },
      selection: { anchor: at + text.length },
      userEvent: 'input.drop',
    });
    return;
  }
  const editor = line.closest<TiptapEditorHTMLElement>('.ProseMirror')?.editor;
  assert(editor);
  const at = editor.view.posAtDOM(line, line.childNodes.length);
  const { tr } = editor.state;
  tr.insertText(text, at);
  editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, at + text.length)));
}

test.for([
  ['property', '6'],
  ['page', '6'],
  ['page', '{Backspace}'],
  ['page', CUT],
  ['Markdown', '6'],
  ['Markdown', CUT],
] as const)(
  'replacing a selection in the %s with %s before asking removes the quote',
  async ([place, keys]) => {
    await openNote('---\ncount: 340\n---\n\nAutumn', place === 'Markdown' ? 'source' : 'wysiwyg');
    if (place === 'property') {
      await page.getByRole('spinbutton').click();
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
    } else {
      const surface = place === 'Markdown' ? markdown : page;
      await surface.getByText('Autumn', { exact: true }).dblClick();
    }
    await expect.element(quote).toBeVisible();
    await userEvent.keyboard(keys);
    await expect.element(quote).not.toBeInTheDocument();
  },
);

test('cutting a word in the Markdown view after adding a second cursor removes the quote', async () => {
  await openNote('Autumn\n\nWinter', 'source');
  await markdown.getByText('Autumn', { exact: true }).dblClick();
  await expect.element(quote).toBeVisible();
  await markdown.getByText('Winter', { exact: true }).click({ modifiers: ['ControlOrMeta'] });
  await userEvent.keyboard(CUT);
  await expect.element(markdown.getByText('Autumn', { exact: true })).not.toBeInTheDocument();
  await expect.element(quote).not.toBeInTheDocument();
});

test('deleting a line selected in the Markdown view removes the quote', async () => {
  await openNote('Autumn\nWinter\nSpring', 'source');
  await markdown.getByText('Winter', { exact: true }).tripleClick();
  await expect.element(quote).toBeVisible();
  await userEvent.keyboard('{ControlOrMeta>}{Shift>}k{/Shift}{/ControlOrMeta}');
  await expect.element(markdown.getByText('Winter', { exact: true })).not.toBeInTheDocument();
  await expect.element(quote).not.toBeInTheDocument();
});

test.for(['source', 'wysiwyg'] as const)(
  'text dropped elsewhere on the page in %s mode leaves the quote',
  async (mode) => {
    await openNote('Autumn\n\nWinter', mode);
    const surface = mode === 'source' ? markdown : page;
    await surface.getByText('Autumn', { exact: true }).dblClick();
    await expect.element(quote).toBeVisible();
    dropAfter(surface.getByText('Winter', { exact: true }).element(), ' plan');
    await expect.element(surface.getByText('Winter plan', { exact: true })).toBeVisible();
    await page.getByRole('textbox', { name: 'Ask AI', exact: true }).click();
    await expect.element(quote).toBeVisible();
  },
);

test('an excerpt stays with a question already started when the selected words are deleted', async () => {
  await openNote('Autumn', 'wysiwyg');
  await page.getByRole('textbox', { name: 'Ask AI', exact: true }).click();
  await userEvent.keyboard('When?');
  await page.getByText('Autumn', { exact: true }).dblClick();
  await expect.element(quote).toBeVisible();
  await userEvent.keyboard('{Backspace}');
  await expect.element(page.getByText('Autumn', { exact: true })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'note.md (selection) Show selection preview' }).click();
  await expect.element(page.getByTestId('composer-selection-preview')).toHaveTextContent('Autumn');
});

test('the toolbar can still make a sentence just above Ask AI bold while a question waits', async ({
  signal,
}) => {
  const sentence =
    'Doors open at six and the band plays until midnight, while the kitchen serves soup and pie.';
  const text = Array.from({ length: 6 }, () => sentence).join(' ');
  const lines = Array.from({ length: 30 }, (_, i) => `Item ${i} of the plan`);
  await openNote(['Autumn', ...lines, text, ...lines].join('\n\n'), 'wysiwyg');
  await page.getByText('Autumn', { exact: true }).dblClick();
  await expect.element(quote).toBeVisible();
  await page.getByRole('textbox', { name: 'Ask AI', exact: true }).click();
  await userEvent.keyboard('Who opens the hall?');

  const passage = page.getByText(text, { exact: true }).element();
  const card = page.getByTestId('ask-ai-composer-card').element();
  const port = page.getByTestId('editor-scroll-container').element();
  const range = document.createRange();
  range.selectNodeContents(passage);
  function line(index: number) {
    const rect = range.getClientRects()[index];
    assert(rect);
    return rect;
  }
  await expect
    .poll(() => {
      const off = line(1).top - (card.getBoundingClientRect().top - 76);
      port.scrollTop += off;
      return Math.abs(off);
    })
    .toBeLessThan(1);
  const from = line(1);
  const to = line(2);
  const top = card.getBoundingClientRect().top;
  await dragPointer(
    { clientX: from.left + 1, clientY: from.top + from.height / 2 },
    { clientX: to.left + 100, clientY: to.top + to.height / 2 },
    { clientX: to.right - 20, clientY: to.top + to.height / 2 },
  );
  const marked = String(getSelection()).trim();
  expect(marked.length).toBeGreaterThan(sentence.length);
  await expect.poll(() => getSelectionContext('note.md', 'wysiwyg')?.markdown.trim()).toBe(marked);
  await framesPassed(signal);
  expect(card.getBoundingClientRect().top).toBe(top);
  await page.getByTestId('bubble-menu-bar').getByRole('button', { name: 'Bold' }).click();
  await expect.poll(() => passage.querySelector('strong')?.textContent?.trim()).toBe(marked);
});
