import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { Messages } from '@lingui/core';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { BrainOpened } from '@/components/home/BrainOpened';
import { i18n } from '@/lib/i18n';
import spanishCatalog from '@/locales/es/messages.json';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

afterEach(() => {
  act(() => i18n.activate(FALLBACK_LOCALE));
});

function holdTheClock() {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  onTestFinished(() => {
    cleanup();
    vi.useRealTimers();
  });
}

test('a relative time follows the app language, not the browser default', () => {
  holdTheClock();
  renderWithI18n(<BrainOpened at={new Date(Date.now() - 5 * 60_000).toISOString()} />);
  expect(screen.getByText(/5 minutes ago/)).toBeVisible();

  i18n.load('es', spanishCatalog.messages as unknown as Messages);
  act(() => i18n.activate('es'));

  expect(screen.getByText(/hace 5 minutos/)).toBeVisible();
  expect(screen.queryByText(/5 minutes ago/)).toBeNull();
});

test('the time a brain was opened goes on while it stays on screen', () => {
  holdTheClock();
  renderWithI18n(<BrainOpened at={new Date().toISOString()} />);
  expect(screen.getByText('You opened now')).toBeVisible();

  act(() => {
    vi.advanceTimersByTime(150_000);
  });

  expect(screen.getByText('You opened 2 minutes ago')).toBeVisible();
});
