import { Schema } from '@tiptap/pm/model';
import { EditorState, NodeSelection } from '@tiptap/pm/state';
import { expect, test } from 'vitest';
import { setNodeAttrsKeepingSelection } from './set-node-attrs.ts';

const schema = new Schema({
  nodes: {
    doc: { content: 'image+' },
    image: { attrs: { src: { default: '' } } },
    text: {},
  },
});

test.each([
  ['the changed block', 0],
  ['another block', 1],
])('a write to a block keeps the selection on %s', (_which, selected) => {
  const doc = schema.node('doc', null, [
    schema.node('image', { src: 'draft.png' }),
    schema.node('image', { src: 'other.png' }),
  ]);
  const state = EditorState.create({ doc, selection: NodeSelection.create(doc, selected) });

  const next = state.apply(setNodeAttrsKeepingSelection(state.tr, 0, { src: 'final.png' }));

  expect(next.doc.child(0).attrs.src).toBe('final.png');
  expect(next.selection.toJSON()).toEqual({ type: 'node', anchor: selected });
});
