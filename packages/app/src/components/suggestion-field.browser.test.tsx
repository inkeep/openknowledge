import { act, cleanup } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { cdp, page, userEvent } from 'vitest/browser';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { SuggestionInput } from '@/editor/components/SuggestionInput';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { Suggestion } from './suggestion-field';

afterEach(cleanup);

const row = (value: string): Suggestion => ({ value, label: value });

let changeRows: (names: readonly string[]) => void = () => {};

function PictureDialog({
  startsWith = '',
  message = 'No matching files.',
  names,
  onSaved,
  onClosed,
}: {
  startsWith?: string;
  message?: string | null;
  names: readonly string[];
  onSaved: (text: string) => void;
  onClosed: () => void;
}) {
  const [saved, setSaved] = useState(startsWith);
  const [offered, setOffered] = useState(names);
  changeRows = setOffered;
  return (
    <Dialog open onOpenChange={onClosed}>
      <DialogContent>
        <DialogTitle>Picture</DialogTitle>
        <Field>
          <FieldLabel>File</FieldLabel>
          <SuggestionInput
            id="picture-file"
            value={saved}
            onChange={(text) => {
              setSaved(text);
              onSaved(text);
            }}
            onSubmit={onClosed}
            suggestionsFor={(query) =>
              offered.filter((name) => name.includes(query.trim())).map(row)
            }
            acceptsText={(text) => text !== 'refused'}
            listLabel="Files"
            emptyMessageFor={() => message ?? undefined}
          />
        </Field>
        <button type="button">Last stop</button>
      </DialogContent>
    </Dialog>
  );
}

function open(names: readonly string[], startsWith?: string, message?: string | null) {
  const onSaved = vi.fn();
  const onClosed = vi.fn();
  renderWithI18n(
    <PictureDialog
      startsWith={startsWith}
      message={message}
      names={names}
      onSaved={onSaved}
      onClosed={onClosed}
    />,
  );
  return { field: page.getByRole('combobox', { name: 'File' }), onSaved, onClosed };
}

const rows = () => page.getByRole('option');
const highlighted = () => document.querySelector('[role="option"][data-highlighted]')?.textContent;

test('a press offers every row, typing narrows them and Enter takes the first', async () => {
  const { field, onSaved, onClosed } = open(
    ['apple.png', 'pear.png', 'pear-tree.png'],
    'apple.png',
  );
  await field.click();
  await expect.element(rows().nth(2)).toBeVisible();
  await expect.element(rows().first()).toHaveAttribute('aria-current', 'true');
  expect(document.querySelectorAll('[aria-current]')).toHaveLength(1);

  await userEvent.keyboard('pear');
  await expect.element(rows()).toHaveLength(2);
  await vi.waitFor(() => expect(highlighted()).toBe('pear.png'));
  expect(onSaved).not.toHaveBeenCalled();

  await userEvent.keyboard('{Enter}');
  expect(onSaved.mock.calls).toEqual([['pear.png']]);
  await expect.element(field).toHaveValue('pear.png');
  await expect.element(rows()).not.toBeInTheDocument();
  expect(onClosed).not.toHaveBeenCalled();
});

test('the row named by the whole text comes first, however many match', async () => {
  const many = Array.from({ length: 60 }, (_, n) => `plan-${n}`);
  const { field, onSaved } = open([...many, 'plan']);
  await field.fill('plan');
  await expect.element(page.getByText('Type to find more.')).toBeVisible();
  await vi.waitFor(() => expect(highlighted()).toBe('plan'));
  await userEvent.keyboard('{Enter}');
  expect(onSaved.mock.calls).toEqual([['plan']]);
});

test('typing on until the highlighted row is gone highlights the first row left, and Enter takes it', async () => {
  const { field, onSaved } = open(['notes', 'nova']);
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard('no');
  await vi.waitFor(() => expect(highlighted()).toBe('notes'));
  await userEvent.keyboard('v');
  await expect.element(rows()).toHaveLength(1);
  expect(highlighted()).toBe('nova');
  await userEvent.keyboard('{Enter}');
  expect(onSaved.mock.calls).toEqual([['nova']]);
});

test('an emptied field offers every row and stays empty on Enter, and Down starts at the first', async () => {
  const { field, onSaved, onClosed } = open(['apple.png', 'pear.png'], 'apple.png');
  await field.fill('');
  await expect.element(rows()).toHaveLength(2);
  await field.fill('pear');
  await vi.waitFor(() => expect(highlighted()).toBe('pear.png'));
  await userEvent.keyboard('{Backspace}{Backspace}{Backspace}{Backspace}');
  await expect.element(rows()).toHaveLength(2);
  expect(highlighted()).toBeUndefined();
  await expect.element(field).not.toHaveAttribute('aria-activedescendant');

  await userEvent.keyboard('{ArrowDown}');
  await vi.waitFor(() => expect(highlighted()).toBe('apple.png'));
  await userEvent.keyboard('p{Backspace}{Enter}');
  expect(onSaved.mock.calls).toEqual([['']]);
  expect(onClosed).toHaveBeenCalledTimes(1);
});

test('Enter on a list that was only opened takes no row', async () => {
  const { field, onSaved, onClosed } = open(['apple.png', 'pear.png']);
  await field.click();
  await expect.element(rows()).toHaveLength(2);
  await userEvent.keyboard('{Enter}');
  expect(onSaved).not.toHaveBeenCalled();
  expect(onClosed).toHaveBeenCalledTimes(1);
});

test('a row that leaves is not replaced by its neighbour, and one that arrives moves nothing', async () => {
  const { field, onSaved } = open(['pear-1', 'pear-2', 'pear-3']);
  await field.fill('pear');
  await vi.waitFor(() => expect(highlighted()).toBe('pear-1'));
  await userEvent.keyboard('{ArrowDown}');
  await vi.waitFor(() => expect(highlighted()).toBe('pear-2'));

  changeRows(['pear-0', 'pear-1', 'pear-2', 'pear-3']);
  await expect.element(rows()).toHaveLength(4);
  await vi.waitFor(() => expect(highlighted()).toBe('pear-2'));

  changeRows(['pear-0', 'pear-1', 'pear-3']);
  await expect.element(rows()).toHaveLength(3);
  await vi.waitFor(() => expect(highlighted()).toBeUndefined());
  await userEvent.keyboard('{Enter}');
  expect(onSaved.mock.calls).toEqual([['pear']]);
});

test('a list asked for while it was empty does not open once the field was left', async () => {
  const { field } = open([], '', null);
  await field.click();
  await userEvent.tab();
  await expect.element(field).not.toHaveFocus();
  await act(async () => changeRows(['pear.png']));
  expect(field).toHaveAttribute('aria-expanded', 'false');
  expect(rows().query()).toBeNull();
});

test('a row chosen before Escape is not taken when it comes back to an empty list', async () => {
  const { field, onSaved } = open(['pear.png']);
  await field.click();
  await userEvent.keyboard('{ArrowDown}');
  await vi.waitFor(() => expect(highlighted()).toBe('pear.png'));
  await userEvent.keyboard('{Escape}');
  changeRows([]);
  await field.click();
  await expect.element(page.getByRole('status')).toHaveTextContent('No matching files.');
  changeRows(['pear.png']);
  await expect.element(rows()).toBeVisible();
  await userEvent.keyboard('{Enter}');
  expect(onSaved).not.toHaveBeenCalled();
});

test('a press on the message keeps the person in the field', async () => {
  const { field } = open(['pear.png']);
  await field.fill('apple');
  await expect.element(page.getByRole('status')).toHaveTextContent('No matching files.');
  await page.getByRole('status').click();
  await expect.element(field).toHaveFocus();
  await expect.element(field).toHaveValue('apple');
  await expect.element(page.getByText('No matching files.')).toBeVisible();
});

test('Escape closes the list and gives the text back, and the next one closes the dialog', async () => {
  const { field, onSaved, onClosed } = open(['apple.png', 'pear.png'], 'apple.png');
  await field.fill('pear');
  await expect.element(rows()).toHaveLength(1);
  await userEvent.keyboard('{Escape}');
  await expect.element(rows()).not.toBeInTheDocument();
  await expect.element(field).toHaveValue('apple.png');
  expect(onClosed).not.toHaveBeenCalled();

  await userEvent.keyboard('{Escape}');
  await vi.waitFor(() => expect(onClosed).toHaveBeenCalledTimes(1));
  await expect.element(field).toHaveValue('apple.png');
  expect(onSaved).not.toHaveBeenCalled();
});

test.each([
  { text: 'https://example.com/a.png', key: '{Tab}', saved: [['https://example.com/a.png']] },
  { text: 'refused', key: '{Tab}', saved: [] },
  { text: 'refused', key: '{Enter}', saved: [] },
])('$key with $text typed', async ({ text, key, saved }) => {
  const { field, onSaved, onClosed } = open(['apple.png'], 'apple.png');
  await field.fill(text);
  await expect.element(page.getByRole('status')).toHaveTextContent('No matching files.');
  await userEvent.keyboard(key);
  await expect.element(field).toHaveValue(saved.length > 0 ? text : 'apple.png');
  expect(onSaved.mock.calls).toEqual(saved);
  expect(onClosed).not.toHaveBeenCalled();
});

test('typing replaces the text of a field that has just taken the keyboard, and a press in it places the cursor', async () => {
  const { field } = open(['apple.png'], 'apple.png', null);
  const input = field.element() as HTMLInputElement;
  const selected = () => input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0);
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard('apple');
  await userEvent.keyboard('{Backspace}');
  await expect.element(field).toHaveValue('appl');
  await field.click();
  expect(selected()).toBe('');

  for (const type of ['focusout', 'focusin'])
    await act(async () => input.dispatchEvent(new FocusEvent(type, { bubbles: true })));
  expect(selected()).toBe('');

  await userEvent.keyboard('{Escape}');
  await field.click();
  expect(selected()).toBe('appl');
  await field.click();
  expect(selected()).toBe('');
});

test.each([
  { startsWith: 'apple.png', saved: [['']] },
  { startsWith: '', saved: [] },
])('a field left with only a space after "$startsWith" is empty', async ({ startsWith, saved }) => {
  const { field, onSaved } = open(['apple.png'], startsWith);
  await field.fill(' ');
  await userEvent.keyboard('{Tab}');
  await expect.element(field).toHaveValue('');
  expect(onSaved.mock.calls).toEqual(saved);
});

test('a pressed row is taken, and the dialog around the field stays', async () => {
  const { field, onSaved, onClosed } = open(Array.from({ length: 40 }, (_, n) => `page-${n}`));
  await field.click();
  await page.getByRole('option', { name: 'page-30' }).click();
  expect(onSaved.mock.calls).toEqual([['page-30']]);
  await expect.element(field).toHaveFocus();
  expect(onClosed).not.toHaveBeenCalled();
});

test('the arrow opens and closes the list, and typing goes on in the field', async () => {
  const { field } = open(['apple.png', 'pear.png'], 'apple.png');
  const arrow = page.getByRole('button', { name: 'Files', includeHidden: true });
  await arrow.click();
  await expect.element(rows()).toHaveLength(2);
  await expect.element(field).toHaveFocus();
  await arrow.click();
  await expect.element(rows()).not.toBeInTheDocument();
  await expect.element(field).toHaveFocus();
  await expect.element(field).toHaveValue('apple.png');
});

test('Enter that confirms a composed word takes no row', async () => {
  const { field, onSaved } = open(['日本.png', '日本語.png']);
  await field.click();
  await cdp().send('Input.imeSetComposition', { text: '日本', selectionStart: 2, selectionEnd: 2 });
  await cdp().send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 229,
    nativeVirtualKeyCode: 229,
  });
  await cdp().send('Input.insertText', { text: '日本' });
  await expect.element(field).toHaveValue('日本');
  await vi.waitFor(() => expect(highlighted()).toBe('日本.png'));
  expect(onSaved).not.toHaveBeenCalled();
  await userEvent.keyboard('{Enter}');
  expect(onSaved.mock.calls).toEqual([['日本.png']]);
});
