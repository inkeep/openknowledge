import { within } from '@testing-library/react';
import { expect, vi } from 'vitest';

export async function expectDialogSays(
  dialog: HTMLElement,
  message: string,
  name = message,
): Promise<void> {
  const said = () => within(dialog).queryByRole('alert')?.textContent;
  await vi.waitUntil(() => said() === message).catch(() => undefined);
  expect.soft(said(), name).toBe(message);
}
