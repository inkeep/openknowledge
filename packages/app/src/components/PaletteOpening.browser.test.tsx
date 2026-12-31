import { act, fireEvent, screen } from '@testing-library/react';
import { use } from 'react';
import { expect, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { beginPaletteOpening, PaletteOpening, useOpeningQuery } from './PaletteOpening';

function Results({ arrival }: { arrival: Promise<void> }) {
  use(arrival);
  const query = useOpeningQuery();
  return <input aria-label="Results" ref={(input) => input?.focus()} defaultValue={query ?? ''} />;
}

async function openBeforeTheResultsArrive() {
  const { promise, resolve } = Promise.withResolvers<void>();
  renderWithI18n(
    <PaletteOpening opening={beginPaletteOpening()} dismiss={() => {}}>
      <Results arrival={promise} />
    </PaletteOpening>,
  );
  await vi.waitFor(() => expect(screen.getByRole('combobox')).toHaveFocus());
  return () => act(async () => resolve());
}

test('a word still being composed when the results arrive is finished before they take over', async () => {
  const resultsArrive = await openBeforeTheResultsArrive();
  await cdp().send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
  await cdp().send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Process',
    code: 'KeyH',
    windowsVirtualKeyCode: 229,
  });
  await resultsArrive();
  expect(screen.getByRole('combobox')).toHaveValue('に');

  await cdp().send('Input.insertText', { text: '日本' });
  expect(await screen.findByRole('textbox', { name: 'Results' })).toHaveValue('日本');
});

test.each([
  ['the next letter', () => userEvent.keyboard('cafe')],
  ['text that comes without a key', () => cdp().send('Input.insertText', { text: 'cafe' })],
])(
  'the results arrive with %s when the browser never said that composing ended',
  async (_what, write) => {
    const resultsArrive = await openBeforeTheResultsArrive();
    act(() => {
      screen
        .getByRole('combobox')
        .dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    await resultsArrive();

    await write();
    expect(await screen.findByRole('textbox', { name: 'Results' })).toHaveValue('cafe');
  },
);

test('search keeps the completed word when composition ends before the final input', async () => {
  const resultsArrive = await openBeforeTheResultsArrive();
  const search = screen.getByRole('combobox');
  await userEvent.keyboard('caf');
  fireEvent.compositionStart(search);
  fireEvent.input(search, { target: { value: 'caf´' }, isComposing: true });
  expect(search).toHaveValue('caf´');

  fireEvent.compositionEnd(search, { target: { value: 'café' }, data: 'é' });
  await Promise.resolve();
  fireEvent.input(search, { data: 'é' });
  await resultsArrive();

  expect(await screen.findByRole('textbox', { name: 'Results' })).toHaveValue('café');
});
