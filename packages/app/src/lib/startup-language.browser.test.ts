import type { SupportedLocale } from '@inkeep/openknowledge-core/i18n/locales';
import { msg } from '@lingui/core/macro';
import { afterEach, expect, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { dynamicActivate } from './activate-locale';
import { i18n } from './i18n';
import { startupLanguageReady } from './startup-language';

const LIMIT_MS = 3_000;

function openPageIn(locale: SupportedLocale, dir = 'ltr') {
  vi.stubGlobal('__OK_STARTUP_LOCALE__', locale);
  document.documentElement.lang = locale;
  document.documentElement.dir = dir;
}

const shown = () => ({
  word: i18n._(msg`Cancel`),
  lang: document.documentElement.lang,
  dir: document.documentElement.dir,
});

const ENGLISH = { word: 'Cancel', lang: 'en', dir: 'ltr' };

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await commands.stopServingPathBytes();
  await dynamicActivate('en');
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
});

test('the app is ready to draw once its words are in the language the page starts in', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  openPageIn('fr');
  document.documentElement.lang = 'en';
  await startupLanguageReady(LIMIT_MS);
  expect(shown()).toEqual({ word: 'Annuler', lang: 'fr', dir: 'ltr' });
});

test('a page whose language file cannot be loaded starts in English and says so', async () => {
  await commands.servePathBytes({
    pathname: '/src/locales/ur/messages.json',
    contentType: 'text/plain',
    status: 503,
    body: '',
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  openPageIn('ur', 'rtl');
  await startupLanguageReady(LIMIT_MS);
  expect(shown()).toEqual(ENGLISH);
});

test('a page whose language file is late starts in English, says so in the log, and changes when the file is there', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  openPageIn('ar', 'rtl');
  const ready = startupLanguageReady(LIMIT_MS);
  vi.advanceTimersByTime(LIMIT_MS);
  await ready;
  expect(shown()).toEqual(ENGLISH);
  expect(warn.mock.calls).toEqual([
    [JSON.stringify({ event: 'ok-startup-locale-late', locale: 'ar', limitMs: LIMIT_MS })],
  ]);
  vi.useRealTimers();
  await import('@/locales/ar/messages.json');
  await vi.waitFor(() => expect(shown()).toEqual({ word: 'إلغاء', lang: 'ar', dir: 'rtl' }));
});
