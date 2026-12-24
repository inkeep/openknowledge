import { expect, test } from 'vitest';
import { reserveMeasuredHeight } from './html-preview-reservation';

function frameOf(width: number, reservedHeight = 0) {
  const frame = {
    clientWidth: width,
    get clientHeight() {
      return Math.max(reservedHeight, Number.parseFloat(frame.style.minHeight) || 0);
    },
    style: { minHeight: '' },
  };
  return frame;
}

test('a preview grows past its reserved box, never back down, and never without limit', () => {
  const frame = frameOf(356, 328);
  const measure = reserveMeasuredHeight(frame);
  const heightAfter = (height: number) => {
    measure({ width: 356, height });
    return frame.style.minHeight;
  };

  expect(heightAfter(304.625)).toBe('');
  expect(heightAfter(328)).toBe('');
  expect(heightAfter(419.875)).toBe('420px');
  expect(heightAfter(362.25)).toBe('420px');
  expect(heightAfter(6000)).toBe('5000px');
});

test('a height measured at another page width is forgotten, within one pixel of rounding', () => {
  const frame = frameOf(356);
  const measure = reserveMeasuredHeight(frame);
  const heightAfter = (height: number, width: number) => {
    measure({ width, height });
    return frame.style.minHeight;
  };

  expect(heightAfter(422, 356)).toBe('422px');
  frame.clientWidth = 802;
  expect(heightAfter(313, 802)).toBe('313px');
  expect(heightAfter(422, 356)).toBe('313px');
  frame.clientWidth = 541;
  expect(heightAfter(556, 540)).toBe('556px');
  expect(heightAfter(433, 541)).toBe('433px');
  expect(heightAfter(556, 540)).toBe('433px');
  frame.clientWidth = 640;
  expect(heightAfter(500, 641)).toBe('500px');
});
