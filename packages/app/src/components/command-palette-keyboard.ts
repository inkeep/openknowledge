import type { KeyboardEvent } from 'react';
import { isImeCompositionKey } from '@/lib/ime-composition';

export function backspaceAtInputStart(event: KeyboardEvent<HTMLInputElement>): boolean {
  if (event.key !== 'Backspace' || isImeCompositionKey(event)) return false;
  const { selectionStart, selectionEnd } = event.currentTarget;
  return selectionStart === 0 && selectionEnd === 0;
}
