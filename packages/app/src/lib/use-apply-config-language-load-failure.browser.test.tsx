import type { LanguagePreference, SupportedLocale } from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { dynamicActivate } from './activate-locale';
import { i18n } from './i18n';
import { LANGUAGE_CACHE_STORAGE_KEY, useApplyConfigLanguage } from './use-apply-config-language';

const READING = 'es';
const WORKING = 'fr';

const refuseCatalogs = (...[first, ...rest]: [SupportedLocale, ...SupportedLocale[]]) => {
  const refusal = (locale: SupportedLocale) => ({
    pathname: `/src/locales/${locale}/messages.json`,
    contentType: 'text/plain',
    status: 503,
    body: '',
  });
  return commands.servePathBytes(refusal(first), ...rest.map(refusal));
};

function LanguageHarness({ preference }: { preference: LanguagePreference }) {
  useApplyConfigLanguage({ preference, userConfigSynced: true });
  return null;
}

function tree(preference: LanguagePreference) {
  return (
    <>
      <BaseToaster />
      <LanguageHarness preference={preference} />
    </>
  );
}

async function renderHarness(preference: LanguagePreference) {
  let rendered!: ReturnType<typeof render>;
  await act(async () => {
    rendered = render(tree(preference));
  });
  return rendered;
}

const SETTLE = { timeout: 10_000 };

const awaitNotice = () => screen.findByRole('button', { name: 'Recargar' }, SETTLE);

const painted = () => ({
  lang: document.documentElement.getAttribute('lang'),
  dir: document.documentElement.getAttribute('dir'),
});

const cached = () =>
  JSON.parse(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY) ?? 'null') as unknown;

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await act(async () => {
    await dynamicActivate(READING);
  });
  document.documentElement.lang = READING;
  document.documentElement.dir = 'ltr';
  localStorage.setItem(
    LANGUAGE_CACHE_STORAGE_KEY,
    JSON.stringify({ pref: READING, locale: READING, dir: 'ltr' }),
  );
});

afterEach(async () => {
  await commands.stopServingPathBytes();
  act(() => {
    toast.clearAll();
  });
  for (let round = 0; round < 5 && vi.getTimerCount() > 0; round += 1) {
    await act(async () => {
      await vi.runAllTimersAsync();
    });
  }
  cleanup();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  localStorage.clear();
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
});

describe('a catalog that never arrives', () => {
  test('leaves the interface in the language the user was already reading', async () => {
    await refuseCatalogs('zh-Hans');

    await renderHarness('zh-Hans');
    await awaitNotice();

    expect(i18n.locale).toBe(READING);
    expect(painted()).toEqual({ lang: READING, dir: 'ltr' });
  });

  test('does not seed the next launch with a language that never loaded', async () => {
    await refuseCatalogs('zh-Hant');

    await renderHarness('zh-Hant');
    await awaitNotice();

    expect(cached()).toEqual({ pref: READING, locale: READING, dir: 'ltr' });
  });

  test('two languages failing in a row leave one notice, not a pile', async () => {
    await refuseCatalogs('hi', 'bn');

    const { rerender } = await renderHarness('hi');
    await screen.findByText(/hindi/i, {}, SETTLE);
    await act(async () => {
      rerender(tree('bn'));
    });
    await waitFor(() => {
      expect(screen.queryByText(/bengalí/i)).not.toBeNull();
      expect(shownNoticeCards()).toHaveLength(1);
    }, SETTLE);
    expect(i18n.locale).toBe(READING);
  });

  test('a failure the user has already moved past says nothing', async () => {
    await refuseCatalogs('id');

    const { rerender } = await renderHarness('id');
    await act(async () => {
      rerender(tree(WORKING));
    });

    await waitFor(() => {
      expect(i18n.locale).toBe(WORKING);
    }, SETTLE);
    expect(shownNoticeCards()).toHaveLength(0);
  });

  test('a different language that works clears the notice about the one that did not', async () => {
    await refuseCatalogs('pt-BR');

    const { rerender } = await renderHarness('pt-BR');
    await awaitNotice();

    await act(async () => {
      rerender(tree(WORKING));
    });

    await waitFor(() => {
      expect(i18n.locale).toBe(WORKING);
    }, SETTLE);
    await waitFor(() => {
      expect(shownNoticeCards()).toHaveLength(0);
    }, SETTLE);
    expect(painted()).toEqual({ lang: WORKING, dir: 'ltr' });
  });
});
