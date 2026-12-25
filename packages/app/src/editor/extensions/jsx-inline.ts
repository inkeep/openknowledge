import { JsxInline as BaseJsxInline } from '@inkeep/openknowledge-core/extensions/jsx-inline';
import type { Node as PmNode } from '@tiptap/pm/model';
import { NodeSelection, Plugin } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { ReactNodeViewRenderer } from '@tiptap/react';
import { createCaretSpacer } from './caret-spacer';
import { editsParagraphText } from './edits-paragraph-text';
import { JsxInlineView } from './JsxInlineView';

function caretSpacers(doc: PmNode, from: number, to: number): Decoration[] {
  const spacers: Decoration[] = [];
  doc.nodesBetween(from, to, (node, pos, parent, index) => {
    if (node.type.name !== 'jsxInline' || !node.attrs.componentName) return;
    if (parent?.maybeChild(index - 1)?.isText) return;
    spacers.push(Decoration.widget(pos, createCaretSpacer, { side: 1 }));
  });
  return spacers;
}

function allCaretSpacers(doc: PmNode): DecorationSet {
  return DecorationSet.create(doc, caretSpacers(doc, 0, doc.content.size));
}

export const JsxInline = BaseJsxInline.extend<{ documentPath: string }>({
  addOptions() {
    return {
      ...this.parent?.(),
      documentPath: '',
    };
  },

  addNodeView() {
    return ReactNodeViewRenderer(JsxInlineView, {
      attrs: ({ node }): Record<string, string> => ({
        contenteditable: node.attrs.componentName ? 'false' : 'inherit',
      }),
    });
  },

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        state: {
          init: (_, state) => allCaretSpacers(state.doc),
          apply(tr, spacers) {
            if (!tr.docChanged) return spacers;
            const [step] = tr.steps;
            if (!(step instanceof ReplaceStep) || !editsParagraphText(tr)) {
              return allCaretSpacers(tr.doc);
            }
            const $edit = tr.doc.resolve(step.from);
            const [from, to] = [$edit.before(), $edit.after()];
            const mapped = spacers.map(tr.mapping, tr.doc);
            return mapped.remove(mapped.find(from, to)).add(tr.doc, caretSpacers(tr.doc, from, to));
          },
        },
        props: {
          decorations(state) {
            return this.getState(state);
          },
        },
      }),
      new Plugin({
        props: {
          handleDOMEvents: {
            mousedown(view, event) {
              const target = event.target;
              if (!(target instanceof Element)) return false;
              const el = target.closest('[data-jsx-inline][data-component-name]');
              if (!el || !view.dom.contains(el)) return false;
              if (!el.getAttribute('data-component-name')) return false;
              let nodePos: number | null = null;
              try {
                const inside = view.posAtDOM(el, 0);
                for (const candidate of [inside - 1, inside]) {
                  const node = candidate >= 0 ? view.state.doc.nodeAt(candidate) : null;
                  if (node?.type.name === 'jsxInline' && node.attrs.componentName) {
                    nodePos = candidate;
                    break;
                  }
                }
              } catch {
                return false;
              }
              if (nodePos === null) return false;
              event.preventDefault();
              view.dispatch(
                view.state.tr.setSelection(NodeSelection.create(view.state.doc, nodePos)),
              );
              view.focus();
              return true;
            },
          },
        },
      }),
    ];
  },
});
