import { isPageTakingTyping } from '@/editor/page-taking-typing';
import { registerBrainScopeReset } from './brain-scope';
import { deepActiveElement } from './focus-return';

export interface ArrivalSelection {
  readonly anchor: number;
  readonly head: number;
}

export interface ArrivalClaim {
  readonly selection: ArrivalSelection | null;
}

interface ArrivalRequest {
  readonly brainPath: string | null;
  readonly documentPath: string | null;
  readonly selection: ArrivalSelection | null;
}

// precedent #project-scope-as-one-unit app-wide: the page a Brain creation lands on, asked for before the switch into that Brain, or a new file asked for before its tab opens, and claimed once its editor mounts there.
let requested: ArrivalRequest | null = null;
const movedPages = new Map<string, string>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function subscribeArrivalEditorFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

registerBrainScopeReset(() => {
  movedPages.clear();
});

function setRequested(next: ArrivalRequest | null): void {
  requested = next;
  if (next === null) {
    document.removeEventListener('pointerdown', giveUpOnPressElsewhere, true);
    document.removeEventListener('focusin', giveUpToBoxBesidePage, true);
  } else {
    document.addEventListener('pointerdown', giveUpOnPressElsewhere, true);
    document.addEventListener('focusin', giveUpToBoxBesidePage, true);
  }
}

export function requestArrivalEditorFocus(
  brainPath: string | null,
  documentPath: string | null,
): void {
  setRequested({ brainPath, documentPath, selection: null });
  notify();
}

export function nameArrivalPage(brainPath: string | null, documentPath: string): void {
  if (requested?.brainPath === brainPath && requested.documentPath === null)
    requested = { brainPath, documentPath, selection: null };
}

export function withdrawArrivalEditorFocus(brainPath: string | null): void {
  if (requested?.brainPath === brainPath) setRequested(null);
}

const CONTROLS =
  'a[href], button, input, select, textarea, [contenteditable="true"], [role="button"]';

function isBarePage(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest('main') !== null &&
    target.closest(CONTROLS) === null
  );
}

const TEXT_BOXES = 'input, textarea, [contenteditable="true"]';

function focusBesidePage(): HTMLElement | null {
  const focused = deepActiveElement();
  return focused === document.body || focused?.closest('[data-ok-activity-host]') ? null : focused;
}

export function isKeyboardBesidePage(): boolean {
  const focused = focusBesidePage();
  return focused !== null && (focused.matches(TEXT_BOXES) || !isPageTakingTyping());
}

function giveUpOnPressElsewhere({ target }: PointerEvent): void {
  if (!isBarePage(target)) setRequested(null);
}

function giveUpToBoxBesidePage(): void {
  if (focusBesidePage()?.matches(TEXT_BOXES)) setRequested(null);
}

export function arrivalSelectionFor(
  brainPath: string | null,
  documentPath: string,
): ArrivalSelection | null {
  return requested?.brainPath === brainPath && requested.documentPath === documentPath
    ? requested.selection
    : null;
}

export function claimArrivalEditorFocus(
  brainPath: string | null,
  documentPath: string,
): ArrivalClaim | null {
  if (
    requested === null ||
    requested.brainPath !== brainPath ||
    requested.documentPath !== documentPath
  )
    return null;
  const claim = { selection: requested.selection };
  setRequested(null);
  return claim;
}

export function moveArrivalEditorFocus(
  brainPath: string | null,
  fromDocumentPath: string,
  toDocumentPath: string,
  fromEditorShown: boolean,
): void {
  for (const [earlier, name] of movedPages)
    if (name === fromDocumentPath) movedPages.set(earlier, toDocumentPath);
  if (fromEditorShown) movedPages.set(fromDocumentPath, toDocumentPath);
  else movedPages.delete(fromDocumentPath);
  if (requested?.brainPath === brainPath && requested.documentPath === fromDocumentPath) {
    requested = { ...requested, documentPath: toDocumentPath };
    notify();
  }
}

export function isMovingArrivalPage(documentPath: string): boolean {
  return movedPages.has(documentPath);
}

export function isMovedTo(documentPath: string, toDocumentPath: string): boolean {
  return movedPages.get(documentPath) === toDocumentPath;
}

export function handFocusToMovedPage(
  brainPath: string | null,
  documentPath: string,
  selection: ArrivalSelection | null,
): void {
  const toDocumentPath = movedPages.get(documentPath);
  if (toDocumentPath === undefined) return;
  movedPages.delete(documentPath);
  if (selection === null) return;
  setRequested({ brainPath, documentPath: toDocumentPath, selection });
  notify();
}

export function forgetMovedArrivalPage(documentPath: string): void {
  movedPages.delete(documentPath);
}
