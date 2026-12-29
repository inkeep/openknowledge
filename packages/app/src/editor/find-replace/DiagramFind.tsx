import { useLingui } from '@lingui/react/macro';
import type { PanzoomObject } from '@panzoom/panzoom';
import { TextSearch } from 'lucide-react';
import { type RefObject, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/base-button';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { isOverlayLayerOpen, openLayerAround } from '@/lib/overlay-layers';
import { registerDiagramFind } from '../active-editor';
import { type DiagramHit, findDiagramRanges } from './diagram-text';
import { FindReplaceBar } from './FindReplaceBar';
import { measuredRange, paintRanges } from './find-highlights';

const cameras = new WeakMap<Element, RefObject<PanzoomObject | null>>();

export function revealDiagramLabel(match: StaticRange): void {
  const element = match.startContainer.parentElement;
  if (!element?.isConnected || !match.endContainer.isConnected) return;
  const frame = element.closest('.ok-mermaid-svg');
  if (!frame || !element.closest('svg')) return;
  const camera = cameras.get(frame)?.current;
  if (!camera) return;
  const box = measuredRange(match).getBoundingClientRect();
  const region = frame.getBoundingClientRect();
  const top =
    frame.querySelector('[data-find-overlay]')?.getBoundingClientRect().bottom ?? region.top;
  if (
    box.left >= region.left &&
    box.right <= region.right &&
    box.top >= top &&
    box.bottom <= region.bottom
  )
    return;
  const scale = camera.getScale();
  camera.pan(
    (region.left + region.right - box.left - box.right) / (2 * scale),
    (top + region.bottom - box.top - box.bottom) / (2 * scale),
    { relative: true, animate: false },
  );
}

interface DiagramFindProps {
  canvas: RefObject<HTMLElement | null>;
  panzoom: RefObject<PanzoomObject | null>;
  inline: boolean;
  expanded: boolean;
  documentPath?: string;
}

export function DiagramFind({ canvas, panzoom, inline, expanded, documentPath }: DiagramFindProps) {
  const { t } = useLingui();
  const [host, setHost] = useState<HTMLElement | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const returnToOpener = useRef(false);
  const restore = useRef<(() => void) | null>(null);
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [ranges, setRanges] = useState<DiagramHit[]>([]);
  const [index, setIndex] = useState(0);
  const active = Math.min(index, ranges.length - 1);
  function step(direction: number) {
    if (!ranges.length) return;
    const next = (active + direction + ranges.length) % ranges.length;
    if (next === active) revealDiagramLabel(ranges[next].range);
    setIndex(next);
  }
  const navigate = useEffectEvent((event: KeyboardEvent) => {
    if (!host) return false;
    const previous = matchesKeyboardShortcut(event, 'find-previous');
    if (!previous && !matchesKeyboardShortcut(event, 'find-next')) return false;
    step(previous ? -1 : 1);
    return true;
  });

  useLayoutEffect(() => {
    const root = canvas.current;
    if (!root) return;
    const dialog = root.closest<HTMLElement>('[role="dialog"]');
    const owner = inline || documentPath ? (root.parentElement ?? root) : (dialog ?? window);
    cameras.set(root, panzoom);
    function show() {
      if (!root?.checkVisibility() || root.closest('[inert]')) return;
      const focused = document.activeElement;
      const fromDraft =
        focused instanceof HTMLElement && root?.contains(focused) && focused.isContentEditable;
      if (input.current && !fromDraft) {
        input.current.focus();
        input.current.select();
      } else {
        setHost(document.createElement('div'));
      }
    }
    function open(event: Event) {
      if (
        !(event instanceof KeyboardEvent) ||
        event.defaultPrevented ||
        isNativeImeCompositionKey(event) ||
        !root?.checkVisibility() ||
        root.closest('[inert]')
      )
        return;
      const target = event.target;
      if (target instanceof Element && target.closest('.cm-editor')) return;
      if (
        !inline &&
        !dialog &&
        root.closest('[data-editor-pane-id]:not([data-editor-pane-focused])')
      )
        return;
      if (
        dialog
          ? openLayerAround(target instanceof Element ? target : null) !== dialog
          : isOverlayLayerOpen()
      )
        return;
      if (navigate(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (!matchesKeyboardShortcut(event, 'find')) return;
      if (
        inline &&
        !(
          target instanceof HTMLElement &&
          (target.isContentEditable || target.closest('[data-find-overlay]'))
        )
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      show();
    }
    const unregister = documentPath ? registerDiagramFind(documentPath, show) : undefined;
    owner.addEventListener('keydown', open, true);
    return () => {
      unregister?.();
      cameras.delete(root);
      owner.removeEventListener('keydown', open, true);
    };
  }, [canvas, inline, panzoom, documentPath]);

  useLayoutEffect(() => {
    const root = canvas.current;
    if (!root) return;
    if (!host) {
      if (returnToOpener.current) opener.current?.focus({ preventScroll: true });
      returnToOpener.current = false;
      return;
    }
    const prior = document.activeElement;
    const editing =
      prior instanceof HTMLElement && root.contains(prior) && prior.isContentEditable
        ? prior
        : null;
    const selection = document.getSelection();
    const caret = editing && selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
    function hold(event: FocusEvent) {
      if (event.relatedTarget instanceof Node && host?.contains(event.relatedTarget))
        event.stopPropagation();
    }
    root.addEventListener('blur', hold, true);
    root.append(host);
    input.current?.focus();
    input.current?.select();
    root.removeEventListener('blur', hold, true);
    function leaveDraft(event: FocusEvent) {
      if (event.relatedTarget instanceof Node && host?.contains(event.relatedTarget)) return;
      if (document.hasFocus()) setHost(null);
    }
    if (editing) host.addEventListener('focusout', leaveDraft);
    restore.current = () => {
      if (prior instanceof HTMLElement && prior.isConnected) {
        prior.focus({ preventScroll: true });
        if (caret && editing?.contains(caret.startContainer)) {
          selection?.removeAllRanges();
          selection?.addRange(caret);
        }
      }
    };
    return () => {
      host.removeEventListener('focusout', leaveDraft);
      restore.current = null;
      if (editing?.isConnected && editing.isContentEditable && document.activeElement !== editing) {
        editing.dispatchEvent(new FocusEvent('blur', { relatedTarget: document.activeElement }));
      }
      host.remove();
    };
  }, [canvas, host]);

  useLayoutEffect(() => {
    const root = canvas.current;
    setIndex(0);
    if (!root || !host || !query) {
      setRanges((previous) => (previous.length === 0 ? previous : []));
      return;
    }
    const update = () => setRanges(findDiagramRanges(root, query, { caseSensitive, wholeWord }));
    update();
    const observer = new MutationObserver((changes) => {
      if (changes.some((change) => !host.contains(change.target))) update();
    });
    observer.observe(root, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [canvas, host, query, caseSensitive, wholeWord]);

  useLayoutEffect(() => {
    const hit = ranges[active];
    if (!hit || !host) return;
    const clearResting = paintRanges(
      'ok-find',
      ranges.filter((r) => r !== hit).map((r) => r.range),
      false,
    );
    const clearActive = paintRanges('ok-find-active', [hit.range], true);
    revealDiagramLabel(hit.range);
    return () => {
      clearResting();
      clearActive();
    };
  }, [active, ranges, host]);

  if (!host)
    return expanded ? (
      <Button
        ref={opener}
        type="button"
        variant="ghost"
        size="icon"
        className="absolute end-2 top-2 z-10 hidden size-11 pointer-coarse:inline-flex"
        aria-label={t`Find`}
        onClick={() => {
          returnToOpener.current = true;
          setHost(document.createElement('div'));
        }}
      >
        <TextSearch aria-hidden="true" />
      </Button>
    ) : null;
  function close() {
    if (!returnToOpener.current) restore.current?.();
    setHost(null);
  }
  return createPortal(
    <div
      className="@container pointer-events-none absolute inset-x-2 top-2 z-30 flex justify-end"
      data-find-overlay=""
      role="presentation"
      onKeyDown={(event) => {
        event.stopPropagation();
        if (
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !isNativeImeCompositionKey(event.nativeEvent)
        ) {
          event.preventDefault();
          close();
        }
      }}
      onPointerDownCapture={(event) => {
        if (event.target instanceof Element && !event.target.closest('input, button:enabled')) {
          event.preventDefault();
        }
      }}
    >
      <FindReplaceBar
        findInputRef={input}
        query={query}
        caseSensitive={caseSensitive}
        wholeWord={wholeWord}
        current={active + 1}
        total={ranges.length}
        inComment={false}
        context={ranges[active]?.caption}
        onQueryChange={setQuery}
        onCaseSensitiveChange={setCaseSensitive}
        onWholeWordChange={setWholeWord}
        onNext={() => step(1)}
        onPrevious={() => step(-1)}
        onClose={close}
      />
    </div>,
    host,
  );
}
