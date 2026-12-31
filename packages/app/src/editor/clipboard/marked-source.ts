import type { JSONContent } from '@tiptap/core';
import { Fragment, type Node, Slice } from '@tiptap/pm/model';
import { logSerializeFail } from './instrument.ts';

const WRITTEN_AS_TAG_RE = /^\s*<(?!details\b)/;

function withSource(block: Node, words: Fragment, sourceRaw: string): Node {
  return block.type.create({ ...block.attrs, sourceDirty: true, sourceRaw }, words, block.marks);
}

function sourceWithoutWords(block: Node, write: (page: JSONContent) => string): string {
  const { sourceRaw } = block.attrs;
  if (WRITTEN_AS_TAG_RE.test(sourceRaw)) return '';
  const { schema } = block.type;
  const standIn = Fragment.from(schema.nodes.paragraph.create(null, schema.text('…')));
  try {
    const page = { type: 'doc', content: [withSource(block, standIn, sourceRaw).toJSON()] };
    return write(page).trimEnd();
  } catch (err) {
    logSerializeFail({ view: 'wysiwyg', kind: 'html', reason: `marked-source:${err}` });
    return '';
  }
}

const markedSlices = new WeakMap<Slice, Slice>();

export function sliceAsMarked(copied: Slice): Slice {
  return markedSlices.get(copied) ?? copied;
}

export function withoutStoredWords(marked: Slice, write: (page: JSONContent) => string): Slice {
  const { content, openStart, openEnd } = marked;
  const framed = (blocks: Fragment, level: number): Fragment => {
    const { firstChild: block, childCount } = blocks;
    if (!block || childCount > 1 || level > Math.min(openStart, openEnd)) return blocks;
    const words = framed(block.content, level + 1);
    if (block.type.name !== 'jsxComponent') return Fragment.from(block.copy(words));
    return Fragment.from(withSource(block, words, sourceWithoutWords(block, write)));
  };
  const copied = new Slice(framed(content, 1), openStart, openEnd);
  markedSlices.set(copied, marked);
  return copied;
}
