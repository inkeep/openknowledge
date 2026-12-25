import { expect, onTestFinished, test } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import {
  getLastPointerPosition,
  installPointerPositionTracker,
  type PointerPosition,
} from './pointer-position';

test('knows where the pointer is once it moves, also as it crosses elements, until it leaves the window', async () => {
  await commands.parkPointerOutsideViewport();
  onTestFinished(() => commands.parkPointerOutsideViewport());
  const target = document.createElement('div');
  target.style.cssText = 'position: fixed; inset: 0 auto 0 0; width: 160px;';
  document.body.append(target);
  onTestFinished(() => target.remove());
  onTestFinished(installPointerPositionTracker());
  expect(getLastPointerPosition()).toBeNull();

  const whileCrossing: (PointerPosition | null)[] = [];
  const listening = new AbortController();
  onTestFinished(() => listening.abort());
  window.addEventListener(
    'pointerout',
    (event) => {
      if (event.target === target && event.relatedTarget !== null)
        whileCrossing.push(getLastPointerPosition());
    },
    { signal: listening.signal },
  );

  await userEvent.pointer({ coords: { x: 120, y: 48 } });
  expect(getLastPointerPosition()).toEqual({ x: 120, y: 48 });

  await userEvent.pointer({ coords: { x: 200, y: 90 } });
  expect(whileCrossing).toEqual([{ x: 120, y: 48 }]);
  expect(getLastPointerPosition()).toEqual({ x: 200, y: 90 });

  await commands.parkPointerOutsideViewport();
  expect(getLastPointerPosition()).toBeNull();
});
