import type { ElementHandle, Locator } from '@playwright/test';

export async function centerOf(target: Locator | ElementHandle): Promise<{ x: number; y: number }> {
  const box = await target.boundingBox();
  if (box === null) throw new Error(`${String(target)} has no layout box`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

export function ownsItsCentre(target: Locator): Promise<boolean> {
  return target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return hit != null && element.contains(hit);
  });
}

export function caretVisible(editor: Locator) {
  return editor.evaluate((element) => {
    const selection = window.getSelection();
    if (!selection?.isCollapsed || !element.contains(selection.anchorNode)) return false;
    const viewport = window.visualViewport;
    if (!viewport) throw new Error('No visual viewport');
    const box = selection.getRangeAt(0).getBoundingClientRect();
    return [box.top + 1, box.bottom - 1].every(
      (y) =>
        y >= viewport.offsetTop &&
        y <= viewport.offsetTop + viewport.height &&
        element.contains(document.elementFromPoint(box.x, y)),
    );
  });
}
