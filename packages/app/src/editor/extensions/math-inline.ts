import { MathInline as BaseMathInline } from '@inkeep/openknowledge-core/extensions/math-inline';
import { isiOS, isMacOS } from '@tiptap/core';
import type { Node } from '@tiptap/pm/model';
import { NodeSelection, Plugin } from '@tiptap/pm/state';
import type { EditorProps } from '@tiptap/pm/view';
import { ReactRenderer } from '@tiptap/react';
import { lazyModule } from '@/lib/lazy-with-preload';
import { sentryRootOptions } from '@/sentry';
import { consumeAutoOpen } from '../slash-command/component-items';
import { isUserIntentOrigin } from './autonomous-fragment-edit';
import { reportJsxRenderFailure } from './jsx-render-contract';
import { MathInlineView } from './MathInlineView';
import { unfinishedFormula } from './unfinished-formula';

const loadKatex = lazyModule(() => import('katex')).load;

export const MathInline = BaseMathInline.extend({
  addProseMirrorPlugins() {
    const selectNodeModifier = isMacOS() || isiOS() ? 'metaKey' : 'ctrlKey';
    const selectFormula: EditorProps['handleClickOn'] = (view, pos, node, at, event, direct) => {
      if (!direct || node.type !== this.type || event[selectNodeModifier] || event.shiftKey) {
        return false;
      }
      const { state } = view;
      if (!(state.selection instanceof NodeSelection && state.selection.from === at)) {
        view.dispatch(
          state.tr.setSelection(NodeSelection.create(state.doc, at)).setMeta('pointer', true),
        );
      }
      view.someProp('handleClick', (handleClick) => handleClick(view, pos, event));
      return true;
    };
    const reopen: EditorProps['handleClickOn'] = (view, pos, node, at, event, direct) =>
      event.detail === 1 && selectFormula(view, pos, node, at, event, direct);
    return [
      new Plugin<Node | null>({
        key: unfinishedFormula,
        state: {
          init: () => null,
          apply: (tr, unfinished) => tr.getMeta(unfinishedFormula) ?? unfinished,
        },
        appendTransaction: (transactions, before, after) => {
          const { selection } = before;
          if (
            !this.editor.isEditable ||
            !(selection instanceof NodeSelection) ||
            selection.node !== unfinishedFormula.getState(before) ||
            before.doc !== after.doc ||
            selection.eq(after.selection) ||
            !transactions.some((tr) => tr.selectionSet && isUserIntentOrigin(tr))
          )
            return null;
          const tr = after.tr.delete(selection.from, selection.to);
          return selection.node.attrs.formula ? tr : tr.setMeta('addToHistory', false);
        },
        props: {
          handleClickOn: selectFormula,
          handleDoubleClickOn: reopen,
          handleTripleClickOn: reopen,
        },
      }),
    ];
  },

  addNodeView() {
    return ({ editor, node, getPos }) => {
      const dom = document.createElement('span');
      if (!('contentComponent' in editor && editor.contentComponent)) return { dom };
      dom.className = 'node-mathInline';
      const anchor = document.createElement('span');
      anchor.style.whiteSpace = 'normal';
      anchor.className = 'math-inline-trigger';
      anchor.dataset.componentType = 'math-inline';
      dom.append(anchor);
      let panel: ReactRenderer | undefined;

      async function draw(current: Node) {
        const { formula, id, sourceDelimiter, language } = current.attrs;
        const value = typeof formula === 'string' ? formula : '';
        if (id) anchor.id = id;
        else anchor.removeAttribute('id');
        if (sourceDelimiter) anchor.dataset.sourceDelimiter = sourceDelimiter;
        else delete anchor.dataset.sourceDelimiter;
        if (language != null) anchor.dataset.language = language;
        else delete anchor.dataset.language;
        anchor.dataset.formula = value;
        panel?.updateProps({ formula: value });

        const output = document.createElement('span');
        anchor.replaceChildren(output);
        if (!value) {
          output.className =
            'math math-inline math-placeholder math-placeholder-empty inline-flex items-center gap-1 rounded-sm border border-dashed border-muted-foreground/40 bg-muted/30 px-1.5 py-0.5 text-xs italic text-muted-foreground hover:bg-muted/60 cursor-pointer';
          output.textContent = 'f(x)';
          return;
        }
        output.className = 'math math-inline math-placeholder';
        output.textContent = value;
        try {
          const { default: katex } = await loadKatex();
          if (output.parentNode !== anchor) return;
          katex.render(value, output, {
            displayMode: false,
            throwOnError: false,
            strict: 'ignore',
            trust: false,
          });
          output.classList.remove('math-placeholder');
        } catch (error) {
          if (output.parentNode !== anchor) return;
          output.className = 'math math-inline math-error';
          output.textContent = value;
          const info = { componentStack: error instanceof Error ? error.stack : undefined };
          const failure = reportJsxRenderFailure('mathInline', 'mathInline', error, info);
          sentryRootOptions?.onCaughtError?.(failure, {});
        }
      }

      void draw(node);
      return {
        dom,
        ignoreMutation: () => true,
        stopEvent: ({ type }) => type.startsWith('touch'),
        update(next) {
          if (next.type !== node.type) return false;
          if (!node.sameMarkup(next)) void draw(next);
          node = next;
          return true;
        },
        selectNode() {
          dom.classList.add('ProseMirror-selectednode');
          const pos = getPos();
          if (typeof pos === 'number') consumeAutoOpen(pos);
          panel = new ReactRenderer(MathInlineView, {
            editor,
            as: 'span',
            props: { editor, getPos, anchor, formula: anchor.dataset.formula },
          });
          dom.append(panel.element);
        },
        deselectNode() {
          dom.classList.remove('ProseMirror-selectednode');
          panel?.destroy();
          panel = undefined;
        },
        destroy() {
          anchor.replaceChildren();
          panel?.destroy();
        },
      };
    };
  },
});
