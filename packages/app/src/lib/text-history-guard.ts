import { isEditableKeyboardTarget } from '@/components/file-tree-path-helpers';
import { panelBesideText } from '@/components/panel-beside-text';
import { containsComposed, deepActiveElement } from '@/lib/focus-return';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { isOverlayLayerOpen, openLayerAround } from '@/lib/overlay-layers';

const TEXT_FIELD = 'input, textarea, [contenteditable="true"]';

function keepFromTextBehind(event: InputEvent): void {
  const [text] = event.composedPath();
  if (!event.inputType.startsWith('history') || !(text instanceof Node)) return;
  const keyboard = deepActiveElement();
  if (containsComposed(text, keyboard)) return;
  const layer = openLayerAround(keyboard);
  const panel = panelBesideText(keyboard);
  const isBehind =
    layer !== null || isOverlayLayerOpen()
      ? !layer?.contains(text)
      : panel !== null && panelBesideText(text) !== panel;
  if (isBehind) event.preventDefault();
}

// UPSTREAM(firefox@162): once a page was put away and shown again, its Undo and Redo change that page without a beforeinput, so only the key can be kept from it.
function keepKeyFromTextBehind(event: KeyboardEvent): void {
  const isHistoryKey =
    matchesKeyboardShortcut(event, 'file-tree-undo') ||
    matchesKeyboardShortcut(event, 'file-tree-redo');
  if (!isHistoryKey) return;
  const keyboard = deepActiveElement();
  if (isEditableKeyboardTarget(keyboard)) return;
  const layer = openLayerAround(keyboard);
  const hasNoText = layer === null ? isOverlayLayerOpen() : !layer.querySelector(TEXT_FIELD);
  if (hasNoText) event.preventDefault();
}

export function installTextHistoryGuard(): () => void {
  document.addEventListener('beforeinput', keepFromTextBehind, true);
  window.addEventListener('keydown', keepKeyFromTextBehind);
  return () => {
    document.removeEventListener('beforeinput', keepFromTextBehind, true);
    window.removeEventListener('keydown', keepKeyFromTextBehind);
  };
}
