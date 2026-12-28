import { Node } from '@tiptap/core';
import {
  escapeDecodedTableCellPipes,
  getWikiLinkText,
  goesOnAsMarkdownLink,
  isWikiHeading,
  normalizeWikiSeparatorEscapes,
} from '../markdown/wiki-escape.ts';
import { isExternalWikiTarget } from '../utils/link-targets.ts';
import { renderInlineObjectText } from './input-rule-text.ts';

export interface WikiLinkAttrs {
  target: string;
  alias: string | null;
  anchor: string | null;
  resolved: boolean;
}

const WIKI_LINK_PATTERN = /^\[\[([^[\]|#]*?)(?:#([^\]|]+?))?(?:\|([^\]]+?))?\]\]/;
const WIKI_TARGET_SYNTAX_CHARACTERS = /[[\]|#\r\n]/;

export function wikiLinkHoldsTarget(target: string): boolean {
  return (
    target !== '' &&
    target === target.trim() &&
    !WIKI_TARGET_SYNTAX_CHARACTERS.test(target) &&
    !isExternalWikiTarget(target)
  );
}

export function normalizeNullableString(value: unknown): string | null {
  if (!['string', 'number', 'boolean'].includes(typeof value)) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function parseWikiLink(src: string): {
  type: 'wikilink';
  raw: string;
  target: string;
  alias: string | null;
  anchor: string | null;
} | null {
  const match = src.match(WIKI_LINK_PATTERN);
  if (!match) return null;

  const { target, anchor, alias } = normalizeWikiSeparatorEscapes(
    {
      target: match[1]?.trim() ?? '',
      anchor: normalizeNullableString(match[2]),
      alias: normalizeNullableString(match[3]),
    },
    { separatorCrossed: match[3] !== undefined },
  );
  const isLinkLabel = goesOnAsMarkdownLink(src.slice(match[0].length));
  if (!target && (match[1] !== '' || isLinkLabel || !isWikiHeading({ anchor, alias }))) return null;

  return {
    type: 'wikilink',
    raw: match[0],
    target,
    anchor,
    alias,
  };
}

export { getWikiLinkText };

export function renderWikiLink(attrs: Pick<WikiLinkAttrs, 'target' | 'alias' | 'anchor'>): string {
  let rendered = `[[${attrs.target}`;

  if (attrs.anchor) {
    rendered += `#${attrs.anchor}`;
  }

  if (attrs.alias) {
    rendered += attrs.alias.includes('|')
      ? `\\|${escapeDecodedTableCellPipes(attrs.alias)}`
      : `|${attrs.alias}`;
  }

  return `${rendered}]]`;
}

export const WikiLink = Node.create({
  name: 'wikiLink',
  marks: '_',
  group: 'inline',
  inline: true,
  atom: true,
  priority: 60,

  renderText: renderInlineObjectText,

  addAttributes() {
    return {
      target: {
        default: '',
        parseHTML: () => null,
      },
      alias: {
        default: null,
        parseHTML: () => null,
      },
      anchor: {
        default: null,
        parseHTML: () => null,
      },
      resolved: {
        default: false,
        parseHTML: () => null,
      },
      sourceTarget: {
        default: null,
        rendered: false,
      },
      sourceAnchor: {
        default: null,
        rendered: false,
      },
      sourceAlias: {
        default: null,
        rendered: false,
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-wiki-link]',
        getAttrs: (node) => {
          if (typeof node === 'string') return false;

          return {
            target: node.getAttribute('data-target') || '',
            alias: normalizeNullableString(node.getAttribute('data-alias')),
            anchor: normalizeNullableString(node.getAttribute('data-anchor')),
            resolved: node.getAttribute('data-resolved') === 'true',
          };
        },
      },
      {
        tag: 'a.wiki-link[data-target]',
        priority: 100,
        getAttrs: (node) => {
          if (typeof node === 'string') return false;
          const target = node.getAttribute('data-target') ?? '';
          const alias = normalizeNullableString(node.getAttribute('data-alias'));
          const anchor = normalizeNullableString(node.getAttribute('data-anchor'));
          if (!target && !isWikiHeading({ anchor, alias })) return false;
          return { target, alias, anchor, resolved: false };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const target = String(node.attrs.target ?? '');
    const alias = normalizeNullableString(node.attrs.alias);
    const anchor = normalizeNullableString(node.attrs.anchor);
    const resolved = node.attrs.resolved === true;

    return [
      'span',
      {
        ...HTMLAttributes,
        'data-wiki-link': '',
        'data-target': target,
        'data-alias': alias ?? '',
        'data-anchor': anchor ?? '',
        'data-resolved': resolved ? 'true' : 'false',
      },
      getWikiLinkText({ target, alias, anchor }),
    ];
  },
});
