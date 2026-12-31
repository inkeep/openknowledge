import type { Nodes, Parent, PhrasingContent, Root, Text } from 'mdast';
import type { MdxJsxTextElement } from 'mdast-util-mdx';
import type { VFile } from 'vfile';
import {
  endsLine,
  type HiddenNote,
  type HiddenNotes,
  hiddenNotesIn,
  type Piece,
} from './hidden-notes.ts';
import type { MarkMdast } from './mdast-augmentation.ts';
import { SKIP, visitMdast, visitMdastNodes } from './mdast-visit.ts';
import {
  deriveFragmentPosition,
  escapedValueOffsets,
  firstIndexNotBefore,
  isEscapeDerivedRun,
  sliceTextWithProvenance,
} from './promoter-position.ts';
import { UNDERLINE_TAGS } from './underline-promoter.ts';

const EQUALS_RUN_OR_LINE_END_RE = /={2,}|\n/g;

const FORMAT_TYPES: ReadonlySet<string> = new Set(['strong', 'emphasis', 'delete', 'inlineCode']);

const LINK_TYPES: ReadonlySet<string> = new Set(['link', 'linkReference', 'wikiLink']);

function isLinkOrUnderline(node: PhrasingContent): boolean {
  if (node.type === 'mdxJsxTextElement') return UNDERLINE_TAGS.has(node.name ?? '');
  return LINK_TYPES.has(node.type);
}

const DELIMITER_CHAR = '`';

function edgeChar(node: PhrasingContent | undefined, edge: 0 | -1): string {
  if (node?.type === 'text') return node.value.at(edge) ?? '';
  return node && (FORMAT_TYPES.has(node.type) || isLinkOrUnderline(node)) ? DELIMITER_CHAR : '';
}

interface Place {
  readonly child: number;
  readonly at: number;
}

interface Delimiter extends Place {
  readonly text: Text;
}

interface Opener extends Delimiter {
  readonly place: number;
  readonly lines: number;
  readonly formats: number;
  readonly links: number;
}

interface HighlightPair {
  readonly open: Delimiter;
  readonly close: Delimiter;
}

interface NotesInOrder extends HiddenNotes {
  readonly notesByEnd: readonly HiddenNote[];
}

interface OpenersBesideNotes {
  readonly reach: (place: number) => void;
  readonly takeBeside: () => Opener[];
}

function openersBesideNotes(
  openers: Opener[],
  { notes, notesByEnd }: NotesInOrder,
  from: number,
): OpenersBesideNotes {
  let begun = firstIndexNotBefore(notes.length, (index) => notes[index].start < from);
  let ended = firstIndexNotBefore(notesByEnd.length, (index) => notesByEnd[index].end < from);
  const open: HiddenNote[] = [];
  const firstBehind = (place: number): number => {
    let first = openers.length;
    while (first > 0 && openers[first - 1].place > place) first--;
    return first;
  };
  return {
    reach: (place) => {
      for (; notesByEnd[ended]?.end <= place; ended++) {
        openers.length = firstBehind(notesByEnd[ended].start);
      }
      for (; notes[begun]?.start < place; begun++) open.push(notes[begun]);
      while (open.length > 0 && open[open.length - 1].end <= place) open.pop();
    },
    takeBeside: () => openers.splice(firstBehind(open.at(-1)?.start ?? -1)),
  };
}

function pairHighlights(pieces: readonly Piece[], notes: NotesInOrder): HighlightPair[] {
  const pairs: HighlightPair[] = [];
  const first = pieces.find(({ node }) => node.type === 'text' && node.value.includes('=='));
  if (first === undefined) return pairs;
  const openers: Opener[] = [];
  const { reach, takeBeside } = openersBesideNotes(openers, notes, first.start);
  let lines = 0;
  let formats = 0;
  let links = 0;
  for (const [child, { node, start }] of pieces.entries()) {
    if (node.type !== 'text') {
      if (FORMAT_TYPES.has(node.type)) formats++;
      else if (!notes.leavesSign && isLinkOrUnderline(node)) links++;
      else openers.length = 0;
      if (endsLine(node)) lines++;
      continue;
    }
    const escaped = escapedValueOffsets(node);
    for (const { 0: found, index: at } of node.value.matchAll(EQUALS_RUN_OR_LINE_END_RE)) {
      if (found === '\n') {
        lines++;
        continue;
      }
      if (isEscapeDerivedRun(escaped, at, 2)) continue;
      const place = start + at;
      reach(place);
      const before = node.value[at - 1] ?? edgeChar(pieces[child - 1]?.node, -1);
      if (found.length === 2 && /\S/.test(before)) {
        const beside = takeBeside();
        const open =
          beside.find((opener) => opener.lines === lines) ??
          beside.find((opener) => opener.formats < formats && opener.links === links);
        if (open) {
          openers.length = 0;
          pairs.push({ open, close: { child, at, text: node } });
          continue;
        }
      }
      const after = node.value[at + found.length] ?? edgeChar(pieces[child + 1]?.node, 0);
      if (/\S/.test(after)) openers.push({ child, at, text: node, place, lines, formats, links });
    }
  }
  return pairs;
}

function childrenBetween(
  children: readonly PhrasingContent[],
  from: Place,
  to: Place,
  source: string,
): PhrasingContent[] {
  const between: PhrasingContent[] = [];
  for (let child = from.child; child <= to.child && child < children.length; child++) {
    const node = children[child];
    if (node.type !== 'text') {
      between.push(node);
      continue;
    }
    const start = child === from.child ? from.at : 0;
    const end = child === to.child ? to.at : node.value.length;
    if (start === 0 && end === node.value.length) between.push(node);
    else if (start < end) between.push(sliceTextWithProvenance(source, node, start, end));
  }
  return between;
}

function promoteHighlights(
  parent: Parent,
  pieces: readonly Piece[],
  notes: NotesInOrder,
  source: string,
): void {
  const children = parent.children as PhrasingContent[];
  const pairs = pairHighlights(pieces, notes);
  if (pairs.length === 0) return;
  const promoted: Parent['children'][] = [];
  let next: Place = { child: 0, at: 0 };
  for (const { open, close } of pairs) {
    const mark: MarkMdast = {
      type: 'mark',
      children: childrenBetween(children, { child: open.child, at: open.at + 2 }, close, source),
    };
    const start = deriveFragmentPosition(source, open.text, open.at, open.at)?.start;
    const end = deriveFragmentPosition(source, close.text, close.at + 2, close.at + 2)?.end;
    if (start && end) mark.position = { start, end };
    promoted.push(childrenBetween(children, next, open, source), [mark]);
    next = { child: close.child, at: close.at + 2 };
  }
  promoted.push(childrenBetween(children, next, { child: children.length, at: 0 }, source));
  parent.children = promoted.flat();
}

function promoteHighlightsInPieces(
  parent: Parent,
  pieces: readonly Piece[],
  notes: NotesInOrder,
  source: string,
): void {
  for (const { node, pieces: inner } of pieces) {
    if ('children' in node) promoteHighlightsInPieces(node, inner, notes, source);
  }
  promoteHighlights(parent, pieces, notes, source);
}

function holdsWords(node: Nodes): boolean {
  return (
    'children' in node &&
    (node.children as PhrasingContent[]).some(
      (child) => child.type === 'text' || FORMAT_TYPES.has(child.type) || isLinkOrUnderline(child),
    )
  );
}

function holdsEqualsSigns(node: Nodes): boolean {
  if (node.type === 'text') return node.value.includes('==');
  return 'children' in node && (node.children as Nodes[]).some(holdsEqualsSigns);
}

export function equalsHighlightPlugin() {
  return (tree: Root, file: VFile) => {
    const source = typeof file.value === 'string' ? file.value : '';
    visitMdastNodes(tree, (block) => {
      if (!holdsWords(block)) return;
      if (holdsEqualsSigns(block)) {
        const { children } = block as Parent;
        const read = hiddenNotesIn(children as PhrasingContent[], source);
        const notesByEnd = read.notes.toSorted((a, b) => a.end - b.end);
        promoteHighlightsInPieces(block as Parent, read.pieces, { ...read, notesByEnd }, source);
      }
      return SKIP;
    });
  };
}

export function highlightPromoterPlugin() {
  const promoteEqualsSigns = equalsHighlightPlugin();
  return (tree: Root, file: VFile) => {
    promoteEqualsSigns(tree, file);
    visitMdast(tree, 'mdxJsxTextElement', (node: MdxJsxTextElement, index, parent) => {
      if (parent === undefined || index === undefined || index === null) return;
      if (node.name !== 'mark') return;

      const markNode: MarkMdast = {
        type: 'mark',
        position: node.position,
        children: (node.children as Nodes[]) ?? [],
      };

      const arr = (parent as Parent).children;
      arr.splice(index, 1, markNode as unknown as (typeof arr)[number]);
      return index + 1;
    });
  };
}
