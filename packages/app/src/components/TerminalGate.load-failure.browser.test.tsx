import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const panel = vi.hoisted(() => ({
  code: Promise.withResolvers<{ TerminalPanel: () => never }>(),
  error: new Error('the panel was not given an error'),
}));
vi.mock('./TerminalPanel', () => panel.code.promise);

import { TerminalGate } from './TerminalGate';

afterEach(cleanup);

test('a terminal says it is starting while its code loads, then why it could not, with a Reload that works', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const navigations = catchPageNavigations();
  panel.error = new TypeError(
    'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/TerminalPanel-Dk1s9QzA.js',
  );
  const settle = vi.fn();
  const launch = {
    prompt: 'Read the plan',
    cli: 'claude',
    nonce: 1,
    receipt: { settle, returned: () => false },
  } as const;
  renderWithI18n(<TerminalGate bridge={{} as OkDesktopBridge} launch={launch} />);
  expect(screen.getByText('Starting terminal…')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();

  await act(async () =>
    panel.code.resolve({
      TerminalPanel: () => {
        throw panel.error;
      },
    }),
  );

  const failure = page.getByRole('alert', { name: 'Terminal failed to load' });
  await expect
    .element(failure)
    .toMatchTextContent('A newer version may have been deployed since this tab opened.');
  expect(settle.mock.calls).toEqual([[false]]);
  await failure.getByRole('button', { name: 'Reload' }).click();
  expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload']);
  cleanup();

  panel.error = new TypeError("Cannot read properties of undefined (reading 'writeln')");
  renderWithI18n(<TerminalGate bridge={{} as OkDesktopBridge} />);

  await expect.element(failure).toMatchTextContent('Something went wrong starting the terminal.');
  await expect.element(failure.getByRole('button', { name: 'Reload' })).toBeVisible();
});
