import type { Editor } from '@tiptap/core';
import { describe, expect, onTestFinished, test } from 'vitest';
import * as Y from 'yjs';
import { mountCollabEditor, pressEditorKey } from '../editor-rig.test-helper';
import { SwitchedOnMarks } from './switched-on-marks';

function boldSwitchedOnInASharedPage(): { editor: Editor; somebodyElseTypes: () => void } {
  const page = new Y.Doc();
  const editor = mountCollabEditor(page, [SwitchedOnMarks]);
  onTestFinished(() => {
    const host = editor.options.element as HTMLElement;
    editor.destroy();
    host.remove();
  });
  editor.commands.setContent('<p>End.</p><p>red apple</p>');
  editor.commands.focus('end');
  expect(pressEditorKey(editor, 'Mod-b')).toEqual({ handled: true, docMoved: false });

  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(page));
  return {
    editor,
    somebodyElseTypes: () => {
      const known = Y.encodeStateVector(peer);
      const firstLine = peer.getXmlFragment('default').get(0) as Y.XmlElement;
      (firstLine.get(0) as Y.XmlText).insert(0, 'x');
      Y.applyUpdate(page, Y.encodeStateAsUpdate(peer, known));
      expect(editor.state.doc.firstChild?.textContent).toBe('xEnd.');
    },
  };
}

function marksOfTheNextWord(editor: Editor): string[] {
  editor.view.dispatch(editor.state.tr.insertText('wet'));
  return editor.state.doc.lastChild?.lastChild?.marks.map((mark) => mark.type.name) ?? [];
}

describe('bold switched on with nothing typed yet', () => {
  test('stays on when somebody else changes the page', () => {
    const { editor, somebodyElseTypes } = boldSwitchedOnInASharedPage();

    somebodyElseTypes();

    expect(marksOfTheNextWord(editor)).toEqual(['bold']);
  });

  test.each([
    [
      'deletes a letter',
      ({ state, view }: Editor) =>
        view.dispatch(state.tr.delete(state.selection.from - 1, state.selection.from)),
    ],
    ['undoes', (editor: Editor) => pressEditorKey(editor, 'Mod-z')],
  ])('goes off when the person %s', (_label, ownChange) => {
    const { editor } = boldSwitchedOnInASharedPage();
    const before = editor.state.doc;

    ownChange(editor);

    expect(editor.state.doc).not.toBe(before);
    expect(marksOfTheNextWord(editor)).toEqual([]);
  });

  test('does not end a composition that has just begun', () => {
    const { editor, somebodyElseTypes } = boldSwitchedOnInASharedPage();
    editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(editor.view.composing).toBe(true);

    somebodyElseTypes();

    expect(editor.view.composing).toBe(true);
  });
});
