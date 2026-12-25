import { Node } from '@tiptap/core';
import type { Node as PMNode } from '@tiptap/pm/model';
import { renderInlineObjectText } from './input-rule-text.ts';
import { parseWikiLink, renderWikiLink } from './wiki-link.ts';

function sourceOf({ attrs }: PMNode): string {
  const isEmbed = attrs.sourceRaw.startsWith('![[') && attrs.props.target;
  return isEmbed ? `!${renderWikiLink(attrs.props)}` : attrs.sourceRaw;
}

function embedProps(sourceRaw: string): Record<string, unknown> {
  const embed = sourceRaw.startsWith('![[') ? parseWikiLink(sourceRaw.slice(1)) : null;
  if (!embed) return {};
  const { target, anchor, alias } = embed;
  return { src: target, target, anchor, alias };
}

/**
 * `content: 'text*'` per Precedent #opaque-content-bearing-nodes preserves Y.Item identity on per-keystroke text mutation
 * (thin-shape path uses children for the raw JSX source).
 */
export const JsxInline = Node.create({
  name: 'jsxInline',
  group: 'inline',
  inline: true,
  atom: false,
  content: 'text*',
  whitespace: 'pre',
  isolating: false,
  selectable: true,
  priority: 60,

  renderText: renderInlineObjectText,

  addAttributes() {
    return {
      componentName: { default: '' },
      kind: { default: 'element' },
      attributes: { default: [] },
      sourceRaw: { default: '' },
      sourceDirty: { default: false },
      props: { default: {} },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-jsx-inline]',
        getAttrs: (node) => {
          if (typeof node === 'string') return false;
          const sourceRaw = node.getAttribute('data-source-raw') || '';
          return {
            componentName: node.getAttribute('data-component-name') || '',
            sourceRaw,
            props: embedProps(sourceRaw),
          };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'span',
      {
        'data-jsx-inline': '',
        'data-component-name': HTMLAttributes.componentName,
        'data-source-raw': sourceOf(node),
      },
      0,
    ];
  },
});
