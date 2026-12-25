import { readBrowserLanguages } from '@inkeep/openknowledge-core/i18n/browser-locale-provider';
import {
  AUTO_DETECTABLE_LOCALES,
  SUPPORTED_LOCALES,
} from '@inkeep/openknowledge-core/i18n/locales';
import { resolveLocale } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import script from '../../prepaint/app-prepaint.js?raw';
import {
  type ApplyLanguageInput,
  applyLanguageToDom,
  LANGUAGE_CACHE_STORAGE_KEY,
} from './use-apply-config-language';

function runPrePaint(): void {
  new Function(script)();
}

function reset(): void {
  vi.restoreAllMocks();
  vi.spyOn(navigator, 'languages', 'get').mockReturnValue([]);
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
  localStorage.clear();
}

function seed(input: ApplyLanguageInput): void {
  applyLanguageToDom(input);
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
}

const painted = () => ({
  lang: document.documentElement.getAttribute('lang'),
  dir: document.documentElement.getAttribute('dir'),
});

const startupLocale = () => Reflect.get(window, '__OK_STARTUP_LOCALE__');

describe('language pre-paint script', () => {
  beforeEach(reset);
  afterEach(reset);

  test('reads the writer’s own cache — the field-name contract holds end to end', () => {
    seed({ preference: 'es', locale: 'es' });
    runPrePaint();
    expect(painted()).toEqual({ lang: 'es', dir: 'ltr' });
  });

  test('a script change is painted on the first frame, not after the bundle loads', () => {
    seed({ preference: 'zh-Hans', locale: 'zh-Hans' });
    runPrePaint();
    expect(painted()).toEqual({ lang: 'zh-Hans', dir: 'ltr' });
  });

  test('a right-to-left language paints rtl before anything can lay out left-to-right', () => {
    seed({ preference: 'ar', locale: 'ar' });
    runPrePaint();
    expect(painted()).toEqual({ lang: 'ar', dir: 'rtl' });
  });

  test('a system preference paints the locale it last resolved to', () => {
    seed({ preference: 'system', locale: 'ur' });
    expect(JSON.parse(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY) ?? '{}').pref).toBe(
      'system',
    );

    runPrePaint();
    expect(painted()).toEqual({ lang: 'ur', dir: 'rtl' });
  });

  test.for([
    [['es-MX', 'en'], 'es'],
    [['zh-TW'], 'zh-Hant'],
    [['de-DE', 'pt-PT'], 'pt-BR'],
    [['en-GB', 'fr'], 'en'],
    [['ar', 'ur-PK'], 'en'],
    [['not a tag', 'ko-KR'], 'ko'],
  ] as const)(
    'a first visit with the browser set to %j leaves the page in English and names %s, the language the app resolves to',
    ([languages, locale]) => {
      vi.spyOn(navigator, 'languages', 'get').mockReturnValue(languages);
      runPrePaint();
      expect(painted()).toEqual({ lang: null, dir: null });
      expect(startupLocale()).toBe(locale);
      expect(
        resolveLocale({
          override: undefined,
          storedPreference: undefined,
          preferenceList: readBrowserLanguages(),
          supportedLocales: SUPPORTED_LOCALES,
          autoDetectableLocales: AUTO_DETECTABLE_LOCALES,
        }).locale,
      ).toBe(locale);
    },
  );

  test('a stored choice wins over the browser’s languages', () => {
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['fr-FR']);
    seed({ preference: 'es', locale: 'es' });
    runPrePaint();
    expect(painted()).toEqual({ lang: 'es', dir: 'ltr' });
    expect(startupLocale()).toBe('es');
  });

  test('survives corrupt cache JSON without throwing or painting', () => {
    localStorage.setItem(LANGUAGE_CACHE_STORAGE_KEY, '{not json');
    expect(() => runPrePaint()).not.toThrow();
    expect(painted()).toEqual({ lang: null, dir: null });
  });

  test('a cache holding something that is not a language tag is ignored', () => {
    for (const locale of ['', 'not a tag', '<script>', 'e'.repeat(80), 42, null]) {
      localStorage.setItem(LANGUAGE_CACHE_STORAGE_KEY, JSON.stringify({ locale, dir: 'rtl' }));
      runPrePaint();
      expect(painted()).toEqual({ lang: null, dir: null });
    }
  });

  test('a cache with an unreadable direction still paints, left-to-right', () => {
    localStorage.setItem(LANGUAGE_CACHE_STORAGE_KEY, JSON.stringify({ locale: 'es' }));
    runPrePaint();
    expect(painted()).toEqual({ lang: 'es', dir: 'ltr' });
  });

  test('storage being unavailable costs the head start, not the session', () => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new DOMException('QuotaExceededError');
    };
    try {
      expect(() => applyLanguageToDom({ preference: 'ar', locale: 'ar' })).not.toThrow();
      expect(painted()).toEqual({ lang: 'ar', dir: 'rtl' });
    } finally {
      Storage.prototype.setItem = original;
    }

    runPrePaint();
    expect(painted()).toEqual({ lang: 'ar', dir: 'rtl' });
  });
});
