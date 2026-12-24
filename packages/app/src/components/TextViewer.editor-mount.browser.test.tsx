import type { Language } from '@codemirror/language';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { ThemeProvider, useTheme } from 'next-themes';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TextViewer } from './TextViewer';

const languageLoads = vi.hoisted(() => ({
  pending: [] as PromiseWithResolvers<Language | null>[],
}));

vi.mock('./text-viewer-languages', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./text-viewer-languages')>()),
  loadCodeHighlightForExtension: () => {
    const load = Promise.withResolvers<Language | null>();
    languageLoads.pending.push(load);
    return load.promise;
  },
}));

afterEach(() => {
  cleanup();
  languageLoads.pending.length = 0;
});

function lastLanguageLoad(): PromiseWithResolvers<Language | null> {
  const load = languageLoads.pending.at(-1);
  if (load === undefined) throw new Error('no language load started');
  return load;
}

test('the text viewer says loaded only once its editor exists, and again only after a new file mounts its editor', async () => {
  const loadText = async () => ({ ok: true as const, text: 'Every word is still here.' });
  const { container, rerender } = renderWithI18n(
    <TextViewer loadText={loadText} fileName="notes.txt" extension="txt" />,
  );

  await waitFor(() => expect(languageLoads.pending).toHaveLength(1));
  expect(container.querySelector('[data-text-viewer-state="loaded"]')).toBeNull();
  expect(container.querySelector('[data-text-viewer-state="loading"]')).not.toBeNull();
  expect(container.querySelector('.cm-content')).toBeNull();

  await act(async () => lastLanguageLoad().resolve(null));
  await waitFor(() =>
    expect(container.querySelector('[data-text-viewer-state="loaded"] .cm-content')).not.toBeNull(),
  );
  expect(container.querySelector('.cm-content')?.textContent).toContain(
    'Every word is still here.',
  );

  rerender(<TextViewer loadText={loadText} fileName="other.txt" extension="txt" />);
  await waitFor(() => expect(languageLoads.pending).toHaveLength(2));
  expect(container.querySelector('[data-text-viewer-state="loaded"]')).toBeNull();
  expect(container.querySelector('.cm-content')).toBeNull();

  await act(async () => lastLanguageLoad().resolve(null));
  await waitFor(() =>
    expect(container.querySelector('[data-text-viewer-state="loaded"] .cm-content')).not.toBeNull(),
  );
});

test('a language load for a file the viewer has left does not report the new file loaded when it resolves late', async () => {
  const loadText = async () => ({ ok: true as const, text: 'Every word is still here.' });
  const { container, rerender } = renderWithI18n(
    <TextViewer loadText={loadText} fileName="first.txt" extension="txt" />,
  );
  await waitFor(() => expect(languageLoads.pending).toHaveLength(1));
  const leftBehind = lastLanguageLoad();

  rerender(<TextViewer loadText={loadText} fileName="second.txt" extension="txt" />);
  await waitFor(() => expect(languageLoads.pending).toHaveLength(2));
  const current = lastLanguageLoad();

  await act(async () => leftBehind.resolve(null));
  expect(container.querySelector('[data-text-viewer-state="loaded"]')).toBeNull();
  expect(container.querySelector('[data-text-viewer-state="loading"]')).not.toBeNull();
  expect(container.querySelector('.cm-content')).toBeNull();

  await act(async () => current.resolve(null));
  await waitFor(() =>
    expect(container.querySelector('[data-text-viewer-state="loaded"] .cm-content')).not.toBeNull(),
  );
  expect(container.querySelectorAll('.cm-content')).toHaveLength(1);
});

test('unsaved text stays when a theme change rebuilds the editor', async () => {
  const onChange = vi.fn();
  function ToDark() {
    const { setTheme } = useTheme();
    return <Button onClick={() => setTheme('dark')}>Dark</Button>;
  }
  const storageKey = `viewer-theme-${crypto.randomUUID()}`;
  onTestFinished(() => {
    localStorage.removeItem(storageKey);
    document.documentElement.removeAttribute('data-viewer-theme');
  });
  const { container } = renderWithI18n(
    <ThemeProvider
      storageKey={storageKey}
      attribute="data-viewer-theme"
      defaultTheme="light"
      enableSystem={false}
      enableColorScheme={false}
    >
      <ToDark />
      <TextViewer
        loadText={async () => ({ ok: true, text: 'Saved. ' })}
        fileName="notes.txt"
        extension="txt"
        onChange={onChange}
      />
    </ThemeProvider>,
  );
  await waitFor(() => expect(languageLoads.pending).toHaveLength(1));
  await act(async () => lastLanguageLoad().resolve(null));
  await userEvent.click(await screen.findByRole('textbox'));
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}Unsaved.');
  expect(onChange).toHaveBeenLastCalledWith('Saved. Unsaved.');

  await userEvent.click(screen.getByRole('button', { name: 'Dark' }));
  await waitFor(() => expect(languageLoads.pending).toHaveLength(2));
  expect(container.querySelector('.cm-content')).toBeNull();
  await act(async () => lastLanguageLoad().resolve(null));

  await waitFor(() =>
    expect(container.querySelector('.cm-content')?.textContent).toBe('Saved. Unsaved.'),
  );
});
