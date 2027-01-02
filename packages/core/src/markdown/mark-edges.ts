import type { Nodes } from 'mdast';
import { toString as mdastToString } from 'mdast-util-to-string';
import {
  claimsBracketAfter,
  type DelimitedMark,
  type Edge,
  flankAt,
  hasGapAt,
  holdsMarks,
  isBracketedLink,
  isDelimitedMark,
} from './marks-inside-links.ts';
import { sliceTextWithProvenance } from './promoter-position.ts';
import { classifyFlank, mayStandBare } from './to-markdown-handlers.ts';

type Neighbor = 'letter' | 'gap' | 'line end' | undefined;

const STAYS_IN_MARK = new Set('*_~`[]<>{}\\$&#');
const LEAVES_MARK: ReadonlySet<Nodes['type']> = new Set(['inlineCode', 'inlineMath', 'wikiLink']);
const KEEPS_MARK_SHUT: ReadonlySet<Nodes['type']> = new Set([
  'html',
  'image',
  'imageReference',
  'mark',
  'mdxJsxTextElement',
]);

const signOf = (mark: DelimitedMark): string | undefined =>
  mark.type === 'delete' ? '~' : (mark.data?.sourceDelimiter ?? '*')[0];

function neighborAt(edge: Edge, node: Nodes | undefined, mark: DelimitedMark): Neighbor {
  if ((node?.type === 'strong' || node?.type === 'emphasis') && signOf(node) === signOf(mark))
    return neighborAt(edge, node.children.at(edge), mark);
  if (node?.type === 'link' && node.data?.sourceStyle === 'gfm-autolink') {
    const words = mdastToString(node);
    return /^www\./i.test(words) || !mayStandBare(words, node.url) ? 'gap' : 'letter';
  }
  if (node?.type === 'break') return 'line end';
  if (node?.type !== 'text') return 'gap';
  if (flankAt(edge, node) === 'other') return 'letter';
  return (edge === 0 ? /^[ \t]*\r?\n/ : /\n[ \t]*$/).test(node.value) ? 'line end' : 'gap';
}

function withoutSignsAt(edge: Edge, value: string): string {
  const leaves = (at: number): boolean =>
    classifyFlank(value.charCodeAt(at)) === 'punct' && !STAYS_IN_MARK.has(value[at]);
  let [start, end] = [0, value.length];
  if (edge === 0) while (start < end && leaves(start)) start += 1;
  else while (start < end && leaves(end - 1)) end -= 1;
  return value.slice(start, end);
}

const isPercentNote = (node: Nodes): boolean =>
  node.type === 'comment' && node.data?.sourceForm !== 'html';

function takeEdge(
  mark: DelimitedMark,
  edge: Edge,
  neighbor: Neighbor,
  keepsBreaks: boolean,
): Nodes[] {
  if (neighbor === undefined) return [];
  const children: Nodes[] = mark.children;
  const moved: Nodes[] = [];
  while (children.length) {
    const besideLetter = neighbor === 'letter' && !moved.length;
    const isMoving = neighbor === 'letter' || moved.length > 0;
    const node = children.at(edge);
    if (isMoving && node?.type === 'text' && !node.data?.sourceRaw) {
      const { value } = node;
      const word = besideLetter ? withoutSignsAt(edge, value) : value;
      const rest = edge === 0 ? word.trimStart() : word.trimEnd();
      if (rest.length === value.length) break;
      const at = edge === 0 ? value.length - rest.length : rest.length;
      const first = sliceTextWithProvenance('', node, 0, at);
      const last = sliceTextWithProvenance('', node, at, value.length);
      const [piece, kept] = edge === 0 ? [first, last] : [last, first];
      children.splice(edge, 1, ...(kept.value ? [kept] : []));
      moved.push(piece);
      if (kept.value) break;
    } else if (
      besideLetter &&
      holdsMarks(node) &&
      !hasGapAt(edge, children.at(edge === 0 ? 1 : -2))
    ) {
      children.splice(edge, 1);
      moved.push({ ...node, children: [{ ...mark, children: node.children }] });
    } else if (
      node?.type === 'break' &&
      !keepsBreaks &&
      !node.data?.sourceRaw &&
      (edge === -1 || isMoving)
    ) {
      children.splice(edge, 1);
      moved.push(node);
    } else if (besideLetter && node && (LEAVES_MARK.has(node.type) || isPercentNote(node))) {
      children.splice(edge, 1);
      moved.push(node);
    } else break;
  }
  return edge === 0 ? moved : moved.reverse();
}

const goesAtLineEnd = (node: Nodes): boolean => node.type === 'text' && /^[ \t]*$/.test(node.value);

const showsNothing = (node: Nodes): boolean =>
  node.type === 'break' || isPercentNote(node) || (node.type === 'text' && !node.value.trim());

const hasDollarAt = (edge: Edge, node: Nodes | undefined): boolean =>
  node?.type === 'inlineMath' || (node?.type === 'text' && node.value.at(edge) === '$');

const readsAlone = (node: Nodes): boolean =>
  node.type === 'inlineMath' && !/[\r\n]/.test(node.value);

const isShut = (neighbor: Neighbor, moved: readonly Nodes[], node: Nodes | undefined): boolean =>
  neighbor === 'letter' && !moved.length && node !== undefined && KEEPS_MARK_SHUT.has(node.type);

function takeEdges(
  mark: DelimitedMark,
  left: Neighbor,
  right: Neighbor,
  keepsBreaks: boolean,
  isBesideDollar: boolean,
): readonly [leading: Nodes[], trailing: Nodes[]] {
  const children: Nodes[] = mark.children;
  const all = [...children];
  const trailing = takeEdge(mark, -1, right, keepsBreaks);
  const leading = takeEdge(mark, 0, left, keepsBreaks);
  const moved = [...leading, ...trailing];
  const isOpenable =
    !isShut(left, leading, children[0]) && !isShut(right, trailing, children.at(-1));
  const isAtLineEnd = [left, right].some((side) => side === undefined || side === 'line end');
  const keepsBlank = isAtLineEnd && signOf(mark) !== '_' && moved.every(goesAtLineEnd);
  const losesNoMark = moved.every(
    (node) => showsNothing(node) || (!isBesideDollar && readsAlone(node)),
  );
  const isEmptied = losesNoMark || moved.some(isBracketedLink);
  if (children.length ? isOpenable : isEmptied && !keepsBlank) return [leading, trailing];
  children.splice(0, children.length, ...all);
  return [[], []];
}

export function normalizeMarkEdges(
  node: Nodes,
  before?: Neighbor,
  after?: Neighbor,
  isInBreakTags = false,
): void {
  if (!('children' in node)) return;
  const holdsBreakTags = isInBreakTags || node.type === 'tableCell' || node.type === 'heading';
  const children: Nodes[] = node.children;
  for (let index = children.length - 1; index >= 0; index--) {
    const child = children[index];
    if (!isDelimitedMark(child)) {
      normalizeMarkEdges(child, undefined, undefined, holdsBreakTags);
      continue;
    }
    const left = index > 0 ? neighborAt(-1, children[index - 1], child) : before;
    const staysOutside =
      child.children.length === 1 &&
      isBracketedLink(child.children[0]) &&
      claimsBracketAfter(children[index - 1]);
    const right = staysOutside
      ? 'gap'
      : index + 1 < children.length
        ? neighborAt(0, children[index + 1], child)
        : after;
    normalizeMarkEdges(child, left, right, holdsBreakTags);
    const next = children[index + 1];
    const isBeforeFormulaOfLines = next?.type === 'inlineMath' && next.value.includes('\n');
    const keepsBreaks = holdsBreakTags || isBeforeFormulaOfLines;
    const isBesideDollar = hasDollarAt(-1, children[index - 1]) || hasDollarAt(0, next);
    const [leading, trailing] = takeEdges(child, left, right, keepsBreaks, isBesideDollar);
    if (leading.length || trailing.length) {
      children.splice(index, 1, ...leading, ...(child.children.length ? [child] : []), ...trailing);
    }
  }
}
