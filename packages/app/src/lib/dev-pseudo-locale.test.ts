import { afterEach, expect, test, vi } from 'vitest';
import enCatalog from '@/locales/en/messages.json';
import { activatePseudoLocale, isPseudoLocaleRequested } from './dev-pseudo-locale';
import { i18n } from './i18n';

afterEach(() => {
  i18n.activate('en');
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('the pseudolocale marks up the interface text', async () => {
  const prose = Object.entries(enCatalog.messages)
    .map(([id, [text]]) => ({ id, text }))
    .find(({ text }) => typeof text === 'string' && /^[A-Za-z]+ [A-Za-z ]+$/.test(text));
  if (prose === undefined) throw new Error('the en catalog holds no plain message to probe with');
  expect(i18n._(prose.id)).toBe(prose.text);

  await activatePseudoLocale();

  expect(i18n._(prose.id)).toMatch(/[^\p{ASCII}]/u);
});

test('only ?lang=pseudo asks for it, and a shipped build does not answer to it', () => {
  const requestedAt = (search: string) => {
    vi.stubGlobal('window', { location: { search } });
    return isPseudoLocaleRequested();
  };
  expect(requestedAt('?lang=pseudo')).toBe(true);
  expect(requestedAt('?lang=es')).toBe(false);
  expect(requestedAt('')).toBe(false);

  vi.stubEnv('PROD', true);
  expect(requestedAt('?lang=pseudo')).toBe(false);
});
