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

export async function tapElementCenter(element: Element, whilePressed?: () => Promise<void>) {
  const point = centerOf(element);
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
