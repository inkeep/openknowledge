import { type Attributes, type Tracer, trace } from '@opentelemetry/api';
import { screen, waitFor, within } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import koreanCatalog from '@/locales/ko/messages.json?raw';
import { openPersonalSettingsPage } from './personal-settings-page.test-helper';

async function holdKoreanCatalog(): Promise<() => void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  Object.assign(globalThis, { koreanCatalogReleased: promise });
  await commands.servePathBytes({
    pathname: '/src/locales/ko/messages.json',
    contentType: 'text/javascript',
    body: `await globalThis.koreanCatalogReleased; export default ${koreanCatalog};`,
  });
  onTestFinished(async () => {
    resolve();
    await commands.stopServingPathBytes();
  });
  return resolve;
}

type SettingsPage = Awaited<ReturnType<typeof openPersonalSettingsPage>>;

async function openLanguageMenu(settings: SettingsPage, label: string) {
  await settings.user.click(await screen.findByRole('combobox', { name: label }));
  return within(await screen.findByRole('listbox'));
}

function successToastTitles(): string[] {
  return shownNotices()
    .filter(({ type }) => type === 'success')
    .flatMap(({ title }) => (title ? [title] : []));
}

function recordLanguageSpans(): Attributes[] {
  const recorded: Attributes[] = [];
  const getTracer = vi.spyOn(trace, 'getTracer').mockImplementation(
    () =>
      ({
        startSpan: (name: string, options?: { attributes?: Attributes }) => {
          if (name === 'ok.language.preferenceChanged') recorded.push(options?.attributes ?? {});
          return { end: () => undefined };
        },
      }) as unknown as Tracer,
  );
  onTestFinished(() => getTracer.mockRestore());
  return recorded;
}

test('picking 한국어 translates the page once its words arrive, and the account reads it back', async () => {
  const releaseCatalog = await holdKoreanCatalog();
  const spans = recordLanguageSpans();
  const settings = await openPersonalSettingsPage('Cloud web', { 'appearance.language': 'en' });
  const menu = await openLanguageMenu(settings, 'Language');
  await settings.user.click(menu.getByRole('option', { name: '한국어' }));

  await settings.settled();
  expect(spans).toEqual([{ 'ok.language.from': 'en', 'ok.language.to': 'ko' }]);
  expect(document.documentElement).toHaveAttribute('lang', 'en');
  expect(await screen.findByText('Language set to 한국어')).toBeVisible();
  expect(screen.queryByText('언어이(가) 한국어(으)로 설정됨')).toBeNull();

  releaseCatalog();
  await waitFor(() => expect(document.documentElement).toHaveAttribute('lang', 'ko'));
  expect(screen.getByRole('heading', { name: '모양 및 편집', level: 1 })).toBeVisible();
  expect(screen.getByRole('combobox', { name: '언어' })).toHaveTextContent('한국어');
  expect(await screen.findByText('언어이(가) 한국어(으)로 설정됨')).toBeVisible();
  expect(screen.queryByText('Language set to 한국어')).toBeNull();
  expect((await settings.fake.accountSettings()).settings['appearance.language']).toMatchObject({
    value: 'ko',
    source: 'chosen',
  });
  await settings.refresh();
  expect(document.documentElement).toHaveAttribute('lang', 'ko');
});

test('each setting keeps one confirmation when the language changes under it', async () => {
  const settings = await openPersonalSettingsPage('Cloud web', {
    'appearance.language': 'en',
    'editor.wordWrap': true,
  });
  await settings.user.click(await screen.findByRole('switch', { name: 'Word wrap' }));
  await settings.settled();
  await waitFor(() => expect(successToastTitles()).toEqual(['Word wrap turned off']));

  const held = settings.holdNextChange();
  onTestFinished(() => held.release());
  const menu = await openLanguageMenu(settings, 'Language');
  await settings.user.click(menu.getByRole('option', { name: 'español' }));
  await held.reached;
  await waitFor(() => expect(document.documentElement).toHaveAttribute('lang', 'es'));
  held.release();
  await settings.settled();
  await waitFor(() => expect(successToastTitles()).toContain('Idioma establecido en español'));

  await settings.user.click(await screen.findByRole('switch', { name: 'Ajuste de línea' }));
  await settings.settled();
  await waitFor(() =>
    expect(successToastTitles().sort()).toEqual([
      'Ajuste de línea activado',
      'Idioma establecido en español',
    ]),
  );
});

test('picking System hands the language back to the browser', async () => {
  await import('@/locales/zh-Hans/messages.json');
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
  onTestFinished(() => languages.mockRestore());
  const spans = recordLanguageSpans();
  const settings = await openPersonalSettingsPage('Cloud web', {
    'appearance.language': 'zh-Hans',
  });
  const menu = await openLanguageMenu(settings, '语言');
  expect(document.documentElement).toHaveAttribute('lang', 'zh-Hans');
  await settings.user.click(menu.getByRole('option', { name: '跟随系统' }));

  await waitFor(() => expect(document.documentElement).toHaveAttribute('lang', 'en'));
  expect(screen.getByRole('combobox', { name: 'Language' })).toHaveTextContent('System');
  await settings.settled();
  expect(spans).toEqual([{ 'ok.language.from': 'zh-Hans', 'ok.language.to': 'system' }]);
  expect(await screen.findByText('Language set to System', {}, { timeout: 4000 })).toBeVisible();
  expect((await settings.fake.accountSettings()).settings['appearance.language']).toMatchObject({
    value: 'system',
    source: 'chosen',
  });
});

test('a language this version does not recognize puts the system language in effect, shows the menu with nothing picked, and saves a language picked next', async () => {
  await import('@/locales/es/messages.json');
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
  onTestFinished(() => languages.mockRestore());
  const settings = await openPersonalSettingsPage('Cloud web', { 'appearance.language': 'es' });
  const chosen = within(await screen.findByRole('combobox', { name: 'Idioma' }));
  const capitalized = 'a language name starts with a capital letter';
  expect(chosen.getByText('español').innerText, capitalized).toBe('Español');
  expect(document.documentElement).toHaveAttribute('lang', 'es');
  const answer = await settings.fake.accountSettings();
  settings.fake.replaceEveryAnswer('me.settings.get', {
    ...answer,
    settings: {
      ...answer.settings,
      'appearance.language': {
        value: 'de',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });
  await settings.refresh();

  await waitFor(() => expect(document.documentElement).toHaveAttribute('lang', 'en'));
  const language = await screen.findByRole('combobox', {
    name: 'Language',
    description: /This version of OpenKnowledge doesn't recognize the saved value/,
  });
  expect(language).toHaveTextContent('Choose a value');

  const menu = await openLanguageMenu(settings, 'Language');
  expect(
    ['español', 'français', 'português (Brasil)', 'polski', 'русский'].map(
      (name) => menu.getByText(name).innerText,
    ),
    capitalized,
  ).toEqual(['Español', 'Français', 'Português (Brasil)', 'Polski', 'Русский']);
  await settings.user.click(menu.getByRole('option', { name: 'español' }));
  await settings.settled();
  expect(settings.writes).toEqual([{ set: { 'appearance.language': 'es' } }]);
});
