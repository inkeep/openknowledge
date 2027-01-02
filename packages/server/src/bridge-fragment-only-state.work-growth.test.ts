import { updateYFragment } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { cpuTimeGrowth } from '../../../test-support/work-growth.vitest.test-helper.ts';
import {
  noteTypingInSourceBlocks,
  withPreservedFragmentOnlyState,
  withSourceBlocksBeingTypedIn,
} from './bridge-fragment-only-state.ts';
import { mdManager, schema } from './md-manager.ts';

const TYPED = '<CustomWidget>\n\nAAA\n\n</CustomWidget>word';

const block = (type: string, text: string) => ({ type, content: [{ type: 'text', text }] });

function pageOf(blocks: readonly object[]) {
  const page = schema.nodeFromJSON({ type: 'doc', content: blocks });
  const fragment = new Y.Doc().getXmlFragment('default');
  updateYFragment(fragment.doc as Y.Doc, fragment, page, {
    mapping: new Map(),
    isOMark: new Map(),
  });
  return { page, fragment };
}

function rebuildWhileTyping(blocks: readonly object[], source?: string): () => boolean {
  const { page, fragment } = pageOf(blocks);
  const target = fragment.get(
    page.children.findIndex(({ type }) => type.name === 'rawMdxFallback'),
  );
  noteTypingInSourceBlocks([{ target }] as unknown as Y.YEvent<Y.XmlFragment>[]);
  const text = source ?? mdManager.serialize(page.toJSON());
  const read = schema.nodeFromJSON(mdManager.parseWithFallback(text));
  return () => withSourceBlocksBeingTypedIn(fragment, schema, read, text, undefined) !== read;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

test.each([
  [
    'a run of empty lines in the block',
    true,
    (count: number) =>
      rebuildWhileTyping([
        block('rawMdxFallback', TYPED.replace('AAA', `AAA${'\n'.repeat(count)}B`)),
      ]),
  ],
  [
    'a long paragraph in the block and as many beside it',
    true,
    (count: number) =>
      rebuildWhileTyping([
        block('rawMdxFallback', `${'a'.repeat(count * 6)}\n\n${TYPED}`),
        ...Array.from({ length: count }, () => block('paragraph', 'b')),
      ]),
  ],
  [
    'short paragraphs in the block and as many like them above it',
    true,
    (count: number) =>
      rebuildWhileTyping([
        ...Array.from({ length: count / 4 }, () => block('paragraph', 'b')),
        block('rawMdxFallback', `${'b\n\n'.repeat(count / 4)}${TYPED}`),
      ]),
  ],
  [
    'long words before and behind the block and a longer one in the text',
    false,
    (count: number) => {
      const word = 'a'.repeat(count * 2);
      const text = `${word}\n\n${TYPED.replace('word', word)}`;
      return rebuildWhileTyping([block('rawMdxFallback', text)], `${word.repeat(4)}\n`);
    },
  ],
])('the work for %s grows with the page', (_what, isKept, prepare) => {
  const counts = { small: 1_024, large: 32_768 };
  const small = prepare(counts.small);
  const large = prepare(counts.large);
  expect([small(), large()]).toEqual([isKept, isKept]);

  const step = counts.large / counts.small;

  expect(cpuTimeGrowth(small, large, step)).toBeLessThanOrEqual(step ** 1.5);
});

test('the work for emptied lines in one paragraph grows with the paragraph', () => {
  const counts = { small: 1_024, large: 32_768 };
  const rebuild = (count: number) => {
    const { page, fragment } = pageOf([
      block('paragraph', 'a\n\n'.repeat(count)),
      block('paragraph', 'b'),
    ]);
    const text = mdManager.serialize(page.toJSON()).replace('b', 'c');
    const read = schema.nodeFromJSON(mdManager.parseWithFallback(text));
    return () => withPreservedFragmentOnlyState(fragment, schema, read, text);
  };

  const step = counts.large / counts.small;

  expect(cpuTimeGrowth(rebuild(counts.small), rebuild(counts.large), step)).toBeLessThanOrEqual(
    step ** 1.5,
  );
});
