import { EditorView } from '@codemirror/view';
import type { TiptapEditorHTMLElement } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { assert, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { persistMode } from '@/editor/use-editor-mode';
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
  await page.getByRole('button', { name: 'Show selection preview' }).click();
  await expect.element(page.getByTestId('composer-selection-preview')).toHaveTextContent('Autumn');
});
