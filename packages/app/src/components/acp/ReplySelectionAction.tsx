import { useLingui } from '@lingui/react/macro';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent } from '@/components/ui/base-popover';
import type { ComposerMentionInputHandle } from '@/editor/ComposerMentionInput';

const REPLY_BODY = '[data-agent-reply-body]';

type ReplySelection = {
  readonly text: string;
  readonly anchor: { contextElement: Element; getBoundingClientRect: () => DOMRect };
};

function selectionBounds(range: Range): DOMRect {
  const bounds = range.getBoundingClientRect();
  const rects = range.getClientRects();
  const first = rects[0];
  const last = rects[rects.length - 1];
  if (!first || !last) return bounds;
  const left = Math.min(first.left, last.left);
  const right = Math.max(first.right, last.right);
  return new DOMRect(left, bounds.top, right - left, bounds.height);
}

function readReplySelection(root: HTMLElement): ReplySelection | null {
  const selection = document.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const common = range.commonAncestorContainer;
  const element = common instanceof Element ? common : common.parentElement;
  if (!element) return null;
  const reply = element.closest(REPLY_BODY);
  if (!reply || !root.contains(reply)) return null;
  const text = selection.toString();
  if (!text.trim()) return null;
  return {
    text,
    anchor: { contextElement: element, getBoundingClientRect: () => selectionBounds(range) },
  };
}

function quoteReply(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => (line === '' ? '>' : `> ${line}`));
  return `${lines.join('\n')}\n\n`;
}

export function ReplySelectionAction({
  rootRef,
  composerRef,
}: {
  rootRef: RefObject<HTMLElement | null>;
  composerRef: RefObject<ComposerMentionInputHandle | null>;
}): ReactNode {
  const { t } = useLingui();
  const [selection, setSelection] = useState<ReplySelection | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const events = new AbortController();
    const { signal } = events;
    let selecting = false;
    const dismiss = () => setSelection(null);
    const update = () => {
      if (!selecting) setSelection(readReplySelection(root));
    };
    const begin = (event: PointerEvent) => {
      selecting = event.target instanceof Element && event.target.closest(REPLY_BODY) !== null;
      dismiss();
    };
    const finish = () => {
      if (!selecting) return;
      selecting = false;
      update();
    };
    root.addEventListener('pointerdown', begin, { signal });
    document.addEventListener('pointerup', finish, { capture: true, signal });
    document.addEventListener('pointercancel', finish, { capture: true, signal });
    document.addEventListener('selectionchange', update, { signal });
    window.addEventListener('blur', dismiss, { signal });
    return () => events.abort();
  }, [rootRef]);

  useEffect(() => {
    const root = rootRef.current;
    if (!selection || !root) return;
    const { anchor } = selection;
    const onScroll = (event: Event) => {
      const viewport = event.target;
      if (!(viewport instanceof Element) || !viewport.contains(anchor.contextElement)) return;
      const clip = viewport.getBoundingClientRect();
      const box = anchor.getBoundingClientRect();
      if (
        box.bottom <= clip.top ||
        box.top >= clip.bottom ||
        box.right <= clip.left ||
        box.left >= clip.right
      ) {
        setSelection(null);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key !== 'Escape' && event.key !== 'Tab') return;
      const focused = document.activeElement;
      if (focused !== document.body && !focused?.contains(anchor.contextElement)) return;
      if (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
      const button = buttonRef.current;
      if (!button) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') setSelection(null);
      else button.focus({ preventScroll: true });
    };
    root.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      root.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [rootRef, selection]);

  if (!selection) return null;
  const label = t`Add to chat`;
  const addToChat = () => {
    const root = rootRef.current;
    if (!root || readReplySelection(root)?.text !== selection.text) {
      setSelection(null);
      return;
    }
    const composer = composerRef.current;
    if (!composer?.appendText(quoteReply(selection.text))) return;
    document.getSelection()?.removeAllRanges();
    setSelection(null);
    composer.focusEnd();
  };

  return (
    <Popover open modal={false} onOpenChange={(open) => !open && setSelection(null)}>
      <PopoverContent
        anchor={selection.anchor}
        side="top"
        sideOffset={6}
        initialFocus={false}
        finalFocus={false}
        data-ok-declines-keyboard=""
        data-ok-owns-escape=""
        data-agent-thread-action=""
        aria-label={label}
        className="w-auto p-0.5"
      >
        <Button
          ref={buttonRef}
          type="button"
          variant="ghost"
          size="sm"
          className="text-popover-foreground"
          onMouseDown={(event) => event.preventDefault()}
          onClick={addToChat}
        >
          {label}
        </Button>
      </PopoverContent>
    </Popover>
  );
}
