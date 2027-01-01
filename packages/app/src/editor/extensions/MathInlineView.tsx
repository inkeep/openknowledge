import { Trans } from '@lingui/react/macro';
import type { NodeViewRendererProps } from '@tiptap/core';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { useEditorState } from '@tiptap/react';
import { Button } from '../../components/ui/base-button.tsx';
import { Popover, PopoverContent, PopoverTitle } from '../../components/ui/base-popover.tsx';
import { copyClickedItem } from '../clipboard/copy-through-editor.ts';
import { PropPanel } from '../components/PropPanel.tsx';
import { useEditorTakesEdits } from '../document-access';
import type { JsxComponentDescriptor } from '../registry/types.ts';
import { unfinishedFormula } from './unfinished-formula.ts';

const inlineMathDescriptor = {
  name: 'InlineMath',
  surface: 'canonical',
  hasChildren: false,
  isSelfClosing: true,
  category: 'content',
  description: 'Inline math',
  props: [
    {
      name: 'formula',
      type: 'string',
      required: true,
      autoFocus: true,
      description: 'LaTeX inline math source',
    },
  ],
} as unknown as JsxComponentDescriptor;

type FormulaProps = Pick<NodeViewRendererProps, 'editor' | 'getPos'> & {
  anchor: HTMLSpanElement;
  formula: string;
};

export function MathInlineView({ editor, getPos, anchor, formula }: FormulaProps) {
  const editable = useEditorTakesEdits(editor);
  const isCleared = useEditorState({
    editor,
    selector: () => {
      const { selection } = editor.state;
      return (
        selection instanceof NodeSelection &&
        selection.node === unfinishedFormula.getState(editor.state)
      );
    },
  });

  function close(destination: 'before' | 'after' | 'outside' = 'after') {
    const { state, view } = editor;
    const { selection } = state;
    if (!(selection instanceof NodeSelection) || selection.from !== getPos()) return;
    const pos = destination === 'before' ? selection.from : selection.to;
    view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, pos)));
    if (destination !== 'outside') view.focus();
  }

  function closeForOutsidePress() {
    const focused = document.activeElement;
    const moved =
      focused instanceof HTMLElement &&
      focused !== document.body &&
      focused !== editor.view.dom &&
      !focused.closest('[data-inline-math-panel]');
    close(moved ? 'outside' : 'after');
  }

  return (
    <Popover
      open={editable}
      onOpenChange={(open, details) => {
        if (open) return;
        if (details.reason === 'outside-press') closeForOutsidePress();
        else close(details.event.type === 'focusout' ? 'outside' : 'after');
      }}
    >
      <PopoverContent
        anchor={anchor}
        positionerClassName="z-[60]"
        className="block w-72 p-3"
        side="bottom"
        align="start"
        initialFocus={false}
        data-inline-math-panel=""
        onCopy={(event) => {
          const field = event.target;
          if (!(field instanceof HTMLInputElement) || field.selectionStart !== field.selectionEnd)
            return;
          const { selection } = editor.state;
          if (isCleared || !(selection instanceof NodeSelection) || selection.from !== getPos())
            return;
          if (copyClickedItem(editor.view.dom, event.clipboardData)) event.preventDefault();
        }}
        finalFocus={() => {
          if (!editable && !editor.isDestroyed) closeForOutsidePress();
          return false;
        }}
        onKeyDown={(event) => {
          if (event.key === 'Tab' && event.shiftKey && event.target instanceof HTMLInputElement) {
            event.preventDefault();
            close('before');
          }
        }}
      >
        <PopoverTitle render={<div />} className="text-xs text-muted-foreground mb-2">
          <Trans>Inline Math Properties</Trans>
        </PopoverTitle>
        <PropPanel
          descriptor={inlineMathDescriptor}
          values={{ formula: isCleared ? '' : formula }}
          onChange={(propName, value) => {
            const p = getPos();
            if (typeof p !== 'number') return;
            const curNode = editor.state.doc.nodeAt(p);
            if (curNode?.type.name !== 'mathInline') return;
            if (!value) {
              editor.view.dispatch(editor.state.tr.setMeta(unfinishedFormula, curNode));
              return;
            }
            const tr = editor.state.tr.setNodeMarkup(p, null, {
              ...curNode.attrs,
              [propName]: value,
            });
            tr.setSelection(NodeSelection.create(tr.doc, p));
            editor.view.dispatch(tr);
          }}
          onDismiss={() => close()}
        />
        <div className="mt-3 flex justify-end border-t border-border pt-2">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => close()}
            className="h-7 px-3 text-xs"
          >
            <Trans>Done</Trans>
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
