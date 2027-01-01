import type { Dialog } from '@base-ui/react/dialog';
import { useRef } from 'react';
import { canReturnFocusFrom } from '@/lib/focus-return';

type PopupFocus = Pick<Dialog.Popup.Props, 'ref' | 'finalFocus'>;

export function usePopupFocus({ ref, finalFocus }: PopupFocus): PopupFocus {
  const local = useRef<HTMLDivElement>(null);
  if (finalFocus === undefined || typeof finalFocus === 'boolean') return { ref, finalFocus };

  const popup = typeof ref === 'function' ? local : (ref ?? local);
  return {
    ref:
      typeof ref === 'function'
        ? (node) => {
            local.current = node;
            const cleanup = ref(node);
            if (cleanup)
              return () => {
                local.current = null;
                cleanup();
              };
          }
        : popup,
    finalFocus(type) {
      if (!canReturnFocusFrom(popup.current)) return false;
      return typeof finalFocus === 'function' ? finalFocus(type) : finalFocus.current;
    },
  };
}
