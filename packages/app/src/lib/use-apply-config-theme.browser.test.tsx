import { act, cleanup, render } from '@testing-library/react';
import { ThemeProvider } from 'next-themes';
import { afterEach, expect, test } from 'vitest';
import { type ThemePreference, useApplyConfigTheme } from './use-apply-config-theme';

const STORAGE_KEY = 'ok-theme-v1';

function ConfigTheme({ value }: { value: ThemePreference | undefined }) {
  useApplyConfigTheme(value);
  return null;
}

async function renderTheme(value: ThemePreference | undefined) {
  const tree = (next: ThemePreference | undefined) => (
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey={STORAGE_KEY}>
      <ConfigTheme value={next} />
    </ThemeProvider>
  );
  const view = await act(async () => render(tree(value)));
  return { set: (next: ThemePreference) => act(async () => view.rerender(tree(next))) };
}

const shownMode = () =>
  ['light', 'dark'].filter((mode) => document.documentElement.classList.contains(mode));

afterEach(() => {
  cleanup();
  localStorage.removeItem(STORAGE_KEY);
  document.documentElement.className = '';
});

test('the saved mode applies once it is known, and going back to the system’s follows the computer again', async () => {
  localStorage.setItem(STORAGE_KEY, 'dark');
  const theme = await renderTheme(undefined);
  expect(shownMode()).toEqual(['dark']);

  await theme.set('light');
  expect(shownMode()).toEqual(['light']);

  await theme.set('dark');
  expect(shownMode()).toEqual(['dark']);

  expect(matchMedia('(prefers-color-scheme: dark)').matches).toBe(false);
  await theme.set('system');
  expect(shownMode()).toEqual(['light']);
});

test('a mode another window chose stays while this window still holds the old setting', async () => {
  await renderTheme('light');
  expect(shownMode()).toEqual(['light']);

  await act(async () => {
    localStorage.setItem(STORAGE_KEY, 'dark');
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY, newValue: 'dark' }));
  });

  expect(shownMode()).toEqual(['dark']);
  expect(localStorage.getItem(STORAGE_KEY)).toBe('dark');
});
