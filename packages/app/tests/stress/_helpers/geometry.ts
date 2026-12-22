import type { ElementHandle, Locator } from '@playwright/test';

export async function centerOf(target: Locator | ElementHandle): Promise<{ x: number; y: number }> {
  const box = await target.boundingBox();
  if (box === null) throw new Error(`${String(target)} has no layout box`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}
