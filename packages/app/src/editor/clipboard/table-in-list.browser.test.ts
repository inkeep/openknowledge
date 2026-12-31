import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import {
  joinQuickChangesIntoOneUndoStep,
  readUndoManager,
  textPosition,
} from '../editor-rig.test-helper';
import { sharedExtensions } from '../extensions/shared';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';

test.each(['before', 'after'])(
  'a later item keeps edits made %s the table arrives, with separate Undo in each window',
  async (when) => {
    const mine = new Y.Doc();
    const theirs = new Y.Doc();
    onTestFinished(() => {
      mine.destroy();
      theirs.destroy();
    });
    const list = '1. Gather\n2. Sort\n3. Label\n';
    const editor = await mountClipboardEditor(list, null, { shared: mine });
    joinQuickChangesIntoOneUndoStep(editor);
    readUndoManager(editor)?.stopCapturing();
    const send = () => Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine));
    const receive = () => Y.applyUpdate(mine, Y.encodeStateAsUpdate(theirs));
    send();
    const other = new Editor({
      extensions: [...sharedExtensions, Collaboration.configure({ document: theirs })],
    });
    onTestFinished(() => other.destroy());
    editor.commands.setTextSelection(textPosition(editor, 'Sort') + 'Sort'.length);
    editor.commands.insertContent(' fruit');
    const clipboard = new DataTransfer();
    clipboard.setData('text/plain', 'Bin\tCount\nPears\t12');
    dispatchClipboardEvent(editor, 'paste', clipboard);
    if (when === 'after') send();
    other.commands.insertContentAt(textPosition(other, 'Label') + 'Label'.length, ' each bag');
    receive();
    send();

    const edited = '1. Gather\n2. Sort fruit\n3. Label each bag\n';
    const pasted = edited.replace(
      'fruit',
      'fruit\n   | Bin | Count |\n   | - | - |\n   | Pears | 12 |\n',
    );
    const expectBothPages = (expected: string) => {
      for (const page of [editor, other]) {
        expect.soft(markdown.serialize(page.getJSON())).toBe(expected);
      }
    };

    expectBothPages(pasted);
    editor.commands.undo();
    send();
    expectBothPages(edited);
    editor.commands.redo();
    send();
    expectBothPages(pasted);
    other.commands.undo();
    receive();
    expectBothPages(pasted.replace(' each bag', ''));
    other.commands.redo();
    receive();
    expectBothPages(pasted);
  },
);

test.each([
  ['a table', 'text/plain', '| Stop | Time |\n| --- | --- |\n| Mill | Noon |'],
  ['spreadsheet rows', 'text/plain', 'Stop\tTime\nMill\tNoon'],
  ['a picture', 'text/plain', '![Map](map.png)'],
  ['tabs', 'text/plain', '<Tabs>\n<Tab title="One">\nFirst\n</Tab>\n</Tabs>'],
  ['a divider from a web page', 'text/html', '<hr>'],
  ['a quote that ends in a table', 'text/plain', '> Stops\n>\n> | Stop |\n> | --- |\n> | Mill |'],
  ['a message of two lines', 'text/html', '<p style="white-space:pre-wrap">Mill\nPier</p>'],
])('Undo of a word typed right behind %s leaves what was pasted', async (_what, type, copied) => {
  const page = new Y.Doc();
  onTestFinished(() => page.destroy());
  const editor = await mountClipboardEditor('> Directions\n\nDestinations\n', null, {
    shared: page,
  });
  joinQuickChangesIntoOneUndoStep(editor);
  editor.commands.setTextSelection(textPosition(editor, 'Directions') + 'Directions'.length);
  const clipboard = new DataTransfer();
  clipboard.setData(type, copied);
  dispatchClipboardEvent(editor, 'paste', clipboard);
  const pasted = markdown.serialize(editor.getJSON());
  expect(pasted).not.toBe('> Directions\n\nDestinations\n');

  editor.commands.insertContent('Walk');
  expect(editor.state.doc.textContent).toContain('Walk');
  editor.commands.undo();

  expect(markdown.serialize(editor.getJSON())).toBe(pasted);
});
