import { expect, test } from 'vitest';

test('finds none of what the file before it left on', async () => {
  expect(matchMedia('(pointer: coarse)').matches).toBe(false);
  expect(matchMedia('(forced-colors: active)').matches).toBe(false);
  expect(new Intl.DateTimeFormat().resolvedOptions().timeZone).not.toBe('Etc/GMT+12');
  expect(await (await fetch('/favicon.svg')).text()).not.toBe('left behind');
});

test('leaves a cookie, a cache, a file and a service worker in the page', async () => {
  // biome-ignore lint/suspicious/noDocumentCookie: the guard reads what document.cookie holds.
  document.cookie = 'left-cookie=1; path=/';
  await caches.open('left-cache');
  await (await navigator.storage.getDirectory()).getFileHandle('left-file', { create: true });
  await navigator.serviceWorker.register(new URL('./left-service-worker.js', import.meta.url));

  expect(document.cookie).toBe('left-cookie=1');
});
