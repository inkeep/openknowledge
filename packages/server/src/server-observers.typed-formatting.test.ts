import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { updateYFragment } from '@tiptap/y-tiptap';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { setupServerObservers } from './server-observers.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function openPage(markdown: string) {
  const doc = new Y.Doc();
  const xmlFragment = doc.getXmlFragment('default');
  const ytext = doc.getText('source');
  const editor = new Editor({
    element: null,
    extensions: sharedExtensions,
    content: mdManager.parse(markdown),
  });
  const shared = { mapping: new Map(), isOMark: new Map() };
  const share = () => updateYFragment(doc, xmlFragment, editor.state.doc, shared);
  share();
  const stopObserving = setupServerObservers({
    doc,
    xmlFragment,
    ytext,
    mdManager,
    schema: editor.schema,
  });
  editor.on('transaction', share);
  onTestFinished(() => {
    stopObserving();
    editor.destroy();
    doc.destroy();
  });
  return { editor, saved: () => ytext.toString() };
}

function enter(editor: Editor, text: string): void {
  const { view, extensionManager } = editor;
  const { from, to } = view.state.selection;
  const insert = () => view.state.tr.insertText(text, from, to);
  const handled = extensionManager.plugins.some((plugin) =>
    plugin.props.handleTextInput?.call(plugin, view, from, to, text, insert),
  );
  if (!handled) view.dispatch(insert());
}

test.each([
  ['typed key by key', (text: string) => [...text]],
  ['handed over in one piece', (text: string) => [text]],
])('formatting %s is saved as formatting', (_how, pieces) => {
  const { editor, saved } = openPage('Start\n\nSecond short line stays.\n');
  editor.commands.setTextSelection(1 + 'Start'.length);

  for (const piece of pieces(' **bold**')) enter(editor, piece);
  expect(saved()).toBe('Start **bold**\n\nSecond short line stays.\n');

  for (const piece of pieces(' then *italic*')) enter(editor, piece);
  expect(saved()).toBe('Start **bold** then *italic*\n\nSecond short line stays.\n');
});
