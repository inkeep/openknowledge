import { act, fireEvent } from '@testing-library/react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { button, openProperties } from './property-panel.test-helper';

const SOURCE = '---\ntitle: Page\nmeta:\n  version: 1\n---\n';

async function openAddRow(form: 'panel' | 'nested', parent = 'meta') {
  await button(page, form === 'panel' ? 'Add property' : `Add property to ${parent}`).click();
}

function addRow(index = 0) {
  return page.getByTestId('add-property-row').nth(index);
}

async function startDraft(
  form: 'panel' | 'nested',
  typeLabel: string,
  role: 'spinbutton' | 'textbox',
) {
  await openAddRow(form);
  const name = page.getByRole('textbox', { name: 'New property name', exact: true });
  await userEvent.type(name, 'due');
  await userEvent.click(page.getByRole('button', { name: 'due type: Text. Click to change.' }));
  await userEvent.click(page.getByRole('menuitemradio', { name: typeLabel }));
  await expect.element(name).toHaveFocus();
  const value = page.getByRole(role, { name: 'due value', exact: true });
  await userEvent.clear(value);
  await expect.element(value).toHaveFocus();
  return { name, value };
}

function describedText(element: Element): string | null {
  const ids = element.getAttribute('aria-describedby')?.split(' ') ?? [];
  return ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' ') || null;
}

const cases = [
  ['panel', 'Number', 'spinbutton', '0', 0],
  ['nested', 'Number', 'spinbutton', '0', 0],
  ['panel', 'Date', 'textbox', '2026-12-01', '2026-12-01'],
  ['nested', 'Date', 'textbox', '2026-12-01', '2026-12-01'],
] as const;

describe('a new property whose value you clear', () => {
  test.each(cases)(
    'in the %s form, a cleared %s stays empty and marks the value field until a value is typed',
    async (form, typeLabel, role, typed, saved) => {
      const { properties: fileMap } = openProperties(SOURCE);
      const before = fileMap();
      const { name, value } = await startDraft(form, typeLabel, role);
      await userEvent.keyboard('{Enter}');

      await expect.element(page.getByText('Value is required')).toBeVisible();
      await expect.element(value).toHaveAttribute('aria-invalid', 'true');
      await expect.element(name).not.toHaveAttribute('aria-invalid');

      await userEvent.click(name);
      await expect.element(value).toHaveValue('');
      await expect.element(page.getByTestId('add-property-commit')).toBeDisabled();
      await userEvent.keyboard('{Enter}');
      await expect.element(page.getByText('Value is required')).toBeVisible();
      expect(fileMap()).toEqual(before);

      await userEvent.type(value, typed);
      await userEvent.click(name);
      await expect.element(page.getByText('Value is required')).not.toBeInTheDocument();
      await expect.element(value).not.toHaveAttribute('aria-invalid');
      await expect.element(page.getByTestId('add-property-commit')).toBeEnabled();
      await userEvent.keyboard('{Enter}');
      const added = form === 'panel' ? { due: saved } : { meta: { version: 1, due: saved } };
      await vi.waitFor(() => expect(fileMap()).toEqual({ ...before, ...added }));
    },
  );

  test.each(['panel', 'nested'] as const)(
    'in the %s form, a date cleared and left at once stays empty',
    async (form) => {
      const { properties: fileMap } = openProperties(SOURCE);
      const before = fileMap();
      const { name, value } = await startDraft(form, 'Date', 'textbox');

      await userEvent.click(name);

      await expect.element(value).toHaveValue('');
      await expect.element(page.getByTestId('add-property-commit')).toBeDisabled();
      expect(fileMap()).toEqual(before);
    },
  );
});

test.each(['3', '23'])('a Bengali date saves day %s before the month', async (day) => {
  onTestFinished(() => act(() => dynamicActivate('en')));
  await act(() => dynamicActivate('bn'));
  const { properties } = openProperties('---\ndue: 2026-01-05\n---\n');
  const input = page.getByTestId('date-widget').getByRole('textbox');
  await userEvent.fill(input, `${day}/12/2026`);
  await userEvent.keyboard('{Enter}');
  expect(properties().due).toBe(`2026-12-${day.padStart(2, '0')}`);
  expect(input.element()).toHaveValue(`${day}/12/2026`);
});

test.each([
  ['estimate', 'Number', 'Write a number like 1234.56 or 1234,56.'],
  ['pickup', 'Date', /^Write a date like /],
  ['paid', 'Checkbox', 'Write true or false.'],
])('%s keeps a value that cannot be read as %s and says what it takes', async (key, type, hint) => {
  const { properties: fileMap } = openProperties(
    '---\nestimate: 80-120\npickup: next spring\npaid: maybe\nmeta:\n  estimate: 80-120\n  pickup: soon\n  paid: maybe\n---\n',
  );
  const before = fileMap();
  const typeOf = page.getByRole('button', { name: `${key} type: Text. Click to change.` });

  for (const nth of [0, 1]) {
    await userEvent.click(typeOf.nth(nth));
    await userEvent.click(page.getByRole('menuitemradio', { name: type }));
    await expect.element(page.getByText(hint).nth(nth)).toBeVisible();
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  }

  expect(fileMap()).toEqual(before);
});

test('Date chosen for a text reads it in the language of the app', async () => {
  onTestFinished(() => act(() => dynamicActivate('en')));
  await act(() => dynamicActivate('fr'));
  const { properties } = openProperties('---\ndue: 3/4/2027\nmeta:\n  start: 3/4/2027\n---\n');
  const menus = page.getByTestId('type-icon-button');
  const dateItem = page.getByRole('menuitemradio', { name: 'Date' });

  for (const key of ['due', 'start']) {
    const at = menus.elements().findIndex((menu) => menu.dataset.key === key);
    await userEvent.click(menus.nth(at));
    await userEvent.click(dateItem);
    await expect.element(page.getByRole('menu')).not.toBeInTheDocument();
  }

  expect(properties()).toEqual({ due: '2027-04-03', meta: { start: '2027-04-03' } });
});

test('the hint about a type leaves standing that typed text was not saved', async () => {
  openProperties('---\nestimate: &range 80-120\nother: *range\n---\n');
  await userEvent.fill(page.getByRole('textbox', { name: 'estimate value' }), '90-130');
  await userEvent.keyboard('{Enter}');
  const row = page.getPropertyRow('estimate');
  await expect.element(row.getByRole('alert')).toBeVisible();

  await userEvent.click(
    page.getByRole('button', { name: 'estimate type: Text. Click to change.' }),
  );
  await userEvent.click(page.getByRole('menuitemradio', { name: 'Number' }));

  await expect
    .element(row.getByRole('alert'))
    .toHaveTextContent(
      'This change cannot be checked here. Copy what you typed, then make the change in source mode. Write a number like 1234.56 or 1234,56.',
    );
});

test('a property named constructor shows no message of its own', async () => {
  openProperties('---\nconstructor: Acme\n---\n');
  const row = page.getPropertyRow('constructor');
  await expect.element(row).toBeVisible();
  await expect.element(row.getByRole('alert')).not.toBeInTheDocument();
});

test('the hint about a type goes when someone else corrects the value', async () => {
  const { someoneElseSaves } = openProperties('---\nestimate: 80-120\n---\n');
  const hint = page.getByText('Write a number like 1234.56 or 1234,56.');
  await userEvent.click(
    page.getByRole('button', { name: 'estimate type: Text. Click to change.' }),
  );
  await userEvent.click(page.getByRole('menuitemradio', { name: 'Number' }));
  await expect.element(hint).toBeVisible();

  someoneElseSaves('---\nestimate: 23\n---\n');

  await expect.element(hint).not.toBeInTheDocument();
});

test.each(['panel', 'nested'] as const)(
  'in the %s form, choosing Date again keeps a date that could not be read, and Add saves nothing',
  async (form) => {
    const { properties: fileMap } = openProperties(SOURCE);
    const before = fileMap();
    const { name, value } = await startDraft(form, 'Date', 'textbox');
    await value.fill('tomorrow');
    await userEvent.click(name);

    await userEvent.click(page.getByRole('button', { name: 'due type: Date. Click to change.' }));
    await userEvent.click(page.getByRole('menuitemradio', { name: 'Date' }));
    await expect.element(page.getByTestId('type-picker-menu')).not.toBeInTheDocument();
    await expect.element(name).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.element(page.getByText('Value is required')).toBeVisible();
    await expect.element(value).toHaveValue('tomorrow');
    expect(fileMap()).toEqual(before);
  },
);

test('a new number can go back to zero after staging a large exponent', async () => {
  const { properties } = openProperties(SOURCE);
  const { name, value } = await startDraft('panel', 'Number', 'spinbutton');
  await value.fill('1e16');
  fireEvent.blur(value.element());
  await value.fill('0');
  await name.click();
  await page.getByTestId('add-property-commit').click();

  expect(properties().due).toBe(0);
});

test('in a new number property, going back to the first value after a wrong entry keeps it', async () => {
  const { properties } = openProperties(SOURCE);
  const { name, value } = await startDraft('panel', 'Number', 'spinbutton');
  await value.fill('abc');
  await userEvent.click(name);
  await expect.element(page.getByTestId('add-property-commit')).toBeDisabled();

  await value.fill('0');
  await userEvent.click(name);

  await expect.element(value).toHaveValue('0');
  await userEvent.click(page.getByTestId('add-property-commit'));
  await expect.poll(properties).toEqual({ title: 'Page', meta: { version: 1 }, due: 0 });
});

describe('the error of a new property', () => {
  test('two open nested forms each point to their own error', async () => {
    openProperties('---\ntitle: Page\nmeta:\n  version: 1\nmore:\n  owner: Alex\n---\n');

    await openAddRow('nested', 'meta');
    await userEvent.type(addRow(0).getByRole('textbox', { name: 'New property name' }), 'version');
    await userEvent.type(addRow(0).getByRole('textbox', { name: 'version value' }), 'x');
    await userEvent.keyboard('{Enter}');
    await expect.element(addRow(0).getByText('Property "version" already exists')).toBeVisible();

    await openAddRow('nested', 'more');
    const second = addRow(1);
    await userEvent.type(second.getByRole('textbox', { name: 'New property name' }), 'due');
    await userEvent.click(second.getByRole('button', { name: 'due type: Text. Click to change.' }));
    const typePicker = page.getByTestId('type-picker-menu');
    await expect.element(typePicker).toBeVisible();
    const popup = typePicker.element();
    popup.style.animationPlayState = 'paused';
    await userEvent.click(page.getByRole('menuitemradio', { name: 'Number' }));
    await expect.element(typePicker).toHaveAttribute('data-closed');
    const closingAnimations = popup.getAnimations();
    expect(closingAnimations).not.toHaveLength(0);
    const value = second.getByRole('spinbutton', { name: 'due value' });
    await expect.element(value).toBeVisible();
    value.element().addEventListener(
      'focus',
      () => {
        for (const animation of closingAnimations) animation.finish();
      },
      { once: true },
    );
    await userEvent.clear(value);
    await expect.element(typePicker).not.toBeInTheDocument();
    await userEvent.keyboard('{Enter}');
    await expect.element(second.getByText('Value is required')).toBeVisible();

    expect(
      describedText(addRow(0).getByRole('textbox', { name: 'New property name' }).element()),
    ).toBe('Property "version" already exists');
    expect(describedText(value.element())).toBe('Value is required');
  });

  test('an empty list marks its entry field', async () => {
    openProperties(SOURCE);
    await openAddRow('panel');
    const name = page.getByRole('textbox', { name: 'New property name', exact: true });
    await userEvent.type(name, 'labels');
    await userEvent.click(
      page.getByRole('button', { name: 'labels type: Text. Click to change.' }),
    );
    await userEvent.click(page.getByRole('menuitemradio', { name: 'List' }));
    await expect.element(name).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    const entry = page.getByRole('textbox', { name: 'labels value', exact: true });
    await expect.element(page.getByText('Value is required')).toBeVisible();
    await expect.element(entry).toHaveAttribute('aria-invalid', 'true');
    expect(describedText(entry.element())).toBe('Value is required');
    await expect.element(name).not.toHaveAttribute('aria-invalid');
  });
});
