import { bindFrontmatterDoc, type FrontmatterDocProvider } from '@inkeep/openknowledge-core/bridge';
import { isUserMentionId } from '@inkeep/openknowledge-core/comments-api';
import { getWikiLinkText } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { maskMarkdownCode } from '@inkeep/openknowledge-core/markdown/non-rendering-contexts';
import { restoreParserDocument } from '@inkeep/openknowledge-core/markdown/parser-reservations';
import {
  holdsWikiLabel,
  isRawHtmlBlock,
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
const COMMENT_OPENER = /<!--|%%/;
const PERCENT_MARKER = /(?<!%)%%(?!%)/;
const PERCENT_PAIR = new RegExp(`${PERCENT_MARKER.source}[\\s\\S]*?${PERCENT_MARKER.source}`, 'g');
const LITERAL = '\uFFFC';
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

function leftBy(text: string, left: readonly number[], pattern: RegExp): number[] {
  const joined = left.map((at) => text[at]).join('');
  const removed = new Set<number>();
  for (const { 0: comment, index } of joined.matchAll(pattern)) {
    for (let at = index; at < index + comment.length; at += 1) removed.add(at);
  }
  return left.filter((_, index) => !removed.has(index));
}

const readHtml: Reading = (text, left) => leftBy(text, left, HTML_COMMENT);
const readPercent: Reading = (text, left) => leftBy(text, left, PERCENT_COMMENT);
const readPercentFromEnd: Reading = (text, left) => readPercent(text, left.toReversed()).reverse();

const READING_ORDERS: readonly (readonly Reading[])[] = [
  [readPercent, readHtml],
  [readPercentFromEnd, readHtml],
  [readHtml, readPercent],
  [readHtml, readPercentFromEnd],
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
  return hasMark(node, 'code') ? text : withoutHtmlTags(text);
}

function componentText(node: JSONContent, nameOf: NameOf, includeStruck: boolean): string {
  const name = attrText(node, 'componentName');
  if (name === 'img' || name === 'WikiEmbedImage') return '';
  if (name === '') return withoutComments(rawComponentChildren(rawText(node)));
  if ((node.content?.length ?? 0) > 0) return childrenText(node, nameOf, includeStruck);
  return withoutComments(plainComponentChildren(node.attrs?.props?.children));
}

function childrenText(node: JSONContent, nameOf: NameOf, includeStruck: boolean): string {
  return cardText(
    (node.content ?? []).map((child) =>
      !includeStruck && hasMark(child, 'strike') ? null : shownText(child, nameOf, includeStruck),
    ),
  );
}

function shownText(child: JSONContent, nameOf: NameOf, includeStruck: boolean): string {
  if (hasMark(child, 'comment')) return '';
  switch (child.type) {
    case 'text':
      return visibleText(child);
    case 'jsxInline':
      return componentText(child, nameOf, includeStruck);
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

function inlineText(node: JSONContent, nameOf: NameOf, includeStruck: boolean): string {
  return collapse(withNames(childrenText(node, nameOf, includeStruck), nameOf, '@'));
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

function opensComment(node: JSONContent): boolean {
  return COMMENT_OPENER.test((node.content ?? []).map(detectionPiece).join(''));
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

function hidesBody(node: JSONContent): boolean {
  return (
    attrText(node, 'kind') === 'expression' ||
    UNSHOWN_BODY_COMPONENTS.has(attrText(node, 'componentName'))
  );
}

function leadOf(doc: JSONContent, nameOf: NameOf): CardLead {
  const lead = new CardLead();
  let hidden = false;
  const visit = (node: JSONContent, shown: boolean): void => {
    if (hidden || lead.complete) return;
    if (node.type !== undefined && SKIPPED_BLOCKS.has(node.type)) return;
    if (node.type === 'rawMdxFallback') {
      hidden = leavesCommentOpen(rawText(node));
      return;
    }
    if (node.type !== 'heading' && node.type !== 'paragraph') {
      const showsBody = shown && !(node.type === 'jsxComponent' && hidesBody(node));
      for (const child of node.content ?? []) visit(child, showsBody);
      return;
    }
    if (opensComment(node)) {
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
