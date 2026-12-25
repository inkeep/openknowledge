import { SUPPORTED_LOCALES } from '@inkeep/openknowledge-core/i18n/locales';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import { dynamicActivate } from './activate-locale';
import { i18n } from './i18n';
import { tagPageLanguage } from './use-apply-config-language';

declare global {
  interface Window {
    __OK_STARTUP_LOCALE__?: string;
  }
}

function supportedLocale(tag: string | undefined) {
  return SUPPORTED_LOCALES.find((locale) => locale === tag);
}

function tagActiveLanguage(): void {
  tagPageLanguage(supportedLocale(i18n.locale) ?? FALLBACK_LOCALE);
}

export async function startupLanguageReady(limitMs: number): Promise<void> {
  const locale = supportedLocale(window.__OK_STARTUP_LOCALE__) ?? FALLBACK_LOCALE;
  const loaded = dynamicActivate(locale)
    .catch((error: unknown) => {
      console.warn(
        JSON.stringify({ event: 'ok-startup-locale-failed', locale, error: String(error) }),
      );
    })
    .then(tagActiveLanguage);
  const late = Promise.withResolvers<void>();
  const limit = setTimeout(() => {
    console.warn(JSON.stringify({ event: 'ok-startup-locale-late', locale, limitMs }));
    late.resolve();
  }, limitMs);
  await Promise.race([loaded, late.promise]);
  clearTimeout(limit);
  tagActiveLanguage();
}
