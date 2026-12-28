import { type Mark, Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { expect, test } from 'vitest';
import { markIdentityKey, markIdentityPlugin } from './mark-identity';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*' },
    text: {},
  },
  marks: { link: { attrs: { href: {} } }, strong: {} },
});

const link = (href: string) => schema.mark('link', { href });
const strong = schema.mark('strong');

function open(...runs: readonly [text: string, ...marks: Mark[]][]): EditorState {
  const paragraph = schema.node(
    'paragraph',
    null,
    runs.map(([text, ...marks]) => schema.text(text, marks)),
  );
  return EditorState.create({
    doc: schema.node('doc', null, [paragraph]),
    plugins: [
      markIdentityPlugin({
        markTypes: ['link'],
        predicate: ({ attrs }) => attrs.href !== '/ignored',
      }),
    ],
  });
}

function links(state: EditorState): Record<string, string> {
  const identity = markIdentityKey.getState(state);
  return Object.fromEntries(
    [...(identity?.byId.values() ?? [])].map(({ id, attrs, from, to }) => [
      id,
      `${attrs.href} ${state.doc.textBetween(from, to)}`,
    ]),
  );
}

test('each link the plugin follows has an ID of its own', () => {
  expect(
    links(
      open(
        ['one', link('/a')],
        [' and '],
        ['two', link('/b')],
        ['bold', strong],
        ['left out', link('/ignored')],
      ),
    ),
  ).toEqual({ m1: '/a one', m2: '/b two' });
});

test('typing above, inside and below links keeps the ID each one had', () => {
  let state = open(['Start '], ['one', link('/a')], [' and '], ['two', link('/b')], [' end']);
  const { m1, m2 } = links(state);
  expect([m1, m2]).toEqual(['/a one', '/b two']);

  state = state.apply(state.tr.insertText('New ', 1));
  state = state.apply(state.tr.insertText('X', 1 + 'New Start o'.length));
  state = state.apply(state.tr.insertText('!', state.doc.content.size - 1));

  expect(links(state)).toEqual({ m1: '/a oXne', m2: '/b two' });
});

test('a link sent elsewhere, or added after another is gone, never takes over an old ID', () => {
  const first = open(['one', link('/a')]);

  const retargeted = first.apply(first.tr.addMark(1, 4, link('/b')));
  expect(links(retargeted)).toEqual({ m2: '/b one' });

  const none = retargeted.apply(retargeted.tr.delete(1, 4));
  expect(links(none)).toEqual({});

  const again = none.apply(none.tr.insert(1, schema.text('new', [link('/a')])));
  expect(links(again)).toEqual({ m3: '/a new' });
});

test('splitting a link reuses its ID only for the first compatible run', () => {
  const state = open(['abcdef', link('/a')]);
  expect(links(state.apply(state.tr.addMark(3, 5, strong)))).toEqual({
    m1: '/a ab',
    m2: '/a cd',
    m3: '/a ef',
  });
});

test('overlapping links keep the first unused compatible ID at an insertion boundary', () => {
  const a = link('/a');
  const state = open(['one', a], ['two', a, strong]);
  const inserted = state.tr.insert(4, schema.text('x', [a, strong]));
  expect(links(state.apply(inserted))).toEqual({ m1: '/a one', m2: '/a xtwo' });
  const merged = state.tr.replaceWith(1, 7, schema.text('new', [a]));
  expect(links(state.apply(merged))).toEqual({ m1: '/a new' });
});

test('a future mapped range does not hide an earlier position or lose its own ID', () => {
  const state = open(['one', link('/a')], [' '], ['two', link('/b')]);
  const tr = state.tr.replaceWith(1, 8, [
    schema.text('two', [link('/b')]),
    schema.text(' '),
    schema.text('one', [link('/a')]),
  ]);
  tr.mapping.map = (pos) => (pos <= 4 ? pos + 4 : pos - 4);
  expect(links(state.apply(tr))).toEqual({ m2: '/b two', m1: '/a one' });
});
