import type { Editor } from '@tiptap/react';
import { type ReactNode, type RefObject, useEffect } from 'react';
import { Popover, PopoverContent } from '@/components/ui/base-popover';
import { SELECTION_SURFACE_GAP_PX } from '@/editor/utils/editor-visible-region';
import { focusAwayFromHiddenEditor } from '@/lib/editor-hidden-focus';
import { useEditorPaneOnScreen } from '@/lib/use-editor-pane-on-screen';
import { cn } from '@/lib/utils';
import type { CommentMentionInputHandle } from './CommentMentionInput';
import type { SelectedSpan } from './selected-span';
import { useSelectionPlacement } from './selection-composer-position';

function pressedSuggestion(event: Event): boolean {
  return (
    event.target instanceof Element && event.target.closest('[data-suggestion-popup]') !== null
  );
}

export function SelectionPopover({
  editor,
  span,
  boxRef,
  inputRef,
  onEscape,
  onPressAway,
  className,
  children,
  ...props
}: {
  editor: Editor;
  span: SelectedSpan;
  boxRef: RefObject<HTMLDivElement | null>;
  inputRef: RefObject<CommentMentionInputHandle | null>;
  onEscape: () => void;
  onPressAway: () => void;
  className: string;
  children: ReactNode;
  'aria-label': string;
  'aria-busy'?: boolean;
  'data-testid': string;
}) {
  const placement = useSelectionPlacement(editor, span);
  const editorPaneOnScreen = useEditorPaneOnScreen();

  useEffect(() => {
    if (editorPaneOnScreen) return;
    if (boxRef.current?.contains(document.activeElement)) focusAwayFromHiddenEditor();
  }, [editorPaneOnScreen, boxRef]);

  return (
    <Popover
      open
      onOpenChange={(_open, details) => {
        if (details.reason === 'escape-key' && !editorPaneOnScreen) {
          details.cancel();
          details.allowPropagation();
        } else if (details.reason === 'escape-key' && !details.event.defaultPrevented) onEscape();
        else if (details.reason === 'outside-press' && !pressedSuggestion(details.event))
          onPressAway();
        else details.cancel();
      }}
    >
      <PopoverContent
        ref={boxRef}
        {...placement}
        align="start"
        sideOffset={SELECTION_SURFACE_GAP_PX}
        collisionPadding={0}
        sticky
        positionerClassName="z-[60] under-modal:z-40"
        initialFocus={false}
        finalFocus={false}
        data-ok-declines-keyboard=""
        data-ok-owns-escape=""
        className={cn('gap-2 px-0 py-2', className, !editorPaneOnScreen && 'hidden')}
        onFocus={(event) => {
          if (event.target === event.currentTarget) inputRef.current?.focus();
        }}
        {...props}
      >
        {children}
      </PopoverContent>
    </Popover>
  );
}
