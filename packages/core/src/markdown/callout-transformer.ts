import type { Blockquote, Paragraph, PhrasingContent, Root, Text } from 'mdast';
import type { MdxJsxAttribute, MdxJsxFlowElement } from 'mdast-util-mdx';
import type { VFile } from 'vfile';
import { unescapeLinkDestination } from './angle-destination-escapes.ts';
import { visitMdast } from './mdast-visit.ts';
import { makePosition, sliceTextWithProvenance } from './promoter-position.ts';

type CalloutType =
  | 'note'
  | 'tip'
  | 'important'
  | 'warning'
  | 'caution'
  | 'abstract'
  | 'info'
  | 'todo'
  | 'success'
  | 'question'
  | 'failure'
  | 'danger'
  | 'bug'
  | 'example'
  | 'quote';

const TYPE_ALIAS_MAP: Readonly<Record<string, CalloutType>> = {
  note: 'note',
  tip: 'tip',
  important: 'important',
  warning: 'warning',
  caution: 'caution',
  abstract: 'abstract',
  info: 'info',
  todo: 'todo',
  success: 'success',
  question: 'question',
  failure: 'failure',
  danger: 'danger',
  bug: 'bug',
  example: 'example',
  quote: 'quote',
  summary: 'abstract',
  tldr: 'abstract',
  check: 'success',
  done: 'success',
  help: 'question',
  faq: 'question',
  fail: 'failure',
  missing: 'failure',
  error: 'danger',
  cite: 'quote',
  idea: 'tip',
  hint: 'tip',
  warn: 'warning',
  attention: 'warning',
};

const OPENER_RE = /\[!(\w+)\]([+-]?)([^\r\n]*)/y;

const AUTHORED_TYPE_RE = /^[>\s]*\[!(\w+)\]/;

function normalizeType(rawType: string): CalloutType {
  return TYPE_ALIAS_MAP[rawType.toLowerCase()] ?? 'note';
}

export function calloutTypeToken(type: string, sourceRaw: unknown): string {
  const authored =
    typeof sourceRaw === 'string' ? AUTHORED_TYPE_RE.exec(sourceRaw)?.[1] : undefined;
  if (authored && normalizeType(authored) === type.toLowerCase()) return authored;
  return type.toUpperCase();
}

function calloutAttributes(rawType: string, fold: string, title: string): MdxJsxAttribute[] {
  const type = normalizeType(rawType);
  const attrs: MdxJsxAttribute[] = [{ type: 'mdxJsxAttribute', name: 'type', value: type }];
  if (title) attrs.push({ type: 'mdxJsxAttribute', name: 'title', value: title });
  if (rawType.toLowerCase() !== type) {
    attrs.push({ type: 'mdxJsxAttribute', name: 'data-authored-as', value: rawType });
  }
  if (fold) {
    attrs.push(
      { type: 'mdxJsxAttribute', name: 'collapsible', value: null },
      {
        type: 'mdxJsxAttribute',
        name: 'defaultOpen',
        value: fold === '+' ? null : { type: 'mdxJsxAttributeValueExpression', value: 'false' },
      },
    );
  }
  return attrs;
}

const LINE_END_RE = /\r\n|\n|\r/;

const TITLE_LINE_RE = /[^\r\n]*(?:\r\n?|\n)[ \t>]*/y;

const QUOTED_LINE_START_RE = /(?<=[\r\n])[ \t>]+/g;

interface TitleLine {
  readonly source: string;
  readonly line: number;
  readonly end: number;
}

function belowTitle(nodes: PhrasingContent[], title: TitleLine): PhrasingContent[] | null {
  const crossing = nodes.findIndex((node) =>
    node.type === 'text'
      ? LINE_END_RE.test(node.value)
      : (node.position?.end.line ?? title.line) > title.line,
  );
  if (crossing === -1) return null;
  return [...secondHalf(nodes[crossing], title), ...nodes.slice(crossing + 1)];
}

function secondHalf(node: PhrasingContent, title: TitleLine): PhrasingContent[] {
  if (node.type === 'break') return [];
  const end = node.position?.end.offset ?? title.end;
  if ('children' in node) {
    const children = belowTitle(node.children, title);
    if (children && node.type === 'mdxJsxTextElement') {
      return [...children, textFromSource(title.source, title.source.lastIndexOf('</', end), end)];
    }
    if (children) return children.length > 0 ? [{ ...node, children } as PhrasingContent] : [];
  }
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'inlineMath') {
    const lineEnd = LINE_END_RE.exec(node.value);
    const start = lineEnd ? lineEnd.index + lineEnd[0].length : 0;
    if (start === node.value.length) return [];
    return node.type === 'text'
      ? [sliceTextWithProvenance(title.source, node, start, node.value.length)]
      : [{ ...node, value: node.value.slice(start) }];
  }
  return [textFromSource(title.source, title.end, end)];
}

function textFromSource(source: string, start: number, end: number): Text {
  const written = source.slice(start, end).replace(QUOTED_LINE_START_RE, '');
  return {
    type: 'text',
    value: unescapeLinkDestination(written),
    position: makePosition(source, start, end),
  };
}

function readCallout(quote: Blockquote, source: string): MdxJsxFlowElement | null {
  const [paragraph, ...blocks] = quote.children;
  if (paragraph?.type !== 'paragraph') return null;
  const [marker] = paragraph.children;
  const start = paragraph.position?.start;
  if (marker?.type !== 'text' || start?.offset === undefined) return null;
  OPENER_RE.lastIndex = start.offset;
  const opener = OPENER_RE.exec(source);
  if (!opener || !marker.value.startsWith(`[!${opener[1]}]`)) return null;

  const [, rawType, fold, tail] = opener;
  const title = tail.trim();
  TITLE_LINE_RE.lastIndex = start.offset;
  const titleEnd = TITLE_LINE_RE.test(source) ? TITLE_LINE_RE.lastIndex : source.length;
  const below = belowTitle(paragraph.children, { source, line: start.line, end: titleEnd }) ?? [];
  const body: Paragraph = { ...paragraph, children: below };
  const end = paragraph.position?.end.offset;
  if (below.length > 0 && end !== undefined) {
    body.position = makePosition(source, titleEnd, end);
  }
  return {
    type: 'mdxJsxFlowElement',
    name: 'GFMCallout',
    attributes: calloutAttributes(rawType, fold, title),
    children: title && below.length === 0 ? blocks : [body, ...blocks],
    position: quote.position,
  };
}

export function calloutTransformerPlugin() {
  return (tree: Root, file: VFile) => {
    const source = typeof file.value === 'string' ? file.value : '';

    visitMdast(tree, 'blockquote', (node, index, parent) => {
      const callout = readCallout(node, source);
      if (callout === null || parent === undefined || index === undefined) return;
      node.children = callout.children;
      (parent.children as unknown[])[index] = callout;
    });
  };
}
