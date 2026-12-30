import { Toolbar } from '@base-ui/react/toolbar';
import type { HideOptions, MiddlewareState, Placement } from '@floating-ui/dom';
import { autoUpdate, computePosition, flip, hide, offset, shift, size } from '@floating-ui/dom';
import { useLingui } from '@lingui/react/macro';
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
import {
  attachBubbleMenu,
  clickedCreatePageControl,
} from '../extensions/missing-wiki-link-bubble-menu';
import { missingLinkBubbleMenuOffset } from '../extensions/missing-wiki-link-bubble-menu-placement';
import {
  deriveEditorClipOptions,
  deriveEditorShiftOptions,
  deriveEditorSizeOptions,
  editorVisibleBand,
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
import { selectionRect } from './selection-rect';
import { ViewInSourceBubbleButton } from './ViewInSourceBubbleButton';

function closeWhenFocusIsElsewhere(editor: Editor, bar: HTMLElement) {
  const { view } = editor;
  const { activeElement, body } = view.dom.ownerDocument;
  if (activeElement === body || editorOrMenuHasFocus(view, bar)) return;
  view.dispatch(view.state.tr.setMeta(EDITOR_BUBBLE_MENU_KEY, 'hide'));
}

function linkFormHasFocus(bar: Element): boolean {
  return bar.querySelector('[role="group"]:focus-within input') !== null;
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
  const [isTextSelectedByTouch, setIsTextSelectedByTouch] = useState(false);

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
        return selectionRect(editor);
      } catch {
        return new DOMRect();
      }
    },
    contextElement: editor.view.dom,
  };

  const anchor = selectionRegionAnchor(editor);
  const clipOptions = deriveEditorClipOptions(editor, anchor);
  const hideOptions = ({ elements }: MiddlewareState): HideOptions =>
    linkFormHasFocus(elements.floating)
      ? { strategy: 'escaped', boundary: [] }
      : { ...clipOptions(), strategy: 'referenceHidden' };
  const shiftOptions = (pendingOffsetPx = 0) => {
    const inPane = deriveEditorShiftOptions(editor, anchor, { pendingOffsetPx });
    return (state: MiddlewareState) => {
      const options = inPane(state);
      if (!linkFormHasFocus(state.elements.floating)) return options;
      const { top, bottom } = editorVisibleBand(editor, editor.state.selection.from);
      if (bottom - top >= state.rects.floating.height) return options;
      const dy = state.placement === 'top' ? -pendingOffsetPx : pendingOffsetPx;
      return { ...options, boundary: [], padding: { ...options.padding, top: -dy, bottom: dy } };
    };
  };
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

  const followSelection = useEffectEvent((popup: HTMLElement) => {
    popup.tabIndex = -1;
    const detach = attachBubbleMenu(editor, popup);
    const stopAutoUpdate = autoUpdate(virtualEl, popup, () => {
      const side = sideRef.current;
      computePosition(virtualEl, popup, {
        placement: side.placement,
        strategy: 'fixed',
        middleware: [
          offset(side.selectionOffset),
          flip(clipOptions),
          shift(shiftOptions()),
          size(sizeOptions),
          hide(hideOptions),
        ],
      })
        .then(({ x, y, middlewareData }) => {
          if (popup.isConnected) {
            popup.style.position = 'fixed';
            popup.style.left = `${x}px`;
            popup.style.top = `${y}px`;
            const hidden = middlewareData.hide?.referenceHidden || middlewareData.hide?.escaped;
            popup.style.visibility = hidden ? 'hidden' : 'visible';
          }
        })
        .catch((error: unknown) => {
          if (popup.isConnected) {
            console.warn('[bubble-menu] computePosition failed', error);
          }
        });
    });

    const { boundary } = clipOptions();
    let height = boundary?.clientHeight ?? 0;
    const resize = new ResizeObserver(() => {
      if (!boundary) return;
      const isShorter = boundary.clientHeight < height;
      height = boundary.clientHeight;
      if (!isShorter || !linkFormHasFocus(popup)) return;
      const { top, bottom } = editorVisibleBand(editor, editor.state.selection.from);
      const selected = virtualEl.getBoundingClientRect();
      if (selected.height > bottom - top) return;
      if (selected.bottom > bottom) boundary.scrollTop += Math.ceil(selected.bottom - bottom);
      else if (selected.top < top) boundary.scrollTop -= Math.ceil(top - selected.top);
    });
    if (boundary) resize.observe(boundary);

    const { ownerDocument } = editor.view.dom;
    const onFocusIn = () => {
      if (editor.isEditable) closeWhenFocusIsElsewhere(editor, popup);
    };
    ownerDocument.addEventListener('focusin', onFocusIn, true);
    return () => {
      resize.disconnect();
      detach();
      ownerDocument.removeEventListener('focusin', onFocusIn, true);
      stopAutoUpdate();
    };
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: a bar hidden and shown again in one step, or in another editor, is placed anew
  useLayoutEffect(() => {
    if (isAttached && menuRef.current) return followSelection(menuRef.current);
  }, [editor, isAttached, toolbarKey]);

  const onShow = () => setIsAttached(true);
  const onHide = () => {
    setIsAttached(false);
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
        shift: shiftOptions(gap),
        size: sizeOptions,
        hide: hideOptions,
      }}
      className="z-50"
    >
      <Toolbar.Root
        key={toolbarKey}
        aria-label={t`Selection`}
        onKeyDownCapture={(event) => {
          const plainTab =
            event.key === 'Tab' &&
            !event.shiftKey &&
            !event.altKey &&
            !event.ctrlKey &&
            !event.metaKey;
          if (
            (event.key === 'Escape' || plainTab) &&
            !event.defaultPrevented &&
            !isImeCompositionKey(event) &&
            event.target instanceof HTMLButtonElement &&
            event.target.getAttribute('aria-expanded') !== 'true' &&
            event.currentTarget.contains(event.target)
          ) {
            const target = plainTab ? clickedCreatePageControl(editor) : editor.view;
            if (!target) return;
            event.preventDefault();
            event.stopPropagation();
            target.focus();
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
