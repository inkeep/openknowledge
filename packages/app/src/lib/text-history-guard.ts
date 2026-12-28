import { panelBesideText } from '@/components/panel-beside-text';
import { containsComposed, deepActiveElement } from '@/lib/focus-return';
import { isOverlayLayerOpen, openLayerAround } from '@/lib/overlay-layers';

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

export function installTextHistoryGuard(): () => void {
  document.addEventListener('beforeinput', keepFromTextBehind, true);
  return () => document.removeEventListener('beforeinput', keepFromTextBehind, true);
}
