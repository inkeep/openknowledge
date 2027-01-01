import {
  createContext,
  type ReactNode,
  use,
  useEffectEvent,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import type { EditorPaneId } from '@/editor/editor-panes';

type LayoutHolder = HTMLElement | EditorPaneId;

interface HeldLayout {
  holders: ReadonlyMap<LayoutHolder, number>;
  panel: ReactNode;
  togglePresent: boolean;
}

export const BeginPageActionContext = createContext<((holder: LayoutHolder) => () => void) | null>(
  null,
);
export const PageActionPopupContext = createContext<(() => (() => void) | undefined) | null>(null);

function useShownLayout(layout: Omit<HeldLayout, 'holders'>) {
  const shown = useRef(layout);
  useInsertionEffect(() => {
    shown.current = layout;
  });
  return shown;
}

export function usePageActionLayout(panel: ReactNode, togglePresent: boolean) {
  const [held, setHeld] = useState<HeldLayout | null>(null);
  const shown = useShownLayout({ panel, togglePresent });
  const [begin] = useState(() => (holder: LayoutHolder) => {
    const layout = shown.current;
    setHeld((previous) => {
      const holders = new Map(previous?.holders);
      holders.set(holder, (holders.get(holder) ?? 0) + 1);
      return { ...layout, ...previous, holders };
    });
    return () =>
      setHeld((previous) => {
        if (!previous) return null;
        const holders = new Map(previous.holders);
        const count = holders.get(holder);
        if (count === undefined) return previous;
        if (count === 1) holders.delete(holder);
        else holders.set(holder, count - 1);
        return holders.size ? { ...previous, holders } : null;
      });
  });
  return { begin, held };
}

export function usePageActionPopup(open: boolean) {
  const begin = use(PageActionPopupContext);
  const acquire = useEffectEvent(() => begin?.());
  useLayoutEffect(() => {
    if (open) return acquire();
  }, [open]);
}

export function useAnchoredPageActionPopup() {
  const [open, setOpen] = useState(false);
  const [settled, setSettled] = useState(true);
  const shown = open || !settled;
  usePageActionPopup(shown);
  return {
    open,
    shown,
    onOpenChange(next: boolean) {
      setOpen(next);
      setSettled(false);
    },
    onOpenChangeComplete() {
      setSettled(true);
    },
  };
}
