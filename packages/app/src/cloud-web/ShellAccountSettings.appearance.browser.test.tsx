import { LocalMySettingsSchema } from '@inkeep/openknowledge-core/local-api';
import { CloudServerSchema } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { ThemeProvider } from 'next-themes';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { createQueryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { i18n } from '@/lib/i18n';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { ShellAccountSettings } from './ShellAccountSettings';
import { ShellCachedLanguage } from './ShellCachedLanguage';

afterEach(async () => {
  cleanup();
  localStorage.removeItem('ok-theme-v1');
  localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
  document.documentElement.className = '';
  document.documentElement.removeAttribute('lang');
  document.documentElement.removeAttribute('dir');
  await dynamicActivate('en');
});

test('keeps the first-paint appearance until the personal read answers, then follows changed entries', async () => {
  await dynamicActivate('fr');
  document.documentElement.lang = 'fr';
  document.documentElement.dir = 'ltr';
  localStorage.setItem('ok-theme-v1', 'dark');
  localStorage.setItem(
    LANGUAGE_CACHE_STORAGE_KEY,
    JSON.stringify({ pref: 'fr', locale: 'fr', dir: 'ltr' }),
  );
  const endpoint = createLocalEndpointStandIn();
  await endpoint.personalSettings.set({ 'appearance.theme': 'light', 'appearance.language': 'es' });
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  endpoint.answerLocal('me.settings.get', async () => {
    reached.resolve();
    await release.promise;
    return LocalMySettingsSchema.parse(await endpoint.personalSettings.read());
  });
  endpoint.answerLocal('account.get', () => ({
    kind: 'signed_out',
    cloudOrigin: location.origin,
  }));
  const connections = createDesktopClients({
    cloudServer: CloudServerSchema.parse(location.origin),
    ...endpoint.inputs,
  });
  installClients(connections);
  const queries = createQueryClient();
  queries.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-out' });
  const view = render(
    <QueryClientProvider client={queries}>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="ok-theme-v1">
        <ShellAccountSettings>
          <ShellCachedLanguage />
        </ShellAccountSettings>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  try {
    await reached.promise;
    await waitFor(() => expect(document.documentElement.classList.contains('dark')).toBe(true));
    expect(i18n.locale).toBe('fr');
    expect(document.documentElement.lang).toBe('fr');
    await import('@/locales/es/messages.json');
    release.resolve();
    await waitFor(() => {
      expect(document.documentElement.classList.contains('light')).toBe(true);
      expect(document.documentElement.lang).toBe('es');
    });
    expect(i18n.locale).toBe('es');
    expect(localStorage.getItem('ok-theme-v1')).toBe('light');
    expect(JSON.parse(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY) ?? 'null')).toEqual({
      pref: 'es',
      locale: 'es',
      dir: 'ltr',
    });
    await import('@/locales/ar/messages.json');
    await endpoint.personalSettings.set({
      'appearance.theme': 'dark',
      'appearance.language': 'ar',
    });
    act(() => endpoint.sendEvent('settings'));
    await waitFor(() => {
      expect(document.documentElement.classList.contains('dark')).toBe(true);
      expect(document.documentElement.lang).toBe('ar');
      expect(document.documentElement.dir).toBe('rtl');
    });
    expect(i18n.locale).toBe('ar');
  } finally {
    release.resolve();
    view.unmount();
    queries.clear();
  }
});

const ARABIC_HOME = 'الرئيسية';

test('on the Cloud web the language and theme of the account replace the copies this browser kept, which stay as they were until the account answers', async () => {
  onTestFinished(cleanupCloudWeb);
  await page.viewport(1280, 800);
  const kept = {
    theme: 'light',
    language: { pref: 'ar', locale: 'ar', dir: 'rtl' },
    pair: JSON.stringify({
      pref: 'light',
      light: { id: 'nord', dark: false },
      dark: { id: 'nord', dark: true },
    }),
  };
  const copies = () => ({
    theme: localStorage.getItem('ok-theme-v1'),
    language: JSON.parse(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY) ?? 'null'),
    pair: localStorage.getItem('ok-color-theme-pair-v1'),
  });
  localStorage.setItem('ok-theme-v1', kept.theme);
  localStorage.setItem(LANGUAGE_CACHE_STORAGE_KEY, JSON.stringify(kept.language));
  localStorage.setItem('ok-color-theme-pair-v1', kept.pair);
  const copied = vi.spyOn(Storage.prototype, 'setItem');
  onTestFinished(() => copied.mockRestore());
  const languagesCopied = () =>
    copied.mock.calls.flatMap(([name, value]) =>
      name === LANGUAGE_CACHE_STORAGE_KEY ? [JSON.parse(value)] : [],
    );
  const holds =
    Promise.withResolvers<Record<'account' | 'settings', ReturnType<SettingsApiFake['hold']>>>();
  renderCloudWebAt(
    '/acme',
    {
      workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }],
      settings: { 'appearance.theme': 'dark', 'appearance.language': 'fr' },
      themeProvider: true,
    },
    undefined,
    (fake) =>
      holds.resolve({ account: fake.hold('me.get'), settings: fake.hold('me.settings.get') }),
  );
  const { account, settings } = await holds.promise;
  onTestFinished(() => {
    account.release();
    settings.release();
  });
  const { documentElement } = document;

  await account.reached;
  account.release();
  await settings.reached;
  await expect.poll(() => [documentElement.lang, documentElement.dir]).toEqual(['ar', 'rtl']);
  await expect.element(page.getByRole('link', { name: ARABIC_HOME, exact: true })).toBeVisible();
  expect(documentElement).not.toHaveClass('dark');
  expect(copies()).toEqual(kept);
  expect(languagesCopied().filter(({ locale }) => locale !== 'ar')).toEqual([]);

  settings.release();
  await expect.poll(() => [documentElement.lang, documentElement.dir]).toEqual(['fr', 'ltr']);
  await expect.element(page.getByRole('link', { name: 'Accueil', exact: true })).toBeVisible();
  await expect.element(page.getByRole('link', { name: ARABIC_HOME })).not.toBeInTheDocument();
  await expect.element(documentElement).toHaveClass('dark');
  expect(copies()).toMatchObject({
    theme: 'dark',
    language: { pref: 'fr', locale: 'fr' },
    pair: null,
  });
});

test('a kept language that is still loading when the account answers changes neither the page nor the copy once it arrives', async ({
  signal,
}) => {
  onTestFinished(cleanupCloudWeb);
  await page.viewport(1280, 800);
  const asked = Promise.withResolvers<void>();
  const arrival = Promise.withResolvers<void>();
  vi.doMock('@/locales/ur/messages.json', async (importOriginal) => {
    asked.resolve();
    await arrival.promise;
    return importOriginal();
  });
  onTestFinished(() => {
    arrival.resolve();
    vi.doUnmock('@/locales/ur/messages.json');
  });
  localStorage.setItem(
    LANGUAGE_CACHE_STORAGE_KEY,
    JSON.stringify({ pref: 'ur', locale: 'ur', dir: 'rtl' }),
  );
  renderCloudWebAt(
    '/acme',
    {
      workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }],
      settings: { 'appearance.language': 'fr' },
    },
    undefined,
    (fake) => {
      const { release } = fake.hold('me.settings.get');
      void asked.promise.then(release);
    },
  );
  const { documentElement } = document;
  const frenchHome = page.getByRole('link', { name: 'Accueil', exact: true });
  await expect.poll(() => [documentElement.lang, documentElement.dir]).toEqual(['fr', 'ltr']);
  await expect.element(frenchHome).toBeVisible();

  arrival.resolve();
  await import('@/locales/ur/messages.json');
  await framesPassed(signal);
  expect([documentElement.lang, documentElement.dir]).toEqual(['fr', 'ltr']);
  await expect.element(frenchHome).toBeVisible();
  expect(JSON.parse(localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY) ?? 'null')).toEqual({
    pref: 'fr',
    locale: 'fr',
    dir: 'ltr',
  });
});
