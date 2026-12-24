import { useState } from 'react';
import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { IconPickerInput } from './IconPickerInput';

withAppStylesheet();

function renderIconPicker(firstValue: string) {
  function IconProperty() {
    const [value, setValue] = useState(firstValue);
    return (
      <>
        <label htmlFor="icon">Icon</label>
        <IconPickerInput id="icon" value={value} onChange={setValue} />
      </>
    );
  }
  renderWithI18n(<IconProperty />);
}

const icon = () => page.getByRole('textbox', { name: 'Icon' });
const search = page.getByRole('combobox', { name: 'Search icons...' });

async function openPicker() {
  await page.getByRole('combobox', { name: 'Choose icon' }).click();
  await expect.element(search).toHaveFocus();
}

const option = (name: string) => page.getByRole('option', { name, exact: true });

test('the arrow keys move through the icons, and Enter sets the one reached', async () => {
  renderIconPicker('');
  await openPicker();

  await userEvent.keyboard('{ArrowDown}');
  await expect.element(option('AlertOctagon')).toHaveAttribute('data-highlighted');
  await userEvent.keyboard('{ArrowDown}');
  await expect.element(option('AlertTriangle')).toHaveAttribute('data-highlighted');
  await userEvent.keyboard('{Enter}');

  await expect.element(icon()).toHaveValue('lucide:AlertTriangle');
  await expect.element(search).not.toBeInTheDocument();
});

test('the picker opens on the icon in use, typing finds another, and the icon can be cleared', async () => {
  renderIconPicker('lucide:Info');
  await openPicker();
  await expect.element(option('Info')).toHaveAttribute('data-highlighted');

  await userEvent.keyboard('light');
  await expect.element(option('Info')).not.toBeInTheDocument();
  await userEvent.keyboard('{Enter}');
  await expect.element(icon()).toHaveValue('lucide:Lightbulb');

  await openPicker();
  await option('Clear icon').click();
  await expect.element(icon()).toHaveValue('');
});
