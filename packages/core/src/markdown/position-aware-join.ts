import type { Join } from 'mdast-util-to-markdown';
import type { Position } from 'unist';
import { isBlankLineParagraph } from './zero-emission-blocks.ts';

type MaybePositioned = { position?: Position };
type MaybeTyped = {
  type?: string;
  name?: string | null;
  value?: string;
  children?: unknown[];
  checked?: boolean | null;
  ordered?: boolean | null;
  start?: number | null;
  data?: {
    sourceContiguousNext?: boolean;
    sourceOrdinal?: number;
    sourceRaw?: unknown;
    sourceStyle?: unknown;
  };
};
type FlowNode = Parameters<Join>[0];

function isWrittenRightBelow(left: FlowNode, right: FlowNode): boolean {
  const lt = left as MaybeTyped;
  const rt = right as MaybeTyped;
  if (lt.data?.sourceContiguousNext !== true) return false;
  return isCalloutMarker(lt) || (lt.type === 'heading' && rt.type === 'paragraph');
}

const HTML_BLOCK_NAMES: ReadonlySet<string> = new Set(['HtmlDetailsAccordion', 'HtmlAlignBlock']);

function sourceRawOf(node: MaybeTyped): string {
  return typeof node.data?.sourceRaw === 'string' ? node.data.sourceRaw : '';
}

function isWrittenAsParagraphText(node: MaybeTyped): boolean {
  switch (node.type) {
    case 'paragraph':
      return !isBlankLineParagraph(node);
    case 'image':
    case 'wikiLinkEmbed':
      return true;
    case 'mdxJsxFlowElement':
      return HTML_BLOCK_NAMES.has(node.name ?? '') || sourceRawOf(node).startsWith('!');
    default:
      return false;
  }
}

function isWrittenAsQuote(node: MaybeTyped): boolean {
  return (
    node.type === 'blockquote' ||
    (node.type === 'mdxJsxFlowElement' && sourceRawOf(node).startsWith('>'))
  );
}

function isCalloutMarker(node: MaybeTyped): boolean {
  return node.type === 'html' && node.value?.startsWith('[!') === true;
}

function isBoxAlone({ checked, children = [] }: MaybeTyped): boolean {
  const [label] = children as MaybeTyped[];
  return typeof checked === 'boolean' && children.length === 1 && label?.type === 'paragraph';
}

const LINE_OF_TEXT_IN_QUOTE = /^\s*(?:>(?!\s*(?:#{1,6}\s|\|)).*[^\s>*_$`~=-]|[^\s>])/;

function endsInOpenParagraph(node: MaybeTyped): boolean {
  const isContainer =
    node.type === 'list' ||
    node.type === 'listItem' ||
    node.type === 'footnoteDefinition' ||
    isWrittenAsQuote(node);
  if (!isContainer) return isWrittenAsParagraphText(node);
  const last = node.children?.at(-1) as MaybeTyped | undefined;
  if (last !== undefined) {
    return isBoxAlone(node) || isCalloutMarker(last) || endsInOpenParagraph(last);
  }
  const lastLine = sourceRawOf(node).split('\n').at(-1) ?? '';
  return LINE_OF_TEXT_IN_QUOTE.test(lastLine);
}

function isReadAsMoreParagraphText(node: MaybeTyped): boolean {
  return (
    isWrittenAsParagraphText(node) ||
    node.type === 'definition' ||
    (node.type === 'heading' && node.data?.sourceStyle === 'setext')
  );
}

function isListThatNeedsBlankLineAbove(node: MaybeTyped): boolean {
  if (node.type !== 'list') return false;
  const first = node.children?.[0] as MaybeTyped | undefined;
  if (node.ordered && (first?.data?.sourceOrdinal ?? node.start ?? 1) !== 1) return true;
  return (
    first !== undefined &&
    typeof first.checked !== 'boolean' &&
    (first.children ?? []).every(isBlankLineParagraph)
  );
}

function isWrittenAsDashes(node: MaybeTyped): boolean {
  return node.type === 'thematicBreak' && /^\s*-+\s*$/.test(sourceRawOf(node) || '---');
}

function runsIntoBlockAbove(left: MaybeTyped, right: MaybeTyped): boolean {
  if (isWrittenAsQuote(left) && isWrittenAsQuote(right)) return true;
  if (left.type === 'table') return right.type === 'table' || isReadAsMoreParagraphText(right);
  if (left.type === 'definition') return isListThatNeedsBlankLineAbove(right);
  if (!endsInOpenParagraph(left)) return false;
  if (isReadAsMoreParagraphText(right)) return true;
  if (!isWrittenAsParagraphText(left)) return right.type === 'table';
  return isWrittenAsDashes(right) || isListThatNeedsBlankLineAbove(right);
}

export const blankLineBeforeRunOnBlockJoin: Join = (left, right) =>
  runsIntoBlockAbove(left as MaybeTyped, right as MaybeTyped) ? 1 : undefined;

export const positionAwareBlankLineJoin: Join = (left, right, parent, state) => {
  if (isBlankLineParagraph(left)) return 0;
  if (isWrittenRightBelow(left, right)) return 0;
  const lp = (left as MaybePositioned).position;
  const rp = (right as MaybePositioned).position;
  const gap = lp && rp ? rp.start.line - lp.end.line - 1 : 0;
  if (gap >= 1) return gap;
  if (left.type === 'paragraph' && right.type === 'paragraph') return undefined;
  return blankLineBeforeRunOnBlockJoin(left, right, parent, state);
};
