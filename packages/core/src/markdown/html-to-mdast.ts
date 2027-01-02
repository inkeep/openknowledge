import type { ElementContent, Element as HastElement, Root as HastRoot } from 'hast';
import type {
  Delete,
  Emphasis,
  Html,
  Link,
  List,
  Nodes as MdastNodes,
  Parents as MdastParents,
  Root as MdastRoot,
  Paragraph,
  PhrasingContent,
  Strong,
  Text,
} from 'mdast';
import {
  type ConstructName,
  defaultHandlers,
  type Handle,
  type Join,
  type Unsafe,
} from 'mdast-util-to-markdown';
import { toString as mdastToString } from 'mdast-util-to-string';
import rehypeParse from 'rehype-parse';
import rehypeRemark, { type Options as RehypeRemarkOptions } from 'rehype-remark';
import remarkGfm from 'remark-gfm';
import remarkStringify from 'remark-stringify';
import { type Plugin, unified } from 'unified';
import { visit } from 'unist-util-visit';
import { htmlAttributeUrl } from '../utils/link-targets.ts';
import { boundedHtmlFragment, HtmlConversionLimitError } from './bounded-html-fragment.ts';
import { formulaFromHtml, formulaHandlers, settleFormulas } from './formulas-from-html.ts';
import { useTagsWhereMisread } from './highlight-writer.ts';
import type { MarkMdast } from './mdast-augmentation.ts';
import { parseMarkdownToMdast } from './pipeline.ts';
import { blankLineBeforeRunOnBlockJoin } from './position-aware-join.ts';
import { countColumnBlanks, projectMarkdownBytes } from './project-markdown-bytes.ts';
import { dropLayoutRows } from './rehype-plugins/drop-layout-rows.ts';
import { rehypeDropPicturesWithoutAddress } from './rehype-plugins/drop-pictures-without-address.ts';
import { rehypeEndCodeLinesOnce } from './rehype-plugins/end-code-lines-once.ts';
import { rehypeHeadFirstRow } from './rehype-plugins/head-first-row.ts';
import { rehypeKeepTypedLines } from './rehype-plugins/keep-typed-lines.ts';
import { rehypeLiftFormulas } from './rehype-plugins/lift-formulas.ts';
import { rehypeMarkStyledSpans } from './rehype-plugins/mark-styled-spans.ts';
import { rehypeNameCodeBlocks } from './rehype-plugins/name-code-blocks.ts';
import { rehypeNestMsoLists } from './rehype-plugins/nest-mso-lists.ts';
import { rehypeNestSlackLists } from './rehype-plugins/nest-slack-lists.ts';
import { rehypeRaiseFigures } from './rehype-plugins/raise-figures.ts';
import { rehypeSkipNotionWhitespace } from './rehype-plugins/skip-notion-whitespace.ts';
import { rehypeStripCocoaMeta } from './rehype-plugins/strip-cocoa-meta.ts';
import { rehypeStripCodeControls } from './rehype-plugins/strip-code-controls.ts';
import { rehypeStripGdocsWrapper } from './rehype-plugins/strip-gdocs-wrapper.ts';
import { rehypeStripGithubHovercard } from './rehype-plugins/strip-github-hovercard.ts';
import { rehypeStripGmailClasses } from './rehype-plugins/strip-gmail-classes.ts';
import { rehypeStripGsheetsWrapper } from './rehype-plugins/strip-gsheets-wrapper.ts';
import { rehypeStripMsoStyles } from './rehype-plugins/strip-mso-styles.ts';
import { rehypeStripSlackClasses } from './rehype-plugins/strip-slack-classes.ts';
import { rehypeStripVscodeSpans } from './rehype-plugins/strip-vscode-spans.ts';
import { styleKeyword } from './rehype-plugins/style-value.ts';
import { rehypeUnlinkAnchors, tagIn } from './rehype-plugins/unlink-anchors.ts';
import {
  mayHoldNotes,
  type SignsOfPage,
  type SpellWords,
  spellingOfSigns,
} from './signs-in-words.ts';
import { flattenTableCellsInTree } from './table-cell-flatten.ts';
import { toMarkdownHandlers } from './to-markdown-handlers.ts';
import { isUserMentionId } from './user-mention-id.ts';

export { formulasInLines } from './formulas-from-html.ts';

interface HtmlToMdastOptions {
  additionalCleanupPlugins?: Plugin[];
  maxBytes?: number;
  bounded?: boolean;
  dropComments?: boolean;
  notionCallouts?: boolean;
  tableCaptions?: boolean;
}

export const HTML_MAX_BYTES = 5 * 1024 * 1024;

export class HtmlPayloadTooLargeError extends Error {
  readonly htmlBytes: number;
  readonly maxBytes: number;
  constructor(htmlBytes: number, maxBytes: number) {
    super(
      `HTML payload (${htmlBytes} bytes) exceeds htmlToMdast ceiling (${maxBytes} bytes); falling through to plain text`,
    );
    this.name = 'HtmlPayloadTooLargeError';
    this.htmlBytes = htmlBytes;
    this.maxBytes = maxBytes;
  }
}

export const cleanupPlugins: Plugin[] = [
  rehypeLiftFormulas as Plugin,
  rehypeStripGdocsWrapper as Plugin,
  rehypeNestMsoLists as Plugin,
  rehypeStripMsoStyles as Plugin,
  rehypeStripCocoaMeta as Plugin,
  rehypeStripCodeControls as Plugin,
  rehypeStripGmailClasses as Plugin,
  rehypeSkipNotionWhitespace as Plugin,
  rehypeStripVscodeSpans as Plugin,
  rehypeStripGsheetsWrapper as Plugin,
  rehypeNestSlackLists as Plugin,
  rehypeStripSlackClasses as Plugin,
  rehypeStripGithubHovercard as Plugin,
];

function applyCanonicalSourceFormDefaults(tree: MdastRoot): void {
  visit(tree, (node) => {
    if (node.type === 'strong') {
      node.data ??= {};
      node.data.sourceDelimiter = '**';
    } else if (node.type === 'emphasis') {
      node.data ??= {};
      node.data.sourceDelimiter = '*';
    } else if (node.type === 'inlineCode') {
      node.data ??= {};
      node.data.sourceFenceChar = '`';
      node.data.sourceFenceLength = 1;
    } else if (node.type === 'code') {
      node.data ??= {};
      node.data.sourceFenceChar = '`';
      node.data.sourceFenceLength = 3;
    }
  });
}

function normalizeListSpread(tree: MdastRoot): void {
  visit(tree, 'list', (list: List) => {
    for (const item of list.children) {
      const nonListBlocks = item.children.filter((child) => child.type !== 'list').length;
      item.spread = item.spread === true && nonListBlocks > 1;
    }
    list.spread = list.children.some((item) => item.spread === true);
  });
}

function readAddressesAsBrowsersDo(tree: MdastRoot): void {
  visit(tree, (node) => {
    if (node.type !== 'link' && node.type !== 'image') return;
    const url = htmlAttributeUrl(node.url).replace(/[\t\n\r]/g, '');
    node.url = /[\0- \u007F]/.test(url)
      ? url.replace(/%(?![\da-f]{2})|[\0- \u007F]/gi, encodeURIComponent)
      : url;
  });
}

function leaveOutEmptyCode(tree: MdastRoot): void {
  visit(tree, 'inlineCode', (code, index, parent) => {
    if (code.value || !parent || index === undefined) return;
    parent.children.splice(index, 1);
    return index;
  });
}

function keepCodePiecesApart(tree: MdastRoot): void {
  visit(tree, (parent) => {
    if (!('children' in parent)) return;
    const children: readonly MdastNodes[] = parent.children;
    parent.children = children.flatMap((node, index): MdastNodes[] =>
      node.type === 'inlineCode' && children[index - 1]?.type === 'inlineCode'
        ? [{ type: 'text', value: ' ' }, node]
        : [node],
    ) as typeof parent.children;
  });
}

const MARK_TYPES: ReadonlySet<string> = new Set(['strong', 'emphasis', 'delete', 'link', 'mark']);
const LETTER = /[^\s\p{P}\p{S}]/u;
const PUNCTUATION = /[\p{P}\p{S}]/u;

function moveEdgesOutOfMarks(parent: MdastParents, before = '', after = ''): void {
  const nodes = joinNeighbors(parent.children);
  const starts = [...nodes.map((node) => edgeOf(node, 'start')), after];
  const ends = [before, ...nodes.map((node) => edgeOf(node, 'end'))];
  const children = nodes.flatMap((node, index): MdastNodes[] => {
    if (!('children' in node)) return [node];
    const [left, right] =
      node.type === 'mark' || showsWhenBlank(node) ? ['', ''] : [ends[index], starts[index + 1]];
    moveEdgesOutOfMarks(node, left, right);
    return MARK_TYPES.has(node.type) ? withEdgesOutside(node, left, right) : [node];
  });
  if (parent.type === 'tableCell' && children.length === 1 && children[0].type === 'break') {
    children.pop();
  }
  if (parent.type === 'paragraph' || parent.type === 'heading') {
    while (children.at(-1)?.type === 'break') children.pop();
  }
  parent.children = joinNeighbors(children) as typeof parent.children;
}

function withEdgesOutside(mark: MdastParents, before: string, after: string): MdastNodes[] {
  const nodes =
    mark.type === 'delete' ? withBareEdges(mark.children, before, after) : mark.children;
  const pieces = nodes.flatMap((node, index) => {
    const [previous, next] = [nodes[index - 1], nodes[index + 1]];
    return splitEdges(
      node,
      previous ? edgeOf(previous, 'end') : before,
      next ? edgeOf(next, 'start') : after,
    );
  });
  let start = 0;
  let left = before;
  while (start < pieces.length && !canTouch(left, pieces[start], 'start')) {
    left = edgeOf(pieces[start++], 'end');
  }
  let end = pieces.length;
  let right = after;
  while (end > start && !canTouch(right, pieces[end - 1], 'end')) {
    right = edgeOf(pieces[--end], 'start');
  }
  if (start === end && showsWhenBlank(mark)) return [mark];
  const outside = (piece: MdastNodes) => withMarkInside(piece, mark);
  const inside = { ...mark, children: joinNeighbors(pieces.slice(start, end)) } as MdastNodes;
  return [
    ...pieces.slice(0, start).map(outside),
    ...(start < end ? [inside] : []),
    ...pieces.slice(end).map(outside),
  ];
}

function withBareEdges(nodes: MdastNodes[], before: string, after: string): MdastNodes[] {
  const [first, last] = [nodes[0], nodes.at(-1)];
  if (first && isDelimited(first) && LETTER.test(before)) {
    return withBareEdges([...first.children, ...nodes.slice(1)], before, after);
  }
  if (last && isDelimited(last) && LETTER.test(after)) {
    return withBareEdges([...nodes.slice(0, -1), ...last.children], before, after);
  }
  return nodes;
}

function splitEdges(node: MdastNodes, before: string, after: string): MdastNodes[] {
  if (node.type !== 'text') return [node];
  const { value } = node;
  const from = skipPunctuation(value, 0, 1, before);
  const to = skipPunctuation(value, value.length - 1, -1, after) + 1;
  const start = value.length - value.slice(from).trimStart().length;
  const end = start + value.slice(start, to).trimEnd().length;
  return [value.slice(0, start), value.slice(start, end), value.slice(end)]
    .filter((piece) => piece !== '')
    .map((piece) => ({ type: 'text', value: piece }));
}

const LONGEST_PUNCTUATION = 1_000;

function skipPunctuation(value: string, from: number, step: 1 | -1, neighbor: string): number {
  const limit = LETTER.test(neighbor) ? from + step * LONGEST_PUNCTUATION : from;
  let at = from;
  while (at !== limit && PUNCTUATION.test(value.charAt(at))) at += step;
  return at;
}

const isHighlight = (node: MdastNodes): boolean =>
  node.type === 'emphasis' && inlineForm(node) === 'mark';

function withoutHighlights(nodes: readonly MdastNodes[]): MdastNodes[] {
  return nodes.flatMap((node) => {
    if (!('children' in node)) return [node];
    const children = withoutHighlights(node.children);
    return isHighlight(node) ? children : [{ ...node, children } as MdastNodes];
  });
}

function joinNeighbors(nodes: readonly MdastNodes[]): MdastNodes[] {
  const joined: MdastNodes[] = [];
  for (const child of nodes) {
    const node: MdastNodes =
      child.type === 'emphasis' && isHighlight(child)
        ? { type: 'mark', children: withoutHighlights(child.children) as Emphasis['children'] }
        : child;
    const last = node.type === 'emphasis' ? withEmphasisOutside(joined) : joined.at(-1);
    if (last?.type === 'text' && node.type === 'text') last.value += node.value;
    else if (last?.type === node.type && isDelimited(last) && isDelimited(node)) {
      last.children.push(...node.children);
    } else joined.push(node);
  }
  return joined;
}

function withEmphasisOutside(joined: MdastNodes[]): MdastNodes | undefined {
  const strong = joined.at(-1);
  if (strong?.type !== 'strong' || strong.children.length !== 1) return strong;
  const [emphasis] = strong.children;
  if (emphasis?.type !== 'emphasis' || showsWhenBlank(emphasis)) return strong;
  const inside: Strong = { ...strong, children: emphasis.children };
  joined.pop();
  const previous = joined.at(-1);
  if (previous?.type === 'emphasis' && !showsWhenBlank(previous)) {
    previous.children.push(inside);
    return previous;
  }
  const turned: Emphasis = { ...emphasis, children: [inside] };
  joined.push(turned);
  return turned;
}

function isDelimited(node: MdastNodes): node is Delete | Emphasis | Strong | MarkMdast {
  if (node.type === 'emphasis') return !showsWhenBlank(node);
  return node.type === 'strong' || node.type === 'delete' || node.type === 'mark';
}

function canTouch(neighbor: string, piece: MdastNodes, side: 'start' | 'end'): boolean {
  const edge = edgeOf(piece, side);
  return edge.trim() !== '' && (LETTER.test(edge) || !LETTER.test(neighbor));
}

function edgeOf(node: MdastNodes, side: 'start' | 'end'): string {
  const at = side === 'start' ? 0 : -1;
  if (node.type === 'text' || node.type === 'html') return node.value.at(at) ?? '';
  if (node.type === 'break') return '\n';
  const isStarred = node.type === 'strong' || node.type === 'emphasis';
  const child = isStarred && !showsWhenBlank(node) ? node.children.at(at) : undefined;
  return child ? edgeOf(child, side) : '*';
}

function withMarkInside(piece: MdastNodes, mark: MdastParents): MdastNodes {
  if (!('children' in piece) || !showsWhenBlank(piece)) return piece;
  const children = withEdgesOutside({ ...mark, children: piece.children } as MdastParents, '', '');
  return { ...piece, children } as MdastNodes;
}

function inlineForm({ data }: MdastNodes): unknown {
  return data && INLINE_FORM_KEY in data ? data[INLINE_FORM_KEY] : undefined;
}

function showsWhenBlank(node: MdastParents): boolean {
  return node.type === 'link' || inlineForm(node) !== undefined;
}

type RehypeRemarkHandlers = NonNullable<RehypeRemarkOptions['handlers']>;
type RehypeRemarkHandler = NonNullable<RehypeRemarkHandlers[string]>;

function okUserMentionId(node: HastElement): string | null {
  const { dataUserId, dataCommentPerson, dataUserMention, className } = node.properties;
  const marked =
    dataUserMention !== undefined ||
    (Array.isArray(className) && className.includes('ok-user-mention'));
  const userId = marked ? dataUserId : dataCommentPerson;
  return typeof userId === 'string' && isUserMentionId(userId) ? userId : null;
}

const spanHandler: RehypeRemarkHandler = (state, node) => {
  const userId = okUserMentionId(node as HastElement);
  const value = userId === null ? tagIn(node as HastElement) : `<@${userId}>`;
  if (value === null) return state.all(node as HastElement);
  const result: Html = { type: 'html', value, data: { hName: 'span' } };
  state.patch(node, result);
  return result;
};

const LIST_TAGS: ReadonlySet<string> = new Set(['ol', 'ul']);

function rehypeNestListsInItems() {
  return (tree: HastRoot) => {
    visit(tree, 'element', (list: HastElement) => {
      if (!LIST_TAGS.has(list.tagName)) return;
      const children: ElementContent[] = [];
      let item: HastElement | undefined;
      for (const child of list.children) {
        if (child.type !== 'element' || !LIST_TAGS.has(child.tagName)) {
          children.push(child);
          if (child.type === 'element') item = child.tagName === 'li' ? child : undefined;
          continue;
        }
        if (!item) {
          item = { type: 'element', tagName: 'li', properties: {}, children: [] };
          children.push(item);
        }
        item.children.push(child);
      }
      list.children = children;
    });
  };
}

const CELL_TAGS: ReadonlySet<string> = new Set(['td', 'th']);
const TABLE_BLOCK_TAGS: ReadonlySet<string> = new Set(['table', 'tbody', 'tfoot', 'thead', 'tr']);

function rehypePrepareTables({ tableCaptions }: HtmlToMdastOptions = {}) {
  const walk = (parent: HastRoot | HastElement, inCell: boolean): void => {
    parent.children = (parent.children as ElementContent[]).flatMap((child): ElementContent[] => {
      if (child.type !== 'element') return [child];
      const isCell = CELL_TAGS.has(child.tagName);
      walk(child, inCell || isCell);
      if (tableCaptions && !inCell && child.tagName === 'table') {
        const caption = child.children.find(
          (node): node is HastElement => node.type === 'element' && node.tagName === 'caption',
        );
        if (caption && !caption.properties.hidden && styleKeyword(caption, 'display') !== 'none') {
          child.children.splice(child.children.indexOf(caption), 1);
          caption.properties.tableCaption = true;
          return [caption, child];
        }
      }
      if (!inCell) return [child];
      if (TABLE_BLOCK_TAGS.has(child.tagName)) child.tagName = 'div';
      return isCell ? [...child.children, { type: 'text', value: ' ' }] : [child];
    });
  };
  return (tree: HastRoot) => walk(tree, false);
}

function dropOuterHardSpaces(tree: MdastRoot): void {
  const [first, last] = [tree.children[0], tree.children.at(-1)];
  if (first && /^\u00a0\S/.test(mdastToString(first))) dropHardSpaceAt(0, tree);
  if (last && /\S\u00a0$/.test(mdastToString(last))) dropHardSpaceAt(-1, tree);
}

function dropHardSpaceAt(edge: 0 | -1, parent: MdastParents): void {
  const child = parent.children.at(edge);
  if (child?.type === 'text') {
    child.value = child.value.replace(edge === 0 ? /^\u00a0/ : /\u00a0$/, '');
    if (child.value === '') parent.children.splice(edge, 1);
  } else if (child && 'children' in child) dropHardSpaceAt(edge, child);
}

const PAGES_OWN_SITE = 'https://own-site.invalid';

const baseHandler: RehypeRemarkHandler = (state, node) => {
  if (state.baseFound) return;
  state.baseFound = true;
  const written = String((node as HastElement).properties.href ?? '');
  const namesPathOnly = written.startsWith('/') && !written.startsWith('//');
  if (!namesPathOnly && !URL.canParse(written)) return;
  const base = new URL(written, PAGES_OWN_SITE);
  state.resolve = (url) => {
    if (url == null) return '';
    if (!URL.canParse(url, base)) return url;
    const { href, origin } = new URL(url, base);
    return origin === PAGES_OWN_SITE ? href.slice(origin.length) : href;
  };
};

const paragraphHandler: RehypeRemarkHandler = (state, node) => {
  const words = state.all(node) as PhrasingContent[];
  const start = words.findIndex(({ type }) => type !== 'break');
  if (start === -1) return;
  const paragraph: Paragraph = { type: 'paragraph', children: words.slice(start) };
  const { pastedMessage } = node.properties;
  if (typeof pastedMessage === 'number') paragraph.data = { pastedMessage };
  state.patch(node, paragraph);
  return paragraph;
};

const captionHandler: RehypeRemarkHandler = (state, node) => {
  if (node.properties.tableCaption !== true) return;
  const blocks = state.toFlow(state.all(node));
  let hasPicture = false;
  visit({ type: 'root', children: blocks }, 'image', () => {
    hasPicture = true;
  });
  return hasPicture || mdastToString(blocks).trim() ? blocks : undefined;
};

const elementHandlers: RehypeRemarkHandlers = {
  base: baseHandler,
  caption: captionHandler,
  p: paragraphHandler,
  math: formulaFromHtml,
  mark: inlineWrapperHandler('mark'),
  u: inlineWrapperHandler('u'),
  ins: inlineWrapperHandler('ins'),
  span: spanHandler,
};

const INLINE_FORM_KEY = 'okInlineForm';

function inlineWrapperHandler(tag: 'u' | 'ins' | 'mark'): RehypeRemarkHandler {
  return (state, node) => {
    const result = {
      type: 'emphasis',
      children: state.all(node as HastElement),
      data: { [INLINE_FORM_KEY]: tag },
    } as unknown as MdastNodes;
    state.patch(node, result);
    return result;
  };
}

function expandUnderlineWrappers(tree: MdastRoot): void {
  const walk = (node: { children?: MdastNodes[] }): void => {
    if (!Array.isArray(node.children)) return;
    for (const child of node.children) walk(child as { children?: MdastNodes[] });
    const next: MdastNodes[] = [];
    for (const child of node.children) {
      const form = inlineForm(child);
      const children = (child as { children?: MdastNodes[] }).children;
      if ((form === 'u' || form === 'ins') && Array.isArray(children)) {
        next.push({ type: 'html', value: `<${form}>` } as MdastNodes);
        next.push(...children);
        next.push({ type: 'html', value: `</${form}>` } as MdastNodes);
        continue;
      }
      next.push(child);
    }
    node.children = next;
  };
  walk(tree as { children?: MdastNodes[] });
}

export function htmlToMdast(html: string, options?: HtmlToMdastOptions): MdastRoot {
  const maxBytes = options?.maxBytes ?? HTML_MAX_BYTES;
  if (html.length > maxBytes) {
    throw new HtmlPayloadTooLargeError(html.length, maxBytes);
  }

  const processor = unified().use(rehypeParse, { fragment: true });

  if (!options?.bounded) processor.use(() => dropLayoutRows);
  for (const plugin of cleanupPlugins) {
    processor.use(plugin);
  }
  processor.use(rehypeSkipNotionWhitespace, { callouts: options?.notionCallouts });
  for (const plugin of options?.additionalCleanupPlugins ?? []) {
    processor.use(plugin);
  }

  if (!options?.bounded && html.includes('\n') && /white-space/i.test(html)) {
    processor.use(rehypeKeepTypedLines);
  }
  processor.use(rehypeEndCodeLinesOnce);
  processor.use(rehypeNameCodeBlocks);
  processor.use(rehypeDropPicturesWithoutAddress);
  processor.use(rehypePrepareTables, { tableCaptions: options?.tableCaptions });
  processor.use(rehypeHeadFirstRow);
  processor.use(rehypeRaiseFigures);
  processor.use(rehypeMarkStyledSpans);
  processor.use(rehypeUnlinkAnchors);
  processor.use(rehypeNestListsInItems);
  processor.use(rehypeRemark, {
    handlers: elementHandlers,
    nodeHandlers: {
      raw: (_state, { value }: Extract<ElementContent, { type: 'raw' }>): Html => ({
        type: 'html',
        value,
      }),
      ...(options?.dropComments ? { comment: () => undefined } : {}),
    },
  });

  const hastTree = options?.bounded ? boundedHtmlFragment(html) : processor.parse(html);
  const mdast = processor.runSync(hastTree) as unknown as MdastRoot;
  leaveOutEmptyCode(mdast);
  normalizeListSpread(mdast);
  moveEdgesOutOfMarks(mdast);
  if (!options?.bounded) dropOuterHardSpaces(mdast);
  settleFormulas(mdast);
  keepCodePiecesApart(mdast);
  readAddressesAsBrowsersDo(mdast);
  expandUnderlineWrappers(mdast);
  applyCanonicalSourceFormDefaults(mdast);
  return mdast;
}

export function joinAcrossBlankLines<Tree extends MdastParents>(tree: Tree): Tree {
  const children: MdastNodes[] = [];
  for (const child of tree.children) {
    const node: MdastNodes = 'children' in child ? joinAcrossBlankLines(child) : child;
    const above = children.at(-1);
    if (
      above?.type === 'paragraph' &&
      node.type === 'paragraph' &&
      node.data?.pastedMessage !== undefined &&
      node.data.pastedMessage === above.data?.pastedMessage
    ) {
      const isBetweenWords = above.children.length > 0 && node.children.length > 0;
      if (isBetweenWords) above.children.push({ type: 'break' }, { type: 'break' });
      for (const part of node.children) above.children.push(part);
    } else children.push(node);
  }
  return { ...tree, children };
}

function starred(marker: '*' | '**'): Handle {
  const write: Handle = (node: Emphasis | Strong, _parent, state, info) => {
    const exit = state.enter(node.type);
    const tracker = state.createTracker(info);
    const before = tracker.move(marker);
    const between = state.containerPhrasing(node, { ...tracker.current(), before, after: marker });
    exit();
    return before + between + marker;
  };
  return Object.assign(write, { peek: () => '*' });
}

function onOneLineBeforeHtml(write: Handle, lineEnd: RegExp, instead: string): Handle {
  return (node, parent, state, info) => {
    const written = write(node, parent, state, info);
    const next = parent?.children[(state.indexStack.at(-1) ?? 0) + 1];
    const isInLineWithHtml = info.after === '<' && next?.type === 'html';
    return isInLineWithHtml ? written.replace(lineEnd, instead) : written;
  };
}

const calloutTextUnderItsMarkerJoin: Join = (left, right) =>
  left.type === 'html' && left.value === '[!note]' && right.type === 'paragraph' ? 0 : undefined;

const PICTURE_AND_LINK_PARTS: ConstructName[] = [
  'image',
  'titleQuote',
  'titleApostrophe',
  'destinationRaw',
  'destinationLiteral',
];

const DOLLAR_BESIDE_ANOTHER = '$(?:(?=\\$)|(?<=\\$\\$))';
const TAGS_IN_PICTURES_AND_LINKS: Unsafe = { character: '<', inConstruct: PICTURE_AND_LINK_PARTS };
const SIGNS_IN_PICTURES_AND_LINKS: Unsafe[] = ['{', DOLLAR_BESIDE_ANOTHER].map((character) => ({
  character,
  inConstruct: PICTURE_AND_LINK_PARTS,
}));

function takesBackslashes(address: string): boolean {
  const opener = address.search(/(?<![A-Za-z0-9])_/);
  const isEmphasized = opener !== -1 && /_(?![A-Za-z0-9])/.test(address.slice(opener + 1));
  return isEmphasized || /[{|\\]|\$\$|([*~`]).*\1/.test(address);
}

function apartFromItsWords(handle: Handle): Handle {
  return (node: Link, parent, state, info) => {
    const resourceLink = takesBackslashes(node.url);
    const options = { ...state.options, resourceLink };
    return handle(node, parent, { ...state, options }, info);
  };
}

const MOST_COLUMN_BLANKS = 32_000;
const MOST_OUTPUT_BYTES = 1024 ** 3;

export function mdastToMarkdown(
  tree: MdastRoot,
  maxOutputBytes = MOST_OUTPUT_BYTES,
  signs: SignsOfPage = 'escaped',
): string {
  flattenTableCellsInTree(tree);
  const fillsColumns = countColumnBlanks(tree) <= MOST_COLUMN_BLANKS;
  const formulas = formulaHandlers(tree);
  const writeBare = writerOf(formulas, fillsColumns, 'bare');
  const writeEscaped = writerOf(formulas, fillsColumns, 'escaped');
  const isBare = signs === 'bare' || mayHoldNotes(tree);
  const write = (page: MdastRoot) =>
    isBare
      ? writeBare(page, (_text, written) => written)
      : writeEscaped(page, spellingOfSigns(page, writeBare));
  useTagsWhereMisread(tree, { write, read: parseMarkdownToMdast });
  if (projectMarkdownBytes(tree, { fillsColumns }) > maxOutputBytes) {
    throw new HtmlConversionLimitError(`${maxOutputBytes} projected Markdown bytes`);
  }
  return write(tree);
}

function writerOf(
  { text, ...formulas }: ReturnType<typeof formulaHandlers>,
  fillsColumns: boolean,
  signs: SignsOfPage,
): (page: MdastRoot, spell: SpellWords) => string {
  let spellWords: SpellWords = (_text, written) => written;
  const words = onOneLineBeforeHtml(text, /(?:\r?\n|\r)$/, ' ');
  const spelled: Handle = (node: Text, parent, state, info) =>
    spellWords(node, words(node, parent, state, info));
  const { link } = defaultHandlers;
  const isEscaped = signs === 'escaped';
  const writer = unified()
    .use(remarkGfm, { tablePipeAlign: fillsColumns })
    .use(remarkStringify, {
      bullet: '-',
      rule: '-',
      fences: true,
      join: [blankLineBeforeRunOnBlockJoin, calloutTextUnderItsMarkerJoin],
      unsafe: [TAGS_IN_PICTURES_AND_LINKS, ...(isEscaped ? SIGNS_IN_PICTURES_AND_LINKS : [])],
      handlers: {
        ...formulas,
        text: Object.assign(spelled, { peek: words }),
        break: onOneLineBeforeHtml(defaultHandlers.break, /\\\n$/, '<br />'),
        emphasis: starred('*'),
        strong: starred('**'),
        mark: toMarkdownHandlers.mark,
        link: isEscaped
          ? Object.assign(apartFromItsWords(link), { peek: apartFromItsWords(link.peek) })
          : link,
      },
    })
    .freeze();
  return (page, spell) => {
    spellWords = spell;
    return String(writer.stringify(page));
  };
}
