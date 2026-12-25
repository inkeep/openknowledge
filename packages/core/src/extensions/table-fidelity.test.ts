import { Editor } from '@tiptap/core';
import { EditorState } from '@tiptap/pm/state';
import { expect, onTestFinished, test } from 'vitest';
import { sharedExtensions } from './shared.ts';

test('a page that takes no edits still draws its tables through the view that lets a wide one scroll', () => {
  const editor = new Editor({
    element: null,
    extensions: sharedExtensions,
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
    editable: false,
  });
  onTestFinished(() => editor.destroy());

  expect(editor.isEditable).toBe(false);
  const { plugins } = EditorState.create({
    schema: editor.schema,
    plugins: editor.extensionManager.plugins,
  });
  const views = plugins.flatMap(({ props }) => Object.keys(props.nodeViews ?? {}));
  expect(views).toContain('table');
});
