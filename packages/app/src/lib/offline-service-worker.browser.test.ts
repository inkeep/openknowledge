import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { createElement } from 'react';
import { expect, type TestContext, test, vi } from 'vitest';
import { LazyEditorApp } from '@/components/lazy-editor-app';
import { registerOfflineServiceWorker } from './offline-service-worker';

test('keeps cleared resource URLs in the warm message when the worker becomes ready', async ({
  onTestFinished,
  signal,
}) => {
  const originalUrl = location.href;
  const originalState = history.state;
  const id = crypto.randomUUID();
  const retainedUrl = new URL(`/favicon.svg?retained=${id}`, location.origin).href;
  const controlUrl = new URL(`/favicon.svg?control=${id}`, location.origin).href;
  const retainedTiming = Promise.withResolvers<PerformanceEntry>();
  const controlTiming = Promise.withResolvers<PerformanceEntry>();
  const readyRequested = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<ServiceWorkerRegistration>();
  const warmMessage = Promise.withResolvers<unknown>();
  const registration = {
    active: { postMessage: (message: unknown) => warmMessage.resolve(structuredClone(message)) },
  } as ServiceWorkerRegistration;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.name === retainedUrl) retainedTiming.resolve(entry);
      if (entry.name === controlUrl) controlTiming.resolve(entry);
    }
  });

  onTestFinished(() => {
    observer.disconnect();
    performance.clearResourceTimings();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    history.replaceState(originalState, '', originalUrl);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(navigator.serviceWorker, 'register').mockResolvedValue(registration);
  vi.spyOn(navigator.serviceWorker, 'ready', 'get').mockImplementation(() => {
    readyRequested.resolve();
    return ready.promise;
  });
  history.replaceState(null, '', '/p/offline-retention/');

  registerOfflineServiceWorker();
  await readyRequested.promise;
  signal.throwIfAborted();
  observer.observe({ type: 'resource' });

  const retainedResponse = await fetch(retainedUrl, { signal });
  expect(retainedResponse.ok).toBe(true);
  await retainedResponse.arrayBuffer();
  expect(await retainedTiming.promise).toBeInstanceOf(PerformanceResourceTiming);
  signal.throwIfAborted();
  expect(performance.getEntriesByName(retainedUrl, 'resource')).toHaveLength(1);

  performance.clearResourceTimings();
  expect(performance.getEntriesByName(retainedUrl, 'resource')).toHaveLength(0);

  const controlResponse = await fetch(controlUrl, { signal });
  expect(controlResponse.ok).toBe(true);
  await controlResponse.arrayBuffer();
  expect(await controlTiming.promise).toBeInstanceOf(PerformanceResourceTiming);
  signal.throwIfAborted();
  expect(performance.getEntriesByName(controlUrl, 'resource')).toHaveLength(1);

  ready.resolve(registration);
  const message = await warmMessage.promise;
  signal.throwIfAborted();
  expect(message).toEqual(
    expect.objectContaining({
      type: 'warm',
      shell: '/p/offline-retention/',
      urls: expect.arrayContaining([controlUrl]),
    }),
  );
  expect(
    message,
    `Warm payload must retain the cleared URL ${retainedUrl}: ${JSON.stringify(message)}`,
  ).toEqual(expect.objectContaining({ urls: expect.arrayContaining([retainedUrl]) }));
});

async function openCloudBrainPage(onTestFinished: TestContext['onTestFinished']) {
  const originalUrl = location.href;
  const originalState = history.state;
  const editor = Promise.withResolvers<Awaited<ReturnType<typeof LazyEditorApp.preload>>>();
  const report = Promise.withResolvers<unknown>();
  const postMessage = vi.fn((message: unknown) => report.resolve(structuredClone(message)));
  const registration = {
    active: { postMessage: (message: unknown) => postMessage(message) },
  } as ServiceWorkerRegistration;
  const cloudShell = document.createElement('meta');
  cloudShell.name = LAUNCHER_SHELL_META_NAME;
  cloudShell.content = CLOUD_WEB_SHELL_META_CONTENT;
  onTestFinished(() => {
    cloudShell.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    history.replaceState(originalState, '', originalUrl);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(navigator.serviceWorker, 'register').mockResolvedValue(registration);
  vi.spyOn(navigator.serviceWorker, 'ready', 'get').mockResolvedValue(registration);
  vi.spyOn(LazyEditorApp, 'preload').mockReturnValue(editor.promise);
  document.head.append(cloudShell);
  history.replaceState(null, '', '/acme/notes/');
  const page: typeof import('./offline-service-worker') = await import(
    /* @vite-ignore */ `/src/lib/offline-service-worker.ts?page=${crypto.randomUUID()}`
  );
  page.registerOfflineServiceWorker();
  page.saveEnteredBrainForOffline('/acme/notes');
  return { editor, postMessage, report: report.promise, ...page };
}

test('a Cloud brain is saved for offline with the route files that finish loading after its editor', async ({
  onTestFinished,
  signal,
}) => {
  const routeFile = new URL(`/favicon.svg?route=${crypto.randomUUID()}`, location.origin).href;
  const { editor, noteCloudRouteResolved, report } = await openCloudBrainPage(onTestFinished);
  editor.resolve({ default: () => createElement('div') });

  const response = await fetch(routeFile, { signal });
  await response.arrayBuffer();
  await vi.waitFor(() =>
    expect(performance.getEntriesByName(routeFile, 'resource')).toHaveLength(1),
  );
  noteCloudRouteResolved();

  expect(await report).toEqual({
    type: 'warm',
    shell: '/acme/notes/',
    urls: expect.arrayContaining([routeFile]),
  });
});

test('a Cloud brain whose editor fails to load is not saved for offline', async ({
  onTestFinished,
}) => {
  const { editor, noteCloudRouteResolved, postMessage } = await openCloudBrainPage(onTestFinished);
  const warned = vi.spyOn(console, 'warn').mockReturnValue(undefined);
  noteCloudRouteResolved();
  const failure = new TypeError('Failed to fetch dynamically imported module');
  editor.reject(failure);

  await vi.waitFor(() =>
    expect(warned.mock.calls).toEqual([
      [expect.any(String), failure],
      [expect.any(String), failure],
    ]),
  );
  expect(postMessage).not.toHaveBeenCalled();
});
