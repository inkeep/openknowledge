import { languages } from '@excalidraw/excalidraw';
import { SUPPORTED_LOCALES } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import { excalidrawLangCode } from './excalidraw-lang.ts';

test('a board speaks the language of the app, and English only where this build offers no other', () => {
  const offered = languages.map(({ code }) => code);
  const languageOf = (code: string) => code.split('-')[0];
  for (const locale of SUPPORTED_LOCALES) {
    const shown = excalidrawLangCode(locale);
    expect(offered, locale).toContain(shown);
    const offersLocale = offered.some((code) => languageOf(code) === languageOf(locale));
    expect(languageOf(shown), locale).toBe(offersLocale ? languageOf(locale) : 'en');
  }
  expect(excalidrawLangCode('zh-Hans')).toBe('zh-CN');
  expect(excalidrawLangCode('zh-Hant')).toBe('zh-TW');
});
