import { Toolbar } from '@base-ui/react/toolbar';
import type { MiddlewareState, Placement } from '@floating-ui/dom';
import { autoUpdate, computePosition, flip, hide, offset, shift, size } from '@floating-ui/dom';
import { useLingui } from '@lingui/react/macro';
import { posToDOMRect } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { CommentBubbleButton } from '@/comments/CommentBubbleButton';
import { useCommentsAvailable } from '@/comments/provider';
import { Separator } from '@/components/ui/base-separator';
import { isImeCompositionKey } from '@/lib/ime-composition';
import { lastInputWasTouch, trackInputModality } from '@/lib/input-modality';
import { cn } from '@/lib/utils';
import { attachBubbleMenu } from '../extensions/missing-wiki-link-bubble-menu';
import { missingLinkBubbleMenuOffset } from '../extensions/missing-wiki-link-bubble-menu-placement';
import {
  deriveEditorClipOptions,
  deriveEditorShiftOptions,
  deriveEditorSizeOptions,
  SELECTION_SURFACE_GAP_PX,
  selectionRegionAnchor,
  TOUCH_SELECTION_GAP_PX,
} from '../utils/editor-visible-region';
import { AskAiBubbleButton } from './AskAiBubbleButton';
import { BlockTypeSelector } from './BlockTypeSelector';
import { EDITOR_BUBBLE_MENU_KEY } from './bubble-menu-key';
import {
  editorOrMenuHasFocus,
  onlyMentionsSelected,
  shouldShowBubbleMenu,
  shouldShowCommentOnlyBubble,
} from './bubble-menu-state';
import { FileBubbleButtons, isFileNodeSelected } from './FileBubbleButtons';
import { FootnoteBubbleButton } from './FootnoteBubbleButton';
import { ImageAlignButtons, isImageNodeSelected } from './ImageAlignButtons';
import { InlineFormatButtons } from './InlineFormatButtons';
import { LinkEditPopover } from './LinkEditPopover';
import { ViewInSourceBubbleButton } from './ViewInSourceBubbleButton';

function closeWhenFocusIsElsewhere(editor: Editor, bar: HTMLElement) {
  const { view } = editor;
  const { activeElement, body } = view.dom.ownerDocument;
  if (activeElement === body || editorOrMenuHasFocus(view, bar)) return;
  view.dispatch(view.state.tr.setMeta(EDITOR_BUBBLE_MENU_KEY, 'hide'));
}

export function BubbleMenuBar({
  editor,
  isSourceMode = false,
  shortcutEnabled = true,
  commentOnly = false,
}: {
  editor: Editor;
  isSourceMode?: boolean;
  shortcutEnabled?: boolean;
  commentOnly?: boolean;
}) {
  const { t } = useLingui();
  const commentsAvailable = useCommentsAvailable();
  const menuRef = useRef<HTMLDivElement>(null);
  const [toolbarKey, setToolbarKey] = useState(0);
  const [isAttached, setIsAttached] = useState(false);
  const cleanupVisibleMenuRef = useRef<(() => void) | null>(null);
  const mountedEditorRef = useRef<Editor | null>(null);
  const [isTextSelectedByTouch, setIsTextSelectedByTouch] = useState(false);

  useLayoutEffect(() => {
    mountedEditorRef.current = editor;
    return () => {
      mountedEditorRef.current = null;
      cleanupVisibleMenuRef.current?.();
      cleanupVisibleMenuRef.current = null;
    };
  }, [editor]);

  useEffect(trackInputModality, []);
  useEffect(() => {
    let wasText = false;
    const onSelectionUpdate = () => {
      const { doc, schema, selection } = editor.state;
      const { from, empty } = selection;
      const isText = selection instanceof TextSelection && !empty;
      if (isText !== wasText) {
        const startsInLink = isText && doc.rangeHasMark(from, from + 1, schema.marks.link);
        setIsTextSelectedByTouch(isText && !startsInLink && lastInputWasTouch());
      }
      wasText = isText;
    };
    editor.on('selectionUpdate', onSelectionUpdate);
    return () => {
      editor.off('selectionUpdate', onSelectionUpdate);
    };
  }, [editor]);
  const mode = useEditorState({
    editor,
    selector: (ctx) => {
      if (ctx.editor.state.selection.empty) return 'caret';
      if (isImageNodeSelected(ctx.editor)) return 'image';
      if (isFileNodeSelected(ctx.editor)) return 'file';
      if (onlyMentionsSelected(ctx.editor)) return 'mention';
      return 'text';
    },
  });
  const touchText = mode === 'text' && isTextSelectedByTouch;
  const formatsSelection = mode === 'text' || mode === 'mention';
  const placement: Placement = touchText ? 'bottom' : 'top';
  const gap = touchText ? TOUCH_SELECTION_GAP_PX : SELECTION_SURFACE_GAP_PX;

  useEffect(() => {
    const bar = menuRef.current;
    if (commentOnly || !bar?.isConnected) return;
    closeWhenFocusIsElsewhere(editor, bar);
  }, [editor, commentOnly]);

  const shouldShow = commentOnly ? shouldShowCommentOnlyBubble : shouldShowBubbleMenu;
  const showSelectionAgain = useEffectEvent(() => {
    const { view } = editor;
    if (!shouldShow({ editor, view, element: menuRef.current ?? undefined })) return;
    view.dispatch(view.state.tr.setMeta(EDITOR_BUBBLE_MENU_KEY, 'show'));
  });
  useEffect(() => {
    if (isSourceMode) editor.view.dispatch(editor.state.tr.setMeta(EDITOR_BUBBLE_MENU_KEY, 'hide'));
    else showSelectionAgain();
  }, [editor, isSourceMode]);

  const virtualEl = {
    getBoundingClientRect: () => {
      try {
        const { from, to } = editor.state.selection;
        return posToDOMRect(editor.view, from, to);
      } catch {
        return new DOMRect();
      }
    },
    contextElement: editor.view.dom,
  };

  const anchor = selectionRegionAnchor(editor);
  const clipOptions = deriveEditorClipOptions(editor, anchor);
  const shiftOptions = deriveEditorShiftOptions(editor, anchor);
  const sizeOptions = deriveEditorSizeOptions(editor);
  const flipBeforeGapOptions = () => {
    const { padding, ...clip } = clipOptions();
    return { ...clip, padding: { top: padding.top + gap, bottom: padding.bottom + gap } };
  };

  const selectionOffset = (state: MiddlewareState) =>
    touchText || commentOnly ? gap : missingLinkBubbleMenuOffset(editor, state);
  const sideRef = useRef({ placement, selectionOffset });
  useLayoutEffect(() => {
    sideRef.current = { placement, selectionOffset };
  });

  const onShow = () => {
    setIsAttached(true);
    const popup = menuRef.current;
    if (!popup || mountedEditorRef.current !== editor) return;
    popup.tabIndex = -1;
    cleanupVisibleMenuRef.current?.();
    const detach = attachBubbleMenu(editor, popup);
    const stopAutoUpdate = autoUpdate(virtualEl, popup, () => {
      const side = sideRef.current;
      computePosition(virtualEl, popup, {
        placement: side.placement,
        strategy: 'fixed',
        middleware: [
          offset(side.selectionOffset),
          flip(clipOptions),
          shift(shiftOptions),
          size(sizeOptions),
          hide(clipOptions),
        ],
      })
        .then(({ x, y, middlewareData }) => {
          if (popup.isConnected) {
            popup.style.position = 'fixed';
            popup.style.left = `${x}px`;
            popup.style.top = `${y}px`;
            popup.style.visibility = middlewareData.hide?.referenceHidden ? 'hidden' : 'visible';
          }
        })
        .catch((error: unknown) => {
          if (popup.isConnected) {
            console.warn('[bubble-menu] computePosition failed', error);
          }
        });
    });

    const { ownerDocument } = editor.view.dom;
    const onFocusIn = () => {
      if (editor.isEditable) closeWhenFocusIsElsewhere(editor, popup);
    };
    ownerDocument.addEventListener('focusin', onFocusIn, true);
    cleanupVisibleMenuRef.current = () => {
      detach();
      ownerDocument.removeEventListener('focusin', onFocusIn, true);
      stopAutoUpdate();
    };
  };

  const onHide = () => {
    setIsAttached(false);
    cleanupVisibleMenuRef.current?.();
    cleanupVisibleMenuRef.current = null;
    setToolbarKey((k) => k + 1);
  };

  if (commentOnly && !commentsAvailable) return null;

  return (
    <BubbleMenu
      pluginKey={EDITOR_BUBBLE_MENU_KEY}
      ref={menuRef}
      editor={editor}
      data-testid="bubble-menu-bar"
      appendTo={() => document.body}
      shouldShow={shouldShow}
      updateDelay={100}
      options={{
        onShow,
        onHide,
        strategy: 'fixed',
        placement,
        offset: selectionOffset,
        flip: flipBeforeGapOptions,
        shift: deriveEditorShiftOptions(editor, anchor, {
          pendingOffsetPx: gap,
        }),
        size: sizeOptions,
        hide: clipOptions,
      }}
      className="z-50"
    >
      <Toolbar.Root
        key={toolbarKey}
        aria-label={t`Selection`}
        onKeyDownCapture={(event) => {
          if (
            event.key === 'Escape' &&
            !event.defaultPrevented &&
            !isImeCompositionKey(event) &&
            event.target instanceof HTMLButtonElement &&
            event.target.getAttribute('aria-expanded') !== 'true' &&
            event.currentTarget.contains(event.target)
          ) {
            event.preventDefault();
            event.stopPropagation();
            editor.view.focus();
          }
        }}
        className={cn(
          'flex flex-wrap items-center gap-0.5 rounded-lg border bg-background p-1 shadow-md empty:hidden',
          !commentOnly &&
            formatsSelection &&
            'max-sm:pointer-coarse:[&_button]:[--btn-size:--spacing(7)] max-sm:pointer-coarse:[&_button]:[--btn-h:--spacing(7)]',
        )}
      >
        {isSourceMode ? null : commentOnly ? (
          isAttached && <CommentBubbleButton editor={editor} separated={false} />
        ) : mode === 'image' ? (
          isAttached && <ImageAlignButtons editor={editor} />
        ) : mode === 'file' ? (
          isAttached && <FileBubbleButtons editor={editor} />
        ) : (
          <>
            {isAttached && formatsSelection && (
              <>
                <BlockTypeSelector editor={editor} />
                <Separator
                  orientation="vertical"
                  className="mx-0.5 h-5 data-vertical:self-center"
                />
                <InlineFormatButtons editor={editor} />
                <Separator
                  orientation="vertical"
                  className="mx-0.5 h-5 data-vertical:self-center"
                />
              </>
            )}
            <LinkEditPopover editor={editor} shortcutEnabled={shortcutEnabled} />
            {isAttached && (
              <>
                <FootnoteBubbleButton editor={editor} />
                <ViewInSourceBubbleButton editor={editor} />
                {mode !== 'mention' && <CommentBubbleButton editor={editor} />}
                <AskAiBubbleButton />
              </>
            )}
          </>
        )}
      </Toolbar.Root>
    </BubbleMenu>
  );
}
