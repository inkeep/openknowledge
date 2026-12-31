import type { Node as PMNode } from '@tiptap/pm/model';
import { buildTextIndex, type TextIndex } from './anchor-search.ts';

export interface Word {
  readonly key: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly sentence: number;
}

export interface Line {
  readonly text: string;
  readonly written: string;
  readonly label: string | undefined;
  readonly first: number;
  readonly end: number;
  readonly letters: number;
}

export interface Page extends TextIndex {
  readonly words: readonly Word[];
  readonly lines: readonly Line[];
}

const WORD =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]|[\p{L}\p{M}\p{N}_]+|[^\s\p{L}\p{M}\p{N}_]+/gu;

export function firstWhere(count: number, isPast: (k: number) => boolean): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (isPast(middle)) high = middle;
    else low = middle + 1;
  }
  return low;
}

export function offsetAt({ positions }: TextIndex, position: number): number {
  return firstWhere(positions.length, (k) => positions[k] >= position);
}

export function textOf(words: readonly Word[]): string {
  return words.map(({ key }) => key).join(' ');
}

function sizeOfLead({ type, content }: PMNode): number {
  if (type.name === 'tableRow') return content.firstChild?.nodeSize ?? 0;
  const parts = content.content;
  const isBold = ({ marks }: PMNode) => marks.some((mark) => mark.type.name === 'strong');
  const boldParts = parts.findIndex((part) => !isBold(part));
  return parts.slice(0, Math.max(0, boldParts)).reduce((size, { nodeSize }) => size + nodeSize, 0);
}

function toLine(page: string, words: readonly Word[], first: number, leadEnd: number): Line {
  const lead =
    leadEnd > words[0].start
      ? words.findIndex(({ start }) => start >= leadEnd)
      : words.findIndex(({ key }) => /[:：]$/u.test(key)) + 1;
  return {
    text: textOf(words),
    written: words.map(({ start, end }) => page.slice(start, end)).join(' '),
    label: lead > 0 ? textOf(words.slice(0, lead)) : undefined,
    first,
    end: first + words.length,
    letters: words.reduce((sum, { start, end }) => sum + end - start, 0),
  };
}

export function readPage(doc: PMNode): Page {
  const index = buildTextIndex(doc);
  const words: Word[] = [];
  const lines: Line[] = [];
  let sentence = 0;
  const addWords = (text: string, from: number) => {
    for (const { 0: found, index: at } of text.matchAll(WORD)) {
      words.push({
        key: found.toLowerCase(),
        start: from + at,
        end: from + at + found.length,
        line: lines.length,
        sentence,
      });
      const next = text.slice(at + found.length, at + found.length + 2);
      if (/[。！？]/u.test(found) || (/[.!?]/u.test(found) && /^\s\P{Ll}/u.test(next)))
        sentence += 1;
    }
  };
  const endLine = (leadEnd: number) => {
    const first = lines.at(-1)?.end ?? 0;
    if (first === words.length) return;
    lines.push(toLine(index.text, words.slice(first), first, leadEnd));
    sentence += 1;
  };
  const textIn = (block: PMNode, pos: number) => {
    const from = offsetAt(index, pos);
    return { from, text: index.text.slice(from, offsetAt(index, pos + block.nodeSize)) };
  };
  doc.descendants((node, pos) => {
    const isRow = node.type.name === 'tableRow';
    if (!isRow && !node.isTextblock) return true;
    const leadEnd = offsetAt(index, pos + 1 + sizeOfLead(node));
    if (isRow) {
      node.descendants((cell, inside) => {
        if (!cell.isTextblock) return true;
        const { text, from } = textIn(cell, pos + 1 + inside);
        addWords(text, from);
        return false;
      });
      endLine(leadEnd);
      return false;
    }
    const block = textIn(node, pos);
    let { from } = block;
    for (const text of node.type.spec.code ? block.text.split('\n') : [block.text]) {
      addWords(text, from);
      endLine(leadEnd);
      from += text.length + 1;
    }
    return false;
  });
  return { ...index, words, lines };
}
