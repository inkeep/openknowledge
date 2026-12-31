import { Editor, EditorContent, type JSONContent } from '@tiptap/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { textPosition } from '../editor-rig.test-helper';
import { getEditorContentMarkdownManager } from '../utils/md-singleton';
import { sharedExtensions } from './shared';

afterEach(() => {
  __resetServerCapabilitiesStoreForTests();
});

function openNote(content: JSONContent): Editor {
  setAdvertisedServerCapabilities({ linkGraph: false });
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: sharedExtensions,
    content,
  });
  onTestFinished(() => editor.destroy());
  renderWithI18n(<EditorContent editor={editor} />);
  return editor;
}

test('a brain that keeps no list of tags still lets you type one, without asking it for the list', async () => {
  const editor = openNote({ type: 'doc', content: [{ type: 'paragraph' }] });

  await userEvent.click(editor.view.dom);
  await userEvent.keyboard('#pilot');
  await expect.element(page.getByRole('option', { selected: true })).toBeVisible();
  await expect
    .element(page.getByText("Couldn't load tags", { exact: false }))
    .not.toBeInTheDocument();
  await userEvent.keyboard('{Enter}');

  expect(editor.state.doc.firstChild?.firstChild?.attrs.value).toBe('pilot');
});

test('a tag picked behind a picture in the line takes the place of what was typed, and nothing more', async () => {
  const markdown = getEditorContentMarkdownManager();
  const editor = openNote(markdown.parseWithFallback('See ![[Shelf.png]] and'));

  editor.commands.focus('end');
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  await userEvent.keyboard(' #pilot');
  await expect.element(page.getByRole('option', { selected: true })).toBeVisible();
  await userEvent.keyboard('{Enter}');

  expect(markdown.serialize(editor.getJSON()).trim()).toBe('See ![[Shelf.png]] and #pilot');
});

test('an arrow key in the menu does not lead out of the hidden note one writes in', async () => {
  const markdown = getEditorContentMarkdownManager();
  const editor = openNote(markdown.parseWithFallback('near %%ask Bob%% far'));
  editor
    .chain()
    .focus()
    .setTextSelection(textPosition(editor, 'Bob') + 'Bob'.length)
    .run();
  await expect.poll(() => editor.view.hasFocus()).toBe(true);

  await userEvent.keyboard('{Backspace} #pilot');
  await expect.element(page.getByRole('option', { selected: true })).toBeVisible();
  await userEvent.keyboard('{ArrowDown}{Escape} now');

  expect(markdown.serialize(editor.getJSON()).trim()).toBe('near %%ask Bo \\#pilot now%% far');
});
