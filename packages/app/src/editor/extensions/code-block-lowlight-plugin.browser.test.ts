import { type Node as PmNode, Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { common, createLowlight } from 'lowlight';
import { expect, test, vi } from 'vitest';
import { type LowlightLike, LowlightPlugin } from './code-block-lowlight-plugin';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*', toDOM: () => ['p', 0] },
    blockquote: { group: 'block', content: 'block+', toDOM: () => ['blockquote', 0] },
    codeBlock: {
      group: 'block',
      content: 'text*',
      marks: '',
      attrs: { language: { default: 'typescript' } },
      toDOM: () => ['pre', 0],
    },
    text: {},
  },
});

function fence(language = 'typescript') {
  return schema.node('codeBlock', { language }, schema.text('const n = 42;'));
}

function open(
  doc: PmNode,
  loadGrammar: (language: string) => Promise<boolean> | null = () => null,
) {
  const lowlight = createLowlight(common);
  const highlight = vi.spyOn(lowlight, 'highlight');
  const plugin = LowlightPlugin({
    name: 'codeBlock',
    lowlight: lowlight as unknown as LowlightLike,
    defaultLanguage: null,
    resolveLanguage: (language) => language,
    loadGrammar,
  });
  const state = EditorState.create({ doc, plugins: [plugin] });
  highlight.mockClear();
  return { state, plugin, highlight, lowlight };
}

test('only the edited nested fence is highlighted and all spans match a fresh render', () => {
  const quote = schema.node('blockquote', null, fence());
  const first = fence();
  const doc = schema.node('doc', null, [first, quote, fence()]);
  const { state, plugin, highlight } = open(doc);
  const start = first.nodeSize + 2;
  let current = state;
  for (const [text, length] of [
    ['//', 0],
    ['let', 7],
    ['', 11],
    ['const x = 5;', 0],
  ] as const) {
    current = current.apply(current.tr.insertText(text, start, start + length));
    expect(highlight).toHaveBeenCalledTimes(1);
    highlight.mockClear();
    const fresh = open(current.doc);
    expect(plugin.getState(current).find()).toEqual(fresh.plugin.getState(fresh.state).find());
  }
});

test('moving a fence and changing its language rebuilds the right spans', () => {
  const first = fence();
  const doc = schema.node('doc', null, [first, fence('unknown'), fence()]);
  const { state, plugin } = open(doc);
  const move = state.tr.delete(0, first.nodeSize);
  const moved = state.apply(move.insert(move.doc.content.size, first));
  const changed = moved.apply(moved.tr.setNodeMarkup(0, undefined, { language: 'json' }));
  for (const next of [moved, changed]) {
    const fresh = open(next.doc);
    expect(plugin.getState(next).find()).toEqual(fresh.plugin.getState(fresh.state).find());
  }
});

test('cutting across two fences rebuilds the joined block without stale spans', () => {
  const first = fence();
  const doc = schema.node('doc', null, [first, fence(), fence()]);
  const { state, plugin, highlight } = open(doc);
  const joined = state.apply(state.tr.delete(4, first.nodeSize + 4));
  const fresh = open(joined.doc);
  expect(joined.doc.childCount).toBe(2);
  expect(highlight).toHaveBeenCalledTimes(2);
  expect(plugin.getState(joined).find()).toEqual(fresh.plugin.getState(fresh.state).find());
});

test('editing another fence retries a failed grammar and picks up external registration', async () => {
  const load = vi.fn(async () => false);
  const doc = schema.node('doc', null, [fence(), fence('later')]);
  const { state, lowlight, plugin } = open(doc, load);
  await Promise.resolve();
  const retried = state.apply(state.tr.insertText(' ', 1));
  expect(load).toHaveBeenCalledTimes(2);
  await Promise.resolve();
  lowlight.registerAlias({ typescript: ['later'] });
  const recovered = retried.apply(retried.tr.insertText(' ', 1));
  const expected = open(schema.node('doc', null, [recovered.doc.child(0), fence()]));
  expect(plugin.getState(recovered).find()).toEqual(
    expected.plugin.getState(expected.state).find(),
  );
});

test('one pending grammar refreshes edited and untouched fences when it registers', async () => {
  const pending = Promise.withResolvers<boolean>();
  const load = vi.fn(() => pending.promise);
  const doc = schema.node('doc', null, [fence('later'), fence(), fence('later')]);
  const { state, highlight, lowlight } = open(doc, load);
  const view = new EditorView(null, { state });
  try {
    view.dispatch(view.state.tr.insertText(' ', 1));
    expect(load).toHaveBeenCalledExactlyOnceWith('later');
    expect(highlight).not.toHaveBeenCalled();
    expect(view.dom.querySelectorAll('.hljs-keyword')).toHaveLength(1);
    lowlight.registerAlias({ typescript: ['later'] });
    pending.resolve(true);
    await pending.promise;
    expect(view.dom.querySelectorAll('.hljs-keyword')).toHaveLength(3);
  } finally {
    view.destroy();
  }
});
