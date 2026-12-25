import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FileTargetRenameDialog } from './FileTargetRenameDialog';

afterEach(cleanup);

describe('FileTargetRenameDialog', () => {
  test('keeps save disabled for unchanged or invalid names', async () => {
    renderWithI18n(
      <FileTargetRenameDialog
        currentName="notes.md"
        isFolder={false}
        open
        onOpenChange={() => {}}
        onSave={() => {}}
      />,
    );

    const input = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Name' });
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
    expect(save.disabled).toBe(true);

    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    await userEvent.fill(input, 'nested/name.md');
    expect(save.disabled).toBe(true);

    await userEvent.fill(input, 'CON.md');
    expect(save.disabled).toBe(true);
    expect(input).toBeInvalid();
    expect(input).toHaveAccessibleDescription(status.textContent);
    expect(status.textContent).toContain('CON.md');
    await userEvent.fill(input, ' .private ');
    expect(status.textContent).toContain('.private.md');
    expect(input).not.toBeInvalid();
    expect(save.disabled).toBe(false);
    await userEvent.fill(input, 'valid.md');
    expect(status.textContent).toBe('');
    expect(save.disabled).toBe(false);
  });
});
