import { COMMENT_THREAD_MARK_NAME } from '@inkeep/openknowledge-core/extensions/comment-thread-mark';
import { trimTrailingSpacesAndTabs } from '@inkeep/openknowledge-core/markdown/strip-trailing-edge';
import { Fragment, type Mark, type Node as PMNode } from '@tiptap/pm/model';
import { Transform } from '@tiptap/pm/transform';
import { initProseMirrorDoc, updateYFragment } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { mdManager, schema } from './md-manager.ts';

const MARKS_NOT_TYPED = new Set(['escapeMark', 'sourceLiteral', COMMENT_THREAD_MARK_NAME]);
const MAX_LINES_READ_AGAIN = 256;

type ParseOpts = Parameters<typeof mdManager.parseWithFallback>[1];

interface ChangedLine {
  readonly line: PMNode;
  readonly at: number;
}

interface PrintedLine extends ChangedLine {
  readonly text: string;
}

function typedMark(mark: Mark, text: string): Mark[] {
  const { type, attrs } = mark;
  if (MARKS_NOT_TYPED.has(type.name)) return [];
  if (type.name !== 'link') return [mark];
  const isAddress = [text, `http://${text}`, `mailto:${text}`].includes(attrs.href);
  return isAddress ? [] : [type.create({ href: attrs.href })];
}

function asTyped(line: Fragment): Fragment {
  return Fragment.from(
    line.content.map((node) => {
      const { text } = node;
      return text === undefined
        ? node
        : node.mark(node.marks.flatMap((mark) => typedMark(mark, text)));
    }),
  );
}

function spelledLine(own: PMNode, read: PMNode): PMNode {
  const { size } = read.content;
  if (own.type !== read.type || own.content.size < size) return own;
  const rest = own.content.cut(size);
  if (rest.textBetween(0, rest.size, '', '\uFFFC').trim() !== '') return own;
  if (!asTyped(own.content.cut(0, size)).eq(asTyped(read.content))) return own;
  const spelled = new Transform(own.copy(read.content.append(rest)));
  own.forEach((node, at) => {
    for (const mark of node.marks)
      if (mark.type.name === COMMENT_THREAD_MARK_NAME)
        spelled.addMark(at, at + node.nodeSize, mark);
  });
  return spelled.doc;
}

function printedLine({ line, at }: ChangedLine): PrintedLine | undefined {
  const page = schema.topNodeType.create(null, line).toJSON();
  try {
    return { line, at, text: mdManager.serialize(page) };
  } catch {
    return undefined;
  }
}

function readAgain(printed: readonly PrintedLine[], parseOpts: ParseOpts): readonly PMNode[] {
  const text = printed.map((line) => line.text).join('\n');
  const read = schema.nodeFromJSON(mdManager.parseWithFallback(text, parseOpts)).children;
  if (read.length === printed.length)
    return printed.map(({ line }, i) => spelledLine(line, read[i]));
  return printed.length === 1
    ? [printed[0].line]
    : printed.flatMap((line) => readAgain([line], parseOpts));
}

export function isOneLine(block: PMNode): boolean {
  return block.isTextblock || block.childCount === 0;
}

export function linesOf(blocks: readonly PMNode[]): readonly PMNode[] {
  return blocks.flatMap((block) => (isOneLine(block) ? [block] : linesOf(block.children)));
}

function linesThatDiffer(
  own: PMNode,
  next: PMNode,
): { own: readonly PMNode[]; next: readonly PMNode[] } {
  const shared = Math.min(own.childCount, next.childCount);
  let head = 0;
  while (head < shared && own.child(head).eq(next.child(head))) head += 1;
  let tail = 0;
  while (
    tail < shared - head &&
    own.child(own.childCount - 1 - tail).eq(next.child(next.childCount - 1 - tail))
  )
    tail += 1;
  const between = (page: PMNode) => linesOf(page.children.slice(head, page.childCount - tail));
  return { own: between(own), next: between(next) };
}

export function withoutWhatIsPutBack(line: PMNode): string {
  const content = Fragment.from(
    line.children.map((node) =>
      node.mark(node.marks.filter(({ type }) => type.name !== COMMENT_THREAD_MARK_NAME)),
    ),
  );
  const end = content.lastChild?.text ?? '';
  const blanks = end.length - trimTrailingSpacesAndTabs(end).length;
  return JSON.stringify(line.copy(content.cut(0, content.size - blanks)).toJSON());
}

export function placesAmong(
  next: readonly string[],
  own: readonly string[],
): readonly (number | undefined)[] {
  const there = Map.groupBy(next.keys(), (at) => next[at]);
  const places: (number | undefined)[] = own.map(() => undefined);
  for (const [line, here] of Map.groupBy(own.keys(), (at) => own[at])) {
    const alike = there.get(line);
    if (alike?.length !== here.length) continue;
    here.forEach((at, i) => {
      places[at] = alike[i];
    });
  }
  return places;
}

export function staysInOrder(places: readonly (number | undefined)[], at: number): boolean {
  const place = places[at];
  return (
    place !== undefined &&
    places.every(
      (other, i) => other === undefined || Math.sign(other - place) === Math.sign(i - at),
    )
  );
}

function hasLinesAddedOrGone(
  places: readonly (number | undefined)[],
  isTyped: (at: number) => boolean,
  at: number,
  end: number,
): boolean {
  const isLandmark = (i: number) => places[i] !== undefined && !isTyped(i);
  let above = at - 1;
  while (above >= 0 && !isLandmark(above)) above -= 1;
  let below = at + 1;
  while (below < places.length && !isLandmark(below)) below += 1;
  return below - above !== (places[below] ?? end) - (places[above] ?? -1);
}

function linesWrittenIn(text: string): readonly string[] {
  return text
    .split('\n')
    .flatMap((line) => (line.trimStart().startsWith('|') ? line.split('|') : [line]))
    .map((line) => line.trimEnd());
}

export function spellTypedLines(
  document: Y.Doc,
  xmlFragment: Y.XmlFragment,
  text: string,
  next: PMNode,
  parseOpts: ParseOpts,
): void {
  const { doc, meta } = initProseMirrorDoc(xmlFragment, schema);
  const lines = linesThatDiffer(doc, next);
  const own = lines.own.map(withoutWhatIsPutBack);
  const there = lines.next.map(withoutWhatIsPutBack);
  const kept = new Set(there);
  const changed = lines.own.flatMap((line, at) =>
    line.isTextblock && !line.type.spec.code && !kept.has(own[at]) ? [{ line, at }] : [],
  );
  if (changed.length === 0 || changed.length > MAX_LINES_READ_AGAIN) return;
  const written = linesWrittenIn(text);
  const isWritten = (line: string) => written.some((end) => end.endsWith(line.trimEnd()));
  const printed = changed
    .map(printedLine)
    .filter((line) => line !== undefined)
    .filter((line) => line.text.split('\n').every(isWritten));
  const read = readAgain(printed, parseOpts);
  printed.forEach(({ at }, i) => {
    own[at] = withoutWhatIsPutBack(read[i]);
  });
  const places = placesAmong(there, own);
  const typed = new Set(changed.map(({ at }) => at));
  const staying = printed
    .map(({ line, at }, i) => ({ line, at, read: read[i] }))
    .filter(({ at }) => staysInOrder(places, at));
  if (!staying.some(({ at }) => hasLinesAddedOrGone(places, (i) => typed.has(i), at, there.length)))
    return;
  const elements = new Map([...meta.mapping].map(([element, node]) => [node, element]));
  for (const { line, read: spelled } of staying) {
    const element = elements.get(line);
    if (element instanceof Y.XmlElement) updateYFragment(document, element, spelled, meta);
  }
}
