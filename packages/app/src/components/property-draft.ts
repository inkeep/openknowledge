import { type ChangeEvent, type KeyboardEvent, useState } from 'react';
import { flushSync } from 'react-dom';
import { isImeCompositionKey } from '@/lib/ime-composition';

type TextField = HTMLInputElement | HTMLTextAreaElement;

export function usePropertyDraft(value: string, onCommit: (typed: string) => void) {
  const [typed, setTyped] = useState<string | null>(null);

  return {
    value: typed ?? value,
    onChange: (event: ChangeEvent<TextField>) => setTyped(event.target.value),
    onBlur: () => {
      setTyped(null);
      if (typed !== null && typed !== value) onCommit(typed);
    },
    onKeyDown: (event: KeyboardEvent<TextField>) => {
      if (isImeCompositionKey(event)) return;
      if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        event.currentTarget.blur();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        const field = event.currentTarget;
        flushSync(() => setTyped(null));
        field.blur();
      }
    },
  };
}
