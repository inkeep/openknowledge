import { Schema } from '@tiptap/pm/model';
import { EditorState, NodeSelection, TextSelection } from '@tiptap/pm/state';
import { expect, test } from 'vitest';
import { BridgeIdPlugin, getBridgeId } from './bridge-id-plugin.ts';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    jsxComponent: {
      group: 'block',
      content: 'block*',
      attrs: { componentName: { default: 'Unknown' } },
      selectable: true,
    },
    text: { group: 'inline' },
  },
  marks: {},
});

const p = (text = ''): ReturnType<Schema['node']> =>
  text ? schema.node('paragraph', null, [schema.text(text)]) : schema.node('paragraph');
const jsx = (name: string, children: ReturnType<Schema['node']>[] = []) =>
  schema.node('jsxComponent', { componentName: name }, children);

function makeState(doc: ReturnType<Schema['node']>): EditorState {
  const ext = BridgeIdPlugin;
  // biome-ignore lint/suspicious/noExplicitAny: PM plugin extraction
  const plugins = (ext.config.addProseMirrorPlugins as any).call({ editor: null });
  return EditorState.create({ doc, plugins });
}

function componentIds(state: EditorState): (string | undefined)[] {
  const ids: (string | undefined)[] = [];
  state.doc.descendants((node, pos) => {
    if (node.type.name === 'jsxComponent') ids.push(getBridgeId(state, pos));
  });
  return ids;
}

test('every component on the page has an ID of its own, nested ones too', () => {
  const state = makeState(
    schema.node('doc', null, [jsx('Cards', [jsx('Card', [p('a')])]), jsx('Card'), jsx('Card')]),
  );

  expect(componentIds(state)).toEqual(['b1', 'b2', 'b3', 'b4']);
});

test('a new selection leaves every ID where it was', () => {
  const before = makeState(schema.node('doc', null, [jsx('Cards', [jsx('Card', [p('text')])])]));
  const ids = componentIds(before);

  const onNode = before.apply(before.tr.setSelection(NodeSelection.create(before.doc, 1)));
  const inText = onNode.apply(onNode.tr.setSelection(TextSelection.create(onNode.doc, 4)));

  expect(componentIds(inText)).toEqual(ids);
});

test('typing above a component moves its ID with it', () => {
  const intro = p('Intro');
  const before = makeState(schema.node('doc', null, [intro, jsx('Card')]));

  const after = before.apply(before.tr.insertText('New ', 1));

  expect(getBridgeId(after, intro.nodeSize)).toBeUndefined();
  expect(componentIds(after)).toEqual(componentIds(before));
});

test('the first component added to a page gets an ID', () => {
  const page = makeState(schema.node('doc', null, [p('Intro')]));

  const added = page.apply(page.tr.insert(page.doc.content.size, jsx('Card')));

  expect(componentIds(added)).toEqual(['b1']);
});

test('a component added gets a new ID, never that of one removed before it', () => {
  const one = makeState(schema.node('doc', null, [jsx('Card')]));
  const end = one.doc.content.size;

  const two = one.apply(one.tr.insert(end, jsx('Callout')));
  expect(componentIds(two)).toEqual(['b1', 'b2']);

  const removed = two.apply(two.tr.delete(end, two.doc.content.size));
  expect(componentIds(removed)).toEqual(['b1']);

  const added = removed.apply(removed.tr.insert(end, jsx('Tabs')));
  expect(componentIds(added)).toEqual(['b1', 'b3']);
});
