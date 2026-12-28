import { afterAll, expect, onTestFinished, test, vi } from 'vitest';
import { installBrowserRecorder } from '@/settings/root/browser-device-settings.test-helper';

test('an error nothing catches is thrown while the test replaces WebSocket', async () => {
  const replacement = class {};
  vi.stubGlobal('WebSocket', replacement);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  setTimeout(() => {
    throw new Error('thrown while WebSocket is replaced');
  });
  await new Promise((resolve) => setTimeout(resolve));

  expect(globalThis.WebSocket).toBe(replacement);
});

test('reports two uncaught errors while diagnostics listen', () => {
  onTestFinished(installBrowserRecorder());
  expect(() => reportError(new Error('recorded but uncaught'))).not.toThrow();
  expect(() => reportError(new Error('uncaught after it'))).not.toThrow();
});

test('leaves a rejection unhandled while diagnostics listen', async () => {
  onTestFinished(installBrowserRecorder());
  const observed = new Promise<PromiseRejectionEvent>((resolve) =>
    window.addEventListener('unhandledrejection', resolve, { once: true }),
  );
  const rejected = Promise.reject(new Error('recorded but unhandled'));
  expect((await observed).promise).toBe(rejected);
});

test('handles its own error after the uncaught ones', () => {
  window.addEventListener('error', (event) => event.preventDefault(), { once: true });
  expect(() => reportError(new Error('handled'))).not.toThrow();
});

afterAll(() => {
  window.addEventListener('error', () => {});
  const leftoverCheck = vi.spyOn(navigator.storage, 'getDirectory').mockImplementation(() => {
    leftoverCheck.mockRestore();
    reportError(new Error('uncaught while the page is handed over'));
    return navigator.storage.getDirectory();
  });
});
