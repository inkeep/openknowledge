import type { Nodes, Root } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remend from 'remend';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { restoreEmptyTaskItems } from './empty-task-item.ts';
import { isHtmlTagName, isTag } from './raw-html.ts';
import { remarkUserMention } from './user-mention-micromark.ts';
import { remarkWikiLink } from './wiki-link-micromark.ts';

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkWikiLink).use(remarkUserMention);

const CHILD_SEPARATORS: Partial<Record<Nodes['type'], string>> = {
  paragraph: '',
  heading: '',
  tableCell: '',
  emphasis: '',
  strong: '',
  delete: '',
  link: '',
  linkReference: '',
  tableRow: ' | ',
};

const TAG = /<(\/?)([A-Za-z][\w.:-]*)([^>]*)>/g;
const COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const CLOSING_TAG = /<\/([A-Za-z][\w.:-]*)/g;
const LEADING_COMPONENT = /^<[A-Z][^>]*>/;

interface Reading {
  readonly resolveMentionName?: (userId: string) => string;
  readonly closedTags: ReadonlySet<string>;
}

function plainText(node: Nodes, reading: Reading): string {
  if (node.type === 'userMention')
    return reading.resolveMentionName?.(node.userId) ?? `<@${node.userId}>`;
  if (node.type === 'break') return '\n';
  if (node.type === 'html') return htmlText(node.value, reading.closedTags);
  if (node.type === 'wikiLinkEmbed') return '';
  if (node.type === 'image') return node.alt ?? '';
  if ('value' in node) return node.value;
  if (!('children' in node)) return '';
  return node.children
    .map((child) => plainText(child, reading))
    .join(CHILD_SEPARATORS[node.type] ?? '\n');
}

function htmlText(html: string, closedTags: ReadonlySet<string>): string {
  return html
    .replace(COMMENT, '')
    .replace(/<br\b[^>]*>/gi, ' ')
    .replace(TAG, (tag, slash: string, name: string, rest: string) =>
      isHtmlTagName(name) || isTag([slash, name, rest], closedTags) ? '' : tag,
    );
}

function closedTagsOf(tree: Nodes): ReadonlySet<string> {
  const names = new Set<string>();
  visit(tree, 'html', ({ value }) => {
    for (const [, name] of value.replace(COMMENT, '').matchAll(CLOSING_TAG)) {
      if (name !== undefined) names.add(name);
    }
  });
  return names;
}

function dropLeadingComponents({ children }: Root): void {
  for (const node of children) {
    if (node.type === 'html') node.value = node.value.replace(LEADING_COMPONENT, '');
  }
}

export function markdownToPlainText(
  markdown: string,
  resolveMentionName?: (userId: string) => string,
): string {
  try {
    const tree = parser.parse(remend(markdown, { katex: false }));
    restoreEmptyTaskItems(tree);
    dropLeadingComponents(tree);
    return plainText(tree, { resolveMentionName, closedTags: closedTagsOf(tree) })
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .join('\n');
  } catch (err: unknown) {
    console.warn('[markdown-plain-text] markdown parse failed, falling back to raw text', err);
    return markdown;
  }
}
