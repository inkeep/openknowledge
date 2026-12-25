import { Node } from '@tiptap/core';
import { isAllowedLinkUri } from './link-fidelity.ts';

export const LinkRefDefFidelity = Node.create({
  name: 'linkRefDef',
  group: 'block',
  atom: true,
  priority: 60,

  addAttributes() {
    return {
      label: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-label'),
        renderHTML: ({ label }) => ({ 'data-label': label }),
      },
      href: {
        default: '',
        parseHTML: (element) => element.getAttribute('data-href'),
        renderHTML: ({ href }) => ({ 'data-href': href }),
      },
      title: {
        default: null,
        parseHTML: (element) => element.getAttribute('data-title'),
        renderHTML: ({ title }) => ({ 'data-title': title }),
      },
      sourceLayout: { default: null, rendered: false },
      sourceTitleMarker: { default: null, rendered: false },
      sourceUrlForm: { default: null, rendered: false },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-link-ref-def][data-label]',
        getAttrs: (element) => {
          const href = element.getAttribute('data-href') ?? '';
          return isAllowedLinkUri(href.replace(/^\s*<+/, '')) ? null : false;
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    const { label, href, title } = node.attrs;
    const display = title ? `[${label}]: ${href} "${title}"` : `[${label}]: ${href}`;
    return ['div', { ...HTMLAttributes, 'data-link-ref-def': '', class: 'link-ref-def' }, display];
  },
});
