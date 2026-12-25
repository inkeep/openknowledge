import { expect, onTestFinished, test } from 'vitest';

test('a class that only a test outside src spells has a rule in the sheet of the suite', () => {
  const box = document.createElement('div');
  box.className = 'w-[173px]';
  document.body.append(box);
  onTestFinished(() => box.remove());
  expect(getComputedStyle(box).width).toBe('173px');
});
