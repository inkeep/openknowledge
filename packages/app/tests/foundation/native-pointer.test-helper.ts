import { expect, onTestFinished } from 'vitest';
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

export async function pressPointerOn(
  target: Element,
  button: 'left' | 'middle' = 'left',
  modifiers = 0,
  wait?: { readonly timeout: number },
): Promise<(over?: Element) => Promise<void>> {
  await expect
    .poll(async () => {
      await movePointerOnto(target);
      return target.matches(':hover');
    }, wait)
    .toBe(true);
  const press = { ...windowPoint(target), button, modifiers, clickCount: 1 } as const;
  let held = true;
  const release = async (over?: Element) => {
    if (!held) return;
    held = false;
    await cdp().send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      ...press,
      ...(over && windowPoint(over)),
      buttons: 0,
    });
  };
  onTestFinished(() => release());
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    ...press,
    buttons: button === 'left' ? 1 : 4,
  });
  return release;
}

interface ViewportPoint {
  readonly clientX: number;
  readonly clientY: number;
}

export async function dragPointer(
  press: ViewportPoint,
  ...moves: readonly [ViewportPoint, ...ViewportPoint[]]
): Promise<void> {
  const left = { button: 'left', clickCount: 1 } as const;
  const start = browserPoint(press.clientX, press.clientY);
  await cdp().send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start });
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    ...start,
    ...left,
    buttons: 1,
  });
  let end = start;
  for (const move of moves) {
    end = browserPoint(move.clientX, move.clientY);
    await cdp().send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      ...end,
      ...left,
      buttons: 1,
    });
  }
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    ...end,
    ...left,
    buttons: 0,
  });
}

export async function moveHeldPointer(to: ViewportPoint): Promise<void> {
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    ...browserPoint(to.clientX, to.clientY),
    button: 'left',
    buttons: 1,
  });
}

const DRAG_START = { timeout: 10_000, message: 'the browser began no drag' };

export async function dragPressedBlockTo(press: ViewportPoint, drop: ViewportPoint): Promise<void> {
  let hasDragBegun = false;
  const onDragOver = () => {
    hasDragBegun = true;
  };
  document.addEventListener('dragover', onDragOver, { once: true, capture: true });
  await moveHeldPointer({ ...press, clientX: press.clientX + 3 });
  await moveHeldPointer({ ...press, clientX: press.clientX + 6 });
  await expect
    .poll(async () => {
      await moveHeldPointer(drop);
      return hasDragBegun;
    }, DRAG_START)
    .toBe(true);
  await cdp().send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    ...browserPoint(drop.clientX, drop.clientY),
    button: 'left',
    clickCount: 1,
    buttons: 0,
  });
}
