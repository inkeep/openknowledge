import type { Nodes, Parent, PhrasingContent, Root, Text } from 'mdast';
import type { MdxJsxTextElement } from 'mdast-util-mdx';
import type { VFile } from 'vfile';
import type { MarkMdast } from './mdast-augmentation.ts';
import { visitMdast } from './mdast-visit.ts';
import {
  deriveFragmentPosition,
  escapedValueOffsets,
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
  readonly lines: number;
  readonly formats: number;
  readonly links: number;
}

interface HighlightPair {
  readonly open: Delimiter;
  readonly close: Delimiter;
}

function pairHighlights(children: readonly PhrasingContent[]): HighlightPair[] {
  const pairs: HighlightPair[] = [];
  let openers: Opener[] = [];
  let lines = 0;
  let formats = 0;
  let links = 0;
  for (const [child, node] of children.entries()) {
    if (node.type !== 'text') {
      if (FORMAT_TYPES.has(node.type)) formats++;
      else if (isLinkOrUnderline(node)) links++;
      else openers = [];
      if (node.position && node.position.end.line > node.position.start.line) lines++;
      continue;
    }
    const escaped = escapedValueOffsets(node);
    for (const { 0: found, index: at } of node.value.matchAll(EQUALS_RUN_OR_LINE_END_RE)) {
      if (found === '\n') {
        lines++;
        continue;
      }
      if (isEscapeDerivedRun(escaped, at, 2)) continue;
      const before = node.value[at - 1] ?? edgeChar(children[child - 1], -1);
      if (found.length === 2 && /\S/.test(before)) {
        const open =
          openers.find((opener) => opener.lines === lines) ??
          openers.find((opener) => opener.formats < formats && opener.links === links);
        openers = [];
        if (open) {
          pairs.push({ open, close: { child, at, text: node } });
          continue;
        }
      }
      const after = node.value[at + found.length] ?? edgeChar(children[child + 1], 0);
      if (/\S/.test(after)) openers.push({ child, at, text: node, lines, formats, links });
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

function promoteHighlights(parent: Parent, source: string): void {
  const children = parent.children as PhrasingContent[];
  const pairs = pairHighlights(children);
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

function promoteHighlightsWithin(node: Nodes, source: string): void {
  if (!('children' in node)) return;
  const parent = node as Parent;
  promoteHighlights(parent, source);
  for (const child of parent.children) promoteHighlightsWithin(child, source);
}

export function highlightPromoterPlugin() {
  return (tree: Root, file: VFile) => {
    const source = typeof file.value === 'string' ? file.value : '';
    promoteHighlightsWithin(tree, source);

    visitMdast(tree, 'mdxJsxTextElement', (node: MdxJsxTextElement, index, parent) => {
      if (parent === undefined || index === undefined || index === null) return;
      if (node.name !== 'mark') return;

      const markNode: MarkMdast = {
        type: 'mark',
        children: (node.children as Nodes[]) ?? [],
      };

      const arr = (parent as Parent).children;
      arr.splice(index, 1, markNode as unknown as (typeof arr)[number]);
      return index + 1;
    });
  };
}
