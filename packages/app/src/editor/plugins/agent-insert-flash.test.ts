import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { describe, expect, test } from 'vitest';
import {
  AGENT_INSERT_FLASH_MS,
  agentInsertFlashKey,
  blockRangeToPositions,
  computeChangedRange,
  createAgentInsertFlashPlugin,
} from './agent-insert-flash';

const schema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', toDOM: () => ['p', 0] },
    text: {},
  },
});

const para = (text: string) => schema.node('paragraph', null, text ? [schema.text(text)] : []);
const doc = (...texts: string[]) => schema.node('doc', null, texts.map(para));

function makeState() {
  return EditorState.create({
    schema,
    doc: doc('alpha', 'omega'),
    plugins: [createAgentInsertFlashPlugin()],
  });
}

test.each([
  { change: 'a paragraph added at the end', after: ['alpha', 'omega', 'new'], lights: 'new' },
  { change: 'a paragraph added at the top', after: ['new', 'alpha', 'omega'], lights: 'new' },
  { change: 'a paragraph edited in place', after: ['alpha', 'OMEGA'], lights: 'OMEGA' },
  { change: 'a paragraph taken away', after: ['alpha'], lights: null },
  { change: 'nothing', after: ['alpha', 'omega'], lights: null },
])('$change lights $lights', ({ after, lights }) => {
  const changed = doc(...after);
  const range = computeChangedRange(doc('alpha', 'omega'), changed);

  expect(range && changed.textBetween(range.from, range.to)).toBe(lights);
});

test.each([
  { from: 0, to: 1, lights: 'alpha' },
  { from: 1, to: 3, lights: 'omeganew' },
  { from: 1, to: 9, lights: 'omeganew' },
  { from: 5, to: 9, lights: null },
])(
  'on a page of three paragraphs, a change reported as blocks $from to $to lights $lights',
  ({ from, to, lights }) => {
    const page = doc('alpha', 'omega', 'new');
    const range = blockRangeToPositions(page, from, to);

    expect(range && page.textBetween(range.from, range.to)).toBe(lights);
  },
);

describe('agent-insert-flash plugin', () => {
  test('add meta decorates; sweep removes only expired decorations', () => {
    let state = makeState();
    const t0 = 1_000_000;

    state = state.apply(
      state.tr.setMeta(agentInsertFlashKey, { add: { from: 1, to: 6 }, now: t0 }),
    );
    expect(agentInsertFlashKey.getState(state)?.find()).toHaveLength(1);

    const t1 = t0 + AGENT_INSERT_FLASH_MS / 2;
    state = state.apply(
      state.tr.setMeta(agentInsertFlashKey, { add: { from: 8, to: 13 }, now: t1 }),
    );
    expect(agentInsertFlashKey.getState(state)?.find()).toHaveLength(2);

    const t2 = t0 + AGENT_INSERT_FLASH_MS + 1;
    state = state.apply(state.tr.setMeta(agentInsertFlashKey, { now: t2, sweep: true }));
    const remaining = agentInsertFlashKey.getState(state)?.find() ?? [];
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.from).toBe(8);

    const t3 = t1 + AGENT_INSERT_FLASH_MS + 1;
    state = state.apply(state.tr.setMeta(agentInsertFlashKey, { now: t3, sweep: true }));
    expect(agentInsertFlashKey.getState(state)?.find()).toHaveLength(0);
  });

  test('a paragraph somebody replaces is no longer marked, the ones around it still are', () => {
    let state = EditorState.create({
      schema,
      doc: doc('alpha', 'bravo', 'omega'),
      plugins: [createAgentInsertFlashPlugin()],
    });
    const marked = () =>
      agentInsertFlashKey
        .getState(state)
        ?.find()
        .map(({ from, to }) => state.doc.textBetween(from, to));
    state = state.apply(
      state.tr.setMeta(agentInsertFlashKey, { add: { from: 0, to: 21 }, now: 1 }),
    );
    expect(marked()).toEqual(['alpha', 'bravo', 'omega']);

    state = state.apply(state.tr.replaceWith(7, 14, para('theirs')));

    expect(marked()).toEqual(['alpha', 'omega']);
  });

  test('decorations map through unrelated document changes', () => {
    let state = makeState();
    state = state.apply(
      state.tr.setMeta(agentInsertFlashKey, { add: { from: 8, to: 13 }, now: 1 }),
    );
    state = state.apply(state.tr.insertText('shift', 2));
    const decos = agentInsertFlashKey.getState(state)?.find() ?? [];
    expect(decos).toHaveLength(1);
    expect(decos[0]?.from).toBe(13);
  });
});
