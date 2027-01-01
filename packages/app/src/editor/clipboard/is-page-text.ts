import { htmlToMdast } from '@inkeep/openknowledge-core/markdown/html-to-mdast';
import { normalizeCodeLanguage } from '../extensions/code-block-languages.ts';
import { getSharedMarkdownManager } from '../utils/md-singleton.ts';
import type { ClipboardSource } from './detect-source.ts';
import { type ClipboardView, classifyError, logConversionFail } from './instrument.ts';
import { hasEnoughSigns, isMarkdownInCodeBlock } from './is-markdown.ts';

type MdastRoot = ReturnType<typeof htmlToMdast>;
type MdastNode = MdastRoot | MdastRoot['children'][number];

const FORMATTING_TYPES: ReadonlySet<string> = new Set([
  'heading',
  'listItem',
  'table',
  'code',
  'link',
  'linkReference',
  'wikiLink',
  'strong',
  'emphasis',
  'underline',
  'mark',
  'delete',
  'inlineCode',
  'footnoteDefinition',
  'blockquote',
  'image',
  'imageReference',
  'wikiLinkEmbed',
  'mdxJsxFlowElement',
  'mdxJsxTextElement',
]);

export function isPageText(
  plain: string,
  html: string,
  view: ClipboardView,
  source: ClipboardSource,
): boolean {
  const isNotion = source === 'notion';
  const isFromEditor = /data-pm-slice/i.test(html);
  if (isFromEditor && !/<pre data-pm-slice/i.test(html)) return false;
  let stage: 'htmlToMdast' | 'mdManagerParse' = 'htmlToMdast';
  try {
    const page = htmlToMdast(html);
    if (isFromEditor) return isNothingButCode(page, plain);
    if (
      !isNotion &&
      /<su[bp]\b|vertical-align\s*:\s*(?:super|sub)/i.test(html) &&
      !/<su[bp]\b/i.test(plain) &&
      scriptCount(page.children.map((block) => textOf(block)).join('\n')) > scriptCount(plain)
    )
      return true;
    const inPage = countFormatting(page);
    if (inPage.size === 0) return false;
    if (isOnlyCode(page)) {
      const holdsCode = inPage.has('code') || inPage.has('inlineCode');
      return holdsCode && !isCodeInMarkdown(page, plain);
    }
    stage = 'mdManagerParse';
    const markdown = getSharedMarkdownManager();
    const text = markdown.parseToMdast(withoutLiteralLines(plain, page));
    const inText = countFormatting(text);
    if (inPage.has('table') && !inText.has('table')) return true;
    if (isNotion) {
      if (hasEnoughSigns(plain)) return false;
      const links = linksOf(text);
      return [...linksOf(page)].some((url) => !links.has(url));
    }
    for (const kind of ['inlineCode', 'formula']) {
      if ((inPage.get(kind) ?? 0) > (inText.get(kind) ?? 0)) return true;
    }
    if (inPage.has('blockquote') && quotesOtherWords(page, markdown.parseToMdast(plain)))
      return true;
    if (
      !inPage.has('listItem') &&
      inText.has('listItem') &&
      inText.size === (inText.has('nestedList') ? 2 : 1)
    )
      return true;
    return countMissing(inPage, inText) > countMissing(inText, inPage);
  } catch (err) {
    logConversionFail({
      view,
      stage,
      source,
      branch: 'B',
      reason: (err as Error)?.message ?? 'unknown',
      errorClass: classifyError(err),
      htmlBytes: html.length,
    });
    return stage === 'mdManagerParse' && !(isNotion && hasEnoughSigns(plain));
  }
}

function scriptCount(text: string): number {
  let count = 0;
  for (const [, group, digits] of text.matchAll(
    /[¹²³\u2070-\u209f\p{Lm}]|[\^_](?:\(([^()\n]+)\)|([+−–-]?(?:\d*\.)?\d+|[+−–-])|(?=\p{L}))/gu,
  )) {
    count += (group ?? digits)?.length ?? 1;
  }
  return count;
}

const PLAIN_TEXT_LANGUAGES: ReadonlySet<string> = new Set(['plaintext', 'plain']);

function isCodeInMarkdown(page: MdastRoot, plain: string): boolean {
  const languages = languagesOf(page);
  if (languages.has('markdown')) return true;
  const isUnnamed = [...languages].every((language) => PLAIN_TEXT_LANGUAGES.has(language));
  return isUnnamed && isMarkdownInCodeBlock(plain);
}

function languagesOf(page: MdastRoot): Set<string> {
  const languages = new Set<string>();
  walk(page, (node) => {
    const language = node.type === 'code' && normalizeCodeLanguage(node.lang);
    if (language) languages.add(language);
  });
  return languages;
}

function isOnlyCode(page: MdastRoot): boolean {
  let onlyCode = true;
  walk(page, (node) => {
    if (isFormula(node) || (node.type === 'text' && node.value.trim())) onlyCode = false;
  });
  return onlyCode;
}

function isNothingButCode({ children: [block, ...rest] }: MdastRoot, plain: string): boolean {
  if (block?.type !== 'code' || rest.length > 0) return false;
  return block.value.trimEnd() === plain.replace(/\r\n?/g, '\n').trimEnd();
}

function withoutLiteralLines(plain: string, page: MdastRoot): string {
  const literalLines = new Set<string>();
  walk(page, (node, previous) => {
    const isUnderQuote = node.type === 'paragraph' && previous?.type === 'blockquote';
    if (node.type !== 'code' && node.type !== 'heading' && !isUnderQuote) return;
    for (const text of textOf(node).split('\n')) {
      const line = text.trim();
      if (node.type === 'code' ? line : hasEnoughSigns(line)) literalLines.add(line);
    }
  });
  return plain
    .split('\n')
    .filter((line) => !literalLines.has(line.trim()))
    .join('\n');
}

function countFormatting(tree: MdastRoot): Map<string, number> {
  const counts = new Map<string, number>();
  const add = (kind: string) => counts.set(kind, (counts.get(kind) ?? 0) + 1);
  walk(tree, (node) => {
    if (isFormula(node)) return add('formula');
    if (node.type === 'html' && (node.value === '<u>' || node.value === '<ins>'))
      return add('underline');
    if (!FORMATTING_TYPES.has(node.type) || isLineNumberTable(node) || isMadeByApp(node)) return;
    add(node.type);
    if (node.type === 'listItem' && node.children.some((child) => child.type === 'list')) {
      add('nestedList');
    }
  });
  return counts;
}

function lettersInQuotes(tree: MdastRoot): [all: number, ...atEachDepth: number[]] {
  const letters: [number, ...number[]] = [0];
  const count = (node: MdastNode, depth: number): void => {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code') {
      const found = node.value.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
      for (let level = 0; level <= depth; level++) letters[level] = (letters[level] ?? 0) + found;
    }
    if (!('children' in node)) return;
    for (const child of node.children) count(child, depth + Number(node.type === 'blockquote'));
  };
  count(tree, 0);
  return letters;
}

function quotesOtherWords(page: MdastRoot, text: MdastRoot): boolean {
  const inPage = lettersInQuotes(page);
  const inText = lettersInQuotes(text);
  return inPage.some((quotedInPage, depth) => {
    const quoted = (inText[depth] ?? 0) - quotedInPage;
    const unquoted = inText[0] - inPage[0] - quoted;
    const isLost = quoted < 0 && (unquoted > 0 || !inText[depth]);
    return isLost || (quoted > 0 && unquoted < 0);
  });
}

function linksOf(tree: MdastRoot): Set<string> {
  const links = new Set<string>();
  walk(tree, (node) => {
    if (node.type === 'link') links.add(node.url);
  });
  return links;
}

function countMissing(from: Map<string, number>, other: Map<string, number>): number {
  let missing = 0;
  for (const [type, count] of from) missing += Math.max(0, count - (other.get(type) ?? 0));
  return missing;
}

function isFormula(node: MdastNode): boolean {
  if (node.type === 'mdxJsxFlowElement') return node.name === 'DollarMath';
  return node.type === 'math' || node.type === 'inlineMath';
}

function isMadeByApp(node: MdastNode): boolean {
  if (node.type === 'image') return /^[:\p{RI}\p{Extended_Pictographic}]/u.test(node.alt ?? '');
  if (node.type !== 'link') return false;
  const text = textOf(node);
  if (!text) return !node.children.some((child) => child.type === 'image');
  const isPlainWord = /^\p{L}+$/u.test(text);
  return (
    node.url.startsWith('#') || text.startsWith('@') || (!isPlainWord && node.url.includes(text))
  );
}

function isLineNumberTable(node: MdastNode): boolean {
  if (node.type !== 'table') return false;
  return node.children.every(
    (row) => row.children.filter((cell) => textOf(cell).trim()).length < 2,
  );
}

function textOf(node: MdastNode): string {
  if ('value' in node) return node.value;
  return 'children' in node ? node.children.map(textOf).join('') : '';
}

function walk(
  node: MdastNode,
  visit: (node: MdastNode, previous?: MdastNode) => void,
  previous?: MdastNode,
): void {
  visit(node, previous);
  if (!('children' in node)) return;
  node.children.forEach((child, index, siblings) => {
    walk(child, visit, siblings[index - 1]);
  });
}
