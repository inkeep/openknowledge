import { bindFrontmatterDoc, type FrontmatterDocProvider } from '@inkeep/openknowledge-core/bridge';
import { isUserMentionId } from '@inkeep/openknowledge-core/comments-api';
import { getWikiLinkText } from '@inkeep/openknowledge-core/extensions/wiki-link';
import {
  canPairNotesOtherwise,
  isPercentInWords,
  maskMarkdownCode,
} from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import { restoreParserDocument } from '@inkeep/openknowledge-core/markdown/parser-reservations';
import {
  holdsWikiLabel,
  isRawHtmlBlock,
  mdxCommentsIn,
  plainComponentChildren,
  rawComponentChildren,
  withoutHtmlTags,
} from '@inkeep/openknowledge-core/markdown/raw-html';
import { CardLead, cardText } from '@inkeep/openknowledge-core/publish-card';
import type { Editor, JSONContent } from '@tiptap/core';
import { pageTitleOf } from '@/lib/listed-entry';

const PAGE_TITLE_MAX_LENGTH = 200;
const PAGE_DESCRIPTION_MAX_LENGTH = 200;

const PERCENT_COMMENT = /%%[\s\S]*?%%/g;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|--!>)/g;
const MENTION_TOKEN = /<@(usr_[a-z0-9]{12})>/g;
const MENTION_RESIDUE = /@usr_[a-z0-9]{12}/;
const PERCENT_SIGNS = /%%/g;
const PERCENT_MARKER = /(?<!%)%%(?!%)/;
const PERCENT_PAIR = new RegExp(`${PERCENT_MARKER.source}[\\s\\S]*?${PERCENT_MARKER.source}`, 'g');
const CODE_FENCE = /`{3}|~{3}/;
const LITERAL = '\uFFFC';
const LITERAL_BRACE = '\uFDD0';
const SKIPPED_BLOCKS: ReadonlySet<string> = new Set(['commentBlock', 'codeBlock']);
const UNSHOWN_BODY_COMPONENTS: ReadonlySet<string> = new Set([
  'Mirror',
  'Excalidraw',
  'img',
  'CommonMarkImage',
  'WikiEmbedImage',
  'video',
  'WikiEmbedVideo',
  'audio',
  'WikiEmbedAudio',
  'File',
  'WikiEmbedFile',
  'Pdf',
  'Embed',
  'Math',
  'DollarMath',
  'MathFence',
  'MermaidFence',
]);

export interface PageSummary {
  readonly title: string;
  readonly description: string;
}

type NameOf = (userId: string) => string;

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

type Reading = (text: string, left: readonly number[]) => number[];

type SpanFinder = (text: string) => readonly (readonly [start: number, end: number])[];

function leftBy(text: string, left: readonly number[], commentsIn: SpanFinder): number[] {
  const removed = new Set<number>();
  for (const [start, end] of commentsIn(left.map((at) => text[at]).join(''))) {
    for (let at = start; at < end; at += 1) removed.add(at);
  }
  return left.filter((_, index) => !removed.has(index));
}

function matchesOf(pattern: RegExp): SpanFinder {
  return (text) =>
    Array.from(text.matchAll(pattern), ({ 0: found, index }) => [index, index + found.length]);
}

const readHtml: Reading = (text, left) => leftBy(text, left, matchesOf(HTML_COMMENT));
const readPercent: Reading = (text, left) => leftBy(text, left, matchesOf(PERCENT_COMMENT));
const readMdx: Reading = (text, left) =>
  leftBy(text, left, (words) => mdxCommentsIn(words).comments);
const readPercentFromEnd: Reading = (text, left) => readPercent(text, left.toReversed()).reverse();

const READING_ORDERS: readonly (readonly Reading[])[] = [
  [readPercent, readHtml, readMdx],
  [readPercentFromEnd, readHtml, readMdx],
  [readHtml, readPercent, readMdx],
  [readHtml, readPercentFromEnd, readMdx],
  [readMdx],
];

function withoutComments(text: string): string {
  const all = Array.from({ length: text.length }, (_, at) => at);
  const kept = READING_ORDERS.map(
    (order) => new Set(order.reduce<readonly number[]>((left, read) => read(text, left), all)),
  );
  return all
    .filter((at) => kept.every((left) => left.has(at)))
    .map((at) => text[at])
    .join('');
}

function withNames(text: string, nameOf: NameOf, prefix = ''): string {
  return text.replace(MENTION_TOKEN, (token, userId: string) =>
    isUserMentionId(userId) ? `${prefix}${nameOf(userId)}` : token,
  );
}

function frontmatterText(
  provider: FrontmatterDocProvider,
  key: string,
  nameOf: NameOf,
): string | undefined {
  const binding = bindFrontmatterDoc(provider);
  const value = binding.current().map[key];
  binding.dispose();
  if (typeof value !== 'string') return undefined;
  const visible = collapse(withNames(withoutComments(value), nameOf));
  return visible === '' ? undefined : visible;
}

function hasMark(node: JSONContent, type: string): boolean {
  return node.marks?.some((mark) => mark.type === type) ?? false;
}

function attrText(node: JSONContent, key: string): string {
  const value = node.attrs?.[key];
  return typeof value === 'string' ? value : '';
}

function wikiTargetLabel(node: JSONContent): string {
  return getWikiLinkText({
    target: attrText(node, 'target'),
    anchor: attrText(node, 'anchor'),
    alias: null,
  });
}

function wikiLinkLabel(node: JSONContent): string {
  const alias = withoutComments(attrText(node, 'alias')).trim();
  return alias === '' ? wikiTargetLabel(node) : alias;
}

function wikiEmbedLabel(node: JSONContent): string {
  const label = withoutComments(node.text ?? '');
  const link = node.marks?.find((mark) => mark.type === 'link');
  if (label.trim() !== '' || link === undefined || attrText(link, 'alias') === '') return label;
  return wikiTargetLabel(link);
}

function rawText(node: JSONContent): string {
  if (node.type === 'text') return node.text ?? '';
  return (node.content ?? []).map(rawText).join('');
}

function visibleText(node: JSONContent): string {
  if (holdsWikiLabel(node)) return wikiEmbedLabel(node);
  const text = node.text ?? '';
  const shown = hasMark(node, 'code') ? text : withoutHtmlTags(text);
  const isLiteral = hasMark(node, 'code') || hasMark(node, 'escapeMark');
  return isLiteral ? shown.replaceAll('{', LITERAL_BRACE) : shown;
}

function componentText(node: JSONContent): string {
  const name = attrText(node, 'componentName');
  if (name === 'img' || name === 'WikiEmbedImage') return '';
  const isUnknown = name === '';
  const source = isUnknown ? rawText(node) : attrText(node, 'sourceRaw');
  if (canPairNotesOtherwise(source)) return '';
  return withoutComments(
    isUnknown ? rawComponentChildren(source) : plainComponentChildren(node.attrs?.props?.children),
  );
}

function shownText(child: JSONContent, nameOf: NameOf): string {
  switch (child.type) {
    case 'text':
      return visibleText(child);
    case 'jsxInline':
      return componentText(child);
    case 'hardBreak':
      return ' ';
    case 'userMention':
      return nameOf(attrText(child, 'userId'));
    case 'tag': {
      const value = attrText(child, 'value').trim();
      return value === '' ? '' : `#${value}`;
    }
    case 'wikiLink':
    case 'wikiLinkEmbed':
      return wikiLinkLabel(child);
    default:
      return '';
  }
}

interface ShownPart {
  readonly text: string;
  readonly isStruck: boolean;
}

function shownParts(node: JSONContent, nameOf: NameOf, isInStrike = false): ShownPart[] {
  return (node.content ?? []).flatMap((child) => {
    if (hasMark(child, 'comment')) return [];
    const isStruck = isInStrike || hasMark(child, 'strike');
    const isKnownComponent = attrText(child, 'componentName') !== '';
    if (isKnownComponent && child.content?.length) return shownParts(child, nameOf, isStruck);
    return [{ text: shownText(child, nameOf), isStruck }];
  });
}

function withoutMdxCommentsAcross(parts: readonly ShownPart[]): ShownPart[] {
  const { comments } = mdxCommentsIn(parts.map(({ text }) => text).join(''));
  let end = 0;
  const left = parts.map(({ text, isStruck }) => {
    const start = end;
    end += text.length;
    const shown = comments.reduceRight(
      (kept, [from, to]) =>
        kept.slice(0, Math.max(from - start, 0)) + kept.slice(Math.max(to - start, 0)),
      text,
    );
    return { text: shown, isStruck };
  });
  return left.filter(({ text }, index) => text !== '' || parts[index].text === '');
}

function inlineText(node: JSONContent, nameOf: NameOf, includeStruck: boolean): string {
  const parts = withoutMdxCommentsAcross(shownParts(node, nameOf));
  const text = cardText(
    parts.map(({ text, isStruck }) => (isStruck && !includeStruck ? null : text)),
  );
  return collapse(withNames(text.replaceAll(LITERAL_BRACE, '{'), nameOf, '@'));
}

function wikiLabelPiece(label: string): string {
  return withoutComments(label).replaceAll('%', LITERAL);
}

function detectionPiece(child: JSONContent): string {
  if (child.type === 'hardBreak') return '\n';
  if (child.attrs?.componentName === 'WikiEmbedImage') {
    const embed = { attrs: child.attrs.props };
    return wikiLabelPiece(attrText(embed, 'alias') || wikiTargetLabel(embed));
  }
  if (child.type !== 'text') return LITERAL;
  const text = child.text ?? '';
  if (hasMark(child, 'code') || hasMark(child, 'escapeMark')) return LITERAL.repeat(text.length);
  return holdsWikiLabel(child) ? wikiLabelPiece(text) : text;
}

function isPercentComment({ marks }: JSONContent): boolean {
  return (
    marks?.some(({ type, attrs }) => type === 'comment' && attrs?.sourceForm === 'percent') === true
  );
}

function holdsPercentMark(text: string): boolean {
  return Array.from(text.matchAll(PERCENT_SIGNS)).some(
    ({ index }) => !isPercentInWords(text, index),
  );
}

function endsInsideCode(content: readonly JSONContent[]): boolean {
  const comments = content
    .map((child) => {
      if (!hasMark(child, 'comment')) return LITERAL;
      return child.type === 'hardBreak' ? '\n' : (child.text ?? ' ');
    })
    .join('')
    .split(LITERAL);
  return comments.some((comment) => {
    const [firstLine, ...below] = comment.split('\n');
    return below.length > 0 && CODE_FENCE.test(firstLine);
  });
}

function opensComment({ content = [] }: JSONContent): boolean {
  if (content.map(detectionPiece).join('').includes('<!--') || endsInsideCode(content)) return true;
  const pieces = content.map((child) =>
    hasMark(child, 'comment') ? LITERAL : detectionPiece(child),
  );
  const text = pieces.join('');
  const mayPairUp =
    Array.from(text.matchAll(PERCENT_SIGNS)).length > 1 && !content.some(isPercentComment);
  return mayPairUp || [text, ...pieces].some(holdsPercentMark);
}

function holdsMark(node: JSONContent): boolean {
  const content = node.content ?? [];
  return content.some(holdsMark) || content.map(detectionPiece).join('').includes('%%');
}

function holdsOpener(text: string): boolean {
  return text.includes('<!--') || PERCENT_MARKER.test(text);
}

function leavesCommentOpen(source: string): boolean {
  const prose = maskMarkdownCode(source);
  const percentFirst = prose.replace(PERCENT_PAIR, '').replace(HTML_COMMENT, LITERAL);
  const htmlFirst = prose.replace(HTML_COMMENT, LITERAL);
  return (
    holdsOpener(percentFirst) ||
    htmlFirst.includes('<!--') ||
    holdsOpener(htmlFirst.replace(PERCENT_PAIR, ''))
  );
}

function mayGoOnBehindAmount({ content = [] }: JSONContent): boolean {
  let isBlankLine = true;
  let startsLine = false;
  for (const [at, child] of content.entries()) {
    const isNote = isPercentComment(child);
    if (isNote && !isPercentComment(content[at - 1] ?? {})) startsLine = isBlankLine;
    const text = child.text ?? '';
    if (isNote && startsLine && isPercentInWords(`${text}%%`, text.length)) return true;
    const piece = detectionPiece(child);
    const lineStart = piece.lastIndexOf('\n') + 1;
    isBlankLine = (isBlankLine || lineStart > 0) && piece.slice(lineStart).trim() === '';
  }
  return false;
}

function leavesMark(node: JSONContent): boolean {
  if (node.type === 'rawMdxFallback') return leavesCommentOpen(rawText(node));
  if (node.type === 'heading' || node.type === 'paragraph') return opensComment(node);
  return node.type !== 'commentBlock' && (node.content ?? []).some(leavesMark);
}

function hidesBody(node: JSONContent): boolean {
  return (
    attrText(node, 'kind') === 'expression' ||
    UNSHOWN_BODY_COMPONENTS.has(attrText(node, 'componentName'))
  );
}

function leadOf(doc: JSONContent, nameOf: NameOf): CardLead {
  const lead = new CardLead();
  let hidden = false;
  let isMarkLeft: boolean | undefined;
  const mayGoOnBelow = (node: JSONContent): boolean => {
    if (!mayGoOnBehindAmount(node)) return false;
    isMarkLeft ??= leavesMark(doc);
    return isMarkLeft;
  };
  const visit = (node: JSONContent, shown: boolean): void => {
    if (hidden || lead.complete) return;
    if (node.type !== undefined && SKIPPED_BLOCKS.has(node.type)) {
      hidden = attrText(node, 'sourceForm') === 'percent' && holdsMark(node);
      return;
    }
    if (node.type === 'rawMdxFallback') {
      hidden = leavesCommentOpen(rawText(node));
      return;
    }
    if (node.type !== 'heading' && node.type !== 'paragraph') {
      const showsBody = shown && !(node.type === 'jsxComponent' && hidesBody(node));
      for (const child of node.content ?? []) visit(child, showsBody);
      return;
    }
    if (opensComment(node) || mayGoOnBelow(node)) {
      hidden = true;
      return;
    }
    if (!shown || (node.type === 'paragraph' && isRawHtmlBlock(node.content))) return;
    const text = inlineText(node, nameOf, false);
    const value = text || inlineText(node, nameOf, true);
    if (!value || MENTION_RESIDUE.test(value)) return;
    const block =
      node.type === 'paragraph' ? 'paragraph' : node.attrs?.level === 1 ? 'heading' : 'subheading';
    lead.add(block, text, value);
  };
  visit(doc, true);
  return lead;
}

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const space = slice.lastIndexOf(' ');
  return (space > max / 2 ? slice.slice(0, space) : slice).trimEnd();
}

export function headingTitle(text: string): string {
  return cut(collapse(text), PAGE_TITLE_MAX_LENGTH);
}

function leafOf(documentPath: string): string | undefined {
  const leaf = pageTitleOf(documentPath).trim();
  return leaf === '' ? undefined : leaf;
}

export function pageSummaryOf(
  provider: FrontmatterDocProvider,
  editor: Pick<Editor, 'isDestroyed' | 'state'> | null,
  documentPath: string,
  untitled: string,
  nameOf: NameOf,
): PageSummary {
  const doc = editor?.isDestroyed ? undefined : editor?.state.doc;
  const frontTitle = frontmatterText(provider, 'title', nameOf);
  const frontDescription = frontmatterText(provider, 'description', nameOf);
  const lead =
    doc === undefined
      ? {}
      : leadOf(restoreParserDocument(doc.toJSON()), nameOf).select(frontTitle, frontDescription);
  const title = frontTitle ?? lead.heading ?? leafOf(documentPath) ?? untitled;
  const description = frontDescription ?? lead.paragraph ?? '';
  return {
    title: cut(title, PAGE_TITLE_MAX_LENGTH),
    description: cut(description, PAGE_DESCRIPTION_MAX_LENGTH),
  };
}
