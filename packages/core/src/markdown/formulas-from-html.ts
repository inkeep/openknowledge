import type { Element, ElementContent } from 'hast';
import type { Paragraph, Parents, Root, Text } from 'mdast';
import { type InlineMath, mathToMarkdown } from 'mdast-util-math';
import type { Handle } from 'mdast-util-to-markdown';
import type { Options } from 'rehype-remark';
import { SKIP, visit } from 'unist-util-visit';
import { keepingHash } from './tag-promotion.ts';
import { inlineMathHandler } from './to-markdown-handlers.ts';

type HtmlHandler = NonNullable<Options['handlers']>[string];

export const formulaFromHtml: HtmlHandler = (state, node: Element) => {
  const { dataTex, display } = node.properties;
  if (typeof dataTex !== 'string' || !withoutComments(dataTex).trim()) {
    return { type: 'text', value: lettersOf(node) };
  }
  const isBlock = display === 'block' && !state.inTable;
  return { type: isBlock ? 'math' : 'inlineMath', value: dataTex };
};

function lettersOf(node: ElementContent): string {
  if (node.type === 'text') return node.value.trim() && node.value;
  if (node.type !== 'element' || node.tagName.startsWith('annotation')) return '';
  return node.children.map(lettersOf).join('');
}

const BLOCK_PARENTS: ReadonlySet<string> = new Set(['root', 'blockquote', 'listItem']);
const READ_AS_MARKDOWN = /(?<![A-Za-z0-9])_|[*~`<>&[\]@#%]|==|:\/\/|www\.|\\[!-/:-@[-`{-~]/;

export function formulasInLines(tree: Root): void {
  settleFormulas(tree, true);
}

export function settleFormulas(tree: Root, isInLines = false): void {
  visit(tree, (node, index, parent) => {
    if (node.type !== 'math' && node.type !== 'inlineMath') return;
    if (!parent || index === undefined) return;
    const isBlock = node.type === 'math' && BLOCK_PARENTS.has(parent.type);
    if (isBlock && !isInLines) return;
    const line = withoutComments(node.value).replace(/\n/g, ' ');
    const value = withoutOuterSpaces(withoutDisplayParts(line));
    const sourceDelimiter = READ_AS_MARKDOWN.test(value) ? '$$' : '$';
    const formula: InlineMath = { type: 'inlineMath', value, data: { sourceDelimiter } };
    if (isBlock) {
      const paragraph: Paragraph = { type: 'paragraph', children: [formula] };
      parent.children.splice(index, 1, paragraph);
      return;
    }
    const space: Text = { type: 'text', value: ' ' };
    const isNextToFormula = parent.children[index - 1]?.type === 'inlineMath';
    parent.children.splice(index, 1, ...(isNextToFormula ? [space, formula] : [formula]));
    if (isNextToFormula) return index + 2;
  });
}

function withoutComments(tex: string): string {
  return tex
    .replace(/(\\[A-Za-z]+)%/g, '$1 %')
    .replace(/(?<!\\)((?:\\\\)*)(?:(%[^\n]*$)|%[^\n]*\n[ \t]*)/g, '$1$2');
}

const IN_LINE_ENVIRONMENTS: ReadonlyMap<string, string> = new Map([
  ['align', 'aligned'],
  ['split', 'aligned'],
  ['alignat', 'alignedat'],
  ['gather', 'gathered'],
  ['equation', 'gathered'],
]);

function withoutDisplayParts(tex: string): string {
  return tex
    .replace(/(\\(?:begin|end))\{(\w+)\*?\}/g, (whole, side: string, name: string) => {
      const inLine = IN_LINE_ENVIRONMENTS.get(name);
      return inLine ? `${side}{${inLine}}` : whole;
    })
    .replace(
      /(?<!\\)((?:\\\\)*)\\tag(?:\s*(\*))?\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g,
      (_tag, before: string, star: string | undefined, number: string) =>
        `${before}\\qquad \\text{${star ? number : `(${number})`}}`,
    );
}

function withoutOuterSpaces(tex: string): string {
  const trimmed = tex.trim();
  return trimmed.endsWith('\\') ? tex.trimStart() : trimmed;
}

const TEXT_BLOCKS: ReadonlySet<string> = new Set(['paragraph', 'heading', 'tableCell']);

export function formulaHandlers(tree: Root): Record<string, Handle> {
  const besideFormula = new Set<Parents>();
  visit(tree, (block) => {
    if (!TEXT_BLOCKS.has(block.type)) return;
    const parents: Parents[] = [];
    let holdsFormula = false;
    visit(block, (node) => {
      if (node.type === 'inlineMath') holdsFormula = true;
      if ('children' in node) parents.push(node);
    });
    if (holdsFormula) for (const parent of parents) besideFormula.add(parent);
    return SKIP;
  });
  const text: Handle = (node: Text, parent, state, info) => {
    const written = keepingHash(state.safe(node.value, info), node, parent);
    if (!parent || !besideFormula.has(parent)) return written;
    const joinsFormula =
      written.includes('$$') ||
      (info.before.endsWith('$') && written.startsWith('$')) ||
      (info.after.startsWith('$') && /\S$/.test(written));
    return escapeOpenBrace(joinsFormula ? written.replaceAll('$', '\\$') : written);
  };
  return { ...mathToMarkdown().handlers, inlineMath: inlineMathHandler, text };
}

function escapeOpenBrace(written: string): string {
  const closedTo = written.lastIndexOf('}') + 1;
  return written.slice(0, closedTo) + written.slice(closedTo).replaceAll('{', '\\{');
}
