import { cdp } from 'vitest/browser';
import { browserPoint } from '../../src/test-utils/chromium-touch.test-helper';

interface Offset {
  readonly x: number;
  readonly y: number;
}

function windowPoint(target: Element, offset?: Offset) {
  target.scrollIntoView({
    block: 'nearest',
    inline: offset === undefined ? 'nearest' : 'start',
    behavior: 'instant',
  });
  const box = target.getBoundingClientRect();
  return browserPoint(
    box.left + (offset?.x ?? box.width / 2),
    box.top + (offset?.y ?? box.height / 2),
  );
}

export async function movePointerOnto(target: Element): Promise<void> {
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...windowPoint(target) });
}

export async function clickWithPointer(target: Element, offset?: Offset): Promise<void> {
  const point = windowPoint(target, offset);
  const left = { ...point, button: 'left', clickCount: 1 } as const;
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point });
  await cdp().send('Input.dispatchMouseEvent', { type: 'mousePressed', ...left, buttons: 1 });
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...left, buttons: 0 });
}
