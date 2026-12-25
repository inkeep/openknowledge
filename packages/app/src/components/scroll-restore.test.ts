import { expect, test } from 'vitest';
import {
  clampTargetToContent,
  computeRestoreTarget,
  hasLandedAt,
  hasRestoreRunway,
  isExternalScroll,
  measureAnchor,
  measureContentExtent,
  shouldRecordScrollPosition,
} from './scroll-restore';

function box({ top = 0, bottom = 0, rects = 1, scrollTop = 0 }) {
  return {
    scrollTop,
    getClientRects: () => ({ length: rects }),
    getBoundingClientRect: () => ({ top, bottom }),
  } as unknown as HTMLElement;
}

const laidOut = { kind: 'measured', contentPos: 1236 } as const;
const hidden = { kind: 'unmeasurable' } as const;
const absent = { kind: 'absent' } as const;

test('the start of the text is measured only while it is laid out', () => {
  const container = box({ top: 56, scrollTop: 1200 });
  expect(measureAnchor(container, box({ top: 92 }))).toEqual(laidOut);
  expect(measureAnchor(container, box({ rects: 0 }))).toEqual(hidden);
  expect(measureAnchor(container, null)).toEqual(absent);
  expect(measureAnchor(container, undefined)).toEqual(absent);
  expect([laidOut, hidden, absent].map(shouldRecordScrollPosition)).toEqual([true, false, true]);
});

test.for([
  { saved: 'only a scroll position', offset: null, anchor: laidOut, target: 1200 },
  { saved: 'only a scroll position', offset: null, anchor: hidden, target: 1200 },
  { saved: 'only a scroll position', offset: null, anchor: absent, target: 1200 },
  { saved: 'a place in the text', offset: 774, anchor: laidOut, target: 2010 },
  { saved: 'the start of the text', offset: 0, anchor: laidOut, target: 1236 },
  { saved: 'a place in the text', offset: 774, anchor: hidden, target: null },
  { saved: 'the start of the text', offset: 0, anchor: hidden, target: null },
  { saved: 'a place in the text', offset: 774, anchor: absent, target: 1200 },
])('$saved with the text $anchor.kind restores to $target', ({ offset, anchor, target }) => {
  expect(computeRestoreTarget(1200, offset, anchor)).toBe(target);
});

test('the content ends at its lowest laid-out surface, whatever the scroll height says', () => {
  const extentOf = (...surfaces: Element[]) =>
    measureContentExtent({
      ...box({ top: 56, scrollTop: 1000 }),
      scrollHeight: 38_944,
      querySelectorAll: () => surfaces,
    } as unknown as HTMLElement);
  const nested = {
    ...box({ bottom: 99_999 }),
    parentElement: { closest: () => ({}) },
  } as unknown as Element;

  expect(extentOf()).toBeNull();
  expect(extentOf(box({ rects: 0 }))).toBeNull();
  expect(extentOf(box({ bottom: 400 }), box({ bottom: 5000 }), box({ bottom: 10 }), nested)).toBe(
    5944,
  );
  expect(extentOf(box({ bottom: 10 }), box({ bottom: 5000, rects: 0 }))).toBe(954);
});

test.for([
  { target: 1200, contentBottom: 48_046, clamped: 1200 },
  { target: 0, contentBottom: 48_046, clamped: 0 },
  { target: 9501, contentBottom: 10_132, clamped: 9501 },
  { target: 38_313, contentBottom: 10_132, clamped: 9501 },
  { target: 38_313, contentBottom: 447, clamped: 0 },
  { target: 38_313, contentBottom: null, clamped: 38_313 },
])(
  'a target of $target in content that ends at $contentBottom becomes $clamped',
  ({ target, contentBottom, clamped }) => {
    expect(clampTargetToContent(target, contentBottom, 631)).toBe(clamped);
  },
);

test.for([
  { target: 9501, contentBottom: 10_132, scrollHeight: 10_132, runway: true },
  { target: 10_132, contentBottom: 10_132, scrollHeight: 10_132, runway: false },
  { target: 38_313, contentBottom: 10_132, scrollHeight: 38_944, runway: false },
  { target: 1200, contentBottom: null, scrollHeight: 5000, runway: true },
  { target: 1200, contentBottom: null, scrollHeight: 900, runway: false },
])(
  'content to $contentBottom of $scrollHeight reaches a target of $target: $runway',
  ({ target, contentBottom, scrollHeight, runway }) => {
    expect(hasRestoreRunway(target, contentBottom, scrollHeight)).toBe(runway);
  },
);

test.for([
  { from: 1200, to: 1200, external: false, landed: true },
  { from: 1200, to: 1201, external: false, landed: true },
  { from: 1200, to: 1201.001, external: true, landed: false },
  { from: 0, to: 400, external: true, landed: false },
  { from: 1200, to: 1199, external: false, landed: true },
  { from: 1200, to: 1198.9, external: false, landed: false },
  { from: 1330, to: 0, external: false, landed: false },
])(
  'a move from $from to $to is by someone else: $external, still in place: $landed',
  ({ from, to, external, landed }) => {
    expect(isExternalScroll(from, to)).toBe(external);
    expect(hasLandedAt(to, from)).toBe(landed);
  },
);
