import { MarkdownManager } from '@inkeep/openknowledge-core';
import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { getSchema } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { expect, test } from 'vitest';
import { sharedExtensions } from './shared';
import { getSourceDirtyPlugin } from './source-dirty-observer.test-helper';

const schema = getSchema(sharedExtensions);
const manager = new MarkdownManager({ extensions: coreExtensions });

const PAGE = `Above words.

<Callout type="note">

Remember the budget.

Second line.

</Callout>

Last words.
`;

function placeOf(doc: Node, words: string): number {
  let place = -1;
  doc.descendants((node, pos) => {
    if (place < 0 && node.isText && node.text?.includes(words))
      place = pos + node.text.indexOf(words);
  });
  return place;
}

function openPage(markdown: string): EditorState {
  const json = manager.parse(markdown, { sourcePath: 'notes/page.md' });
  const doc = schema.nodeFromJSON(json);
  return EditorState.create({ schema, doc, plugins: [getSourceDirtyPlugin()] });
}

function selectFromAboveIntoTheCallout(): EditorState {
  const state = openPage(PAGE);
  const [from, to] = [placeOf(state.doc, 'words.'), placeOf(state.doc, 'the budget')];
  return state.apply(state.tr.setSelection(TextSelection.create(state.doc, from, to)));
}

function changedComponents(state: EditorState): [string, boolean][] {
  const found: [string, boolean][] = [];
  state.doc.descendants((node) => {
    if (node.type.name === 'jsxComponent') found.push([node.textContent, node.attrs.sourceDirty]);
  });
  return found;
}

test('deleting a selection that starts above a component and ends in it marks the component as changed', () => {
  const state = selectFromAboveIntoTheCallout();
  const after = state.applyTransaction(state.tr.deleteSelection()).state;
  expect(after.doc.textContent).not.toContain('Remember');
  expect(changedComponents(after)).toEqual([['Second line.', true]]);
});

test('typing over such a selection marks the component as changed', () => {
  const state = selectFromAboveIntoTheCallout();
  const after = state.applyTransaction(state.tr.insertText('Z')).state;
  expect(changedComponents(after)).toEqual([['Second line.', true]]);
});

test('dragging such a selection further down marks the part that stays and the part that moved', () => {
  const state = selectFromAboveIntoTheCallout();
  const dragged = state.selection.content();
  const drop = state.tr.deleteSelection();
  drop.replaceRange(drop.doc.content.size, drop.doc.content.size, dragged);
  expect(changedComponents(state.applyTransaction(drop).state)).toEqual([
    ['Second line.', true],
    ['Remember ', true],
  ]);
});

const NOTE = `> [!note]
> See ![](plan.png) here.
`;

const TOGGLES = `<details data-topic="setup">
<summary>More</summary>

<Accordion title="Inner">

Second line.

</Accordion>

</details>
`;

const marks = (state: EditorState) => changedComponents(state).map(([, changed]) => changed);

test.each([
  ['only text', '> [!note]\n> Just words.\n', ['above', 'below', 'end']],
  ['a picture', NOTE, ['below', 'end']],
  ['a component', TOGGLES, ['below', 'end']],
] as const)(
  'a copy of a component that holds %s stays as it was written',
  (_holds, written, places) => {
    const state = openPage(`Above words.\n\n${written}\nLast words.\n`);
    const above = state.doc.child(0).nodeSize;
    const positions = {
      above,
      below: above + state.doc.child(1).nodeSize,
      end: state.doc.content.size,
    };
    const copy = schema.nodeFromJSON(manager.parse(written)).child(0);
    for (const place of places) {
      const after = state.applyTransaction(state.tr.insert(positions[place], copy)).state;
      expect(marks(after)).not.toContain(true);
      expect(marks(after)).toHaveLength(2 * marks(state).length);
    }
  },
);

test('a component that takes the place of another one stays as it was written', () => {
  const state = openPage(`${NOTE}\n${TOGGLES}`);
  const [note, toggles] = [state.doc.child(0), state.doc.child(1)];
  const swapped = state.tr.replaceWith(0, note.nodeSize + toggles.nodeSize, [toggles, note]);
  expect(marks(state.applyTransaction(swapped).state)).not.toContain(true);
  const pastedOver = state.tr.replaceWith(0, note.nodeSize, toggles);
  expect(marks(state.applyTransaction(pastedOver).state)).not.toContain(true);
});
