import { expect, onTestFinished } from 'vitest';
import { cdp } from 'vitest/browser';

export function browserPoint(x: number, y: number) {
  const frame = window.frameElement?.getBoundingClientRect();
  if (!frame) throw new Error('The browser test frame has no host element');
  const scale = frame.width / innerWidth;
  return { x: frame.left + scale * x, y: frame.top + scale * y };
}

export function centerOf(element: Element) {
  const box = element.getBoundingClientRect();
  return browserPoint(box.left + box.width / 2, box.top + box.height / 2);
}

const REPEATED_TAP_MS = 400;
let lastRelease = 0;

export async function tapAt(point: { x: number; y: number }, taps = 1) {
  const wait = lastRelease + REPEATED_TAP_MS - Date.now();
  if (wait >= 0) await new Promise((resolve) => setTimeout(resolve, wait + 1));
  const start = Date.now();
  lastRelease = start + (taps - 1) * 100 + 20;
  const send = (type: 'touchStart' | 'touchEnd', at: number) =>
    cdp().send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchStart' ? [point] : [],
      timestamp: at / 1000,
    });
  await Promise.all(
    Array.from({ length: taps }, (_, tap) => start + tap * 100).flatMap((at) => [
      send('touchStart', at),
      send('touchEnd', at + 20),
    ]),
  );
}

export async function tapElementCenter(element: Element, whilePressed?: () => Promise<void>) {
  const point = centerOf(element);
  if (whilePressed === undefined) return tapAt(point);
  await cdp().send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  try {
    await whilePressed();
  } finally {
    await cdp().send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    lastRelease = Date.now();
  }
}

export async function startForcingStyles(): Promise<void> {
  await cdp().send('DOM.enable');
  await cdp().send('CSS.enable');
  onTestFinished(async () => {
    await cdp().send('CSS.disable');
    await cdp().send('DOM.disable');
  });
}

export async function leaveHoverOn(row: Element): Promise<void> {
  const chromium = cdp();
  await chromium.send('DOM.getDocument', { depth: 0 });
  const { x, y } = centerOf(row);
  const { backendNodeId } = await chromium.send('DOM.getNodeForLocation', {
    x: Math.round(x),
    y: Math.round(y),
  });
  const { object } = await chromium.send('DOM.resolveNode', { backendNodeId });
  const { result } = await chromium.send('Runtime.callFunctionOn', {
    objectId: object.objectId,
    functionDeclaration: 'function () { return this.closest(\'[role="treeitem"]\'); }',
  });
  if (result.objectId === undefined) throw new Error('No row lies under the touch point');
  const { nodeId } = await chromium.send('DOM.requestNode', { objectId: result.objectId });
  await chromium.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
  expect(row.matches(':hover')).toBe(true);
}
