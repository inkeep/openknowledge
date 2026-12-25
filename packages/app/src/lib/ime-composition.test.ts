import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { expect, test } from 'vitest';
import { isImeCompositionKey, isNativeImeCompositionKey } from './ime-composition.ts';

test.each([
  ['an Enter while a composition is active', { isComposing: true, keyCode: 13 }, true],
  ["Safari's confirming Enter", { isComposing: false, keyCode: 229 }, true],
  ['an ordinary Enter', { isComposing: false, keyCode: 13 }, false],
])('%s', (_name, key, composing) => {
  const native = key as KeyboardEvent;
  const event: Pick<ReactKeyboardEvent, 'keyCode' | 'nativeEvent'> = {
    ...key,
    nativeEvent: native,
  };
  expect(isNativeImeCompositionKey(native)).toBe(composing);
  expect(isImeCompositionKey(event as ReactKeyboardEvent)).toBe(composing);
});
