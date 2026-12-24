import { cleanup, fireEvent } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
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
