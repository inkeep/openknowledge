import { cdp } from 'vitest/browser';

export function browserPoint(x: number, y: number) {
  const frame = window.frameElement?.getBoundingClientRect();
  if (!frame) throw new Error('The browser test frame has no host element');
  const scale = frame.width / innerWidth;
  return { x: frame.left + scale * x, y: frame.top + scale * y };
}

export async function tapElementCenter(element: Element, whilePressed?: () => Promise<void>) {
  const box = element.getBoundingClientRect();
  const point = browserPoint(box.left + box.width / 2, box.top + box.height / 2);
  const press = () =>
    cdp().send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  const release = () =>
    cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  if (whilePressed === undefined) {
    await Promise.all([press(), release()]);
    return;
  }
  await press();
  try {
    await whilePressed();
  } finally {
    await release();
  }
}
