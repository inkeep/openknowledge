import { type Editor, getSchema } from '@tiptap/core';
import { EditorState as PMEditorState, TextSelection } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { describe, expect, test } from 'vitest';
import {
  autonomousFragmentEditAllowed,
  isLocalUserActivityOrigin,
  markAutonomousFragmentEdit,
} from './autonomous-fragment-edit.ts';
import { setEditorSourceMode } from './editor-mode-context.ts';
import { sharedExtensions } from './shared.ts';

function fakeEditor(): Editor {
  return {} as Editor;
}

test('only the editor hidden behind the Markdown one stops editing on its own', () => {
  const hidden = fakeEditor();
  const visible = fakeEditor();
  setEditorSourceMode(hidden, true);
  expect(autonomousFragmentEditAllowed(hidden)).toBe(false);
  expect(autonomousFragmentEditAllowed(visible)).toBe(true);

  setEditorSourceMode(hidden, false);
  expect(autonomousFragmentEditAllowed(hidden)).toBe(true);
});

describe('isLocalUserActivityOrigin', () => {
  function editorState() {
    const schema = getSchema(sharedExtensions);
    return PMEditorState.create({
      doc: schema.node('doc', null, [schema.node('paragraph', null, [schema.text('body')])]),
    });
  }

  function selectionMove() {
    const state = editorState();
    return state.tr.setSelection(TextSelection.create(state.doc, 3));
  }

  test('a local caret move is user activity', () => {
    expect(isLocalUserActivityOrigin(selectionMove())).toBe(true);
  });

  test('local typing is user activity', () => {
    expect(isLocalUserActivityOrigin(editorState().tr.insertText('x', 1))).toBe(true);
  });

  test('a collaboration binding re-render is not user activity', () => {
    const tr = selectionMove().setMeta(ySyncPluginKey, { isChangeOrigin: true, binding: {} });
    expect(isLocalUserActivityOrigin(tr)).toBe(false);
  });

  test('a snapshot render is not user activity', () => {
    const tr = selectionMove().setMeta(ySyncPluginKey, { snapshot: null, prevSnapshot: null });
    expect(isLocalUserActivityOrigin(tr)).toBe(false);
  });

  test('an autonomous NodeView swap is not user activity', () => {
    expect(
      isLocalUserActivityOrigin(markAutonomousFragmentEdit(editorState().tr.insertText('x', 1))),
    ).toBe(false);
  });
});
