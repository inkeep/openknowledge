import { cleanup, fireEvent } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { Field, FieldDescription, FieldError, FieldLabel } from './base-field';
import { Label } from './base-label';
import { Input } from './input';
import { Textarea } from './textarea';

afterEach(cleanup);

const COMPOSING = { isComposing: true };
const CONFIRMING_IN_SAFARI = { keyCode: 229 };

test.each([
  ['Input', Input],
  ['Textarea', Textarea],
])('%s keeps the keys of an input method from its key handler', async (_name, Field) => {
  const keys: string[] = [];
  renderWithI18n(
    <Field aria-label="Name" onKeyDown={(event: { key: string }) => keys.push(event.key)} />,
  );
  const field = page.getByRole('textbox', { name: 'Name' });

  for (const key of ['Enter', 'Escape']) {
    fireEvent.keyDown(field.element(), { key, ...COMPOSING });
    fireEvent.keyDown(field.element(), { key, ...CONFIRMING_IN_SAFARI });
  }
  expect(keys).toEqual([]);

  await userEvent.click(field);
  await userEvent.keyboard('{Enter}');
  expect(keys).toEqual(['Enter']);
});

test.each([
  ['Input', Input],
  ['Textarea', Textarea],
])('%s in a Field takes its label, hint and error from it', async (_name, Control) => {
  renderWithI18n(
    <Field invalid>
      <FieldLabel>Name</FieldLabel>
      <Control />
      <FieldDescription>Shown in the sidebar.</FieldDescription>
      <FieldError match>Enter a name.</FieldError>
    </Field>,
  );
  const field = page.getByRole('textbox', { name: 'Name' });

  await expect.element(field).toHaveAccessibleDescription('Shown in the sidebar. Enter a name.');
  await expect.element(field).toBeInvalid();
  await userEvent.click(page.getByText('Name', { exact: true }));
  await expect.element(field).toHaveFocus();
});

test('confirming a word with Enter in an input does not submit its form', async () => {
  const submitted = vi.fn((event: SubmitEvent) => event.preventDefault());
  renderWithI18n(
    <form onSubmit={(event) => submitted(event.nativeEvent as SubmitEvent)}>
      <Input aria-label="Name" />
    </form>,
  );
  const field = page.getByRole('textbox', { name: 'Name' });

  const reachesTheForm = fireEvent.keyDown(field.element(), {
    key: 'Enter',
    ...CONFIRMING_IN_SAFARI,
  });
  expect(reachesTheForm).toBe(false);

  await userEvent.click(field);
  await userEvent.keyboard('{Enter}');
  expect(submitted).toHaveBeenCalledTimes(1);
});

test('double-clicking a label keeps focus in its field', async () => {
  const onBlur = vi.fn();
  renderWithI18n(
    <>
      <Label htmlFor="name">Name</Label>
      <input id="name" onBlur={onBlur} />
    </>,
  );
  const field = page.getByRole('textbox', { name: 'Name' }).element();

  await userEvent.dblClick(page.getByText('Name'));

  expect(document.activeElement).toBe(field);
  expect(onBlur).not.toHaveBeenCalled();
});

test('double-clicking a field inside a label still selects a word in it', async () => {
  renderWithI18n(
    <Label>
      Name
      <input defaultValue="hello" size={5} />
    </Label>,
  );
  const field = page.getByRole('textbox').element();

  await userEvent.dblClick(field);

  expect(String(getSelection())).toBe('hello');
});
