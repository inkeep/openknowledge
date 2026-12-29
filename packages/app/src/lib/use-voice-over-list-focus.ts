import { BROWSER_FAMILIES } from '@inkeep/openknowledge-core/user-agent';
import { type FocusEvent, useRef } from 'react';
import { isMobileBrowser } from './mobile-browser';

export function useVoiceOverListFocus() {
  const entered = useRef(false);
  return ({ target }: FocusEvent<HTMLElement>) => {
    if (entered.current) return;
    entered.current = true;
    const browser = BROWSER_FAMILIES.find(([pattern]) => pattern.test(navigator.userAgent));
    if (browser?.[1] !== 'Safari' || isMobileBrowser(navigator)) return;

    const input = new AbortController();
    const cancel = () => input.abort();
    for (const type of ['beforeinput', 'compositionstart', 'keydown', 'pointerdown', 'blur']) {
      target.addEventListener(type, cancel, { signal: input.signal });
    }
    setTimeout(() => {
      if (input.signal.aborted) return;
      cancel();
      if (document.activeElement !== target) return;
      if (target instanceof HTMLInputElement ? target.value : target.textContent) return;
      target.blur();
      if (document.activeElement === document.body) target.focus({ preventScroll: true });
    }, 0);
  };
}
