import { expect, test } from 'vitest';
import { TYPE_TO_TONE, toneForType } from './clipboard-walker-fallback-palette.ts';

test.each([
  ['warning', TYPE_TO_TONE.warning],
  ['unrecognized', TYPE_TO_TONE.note],
  ['', TYPE_TO_TONE.note],
  ['__proto__', TYPE_TO_TONE.note],
  ['constructor', TYPE_TO_TONE.note],
])('a copied callout of type "%s" gets a tone', (type, tone) => {
  expect(toneForType(type)).toBe(tone);
});
