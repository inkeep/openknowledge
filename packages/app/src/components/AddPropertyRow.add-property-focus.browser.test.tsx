import type { FrontmatterType, FrontmatterValue } from '@inkeep/openknowledge-core';
import { useState } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { type AddDraft, AddPropertyRow } from './FrontmatterRow';
import { defaultValueForType } from './PropertyWidgets';

const typeChoices = [
  ['text', 'Text'],
  ['number', 'Number'],
  ['boolean', 'Checkbox'],
  ['date', 'Date'],
  ['list', 'List'],
] satisfies Array<[FrontmatterType, string]>;

const nameInput = page.getByTestId('add-property-name-input');
const addButton = page.getByRole('button', { name: 'Add', exact: true });
const typePicker = page.getByTestId('type-icon-button');

withAppStylesheet();

function PropertyPanelHarness({
  initialDraft,
  onCommit,
  onCancel,
}: {
  initialDraft: AddDraft;
  onCommit: (valueOverride?: FrontmatterValue | null) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initialDraft);
  return (
    <AddPropertyRow
      draft={draft}
      onChangeName={(name) => setDraft((p) => ({ ...p, name, error: null }))}
      onChangeType={(type) => {
        setDraft((p) => ({ ...p, type, value: defaultValueForType(type), error: null }));
      }}
      onChangeValue={(value) => setDraft((p) => ({ ...p, value }))}
      onCommit={onCommit}
      onCancel={onCancel}
    />
  );
}

function renderRow(overrides: Partial<AddDraft> = {}) {
  const onCommit = vi.fn<(valueOverride?: FrontmatterValue | null) => void>();
  const onCancel = vi.fn();
  renderWithI18n(
    <PropertyPanelHarness
      initialDraft={{ name: '', type: 'text', value: '', error: null, ...overrides }}
      onCommit={onCommit}
      onCancel={onCancel}
    />,
  );
  return { onCommit, onCancel };
}

test.each([1280, 240])(
  'the Spanish name hint and a date fit in a row %i px wide',
  async (width) => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(width, 800);
    onTestFinished(() => dynamicActivate('en'));
    await dynamicActivate('es');
    renderRow({ type: 'date', value: '2026-12-30' });

    const context = document.createElement('canvas').getContext('2d');
    expect.assert(context);
    const spare = async (input: Element, text: string, pseudo?: string) => {
      const { font } = getComputedStyle(input, pseudo);
      await document.fonts.load(font, text);
      context.font = font;
      const { paddingLeft, paddingRight, borderLeftWidth, borderRightWidth } =
        getComputedStyle(input);
      const inset = [paddingLeft, paddingRight, borderLeftWidth, borderRightWidth].map(parseFloat);
      const available = input.getBoundingClientRect().width - inset.reduce((sum, n) => sum + n, 0);
      return available - context.measureText(text).width;
    };
    const hint = 'Nombre de la propiedad';
    expect(
      await spare(page.getByPlaceholder(hint).element(), hint, '::placeholder'),
    ).toBeGreaterThanOrEqual(0);
    const date = page.getByTestId('date-widget').getByRole('textbox').element();
    expect.assert(date instanceof HTMLInputElement);
    expect(date.value).toContain('2026');
    expect(await spare(date, date.value)).toBeGreaterThanOrEqual(0);
  },
);

describe('AddPropertyRow — typing target stays focused after type change (PropertyPanel consumer)', () => {
  test('after picking each type, the next keystrokes reach the name input', async () => {
    renderRow();
    expect(typePicker.element()).toHaveAccessibleName(/^New property type:/);
    await expect
      .element(page.getByTestId('text-widget'))
      .toHaveAccessibleName('New property value');
    for (const [picked, [type, label]] of typeChoices.entries()) {
      await expect.element(nameInput).toHaveFocus();
      await typePicker.click();
      await page.getByRole('menuitemradio', { name: label, exact: true }).click();

      await expect.element(typePicker).toHaveAttribute('data-type', type);
      await expect.element(page.getByTestId('type-picker-menu')).not.toBeInTheDocument();
      await expect.element(nameInput).toHaveFocus();
      await userEvent.keyboard('n');
      const name = 'n'.repeat(picked + 1);
      await expect.element(nameInput).toHaveValue(name);
      const role = type === 'number' ? 'spinbutton' : type === 'boolean' ? 'checkbox' : 'textbox';
      await expect
        .element(page.getByRole(role, { name: `${name} value`, exact: true }))
        .toBeVisible();
      expect(typePicker.element()).toHaveAccessibleName(`${name} type: ${label}. Click to change.`);
    }
  });
});

describe('AddPropertyRow — value-channel ADD gates on non-empty name AND value', () => {
  test('disabled until the value is there, before and after a name is typed', async () => {
    renderRow();
    await expect.element(addButton).toBeDisabled();
    await expect.element(nameInput).toHaveFocus();
    await userEvent.keyboard('my_prop');
    await expect.element(nameInput).toHaveValue('my_prop');
    await expect.element(addButton).toBeDisabled();
  });

  test('enabled when value is `false` (boolean) — false is a valid stored value', async () => {
    renderRow({ name: 'my_flag', type: 'boolean', value: false });
    await expect.element(addButton).toBeEnabled();
  });

  test('follows a list as an entry is typed, added and taken out again', async () => {
    renderRow({ name: 'labels', type: 'list', value: [] });
    const entry = page.getByTestId('list-chip-input');
    const added = page.getByTestId('list-chip');
    await expect.element(nameInput).toHaveFocus();
    await entry.click();
    await userEvent.keyboard('   ');
    await expect.element(entry).toHaveValue('   ');
    await expect.element(addButton).toBeDisabled();
    await userEvent.keyboard('a');
    await expect.element(addButton).toBeEnabled();
    await userEvent.keyboard('{Enter}');
    await expect.element(added).toBeVisible();
    await expect.element(addButton).toBeEnabled();
    await userEvent.keyboard('{Backspace}');
    await expect.element(added).not.toBeInTheDocument();
    await expect.element(addButton).toBeDisabled();
  });

  test('one click on Add saves a text value of only spaces', async () => {
    const { onCommit } = renderRow({ name: 'separator' });
    const value = page.getByTestId('text-widget');
    await expect.element(nameInput).toHaveFocus();
    await value.fill('   ');
    await expect.element(value).toHaveFocus();
    await expect.element(addButton).toBeEnabled();
    await addButton.click();
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  test('Enter in the VALUE field commits the property (number) with the typed value', async () => {
    const { onCommit } = renderRow({ name: 'count', type: 'number', value: 0 });
    await expect.element(addButton).toBeEnabled();
    const input = page.getByTestId('number-widget');
    await input.fill('42');
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onCommit.mock.calls).toEqual([[42]]);
  });

  test('stepping up from an empty number enables Add', async () => {
    renderRow({ name: 'cost', type: 'number', value: 0 });
    const input = page.getByRole('spinbutton');
    await userEvent.clear(input);
    await nameInput.click();
    expect(addButton.element()).toBeDisabled();

    await input.click();
    await userEvent.keyboard('{ArrowUp}');
    expect(input.element()).toHaveValue('1');
    expect(addButton.element()).toBeEnabled();
  });

  test('a rejected number blocks Add until the value is corrected', async () => {
    const { onCommit } = renderRow({ name: 'cost', type: 'number', value: 0 });
    const input = page.getByRole('spinbutton');
    await userEvent.clear(input);
    await userEvent.keyboard('3 or 4');
    await userEvent.keyboard('{Enter}');
    expect(input.element()).toHaveValue('3 or 4');
    expect(input.element()).toBeInvalid();
    expect(addButton.element()).toBeDisabled();
    expect(onCommit).not.toHaveBeenCalled();

    await input.fill('−3,25');
    await userEvent.keyboard('{Enter}');
    expect(onCommit.mock.calls).toEqual([[-3.25]]);
  });

  test('Enter in the VALUE field commits the property (date) with a valid parsed date', async () => {
    const { onCommit } = renderRow({ name: 'due', type: 'date', value: '2026-01-15' });
    const input = page.getByTestId('date-widget').getByRole('textbox');
    await input.fill('Jan 20, 2026');
    await expect.element(input).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    expect(onCommit.mock.calls).toEqual([['2026-01-20']]);
  });

  test('Enter in the VALUE field with an INVALID date does not commit (no silent onSubmit(undefined))', async () => {
    const { onCommit } = renderRow({ name: 'due', type: 'date', value: '2026-01-15' });
    const input = page.getByTestId('date-widget').getByRole('textbox');
    await input.fill('not-a-date');
    await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue('not-a-date');
    await userEvent.keyboard('{Enter}');
    expect(onCommit).not.toHaveBeenCalled();
  });

  test('a rejected date keeps Add from saving the default date', async () => {
    const { onCommit } = renderRow({ name: 'due', type: 'date', value: '2026-01-15' });
    const input = page.getByTestId('date-widget').getByRole('textbox');

    await input.fill('tomorrow');
    await userEvent.keyboard('{Enter}');
    await nameInput.click();

    expect(input.element()).toHaveValue('tomorrow');
    expect(input.element()).toBeInvalid();
    expect(addButton.element()).toBeDisabled();
    await input.fill('16 April 2026');
    await userEvent.keyboard('{Enter}');
    expect(onCommit.mock.calls).toEqual([['2026-04-16']]);
  });

  test('Add clicked on a mistake saves nothing, and Escape brings back the date before it', async () => {
    const { onCommit } = renderRow({ name: 'due', type: 'date', value: '2026-01-15' });
    const input = page.getByTestId('date-widget').getByRole('textbox');

    await input.fill('tomorrow');
    await addButton.click();
    await expect.element(addButton).toBeDisabled();
    expect(input.element()).toHaveValue('tomorrow');
    expect(onCommit).not.toHaveBeenCalled();

    await input.fill('next week');
    await nameInput.click();
    await input.click();
    await userEvent.keyboard('{Escape}');
    await expect.element(input).toHaveValue('Jan 15, 2026');
    await expect.element(addButton).toBeEnabled();
  });

  test('the button and calendar use the latest name of the new date', async () => {
    renderRow({ name: 'Start', type: 'date', value: '2026-01-15' });
    await nameInput.fill('End');
    const picker = page.getByTestId('date-widget').getByRole('button');
    expect(picker.element()).toHaveAccessibleName('Open date picker for End');
    await picker.click();
    await expect.element(page.getByRole('dialog')).toHaveAccessibleName('End');
  });

  test.each([
    ['Tab', () => userEvent.keyboard('{Tab}')],
    ['Enter', () => userEvent.keyboard('{Enter}')],
    [
      'a click elsewhere and back',
      async () => {
        await nameInput.click();
        await page.getByTestId('date-widget').getByRole('textbox').click();
      },
    ],
  ])(
    'after a mistake and %s, the calendar still opens at the month of the date before it',
    async (_, leave) => {
      renderRow({ name: 'due', type: 'date', value: '2026-01-15' });
      const date = page.getByTestId('date-widget');

      await date.getByRole('textbox').fill('1/32/26');
      await leave();
      await date.getByRole('button').click();

      await expect
        .element(page.getByRole('grid', { name: 'January 2026', exact: true }))
        .toBeVisible();
    },
  );

  test('a mistake that you empty stays empty after Escape', async () => {
    renderRow({ name: 'due', type: 'date', value: '2026-01-15' });
    const input = page.getByTestId('date-widget').getByRole('textbox');

    await input.fill('tomorrow');
    await nameInput.click();
    expect(input.element()).toBeInvalid();
    await input.fill('');
    await nameInput.click();
    await input.click();
    await userEvent.keyboard('{Escape}');

    expect(input.element()).not.toHaveFocus();
    expect(input.element()).toHaveValue('');
    expect(addButton.element()).toBeDisabled();
  });

  test('Enter-key path bypasses the button gate — consumer must hold the line', async () => {
    const { onCommit, onCancel } = renderRow();
    await expect.element(nameInput).toHaveFocus();
    await userEvent.keyboard('my_prop');
    await expect.element(nameInput).toHaveValue('my_prop');
    await expect.element(addButton).toBeDisabled();
    await userEvent.keyboard('{Enter}');
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });
});
