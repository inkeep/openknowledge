import type { SupportedLocale } from '@inkeep/openknowledge-core/i18n/locales';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { expectHeaderFitsNow } from './app-header-fit.test-helper';
import { type HeaderWindowOptions, openHeaderWindow } from './app-header-window.test-helper';
import {
  ARABIC_HEADER_FONT,
  BENGALI_HEADER_FONT,
  DEVANAGARI_HEADER_FONT,
  type HeaderFont,
  loadHeaderFont,
} from './header-font.test-helper';

const FONTS: Partial<Record<SupportedLocale, HeaderFont>> = {
  ar: ARABIC_HEADER_FONT,
  bn: BENGALI_HEADER_FONT,
  hi: DEVANAGARI_HEADER_FONT,
};

test.each<{
  platform: HeaderWindowOptions['platform'];
  locales: readonly [SupportedLocale, ...SupportedLocale[]];
}>([
  { platform: 'darwin', locales: ['en', 'ar'] },
  { platform: 'linux', locales: ['id', 'bn', 'ar', 'zh-Hant'] },
  { platform: 'win32', locales: ['id', 'hi', 'ar', 'ko', 'zh-Hans'] },
])(
  'at the smallest $platform window the header fits beside the window buttons, named in the language you choose ($locales)',
  async ({ platform, locales }) => {
    const fontOf = (locale: SupportedLocale) => (platform === 'darwin' ? undefined : FONTS[locale]);
    for (const locale of locales) {
      const font = fontOf(locale);
      if (font !== undefined) await loadHeaderFont(font);
    }
    const [first, ...others] = locales;
    const options = { platform, beta: true };
    const { viewport, changeLanguage } = await openHeaderWindow({ ...options, locale: first });
    expect({ width: innerWidth, height: innerHeight }).toEqual(viewport);
    await expectHeaderFitsNow({ ...options, locale: first }, fontOf(first));
    for (const locale of others) {
      await changeLanguage(locale);
      await expectHeaderFitsNow({ ...options, locale }, fontOf(locale));
      for (const item of page.getByRole('menubar').getByRole('menuitem').elements()) {
        const { width, height } = item.getBoundingClientRect();
        expect(
          Math.min(width, height),
          `${item.textContent} is big enough to hit`,
        ).toBeGreaterThanOrEqual(24);
      }
    }
  },
);
