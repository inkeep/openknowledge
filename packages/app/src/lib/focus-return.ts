import {
  type RefObject,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { lastInputWasKeyboard, trackInputModality } from '@/lib/input-modality';

const ITEM_IDENTITY_ATTRIBUTE = 'data-item-path';

export function deepActiveElement(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  let active = document.activeElement;
  while (active instanceof HTMLElement) {
    const nested = active.shadowRoot?.activeElement;
    if (!(nested instanceof HTMLElement)) break;
    active = nested;
  }
  return active instanceof HTMLElement ? active : null;
}

export function containsComposed(host: Node, node: EventTarget | null | undefined): boolean {
  for (let current = node instanceof Node ? node : null; current !== null; ) {
    if (host.contains(current)) return true;
    const root = current.getRootNode();
    current = root instanceof ShadowRoot ? root.host : null;
  }
  return false;
}

function itemShowing(
  root: Node,
  identity: string,
  role: string | null,
  remembered: HTMLElement,
): HTMLElement | null {
  if (remembered.isConnected && remembered.getAttribute(ITEM_IDENTITY_ATTRIBUTE) === identity) {
    return remembered;
  }
  if (!(root instanceof Document || root instanceof ShadowRoot) || !root.isConnected) return null;
  for (const candidate of root.querySelectorAll<HTMLElement>(`[${ITEM_IDENTITY_ATTRIBUTE}]`)) {
    if (
      candidate.getAttribute(ITEM_IDENTITY_ATTRIBUTE) === identity &&
      candidate.getAttribute('role') === role
    ) {
      return candidate;
    }
  }
  return null;
}

function focusReturnTo(remembered: HTMLElement): () => boolean {
  const identity = remembered.getAttribute(ITEM_IDENTITY_ATTRIBUTE);
  const role = remembered.getAttribute('role');
  const root = remembered.getRootNode();
  return () => {
    const target = identity === null ? remembered : itemShowing(root, identity, role, remembered);
    if (!target?.isConnected) return false;
    target.focus({ preventScroll: true });
    return deepActiveElement() === target;
  };
}

export function captureFocusReturn(): (() => boolean) | null {
  const remembered = deepActiveElement();
  return remembered === null || remembered === document.body ? null : focusReturnTo(remembered);
}

function isLost(element: HTMLElement | null): boolean {
  return (
    element === null ||
    element === document.body ||
    element.hasAttribute('data-base-ui-focus-guard') ||
    !element.checkVisibility()
  );
}

function isNowhere(element: HTMLElement | null): boolean {
  return isLost(element) || element?.hasAttribute('data-editor-region') === true;
}

export function useRegionFocusReturn(region: () => HTMLElement | null): () => boolean {
  const target = useRef<(() => boolean) | null>(null);
  const noteCrossing = useEffectEvent((event: FocusEvent) => {
    const [left] = event.composedPath();
    const entered = event.relatedTarget;
    const host = region();
    if (host === null || !(left instanceof HTMLElement) || !(entered instanceof Node)) return;
    const leaving = host.contains(left);
    if (leaving === host.contains(entered)) return;
    target.current =
      !leaving && lastInputWasKeyboard() && !isNowhere(left) ? focusReturnTo(left) : null;
  });
  useEffect(() => {
    trackInputModality();
    document.addEventListener('focusout', noteCrossing, true);
    return () => document.removeEventListener('focusout', noteCrossing, true);
  }, []);
  return () => lastInputWasKeyboard() && target.current?.() === true;
}

const shownPageFocusListeners = new Set<() => void>();

export function subscribeShownPageFocus(listener: () => void): () => void {
  shownPageFocusListeners.add(listener);
  return () => shownPageFocusListeners.delete(listener);
}

export function focusShownPage(): void {
  for (const listener of shownPageFocusListeners) listener();
}

export function focusIsDropped(): boolean {
  return isNowhere(deepActiveElement());
}

export function canReturnFocusFrom(host: HTMLElement | null): boolean {
  const focused = deepActiveElement();
  return isLost(focused) || (host !== null && containsComposed(host, focused));
}

const keyboardReturnFromDialog = new WeakMap<Element, (() => boolean) | null>();

function captureKeyboardReturn(): (() => boolean) | null {
  if (!lastInputWasKeyboard() || focusIsDropped()) return null;
  const dialog = deepActiveElement()?.closest('[role="dialog"]');
  return (dialog && keyboardReturnFromDialog.get(dialog)) ?? captureFocusReturn();
}

export function captureReturnOrShownPage(): () => void {
  const returnFocus = captureKeyboardReturn();
  return () => {
    if (returnFocus?.() !== true) focusShownPage();
  };
}

function restoreFocusIfDropped(restore: (() => boolean) | null): void {
  queueMicrotask(() => {
    const focused = deepActiveElement();
    if (focused === null || focused === document.body) restore?.();
  });
}

export interface DialogFocusReturn {
  remember(): void;
  restore(): false;
}

export function useDialogFocusReturn(
  open: boolean | undefined,
  popup: RefObject<HTMLElement | null>,
): DialogFocusReturn {
  const target = useRef<(() => boolean) | null>(null);
  return {
    remember: () => {
      if (popup.current !== null && containsComposed(popup.current, deepActiveElement())) return;
      target.current = captureFocusReturn();
      if (popup.current) keyboardReturnFromDialog.set(popup.current, captureKeyboardReturn());
    },
    restore: () => {
      if (open === true) return false;
      restoreFocusIfDropped(target.current);
      target.current = null;
      return false;
    },
  };
}

type HandOn = (parent: HTMLElement | null) => void;

export function useHandFocusOn(
  handOn: HandOn,
): (part: HTMLElement | null) => (() => void) | undefined {
  const latest = useRef(handOn);
  useLayoutEffect(() => {
    latest.current = handOn;
  });
  const [ref] = useState(() => (part: HTMLElement | null) => {
    if (part === null) return;
    return () => {
      const { ownerDocument, parentElement } = part;
      if (!part.contains(ownerDocument.activeElement)) return;
      latest.current(parentElement);
      queueMicrotask(() => {
        const focused = ownerDocument.activeElement;
        if (part.isConnected || (focused !== null && focused !== ownerDocument.body)) return;
        latest.current(parentElement);
      });
    };
  });
  return ref;
}
