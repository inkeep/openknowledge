import { assert } from 'vitest';
import { page, userEvent } from 'vitest/browser';

export async function pressBeside(slot: 'alert-dialog-overlay' | 'dialog-overlay'): Promise<void> {
  const backdrop = document.querySelector(`[data-slot="${slot}"]`);
  assert(backdrop !== null);
  await userEvent.click(page.elementLocator(backdrop), { position: { x: 5, y: 5 } });
}
