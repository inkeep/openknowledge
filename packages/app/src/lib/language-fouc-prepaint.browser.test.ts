import { readBrowserLanguages } from '@inkeep/openknowledge-core/i18n/browser-locale-provider';
import {
  AUTO_DETECTABLE_LOCALES,
  SUPPORTED_LOCALES,
} from '@inkeep/openknowledge-core/i18n/locales';
import { resolveLocale } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { afterEach, expect, test, vi } from 'vitest';
import script from '../../prepaint/app-prepaint.js?raw';
import {
  type ApplyLanguageInput,
  applyLanguageToDom,
  LANGUAGE_CACHE_STORAGE_KEY,
} from './use-apply-config-language';

function runPrePaint(): void {
  new Function(script)();
}

function clearPaint(): void {
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
}

const painted = () => ({
  lang: document.documentElement.getAttribute('lang'),
  dir: document.documentElement.getAttribute('dir'),
});

const startupLocale = () => Reflect.get(window, '__OK_STARTUP_LOCALE__');

afterEach(() => {
  vi.restoreAllMocks();
  clearPaint();
  localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
});

test.for<{ kept: ApplyLanguageInput; paints: { lang: string; dir: string } }>([
  { kept: { preference: 'zh-Hans', locale: 'zh-Hans' }, paints: { lang: 'zh-Hans', dir: 'ltr' } },
  { kept: { preference: 'system', locale: 'ur' }, paints: { lang: 'ur', dir: 'rtl' } },
])('the first frame is painted in the $paints.lang the app last spoke', ({ kept, paints }) => {
  applyLanguageToDom(kept);
  clearPaint();

  runPrePaint();

  expect(painted()).toEqual(paints);
});

test.for([
  { name: 'nothing', kept: null },
  { name: 'broken JSON', kept: '{not json' },
  { name: 'markup', kept: '{"locale":"<script>","dir":"rtl"}' },
  { name: 'no language', kept: '{"locale":null,"dir":"rtl"}' },
])('$name in storage leaves the page’s own language alone', ({ kept }) => {
  if (kept !== null) localStorage.setItem(LANGUAGE_CACHE_STORAGE_KEY, kept);

  runPrePaint();

  expect(painted()).toEqual({ lang: null, dir: null });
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
  applyLanguageToDom({ preference: 'es', locale: 'es' });
  clearPaint();

  runPrePaint();

  expect(painted()).toEqual({ lang: 'es', dir: 'ltr' });
  expect(startupLocale()).toBe('es');
});
