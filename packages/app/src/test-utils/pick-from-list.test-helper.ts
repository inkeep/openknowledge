import { expect } from 'vitest';
import { page, userEvent } from 'vitest/browser';

export async function pickFromList(trigger: HTMLElement, option: string | RegExp): Promise<void> {
  await expect.element(page.getByRole('listbox')).not.toBeInTheDocument();
  await userEvent.click(trigger);
  await userEvent.click(page.getByRole('option', { name: option, exact: true }));
}
