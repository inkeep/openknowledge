import type { LanguagePreference, SupportedLocale } from '@inkeep/openknowledge-core';
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNoticeCards, shownNotices } from '@/components/ui/base-toast.test-helper';
import { toast } from '@/lib/toast';
import { useControlledTime } from '../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { dynamicActivate } from './activate-locale';
import { activatePseudoLocale } from './dev-pseudo-locale';
import { i18n } from './i18n';
import { showLocaleLoadFailureNotice } from './locale-load-failure-notice';
import {
  applyLanguageToDom,
  LANGUAGE_CACHE_STORAGE_KEY,
  readCachedLanguagePreference,
  useApplyConfigLanguage,
} from './use-apply-config-language';

const UNKNOWN_TO_THIS_VERSION = 'ja' as LanguagePreference;

interface Setting {
  readonly preference: LanguagePreference | undefined;
  readonly userConfigSynced?: boolean;
}

function Language({ preference, userConfigSynced = true }: Setting) {
  useApplyConfigLanguage({ preference, userConfigSynced });
  return null;
}

function tree(setting: Setting) {
  return (
    <>
      <BaseToaster />
      <Language {...setting} />
    </>
  );
}

async function renderLanguage(setting: Setting) {
  const view = await act(async () => renderWithI18n(tree(setting)));
  return {
    unmount: view.unmount,
    set: (next: Setting) => act(async () => view.rerender(tree(next))),
  };
}

function askForLanguages(languages: readonly string[]): void {
  Object.defineProperty(navigator, 'languages', { value: languages, configurable: true });
  onTestFinished(() => {
    Reflect.deleteProperty(navigator, 'languages');
  });
}

function refuseCatalogs(...locales: [SupportedLocale, ...SupportedLocale[]]): Promise<void> {
  onTestFinished(() => commands.stopServingPathBytes());
  const [first, ...rest] = locales.map((locale) => ({
    pathname: `/src/locales/${locale}/messages.json`,
    contentType: 'text/plain',
    status: 503,
    body: '',
  }));
  return commands.servePathBytes(first, ...rest);
}

const painted = () => ({
  lang: document.documentElement.getAttribute('lang'),
  dir: document.documentElement.getAttribute('dir'),
});

const cached = (): unknown =>
  JSON.parse(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY) ?? 'null');

beforeAll(async () => {
  for (const locale of ['es', 'zh-Hant', 'fr', 'ar'] as const) await dynamicActivate(locale);
  await activatePseudoLocale();
  await dynamicActivate('en');
});

afterEach(async () => {
  vi.restoreAllMocks();
  act(() => toast.clearAll());
  cleanup();
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
  localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
  await dynamicActivate('en');
});

describe('the language the app speaks, paints on the page and keeps for the next first paint', () => {
  test.for<{
    name: string;
    saved: LanguagePreference | undefined;
    browser: readonly string[];
    speaks: { lang: SupportedLocale; dir: 'ltr' | 'rtl' };
  }>([
    {
      name: 'is the saved one over the browser’s',
      saved: 'es',
      browser: ['fr-CA', 'en-US'],
      speaks: { lang: 'es', dir: 'ltr' },
    },
    {
      name: 'runs right to left when that is saved',
      saved: 'ar',
      browser: ['en-US'],
      speaks: { lang: 'ar', dir: 'rtl' },
    },
    {
      name: 'is the browser’s, script and all',
      saved: 'system',
      browser: ['zh-TW'],
      speaks: { lang: 'zh-Hant', dir: 'ltr' },
    },
    {
      name: 'is the browser’s with nothing saved',
      saved: undefined,
      browser: ['fr-CA', 'en-US'],
      speaks: { lang: 'fr', dir: 'ltr' },
    },
    {
      name: 'skips one it cannot lay out unasked',
      saved: 'system',
      browser: ['ar-EG', 'fr-CA'],
      speaks: { lang: 'fr', dir: 'ltr' },
    },
    {
      name: 'is the browser’s for an unknown one',
      saved: UNKNOWN_TO_THIS_VERSION,
      browser: ['fr-CA'],
      speaks: { lang: 'fr', dir: 'ltr' },
    },
  ])('$name', async ({ saved, browser, speaks }) => {
    askForLanguages(browser);

    await renderLanguage({ preference: saved });

    expect(i18n.locale).toBe(speaks.lang);
    expect(painted()).toEqual(speaks);
    expect(cached()).toEqual({ pref: saved ?? 'system', locale: speaks.lang, dir: speaks.dir });
    expect(shownNotices()).toEqual([]);
  });
});

test('the language the last session painted stands until the saved settings have loaded', async () => {
  askForLanguages(['fr-CA']);
  applyLanguageToDom({ preference: 'zh-Hans', locale: 'zh-Hans' });
  const lastSession = { pref: 'zh-Hans', locale: 'zh-Hans', dir: 'ltr' };

  const language = await renderLanguage({ preference: undefined, userConfigSynced: false });
  expect(i18n.locale).toBe('en');
  expect(painted()).toEqual({ lang: 'zh-Hans', dir: 'ltr' });
  expect(cached()).toEqual(lastSession);

  await language.set({ preference: undefined });
  expect(i18n.locale).toBe('fr');
  expect(painted()).toEqual({ lang: 'fr', dir: 'ltr' });
  expect(cached()).toEqual({ pref: 'system', locale: 'fr', dir: 'ltr' });
});

test('a language that arrives after another was chosen, or after the page is gone, is not painted', async () => {
  const spanish = { pref: 'es', locale: 'es', dir: 'ltr' };
  const language = await renderLanguage({ preference: 'bn' });
  await language.set({ preference: 'es' });
  await act(async () => {
    await import('@/locales/bn/messages.json');
  });
  expect(i18n.locale).toBe('es');
  expect(painted()).toEqual({ lang: 'es', dir: 'ltr' });
  expect(cached()).toEqual(spanish);

  await language.set({ preference: 'ur' });
  language.unmount();
  await act(async () => {
    await dynamicActivate('ur');
  });
  expect(i18n.locale).toBe('ur');
  expect(painted()).toEqual({ lang: 'es', dir: 'ltr' });
  expect(cached()).toEqual(spanish);
});

describe('a language that cannot be loaded', () => {
  test('leaves the one being read in place and says so once, in its words, until another one works', async () => {
    useControlledTime();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await dynamicActivate('es');
    applyLanguageToDom({ preference: 'es', locale: 'es' });
    await refuseCatalogs('ko', 'hi');
    const titles = () => shownNotices().map(({ title }) => title);

    const language = await renderLanguage({ preference: 'ko' });
    await expect.poll(titles, { timeout: 10_000 }).toEqual([expect.stringMatching(/coreano/i)]);
    await language.set({ preference: 'hi' });
    await expect.poll(titles, { timeout: 10_000 }).toEqual([expect.stringMatching(/hindi/i)]);
    expect(i18n.locale).toBe('es');
    expect(painted()).toEqual({ lang: 'es', dir: 'ltr' });
    expect(cached()).toEqual({ pref: 'es', locale: 'es', dir: 'ltr' });

    act(() => {
      toast.show({ title: 'Saved to disk', lifetime: { kind: 'until-closed' } });
    });
    await language.set({ preference: 'fr' });
    await expect.poll(titles).toEqual(['Saved to disk']);
    expect(painted()).toEqual({ lang: 'fr', dir: 'ltr' });
  });

  test('is not mentioned once the person has moved on to another', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await refuseCatalogs('id');

    const language = await renderLanguage({ preference: 'id' });
    await language.set({ preference: 'fr' });
    await expect
      .poll(() => warn.mock.calls.flat().join('\n'), { timeout: 10_000 })
      .toContain('"locale":"id"');
    await act(async () => {});

    expect(i18n.locale).toBe('fr');
    expect(shownNoticeCards()).toHaveLength(0);
  });

  test('can be asked for again from its notice', async () => {
    const reload = vi.fn();
    await renderLanguage({ preference: 'en' });

    act(() => showLocaleLoadFailureNotice({ locale: 'es', reload }));
    await page.getByRole('button', { name: 'Reload' }).click();

    expect(reload).toHaveBeenCalledOnce();
  });
});

test('a browser that refuses storage still gets its language', async () => {
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  });

  await renderLanguage({ preference: 'ar' });

  expect(painted()).toEqual({ lang: 'ar', dir: 'rtl' });
  expect(shownNotices()).toEqual([]);
});

test('the choice an earlier session kept is read back, and anything else kept there is ignored', () => {
  const readBack = (kept: string) => {
    localStorage.setItem('ok-language-v1', kept);
    return readCachedLanguagePreference();
  };

  expect(readCachedLanguagePreference()).toBeUndefined();
  expect(readBack('{"pref":"zh-Hans","locale":"zh-Hans","dir":"ltr"}')).toBe('zh-Hans');
  expect(readBack('{"pref":"system","locale":"fr","dir":"ltr"}')).toBe('system');
  expect(readBack('{"pref":"kl-GL","locale":"en","dir":"ltr"}')).toBeUndefined();
  expect(readBack('{not json')).toBeUndefined();
});

test('the pseudolocale asked for in the address shows before settings load and leaves nothing behind', async () => {
  const address = location.href;
  const pseudo = new URL(address);
  pseudo.searchParams.set('lang', 'pseudo');
  history.replaceState(history.state, '', pseudo);
  onTestFinished(() => history.replaceState(history.state, '', address));

  const language = await renderLanguage({ preference: 'es', userConfigSynced: false });
  await expect.poll(() => i18n.locale).toBe('pseudo');
  await act(() => dynamicActivate('en'));
  await language.set({ preference: 'es' });
  await expect.poll(() => i18n.locale).toBe('pseudo');
  expect(painted()).toEqual({ lang: null, dir: null });
  expect(cached()).toBeNull();

  history.replaceState(history.state, '', address);
  await language.set({ preference: 'fr' });
  expect(i18n.locale).toBe('fr');
});
