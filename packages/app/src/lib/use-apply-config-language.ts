import { readBrowserLanguages } from '@inkeep/openknowledge-core/i18n/browser-locale-provider';
import { localeDirection } from '@inkeep/openknowledge-core/i18n/direction';
import {
  AUTO_DETECTABLE_LOCALES,
  type LanguagePreference,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from '@inkeep/openknowledge-core/i18n/locales';
import { resolveLocale } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { useEffect } from 'react';
import { dynamicActivate } from './activate-locale';
import { localItem } from './browser-storage/web-storage';
import { activatePseudoLocale, isPseudoLocaleRequested } from './dev-pseudo-locale';
import {
  dismissLocaleLoadFailureNotice,
  showLocaleLoadFailureNotice,
} from './locale-load-failure-notice';

export const LANGUAGE_CACHE_STORAGE_KEY = 'ok-language-v1';

const languageItem = localItem(LANGUAGE_CACHE_STORAGE_KEY, {
  per: 'app',
  because:
    'the pre-paint script prepaint/app-prepaint.js reads this unscoped name before the window knows its brain or account',
});

export interface ApplyLanguageInput {
  preference: LanguagePreference;
  locale: SupportedLocale;
}

export function tagPageLanguage(locale: SupportedLocale): void {
  const root = document.documentElement;
  root.lang = locale;
  root.dir = localeDirection(locale);
}

export function applyLanguageToDom({ preference, locale }: ApplyLanguageInput): void {
  if (typeof document === 'undefined') return;

  tagPageLanguage(locale);
  languageItem.write(JSON.stringify({ pref: preference, locale, dir: localeDirection(locale) }));
}

export function narrowLanguagePreference(value: unknown): LanguagePreference | undefined {
  if (value === 'system') return 'system';
  return SUPPORTED_LOCALES.includes(value as SupportedLocale)
    ? (value as SupportedLocale)
    : undefined;
}

export function readCachedLanguagePreference(): LanguagePreference | undefined {
  const raw = languageItem.read();
  if (raw === null) return undefined;
  try {
    return narrowLanguagePreference((JSON.parse(raw) as { pref?: unknown }).pref);
  } catch {
    return undefined;
  }
}

export function useApplyConfigLanguage({
  preference,
  userConfigSynced,
}: {
  preference: LanguagePreference | undefined;
  userConfigSynced: boolean;
}): void {
  useEffect(() => {
    if (isPseudoLocaleRequested()) {
      void activatePseudoLocale().catch((error: unknown) => {
        console.warn(
          JSON.stringify({ event: 'ok-pseudo-locale-activate-failed', error: String(error) }),
        );
      });
      return;
    }

    if (!userConfigSynced) return;

    const { locale } = resolveLocale({
      override: undefined,
      storedPreference: preference,
      preferenceList: readBrowserLanguages(),
      supportedLocales: SUPPORTED_LOCALES,
      autoDetectableLocales: AUTO_DETECTABLE_LOCALES,
    });

    let superseded = false;

    dynamicActivate(locale)
      .then(() => {
        if (superseded) return;
        dismissLocaleLoadFailureNotice();
        applyLanguageToDom({ preference: preference ?? 'system', locale });
      })
      .catch((error: unknown) => {
        console.warn(
          JSON.stringify({ event: 'ok-locale-activate-failed', locale, error: String(error) }),
        );
        if (superseded) return;
        showLocaleLoadFailureNotice({ locale });
      });

    return () => {
      superseded = true;
    };
  }, [preference, userConfigSynced]);
}
