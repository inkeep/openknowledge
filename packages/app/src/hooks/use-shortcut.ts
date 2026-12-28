import { useEffectEvent, useLayoutEffect } from 'react';
import { type KeyboardShortcutId, matchesRendererShortcut } from '@/lib/keyboard-shortcuts';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';

type Shortcut = KeyboardShortcutId | ((event: KeyboardEvent) => boolean);

interface ShortcutOptions {
  readonly enabled?: boolean;
  readonly capture?: boolean;
  readonly ignoreOverlays?: boolean;
}

function isPressed(shortcut: Shortcut, event: KeyboardEvent): boolean {
  return typeof shortcut === 'function'
    ? shortcut(event)
    : matchesRendererShortcut(event, shortcut, window.okDesktop != null);
}

export function useShortcut(
  shortcut: Shortcut,
  run: () => void,
  { enabled = true, capture = false, ignoreOverlays = false }: ShortcutOptions = {},
): void {
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (!isPressed(shortcut, event)) return;
    if (!ignoreOverlays && isOverlayLayerOpen()) return;
    event.preventDefault();
    run();
  });
  useLayoutEffect(() => {
    if (!enabled) return;
    window.addEventListener('keydown', onKeyDown, { capture });
    return () => window.removeEventListener('keydown', onKeyDown, { capture });
  }, [enabled, capture]);
}

export function usePaletteShortcut(open: boolean, onOpenChange: (open: boolean) => void): void {
  useShortcut(
    'command-palette',
    () => {
      if (open || !isOverlayLayerOpen()) onOpenChange(!open);
    },
    { ignoreOverlays: true },
  );
}
