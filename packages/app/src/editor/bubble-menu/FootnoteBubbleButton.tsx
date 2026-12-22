import {
  collectFootnoteIdentifiers,
  findFootnoteDefinitionInsertPos,
  nextFootnoteIdentifier,
} from '@inkeep/openknowledge-core/extensions/footnote-reference';
import { useLingui } from '@lingui/react/macro';
import { TextSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { useEditorState } from '@tiptap/react';
import { Superscript } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';

function hasFootnoteSchema(editor: Editor): boolean {
  const nodes = editor.schema.nodes;
  return Boolean(nodes.footnoteReference && nodes.footnoteDefinition);
}

function selectionContainsFootnoteRef(editor: Editor): boolean {
  const { from, to } = editor.state.selection;
  let found = false;
  editor.state.doc.nodesBetween(from, to, (node) => {
    if (node.type.name === 'footnoteReference') {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function selectionIsTextInOneBlock(editor: Editor): boolean {
  const { selection } = editor.state;
  return (
    selection instanceof TextSelection &&
    selection.$from.sameParent(selection.$to) &&
    selection.$from.parent.isTextblock
  );
}

function selectedText(editor: Editor): string {
  const { from, to } = editor.state.selection;
  return editor.state.doc.textBetween(from, to, ' ');
}

function cannotMakeFootnote(editor: Editor): boolean {
  return (
    !hasFootnoteSchema(editor) ||
    !selectionIsTextInOneBlock(editor) ||
    selectionContainsFootnoteRef(editor) ||
    !selectedText(editor).trim()
  );
}

export function FootnoteBubbleButton({ editor }: { editor: Editor }): ReactNode {
  const { t } = useLingui();

  const disabled = useEditorState({
    editor,
    selector: (ctx) => cannotMakeFootnote(ctx.editor),
  });

  const wrapSelection = (): void => {
    if (disabled || cannotMakeFootnote(editor)) return;

    const { from, to } = editor.state.selection;
    const text = selectedText(editor);
    const id = nextFootnoteIdentifier(collectFootnoteIdentifiers(editor.state.doc));

    const preChainInsertPos = findFootnoteDefinitionInsertPos(editor.state.doc);
    const insertAt = preChainInsertPos + 1 - (to - from);

    editor
      .chain()
      .focus()
      .deleteSelection()
      .insertFootnoteReference(id)
      .insertContentAt(insertAt, {
        type: 'footnoteDefinition',
        attrs: { identifier: id, label: id },
        content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
      })
      .run();
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="footnote-bubble-button"
            className="text-accent-foreground/80"
            aria-label={t`Convert selection to footnote`}
            onMouseDown={(e) => {
              e.preventDefault();
              wrapSelection();
            }}
            disabled={disabled}
          />
        }
      >
        <Superscript className="size-3.5" aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        sideOffset={8}
      >{t`Convert selection to footnote`}</TooltipContent>
    </Tooltip>
  );
}
