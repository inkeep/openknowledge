import { expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';

let entryPress: PointerEvent | undefined;
function recordPress(event: PointerEvent) {
  entryPress = event;
}

window.parent.addEventListener('pointerdown', recordPress, true);
try {
  await userEvent.pointer(['[MouseLeft>]', '[/MouseLeft]']);
} finally {
  window.parent.removeEventListener('pointerdown', recordPress, true);
}

test('the physical pointer is outside the outer viewport when the file is imported', () => {
  expect(entryPress).toMatchObject({ isTrusted: true, clientX: -1, clientY: -1 });
});
