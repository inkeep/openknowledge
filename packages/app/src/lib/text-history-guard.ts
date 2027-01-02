import { isEditableKeyboardTarget } from '@/components/file-tree-path-helpers';
import { panelBesideText } from '@/components/panel-beside-text';
import { containsComposed, deepActiveElement } from '@/lib/focus-return';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { isOverlayLayerOpen, openLayerAround } from '@/lib/overlay-layers';

const TEXT_FIELD = 'input, textarea, [contenteditable="true"]';
const RICH_TEXT = '[contenteditable="true"], [contenteditable="plaintext-only"]';
const NATIVE_TEXT = 'input:not([type="checkbox"]), textarea';
const TAKES_TYPING = `${NATIVE_TEXT}, ${RICH_TEXT}`;
const COVERED = '[inert]:not(.ok-mode-hidden)';
const IN_ANOTHER_PANE = '[data-editor-pane-id]:not([data-editor-pane-focused])';
const DRAG_AND_DROP: ReadonlySet<string> = new Set(['insertFromDrop', 'deleteByDrag']);

function isBehind(text: Element, keyboard: HTMLElement | null): boolean {
  if (containsComposed(text, keyboard)) return false;
  if (text.getClientRects().length === 0) return true;
  if (text.closest(`${COVERED}, ${IN_ANOTHER_PANE}`) !== null) return true;
  const layer = openLayerAround(keyboard);
  if (layer !== null || isOverlayLayerOpen()) return !layer?.contains(text);
  const chat = keyboard?.closest('[data-testid="agent-thread-composer-region"]');
  if (chat) return !chat.contains(text);
  const panel = panelBesideText(keyboard);
  return panel !== null && panelBesideText(text) !== panel;
}

function keepFromTextBehind(event: InputEvent): void {
  const [text] = event.composedPath();
  if (!event.inputType.startsWith('history') || !(text instanceof Element)) return;
  if (isBehind(text, deepActiveElement())) event.preventDefault();
}

function historyInputType(event: KeyboardEvent): 'historyUndo' | 'historyRedo' | null {
  if (matchesKeyboardShortcut(event, 'file-tree-undo')) return 'historyUndo';
  return matchesKeyboardShortcut(event, 'file-tree-redo') ? 'historyRedo' : null;
}

function keepKeyFromTextBehind(event: KeyboardEvent): void {
  if (historyInputType(event) === null) return;
  const keyboard = deepActiveElement();
  if (isEditableKeyboardTarget(keyboard)) return;
  const layer = openLayerAround(keyboard);
  const hasNoText = layer === null ? isOverlayLayerOpen() : !layer.querySelector(TEXT_FIELD);
  if (hasNoText) event.preventDefault();
}

// UPSTREAM(safari@26.6): letters and Backspace go to the text in which the cursor was left while a button or a row has the keyboard.
function keepTypingFromTextBehind(event: InputEvent): void {
  const [text] = event.composedPath();
  const isTyping = !event.inputType.startsWith('history') && !DRAG_AND_DROP.has(event.inputType);
  const keyboard = deepActiveElement();
  if (!isTyping || !(text instanceof Element) || keyboard === null) return;
  const isMeant =
    keyboard.matches(TAKES_TYPING) || containsComposed(keyboard, text) || text.matches(NATIVE_TEXT);
  if (!isMeant) event.preventDefault();
}

function outermostText(node: EventTarget | null): Element | null {
  let outermost: Element | null = null;
  let text = node instanceof Element ? node.closest(RICH_TEXT) : null;
  while (text !== null) {
    outermost = text;
    text = text.parentElement?.closest(RICH_TEXT) ?? null;
  }
  return outermost;
}

// UPSTREAM(firefox@162): outside of a text, Undo and Redo change the text typed in last, also one out of sight, and send no beforeinput.
function giveHistoryKeysToTextInSight(signal: AbortSignal): void {
  const hadKeyboardAt = new WeakMap<Element, number>();
  const noteKeyboard = ({ target, timeStamp }: FocusEvent) => {
    const text = outermostText(target);
    if (text !== null) hadKeyboardAt.set(text, timeStamp);
  };
  const giveKey = (event: KeyboardEvent) => {
    const inputType = event.defaultPrevented ? null : historyInputType(event);
    const keyboard = deepActiveElement();
    if (inputType === null || keyboard?.matches(TAKES_TYPING)) return;
    event.preventDefault();
    let latest: Element | null = null;
    let latestAt = -1;
    for (const text of document.querySelectorAll(RICH_TEXT)) {
      const at = hadKeyboardAt.get(text) ?? -1;
      if (at > latestAt && !isBehind(text, keyboard)) [latest, latestAt] = [text, at];
    }
    latest?.dispatchEvent(
      new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true }),
    );
  };
  const runLast = () => {
    window.removeEventListener('keydown', giveKey);
    window.addEventListener('keydown', giveKey, { signal });
  };
  document.addEventListener('focusin', noteKeyboard, { capture: true, signal });
  window.addEventListener('keydown', runLast, { capture: true, signal });
}

export function installTextHistoryGuard(): () => void {
  const installed = new AbortController();
  const { signal } = installed;
  const { userAgent } = navigator;
  const isSafari = userAgent.includes('AppleWebKit/') && !userAgent.includes('Chrome/');
  document.addEventListener('beforeinput', keepFromTextBehind, { capture: true, signal });
  window.addEventListener('keydown', keepKeyFromTextBehind, { signal });
  if (isSafari)
    document.addEventListener('beforeinput', keepTypingFromTextBehind, { capture: true, signal });
  if (userAgent.includes('Firefox/')) giveHistoryKeysToTextInSight(signal);
  return () => installed.abort();
}
