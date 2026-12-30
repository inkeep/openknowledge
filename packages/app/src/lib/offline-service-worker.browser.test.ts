import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { createElement } from 'react';
import { assert, expect, type TestContext, test, vi } from 'vitest';
import { LazyEditorApp } from '@/components/lazy-editor-app';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { brainPrincipalFor } from './brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from './brain-scope';
import { saveOfflineAsset } from './offline-assets';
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

test('the page gives the worker a saved file only for the brain and account it shows, and only in the version asked for', async ({
  onTestFinished,
}) => {
  const server = parseCloudServer('https://app.openknowledge.com');
  const [shown, other] = [crypto.randomUUID(), crypto.randomUUID()];
  const show = (accountId: string, uuid: string) => {
    const brainId = parseCloudBrainId(uuid);
    assert(server && brainId);
    switchBrainScope({ brainPath: null });
    enterBrain({
      brain: { host: 'cloud', account: { server, accountId }, workspaceId: 'workspace', brainId },
      name: 'Handbook',
    });
    setBrowserBrainId(uuid);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', accountId));
  };
  const leave = () => {
    switchBrainScope({ brainPath: null });
    setBrowserBrainId(null);
  };
  const network = window.fetch;
  onTestFinished(() => {
    window.fetch = network;
    leave();
    vi.restoreAllMocks();
  });
  vi.spyOn(navigator.serviceWorker, 'register').mockReturnValue(new Promise(() => {}));
  registerOfflineServiceWorker();
  const address = (uuid: string, version: string) =>
    new URL(`/v1/brains/${uuid}/assets/download?path=%2Fmap.png&etag=${version}`, location.origin)
      .href;
  const ask = async (url: string): Promise<string | null> => {
    const { port1, port2 } = new MessageChannel();
    const answer = Promise.withResolvers<{ bytes: ArrayBuffer; type: string } | null>();
    port1.onmessage = ({ data }) => answer.resolve(data);
    navigator.serviceWorker.dispatchEvent(
      new MessageEvent('message', { data: { type: 'saved-file', url }, ports: [port2] }),
    );
    const saved = await answer.promise;
    return saved && `${saved.type} ${new TextDecoder().decode(saved.bytes)}`;
  };

  show('ada', shown);
  window.fetch = async (input) => {
    const response = new Response('map', { headers: { 'content-type': 'image/png' } });
    Object.defineProperty(response, 'url', { value: new URL(String(input), location.href).href });
    return response;
  };
  expect(await saveOfflineAsset({ path: 'map.png', version: 'v1', size: 3 })).toBe('cached');

  expect(await ask(address(shown, 'v1'))).toBe('image/png map');
  expect(await ask(address(shown, 'v1')), 'asked for a second time').toBe('image/png map');
  expect(await ask(address(shown, 'v2')), 'another version').toBeNull();
  expect(await ask(address(other, 'v1')), 'another brain').toBeNull();

  show('ada', other);
  expect(await ask(address(shown, 'v1')), 'while another brain is shown').toBeNull();
  show('eve', shown);
  expect(await ask(address(shown, 'v1')), 'for another account').toBeNull();
  show('ada', shown);
  const askedByAda = ask(address(shown, 'v1'));
  show('eve', shown);
  expect(await askedByAda, 'when the account changes while the file is read').toBeNull();
  leave();
  expect(await ask(address(shown, 'v1')), 'once the brain is left').toBeNull();
});
