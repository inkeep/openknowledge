import { useLingui } from '@lingui/react/macro';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { Popover, PopoverContent } from '@/components/ui/base-popover';
import type { ComposerMentionInputHandle } from '@/editor/ComposerMentionInput';

const REPLY_BODY = '[data-agent-reply-body]';

type ReplySelection = {
  readonly text: string;
  readonly range: Range;
  readonly anchor: { contextElement: Element; getBoundingClientRect: () => DOMRect };
};

type Area = Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>;

const UNCLIPPED: Area = {
  left: Number.NEGATIVE_INFINITY,
  top: Number.NEGATIVE_INFINITY,
  right: Number.POSITIVE_INFINITY,
  bottom: Number.POSITIVE_INFINITY,
};

function clamp(value: number, low: number, high: number): number {
  return Math.min(Math.max(value, low), high);
}

function clip(inner: Area, outer: Area): Area {
  return {
    left: clamp(inner.left, outer.left, outer.right),
    top: clamp(inner.top, outer.top, outer.bottom),
    right: clamp(inner.right, outer.left, outer.right),
    bottom: clamp(inner.bottom, outer.top, outer.bottom),
  };
}

function visibleAreaIn(element: Element | null, known: Map<Element, Area>): Area {
  if (!element) return UNCLIPPED;
  const seen = known.get(element);
  if (seen) return seen;
  let area = visibleAreaIn(element.parentElement, known);
  const { display, overflowX, overflowY } = getComputedStyle(element);
  if (display !== 'inline' && (overflowX !== 'visible' || overflowY !== 'visible')) {
    const box = element.getBoundingClientRect();
    const left = box.left + element.clientLeft;
    const top = box.top + element.clientTop;
    const right = left + element.clientWidth;
    const bottom = top + element.clientHeight;
    area = clip({ left, top, right, bottom }, area);
  }
  known.set(element, area);
  return area;
}

function isTextShown(node: Node, range: Range, areas: Map<Element, Area>): boolean {
  const parent = node.parentElement;
  if (!parent || !(node instanceof Text) || !range.intersectsNode(node)) return false;
  const selected = document.createRange();
  selected.selectNodeContents(node);
  if (node === range.startContainer) selected.setStart(node, range.startOffset);
  if (node === range.endContainer) selected.setEnd(node, range.endOffset);
  const area = visibleAreaIn(parent, areas);
  const inSight = Array.from(selected.getClientRects()).some((rect) => {
    const shown = clip(rect, area);
    return shown.left < shown.right && shown.top < shown.bottom;
  });
  return inSight && getComputedStyle(parent).userSelect !== 'none';
}

function trackShownText(range: Range, root: Element): () => boolean {
  const start = range.commonAncestorContainer;
  const walker = document.createTreeWalker(start, NodeFilter.SHOW_TEXT);
  return () => {
    const areas = new Map([[root, UNCLIPPED]]);
    for (const from of [walker.currentNode, start]) {
      walker.currentNode = from;
      do {
        if (isTextShown(walker.currentNode, range, areas)) return true;
      } while (walker.nextNode());
    }
    return false;
  };
}

function selectionBounds(range: Range, root: Element): DOMRect {
  const rects = range.getClientRects();
  const first = rects[0];
  const last = rects[rects.length - 1];
  if (!first || !last) return range.getBoundingClientRect();
  const areas = new Map([[root, UNCLIPPED]]);
  const start = clip(first, visibleAreaIn(range.startContainer.parentElement, areas));
  const end = clip(last, visibleAreaIn(range.endContainer.parentElement, areas));
  const left = Math.min(start.left, end.left);
  const right = Math.max(start.right, end.right);
  return new DOMRect(left, start.top, right - left, end.bottom - start.top);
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
    range,
    anchor: {
      contextElement: element,
      getBoundingClientRect: () => selectionBounds(range, root),
    },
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
    const { anchor, range } = selection;
    const isShown = trackShownText(range, root);
    const dismissOutOfSight = () => {
      if (!isShown()) setSelection(null);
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
    let nextFrame = 0;
    const resized = new ResizeObserver(() => {
      cancelAnimationFrame(nextFrame);
      nextFrame = requestAnimationFrame(dismissOutOfSight);
    });
    for (
      let element: Element | null = anchor.contextElement;
      element && root.contains(element);
      element = element.parentElement
    ) {
      resized.observe(element);
    }
    root.addEventListener('scroll', dismissOutOfSight, true);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      resized.disconnect();
      cancelAnimationFrame(nextFrame);
      root.removeEventListener('scroll', dismissOutOfSight, true);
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
