import { FALLBACK_LOCALE, SUPPORTED_LOCALES } from '@inkeep/openknowledge-core';
import { expect, test } from 'vitest';
import catalog from '@/locales/en/messages.json';
import { dynamicActivate } from './activate-locale';
import { i18n } from './i18n';

const english = { ...catalog.messages };

test.each(SUPPORTED_LOCALES)(
  'loads a non-empty catalog for %s, and goes back to the bootstrap locale',
  async (locale) => {
    await dynamicActivate(locale);

    expect(i18n.locale).toBe(locale);
    expect(Object.keys(i18n.messages).length).toBeGreaterThan(0);

    await dynamicActivate(FALLBACK_LOCALE);
    expect(i18n.locale).toBe(FALLBACK_LOCALE);
    expect(i18n.messages).toEqual(english);
  },
);
