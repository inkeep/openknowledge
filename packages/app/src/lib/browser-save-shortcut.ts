import {
  matchesPrimaryModifier,
  type ShortcutPlatform,
  shortcutKey,
} from '@/lib/keyboard-shortcuts';

let installed: (() => void) | null = null;

export function installBrowserSaveShortcutGuard(platform?: ShortcutPlatform): () => void {
  if (typeof window === 'undefined') return () => {};
  if (installed !== null) return installed;
  const controller = new AbortController();
  window.addEventListener(
    'keydown',
    (event: KeyboardEvent) => {
      if (!matchesPrimaryModifier(event, platform) || event.altKey || event.shiftKey) return;
      if (shortcutKey(event) !== 's') return;
      event.preventDefault();
    },
    { capture: true, signal: controller.signal },
  );
  installed = () => {
    controller.abort();
    installed = null;
  };
  return installed;
}
