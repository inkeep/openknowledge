import type { UninstallDispatchResult } from '@inkeep/openknowledge-core/uninstall-bridge';
import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';

test('the uninstall window opens in the language the app handed over, first waiting and then with what main sends', async () => {
  const ready = Promise.withResolvers<UninstallDispatchResult>();
  let readyRequests = 0;
  window.okUninstall = {
    ready: () => {
      readyRequests += 1;
      return ready.promise;
    },
    send: () => Promise.resolve({ kind: 'accepted' }),
  };
  onTestFinished(() => {
    delete window.okUninstall;
  });
  onTestFinished(() => ready.resolve({ kind: 'refused', reason: 'unknown-window' }));

  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  onTestFinished(() => root.remove());

  const originalUrl = window.location.href;
  const url = new URL(originalUrl);
  url.searchParams.set('locale', 'es');
  window.history.replaceState(null, '', url);
  onTestFinished(() => window.history.replaceState(null, '', originalUrl));

  await import('@/locales/es/messages.json');
  await import('./main');

  await expect.poll(() => readyRequests).toBeGreaterThan(0);
  await expect
    .element(page.getByRole('main').getByText('Preparando la desinstalación de OpenKnowledge'))
    .toBeVisible();
  expect(document.documentElement.lang).toBe('es');

  ready.resolve({ kind: 'screen', screen: { kind: 'result', outcome: 'success' } });

  await expect
    .element(page.getByRole('alertdialog', { name: 'Se eliminaron los archivos de OpenKnowledge' }))
    .toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Mostrar en el Finder' })).toBeVisible();
  expect(page.getByText('Preparando la desinstalación de OpenKnowledge').query()).toBeNull();
});
