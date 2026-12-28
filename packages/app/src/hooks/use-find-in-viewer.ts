import { type RefObject, useEffect, useState } from 'react';
import { isEditableShortcutTarget, shortcutKey } from '@/lib/keyboard-shortcuts';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';

export function useFindInViewer(rootRef: RefObject<HTMLElement | null>): {
  findOpen: boolean;
  setFindOpen: (open: boolean) => void;
} {
  const [findOpen, setFindOpen] = useState(false);
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || shortcutKey(e) !== 'f') return;
      const root = rootRef.current;
      if (root === null || isOverlayLayerOpen()) return;
      const target = e.target;
      if (target instanceof Node && !root.contains(target) && isEditableShortcutTarget(target)) {
        return;
      }
      e.preventDefault();
      setFindOpen(true);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [rootRef]);
  return { findOpen, setFindOpen };
}
