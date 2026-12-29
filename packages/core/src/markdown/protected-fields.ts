import type { Nodes, Root } from 'mdast';
import type { MdxJsxFlowElement, MdxJsxTextElement } from 'mdast-util-mdx-jsx';
import { BACKSLASH_ESCAPE_PUA_MARK } from './backslash-escape-guard.ts';
import type { WikiLinkEmbedMdast, WikiLinkMdast } from './mdast-augmentation.ts';
import { visitMdastNodes } from './mdast-visit.ts';

type Restore = (value: string) => string;

type TagAttribute = MdxJsxFlowElement['attributes'][number];

const TAG_HEAD = /^\s*<[A-Za-z][\w.:-]*/;
const ATTRIBUTE_NAME = /^[A-Za-z_][\w.:-]*/;

function skipWhitespace(source: string, from: number): number {
  let at = from;
  while (at < source.length && /\s/.test(source[at] ?? '')) at += 1;
  return at;
}

type ExpressionMode = 'script' | 'tag' | 'text';

const TAG_START = /[A-Za-z>]/;
const EXPRESSION_OPENERS = new Set(['{', '(', ',', '=', '?', ':', '[', '&', '|', '!']);

function opensElement(source: string, at: number): boolean {
  if (!TAG_START.test(source[at + 1] ?? '')) return false;
  let before = at - 1;
  while (before >= 0 && /\s/.test(source[before] ?? '')) before -= 1;
  if (before < 0) return true;
  const previous = source[before] ?? '';
  if (EXPRESSION_OPENERS.has(previous)) return true;
  return previous === '>' && source[before - 1] === '=';
}

function braceEnd(source: string, from: number): number | undefined {
  const modes: ExpressionMode[] = ['script'];
  const depths: number[] = [0];
  let quote: string | undefined;
  for (let at = from; at < source.length; at += 1) {
    const character = source[at] ?? '';
    const next = source[at + 1] ?? '';
    const mode = modes[modes.length - 1];
    if (quote !== undefined) {
      if (character === '\\') at += 1;
      else if (character === quote) quote = undefined;
      continue;
    }
    if (mode === 'script') {
      if (character === '"' || character === "'" || character === '`') quote = character;
      else if (character === '{') depths[depths.length - 1] = (depths[depths.length - 1] ?? 0) + 1;
      else if (character === '}') {
        const depth = (depths[depths.length - 1] ?? 0) - 1;
        depths[depths.length - 1] = depth;
        if (depth === 0) {
          if (modes.length === 1) return at + 1;
          modes.pop();
          depths.pop();
        }
      } else if (character === '<' && opensElement(source, at)) modes.push('tag');
    } else if (mode === 'tag') {
      if (character === '"' || character === "'") quote = character;
      else if (character === '{') {
        modes.push('script');
        depths.push(1);
      } else if (character === '/' && next === '>') {
        modes.pop();
        at += 1;
      } else if (character === '>') {
        modes.pop();
        modes.push('text');
      }
    } else if (character === '{') {
      modes.push('script');
      depths.push(1);
    } else if (character === '<' && next === '/') {
      const close = source.indexOf('>', at);
      if (close === -1) return undefined;
      modes.pop();
      at = close;
    } else if (character === '<' && TAG_START.test(next)) modes.push('tag');
  }
  return undefined;
}

type TagToken = { readonly start: number; readonly end: number } & (
  | { readonly kind: 'quoted'; readonly name: string; readonly text: string }
  | { readonly kind: 'other'; readonly name?: string; readonly text: string | null }
);

function tagToken(source: string, from: number): TagToken | undefined {
  const start = skipWhitespace(source, from);
  if (source[start] === '{') {
    const end = braceEnd(source, start);
    return end === undefined ? undefined : { kind: 'other', text: null, start, end };
  }
  const name = ATTRIBUTE_NAME.exec(source.slice(start))?.[0];
  if (name === undefined) return undefined;
  const nameEnd = start + name.length;
  const sign = skipWhitespace(source, nameEnd);
  if (source[sign] !== '=') return { kind: 'other', name, text: null, start, end: nameEnd };
  const valueStart = skipWhitespace(source, sign + 1);
  const opener = source[valueStart];
  if (opener === '"' || opener === "'") {
    const close = source.indexOf(opener, valueStart + 1);
    if (close === -1) return undefined;
    const text = source.slice(valueStart + 1, close);
    return { kind: 'quoted', name, text, start, end: close + 1 };
  }
  if (opener === '{') {
    const end = braceEnd(source, valueStart);
    if (end === undefined) return undefined;
    return { kind: 'other', name, text: source.slice(valueStart + 1, end - 1), start, end };
  }
  return undefined;
}

interface AuthoredAttribute {
  readonly written: string;
  readonly text: string | null;
}

export function authoredAttribute(sourceRaw: string, name: string): AuthoredAttribute | undefined {
  let from = TAG_HEAD.exec(sourceRaw)?.[0].length;
  while (from !== undefined) {
    const token = tagToken(sourceRaw, from);
    if (token?.name === name) {
      return { written: sourceRaw.slice(token.start, token.end), text: token.text };
    }
    from = token?.end;
  }
  return undefined;
}

function typedAttributeText(
  sourceRaw: string,
  attributes: readonly TagAttribute[],
): ReadonlyMap<TagAttribute, string> {
  const typed = new Map<TagAttribute, string>();
  let from = TAG_HEAD.exec(sourceRaw)?.[0].length;
  for (const attribute of attributes) {
    const token = from === undefined ? undefined : tagToken(sourceRaw, from);
    if (token === undefined) return typed;
    from = token.end;
    const isQuoted = attribute.type === 'mdxJsxAttribute' && typeof attribute.value === 'string';
    if (isQuoted !== (token.kind === 'quoted')) return typed;
    if (token.kind !== 'quoted') continue;
    if (attribute.type !== 'mdxJsxAttribute' || token.name !== attribute.name) return typed;
    typed.set(attribute, token.text);
  }
  return typed;
}

function restoreTagAttributes(
  { attributes, data }: MdxJsxFlowElement | MdxJsxTextElement,
  restore: Restore,
): void {
  const isWrittenAsTag = attributes.some(({ position }) => position !== undefined);
  if (!isWrittenAsTag) return;
  const typed = typedAttributeText(data?.sourceRaw ?? '', attributes);
  for (const attribute of attributes) {
    const { value } = attribute;
    if (typeof value === 'string') attribute.value = typed.get(attribute) ?? restore(value);
    else if (value) value.value = restore(value.value);
  }
}

function restoreWikiLink({ data }: WikiLinkMdast | WikiLinkEmbedMdast, restore: Restore): void {
  const { target, anchor, alias, sourceTarget, sourceAnchor, sourceAlias } = data;
  const targetBefore = (link: string, rest: string | null) =>
    restore(`${link}#${rest ?? ''}`).slice(0, link.length);
  const anchorAfter = (link: string, rest: string) =>
    restore(`${link}#${rest}`).slice(link.length + 1);
  data.target = targetBefore(target, anchor);
  if (anchor) data.anchor = anchorAfter(target, anchor);
  if (alias) data.alias = restore(alias);
  if (sourceTarget) data.sourceTarget = targetBefore(sourceTarget, sourceAnchor ?? anchor);
  if (sourceAnchor) data.sourceAnchor = anchorAfter(sourceTarget ?? target, sourceAnchor);
  if (sourceAlias) data.sourceAlias = restore(sourceAlias);
}

export function restoreProtectedFields(tree: Root, restore: Restore): void {
  visitMdastNodes(tree, (node: Nodes) => {
    switch (node.type) {
      case 'wikiLink':
      case 'wikiLinkEmbed':
        restoreWikiLink(node, restore);
        break;
      case 'footnoteReference':
      case 'footnoteDefinition':
      case 'linkReference':
      case 'imageReference':
      case 'definition':
        node.identifier = restore(node.identifier);
        if (node.label) node.label = restore(node.label.replaceAll(BACKSLASH_ESCAPE_PUA_MARK, ''));
        break;
      case 'inlineMath':
        if (node.data?.hChildren) node.data.hChildren = [{ type: 'text', value: node.value }];
        break;
      case 'mdxJsxFlowElement':
      case 'mdxJsxTextElement':
        restoreTagAttributes(node, restore);
        break;
    }
  });
}
