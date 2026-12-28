import { Node } from '@tiptap/core';
import { noteLayoutOf } from '../markdown/mdast-augmentation.ts';

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    commentBlock: {
      setCommentBlock: () => ReturnType;
      toggleCommentBlock: () => ReturnType;
      unsetCommentBlock: () => ReturnType;
    };
  }
}

export const CommentBlock = Node.create({
  name: 'commentBlock',
  group: 'block',
  content: 'block+',
  defining: true,
  priority: 60,

  addAttributes() {
    return {
      sourceForm: {
        default: 'percent',
        parseHTML: (element: HTMLElement) =>
          element.getAttribute('data-source-form') === 'html' ? 'html' : 'percent',
        renderHTML: (attrs: { sourceForm?: string }) =>
          attrs.sourceForm === 'html' ? { 'data-source-form': 'html' } : {},
      },
      sourceLayout: {
        default: 'block',
        parseHTML: (element: HTMLElement) =>
          noteLayoutOf(element.getAttribute('data-source-layout')),
        renderHTML: (attrs: { sourceLayout?: string }) => {
          const layout = noteLayoutOf(attrs.sourceLayout);
          return layout === 'block' ? {} : { 'data-source-layout': layout };
        },
      },
    };
  },

  parseHTML() {
    return [{ tag: 'aside[data-comment-block]' }, { tag: 'aside.comment-block' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      'aside',
      {
        'data-comment-block': '',
        'data-clipboard-omit': 'true',
        class: 'comment-block',
        ...HTMLAttributes,
      },
      0,
    ];
  },

  addCommands() {
    return {
      setCommentBlock:
        () =>
        ({ commands }) =>
          commands.wrapIn(this.name),
      toggleCommentBlock:
        () =>
        ({ commands }) =>
          commands.toggleWrap(this.name),
      unsetCommentBlock:
        () =>
        ({ commands }) =>
          commands.lift(this.name),
    };
  },
});
