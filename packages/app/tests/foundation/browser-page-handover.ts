import { aroundAll } from 'vitest';
import { commands, server } from 'vitest/browser';

const { caches, navigator } = window;
const { serviceWorker, storage } = navigator;

async function keptByThePage(): Promise<string[]> {
  const directory = await storage.getDirectory().catch((error: unknown) => {
    // UPSTREAM(playwright@1.66.1): WebKit exposes the private file system in an ephemeral context but rejects opening it.
    if (
      server.browser === 'webkit' &&
      error instanceof DOMException &&
      error.name === 'UnknownError'
    )
      return null;
    throw error;
  });
  const files = directory === null ? [] : await Array.fromAsync(directory.keys());
  const workers = await serviceWorker.getRegistrations();
  const cookies = document.cookie === '' ? [] : document.cookie.split('; ');
  return [
    ...cookies.map((cookie) => `the cookie ${cookie.split('=')[0]}`),
    ...(await caches.keys()).map((name) => `the cache ${name}`),
    ...files.map((name) => `the file ${name}`),
    ...workers.map(({ scope }) => `the service worker of ${scope}`),
  ];
}

const found = new Set(await keptByThePage());
const touchPoints = navigator.maxTouchPoints;

aroundAll(async (runFile) => {
  await runFile();
  await commands.stopServingPathBytes();
  if (server.browser === 'chromium') await commands.endPageOverrides();
  if (navigator.maxTouchPoints !== touchPoints)
    throw new Error(
      'This file switched the touch screen itself, and the next test file in the same page is left without one. The pages of *.touch.browser.test files have a touch screen from the start. A test that has to switch it belongs in a file without .touch. in its name.',
    );
  const left = (await keptByThePage()).filter((name) => !found.has(name));
  if (left.length === 0) return;
  throw new Error(
    `This file leaves ${left.join(', ')} behind, and the next test file runs in the same page. Remove it in onTestFinished.`,
  );
});
