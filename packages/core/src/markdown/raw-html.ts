import { htmlAttributeUrl } from '../utils/link-targets.ts';
import type { SortedRegions } from './fence-regions.ts';

export interface RawHtmlMark {
  readonly type: string;
  readonly attrs?: Readonly<Record<string, unknown>> | null;
}

export interface RawHtmlInline {
  readonly type?: string;
  readonly text?: string;
  readonly marks?: readonly RawHtmlMark[];
}

const HTML_TAG_NAMES: ReadonlySet<string> = new Set([
  'a',
  'abbr',
  'address',
  'area',
  'article',
  'aside',
  'audio',
  'b',
  'base',
  'bdi',
  'bdo',
  'blockquote',
  'body',
  'br',
  'button',
  'canvas',
  'caption',
  'center',
  'circle',
  'cite',
  'code',
  'col',
  'colgroup',
  'data',
  'datalist',
  'dd',
  'defs',
  'del',
  'details',
  'dfn',
  'dialog',
  'div',
  'dl',
  'dt',
  'ellipse',
  'em',
  'embed',
  'fieldset',
  'figcaption',
  'figure',
  'font',
  'footer',
  'form',
  'g',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hgroup',
  'hr',
  'html',
  'i',
  'iframe',
  'img',
  'input',
  'ins',
  'kbd',
  'label',
  'legend',
  'li',
  'line',
  'link',
  'main',
  'map',
  'mark',
  'marquee',
  'math',
  'menu',
  'meta',
  'meter',
  'nav',
  'noscript',
  'object',
  'ol',
  'optgroup',
  'option',
  'output',
  'p',
  'param',
  'path',
  'picture',
  'polygon',
  'polyline',
  'pre',
  'progress',
  'q',
  'rect',
  'rp',
  'rt',
  'ruby',
  's',
  'samp',
  'script',
  'search',
  'section',
  'select',
  'slot',
  'small',
  'source',
  'span',
  'strong',
  'style',
  'sub',
  'summary',
  'sup',
  'svg',
  'table',
  'tbody',
  'td',
  'template',
  'text',
  'textarea',
  'tfoot',
  'th',
  'thead',
  'time',
  'title',
  'tr',
  'track',
  'u',
  'ul',
  'use',
  'var',
  'video',
  'wbr',
]);

const ATTRIBUTES = String.raw`(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?`;
const HTML_TAG = new RegExp(String.raw`<\/?([a-z][a-z0-9-]*)${ATTRIBUTES}\/?>`, 'g');
const RAW_COMPONENT =
  /^<([A-Za-z][\w.:-]*)(?:\s(?:[^<>"'{}]|"[^"]*"|'[^']*'|\{[^{}]*\})*)?>([^<>{}]*)<\/\1>$/;
const MDX_COMMENT = /\{\s*\/\*[\s\S]*?(?:(\*\/\s*\})|$)/g;
const MARKUP_START = /<|\{\s*\/\*/;
const LEADING_TAG = /^<\/?([a-z][a-z0-9-]*)(?=[\s/>])/;

export function holdsWikiLabel(node: RawHtmlInline): boolean {
  return (node.marks ?? []).some(
    (mark) =>
      mark.type === 'link' &&
      typeof mark.attrs?.sourceForm === 'string' &&
      mark.attrs.sourceForm.startsWith('wiki'),
  );
}

function isUnescapedText(node: RawHtmlInline): boolean {
  return (
    node.type === 'text' &&
    !holdsWikiLabel(node) &&
    (node.marks ?? []).every((mark) => mark.type === 'link')
  );
}

export function isRawHtmlBlock(content: readonly RawHtmlInline[] = []): boolean {
  if (!content.every(isUnescapedText)) return false;
  const text = content
    .map((node) => node.text ?? '')
    .join('')
    .trim();
  const name = LEADING_TAG.exec(text)?.[1];
  return name !== undefined && HTML_TAG_NAMES.has(name) && text.endsWith('>');
}

export function isHtmlTagName(name: string): boolean {
  return HTML_TAG_NAMES.has(name.toLowerCase());
}

export function isTag(
  [slash, name, rest]: readonly [slash: string, name: string, rest: string],
  closedTags: ReadonlySet<string>,
): boolean {
  const saysWho = /^[a-z]/.test(name) && !isHtmlTagName(name) && rest.trim() !== '';
  return slash !== '' || (closedTags.has(name) && !saysWho) || /=\s*["'{]|\/$/.test(rest);
}

export function replaceHtmlTags(text: string, replace: (tag: string) => string): string {
  return text.replace(HTML_TAG, (tag, name: string) =>
    HTML_TAG_NAMES.has(name) ? replace(tag) : tag,
  );
}

export function withoutHtmlTags(text: string): string {
  return replaceHtmlTags(text, () => '');
}

export function rawComponentChildren(text: string): string {
  return RAW_COMPONENT.exec(text.trim())?.[2] ?? '';
}

export interface MdxComments {
  readonly comments: SortedRegions;
  readonly isLeftOpen: boolean;
}

export function mdxCommentsIn(text: string): MdxComments {
  const found = Array.from(text.matchAll(MDX_COMMENT));
  const closed = found.filter(({ 1: close }) => close !== undefined);
  return {
    comments: closed.map(({ 0: comment, index }): [start: number, end: number] => [
      index,
      index + comment.length,
    ]) as SortedRegions,
    isLeftOpen: closed.length < found.length,
  };
}

function withoutMdxComments(text: string): string {
  return text.replace(MDX_COMMENT, (comment, close) => (close ? '' : comment));
}

const PERCENT_COMMENT = /%%[\s\S]*?%%/g;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|--!>)/g;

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

export function withoutCommentsInText(text: string): string {
  const all = Array.from({ length: text.length }, (_, at) => at);
  const kept = READING_ORDERS.map(
    (order) => new Set(order.reduce<readonly number[]>((left, read) => read(text, left), all)),
  );
  return all
    .filter((at) => kept.every((left) => left.has(at)))
    .map((at) => text[at])
    .join('');
}

export function plainComponentChildren(children: unknown): string {
  const words = typeof children === 'string' ? withoutMdxComments(children) : '';
  return MARKUP_START.test(words) ? '' : words;
}

export type AttrQuote = '"' | "'" | '“' | '';

export interface TagAttr {
  readonly whole: string;
  readonly prefix: string;
  readonly name: string;
  readonly value: string;
  readonly quote: AttrQuote;
}

export type TagAttrReplacer = (attr: TagAttr) => string | null;

function attrQuote(double: unknown, single: unknown, curly: unknown): AttrQuote {
  if (double !== undefined) return '"';
  if (single !== undefined) return "'";
  return curly !== undefined ? '“' : '';
}

export const TAG_REFERENCE_ATTRIBUTES = ['href', 'src', 'poster'] as const;

function tagAttrRe(names: readonly string[], beforeValue = ''): RegExp {
  return new RegExp(
    `(\\s(${names.join('|')})\\s*=\\s*${beforeValue})(?:"([^"\\n]*)"|'([^'\\n]*)'|“([^“”\\n]*)”|([^\\s"'=<>\`]+))`,
    'gi',
  );
}

const TAG_REFERENCE_ATTR_RE = tagAttrRe(TAG_REFERENCE_ATTRIBUTES);
const TAG_REFERENCE_OR_TARGET_ATTR_RE = tagAttrRe([...TAG_REFERENCE_ATTRIBUTES, 'target']);
const STRING_EXPRESSION = String.raw`(?:\{\s*(?="[^"\n]*"\s*\}))?`;
const TAG_REFERENCE_OR_SRCSET_ATTR_RE = new RegExp(
  `${tagAttrRe([...TAG_REFERENCE_ATTRIBUTES, 'srcset'], STRING_EXPRESSION).source}|"[^"]*"|'[^']*'`,
  'gi',
);

const attrValue = (name: string, written: string): string =>
  name.toLowerCase() === 'target' ? written : htmlAttributeUrl(written);

const BARE_VALUE_END = /[\s"'=<>`]/;

export function visitTagReferenceAttrs(
  tags: string,
  visit: (attr: Pick<TagAttr, 'name' | 'value'>) => void,
): void {
  const re = new RegExp(TAG_REFERENCE_OR_TARGET_ATTR_RE);
  for (let match = re.exec(tags); match !== null; match = re.exec(tags)) {
    const [, , name, double, single, curly, bare] = match;
    visit({ name, value: attrValue(name, double ?? single ?? curly ?? bare) });
    if (curly?.includes('>')) {
      const leftOpen = `“${curly.slice(0, curly.search(BARE_VALUE_END))}`;
      visit({ name, value: attrValue(name, leftOpen) });
    }
    re.lastIndex = match.index + 1;
  }
}

export function replaceTagReferenceAttrs(
  tag: string,
  replace: TagAttrReplacer,
  extra?: 'target' | 'srcset',
): string {
  const re =
    extra === 'target'
      ? TAG_REFERENCE_OR_TARGET_ATTR_RE
      : extra === 'srcset'
        ? TAG_REFERENCE_OR_SRCSET_ATTR_RE
        : TAG_REFERENCE_ATTR_RE;
  return tag.replace(re, (whole, prefix, name: string | undefined, double, single, curly, bare) => {
    if (name === undefined) return whole;
    const written: string = double ?? single ?? curly ?? bare;
    const value = attrValue(name, written);
    return (
      replace({ whole, prefix, name, value, quote: attrQuote(double, single, curly) }) ?? whole
    );
  });
}
