import { HocuspocusProvider } from '@hocuspocus/provider';
import {
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE,
} from '@inkeep/openknowledge-core/public-api';
import { assetVersionHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { render } from '@testing-library/react';
import { Editor, Node as TiptapNode } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { Activity } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { EditorContent } from '@/editor/EditorContent';
import { evictTiptapEditor, mountTiptapEditor, parkTiptapEditor } from '@/editor/editor-cache';
import { recheckBrainAccess, registerBrainAccessRecheck } from './brain-admission';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { enterBrain, switchBrainScope } from './brain-scope';
import { type StoredDatabaseName, storedDatabaseExists } from './browser-storage/indexed-db';
import {
  forgetOfflineAsset,
  installOfflineAssetFallback,
  listOfflineAssets,
  readOfflineAssetForUrl,
  readOfflineMediaSource,
  saveOfflineAsset,
} from './offline-assets';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://app.openknowledge.com'));
const CLOUD_BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_CLOUD_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';

function showCloudBrain(accountId: string, brainId = CLOUD_BRAIN, server = SERVER): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: accountId,
    displayName: accountId,
    displayEmail: '',
    display_name: accountId,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({
      kind: 'role',
      standing: 'member',
      role: 'editor',
      workspaceReadOnly: false,
    }),
  });
}

const PNG: Uint8Array<ArrayBuffer> = new Uint8Array([137, 80, 78, 71]);
const PIXEL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
const HIDDEN_BRAIN_REFUSAL = publicApiErrorEnvelope('NOT_FOUND', 'Project not found', undefined, {
  resource: 'brain',
}).body;
const ROUTE_MISS = publicApiErrorEnvelope('NOT_FOUND', PUBLIC_API_ROUTE_NOT_FOUND_MESSAGE).body;
const ASSET_MISS = JSON.stringify({
  code: 'NOT_FOUND',
  message: 'Asset not found.',
  data: { resource: 'asset', type: 'urn:openknowledge:error:asset-not-found' },
});
const realFetch = window.fetch;
let uninstall: (() => void) | null = null;
let shown: HTMLElement;

function servedFrom(url: string, response: Response): Response {
  Object.defineProperty(response, 'url', { value: new URL(url, window.location.href).href });
  return response;
}

function bytesResponse(input: RequestInfo | URL, bytes: Uint8Array<ArrayBuffer> = PNG): Response {
  return servedFrom(
    String(input),
    new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } }),
  );
}

const IMAGE = 'images/a.png';

function assetUrl(
  path: string,
  { version, brain = CLOUD_BRAIN }: { version?: string; brain?: string } = {},
): string {
  const query = new URLSearchParams({ path });
  if (version !== undefined) query.set('etag', version);
  return `/v1/brains/${brain}/assets/download?${query}`;
}

const NAMING_NO_BRAIN = assetUrl(IMAGE, { version: 'sha-1', brain: 'local' });

function countAccessRechecks(): () => number {
  let rechecks = 0;
  onTestFinished(
    registerBrainAccessRecheck(async () => {
      rechecks += 1;
    }),
  );
  return () => rechecks;
}

type NetworkAnswer = (input: RequestInfo | URL, init?: RequestInit) => Response | Promise<Response>;

const served: NetworkAnswer = (input) => bytesResponse(input);

const unreachable: NetworkAnswer = (_input, init) => {
  init?.signal?.throwIfAborted();
  throw new TypeError('Failed to fetch');
};

function answering(status: number, body: string, type?: string): NetworkAnswer {
  return () =>
    new Response(body, {
      status,
      headers: type === undefined ? undefined : { 'content-type': type },
    });
}

function stubNetwork(initial: NetworkAnswer): (next: NetworkAnswer) => void {
  let current = initial;
  window.fetch = async (input, init) => current(input, init);
  return (next) => {
    current = next;
  };
}

const JSON_MEDIA_TYPE = 'application/json';
const denied: NetworkAnswer = answering(403, 'Project access denied');
const refusingHiddenBrain: NetworkAnswer = answering(404, HIDDEN_BRAIN_REFUSAL, JSON_MEDIA_TYPE);

function heldBody(): {
  readonly stream: ReadableStream<Uint8Array>;
  readonly cancelled: Promise<void>;
  finish(text: string): void;
  fail(): void;
} {
  let source: ReadableStreamDefaultController<Uint8Array> | undefined;
  const cancelled = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        source = controller;
      },
      cancel() {
        cancelled.resolve();
      },
    },
    { highWaterMark: 0 },
  );
  return {
    stream,
    cancelled: cancelled.promise,
    finish(text) {
      issued(source).enqueue(new TextEncoder().encode(text));
      issued(source).close();
    },
    fail() {
      issued(source).error(new TypeError('network error'));
    },
  };
}

function holdClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

async function refusalReadsSettled(): Promise<void> {
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(0));
}

function hiddenBrainRefusal(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { status: 404, headers: { 'content-type': JSON_MEDIA_TYPE } });
}

function onAnotherOrigin(path: string): string {
  const url = new URL(path, window.location.href);
  url.hostname = url.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
  return url.href;
}

function onClosedPort(path: string): string {
  const url = new URL(path, window.location.href);
  url.port = '1';
  return url.href;
}

function cloudServerOf(href: string): CloudServer {
  return issued(parseCloudServer(new URL(href).origin));
}

function showImage(src: string): HTMLImageElement {
  const image = document.createElement('img');
  image.src = src;
  shown.append(image);
  return image;
}

function failToLoad(src: string): HTMLImageElement {
  const image = showImage(src);
  image.dispatchEvent(new Event('error'));
  return image;
}

function redeliveredErrors(image: HTMLImageElement): (string | null)[] {
  const delivered: (string | null)[] = [];
  image.addEventListener('error', (event) => {
    if (!event.isTrusted) delivered.push(image.getAttribute('src'));
  });
  return delivered;
}

async function save(version = 'sha-1', path = IMAGE): Promise<void> {
  expect(await saveOfflineAsset({ path, version, size: 4 })).toBe('cached');
}

async function bytesOf(answer: Blob | Response | null): Promise<Uint8Array | null> {
  return answer === null ? null : new Uint8Array(await answer.arrayBuffer());
}

function showOtherBrain(): void {
  switchBrainScope({ brainPath: `/brains/${OTHER_CLOUD_BRAIN}` });
  showCloudBrain('usr_1', OTHER_CLOUD_BRAIN);
}

beforeEach(() => {
  showCloudBrain('usr_1');
  shown = document.createElement('div');
  document.body.append(shown);
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:saved-asset');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  window.fetch = realFetch;
  shown.remove();
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

describe('saved project assets', () => {
  test('saves the bytes of each version and lists, reads and forgets them', async () => {
    const requests: { url: string; delivery: string | null }[] = [];
    stubNetwork((input, init) => {
      requests.push({
        url: String(input),
        delivery: new Headers(init?.headers).get('openknowledge-asset-delivery'),
      });
      return bytesResponse(input);
    });

    await save();

    expect(requests).toEqual([{ url: assetUrl(IMAGE, { version: 'sha-1' }), delivery: 'bytes' }]);
    expect(await listOfflineAssets()).toEqual(new Map([[IMAGE, 'sha-1']]));
    const saved = await readOfflineAssetForUrl(assetUrl(`/${IMAGE}`));
    expect(saved?.type).toBe('image/png');
    expect(await bytesOf(saved)).toEqual(PNG);

    await forgetOfflineAsset(IMAGE);
    expect(await readOfflineAssetForUrl(assetUrl(IMAGE))).toBeNull();
    expect(await listOfflineAssets()).toEqual(new Map());
  });

  test('saved files are kept under the shown Cloud brain and its account, apart from an account whose id begins the same and from another brain', async () => {
    const savedHere = async () => ({
      listed: [...(await listOfflineAssets()).keys()],
      read: (await readOfflineAssetForUrl(assetUrl(IMAGE, { brain: 'local' }))) !== null,
    });
    stubNetwork(served);
    await save();

    expect(
      await storedDatabaseExists(
        'ok@https%3A%2F%2Fapp.openknowledge.com/a/usr_1/b/3f2504e0-4f89-41d3-9a0c-0305e82c3301:offline-assets-v1' as StoredDatabaseName,
      ),
    ).toBe(true);
    expect(await savedHere()).toEqual({ listed: [IMAGE], read: true });

    showCloudBrain('usr_12');
    expect(await savedHere()).toEqual({ listed: [], read: false });
    showCloudBrain('usr_1', OTHER_CLOUD_BRAIN);
    expect(await savedHere()).toEqual({ listed: [], read: false });

    showCloudBrain('usr_1');
    expect(await savedHere()).toEqual({ listed: [IMAGE], read: true });
  });

  test('a download the server redirected to a newer version is saved under the version it holds', async () => {
    const newer = new Uint8Array([137, 80, 78, 71, 2]);
    stubNetwork((input) => {
      const current = new URL(String(input), window.location.href);
      current.searchParams.set('etag', '"sha256-b"');
      return bytesResponse(current.href, newer);
    });

    await save('"sha256-a"');

    expect(await listOfflineAssets()).toEqual(new Map([[IMAGE, '"sha256-b"']]));
    expect(await bytesOf(await readOfflineAssetForUrl(assetUrl(IMAGE)))).toEqual(newer);
  });
});

describe('an asset request', () => {
  test('that cannot reach the server is answered from the saved copy, unless it was given up, sends something or names no saved path', async () => {
    const network = stubNetwork(served);
    await save();
    network(unreachable);
    uninstall = installOfflineAssetFallback();

    for (const url of [
      assetUrl(IMAGE, { version: 'sha-1' }),
      assetUrl(IMAGE),
      assetUrl(`/${IMAGE}`, { version: 'sha-1' }),
      `${SERVER}${assetUrl(IMAGE, { version: 'sha-1' })}`,
      NAMING_NO_BRAIN,
    ]) {
      const answered = await window.fetch(url);
      expect(answered.headers.get('content-type'), url).toBe('image/png');
      expect(await bytesOf(answered), url).toEqual(PNG);
    }
    await expect(
      window.fetch(assetUrl(IMAGE), { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    for (const [url, method] of [
      [assetUrl(IMAGE), 'POST'],
      [`/brains/${CLOUD_BRAIN}/api/pages`, 'GET'],
      [assetVersionHref('asset-1', '9f'.repeat(16)), 'GET'],
    ] as const) {
      await expect(window.fetch(url, { method }), url).rejects.toThrow('Failed to fetch');
    }
  });

  test('for another version, brain or server is never answered from the saved copy, however it is read, and saving that version while the network is down keeps the copy', async () => {
    const network = stubNetwork(served);
    await save();
    network(unreachable);
    uninstall = installOfflineAssetFallback();
    const other = OTHER_CLOUD_BRAIN;
    const query = 'path=images%2Fa.png';

    for (const url of [
      assetUrl(IMAGE, { version: 'sha-2' }),
      assetUrl(IMAGE, { version: 'sha-1', brain: other }),
      `${SERVER}${assetUrl(IMAGE, { brain: other })}`,
      `/v1/brains/local/assets/download?${query}&openknowledge-brain-id=${other}`,
      `/v1/brains/${CLOUD_BRAIN}/assets/download?${query}&openknowledge-brain-id=${other}`,
      `/v1/brains/local/assets/download?${query}&openknowledge-brain-id=${CLOUD_BRAIN}&openknowledge-brain-id=${other}`,
      `/v1/workspaces/acme/brains/handbook/assets/download?${query}`,
      `https://other.example${NAMING_NO_BRAIN}`,
      `https://other.example${assetUrl(IMAGE, { version: 'sha-1' })}`,
    ]) {
      await expect(window.fetch(url), url).rejects.toThrow('Failed to fetch');
      expect(await readOfflineAssetForUrl(url), url).toBeNull();
    }
    expect(await saveOfflineAsset({ path: IMAGE, version: 'sha-2', size: 4 })).toBe('failed');
    expect(await listOfflineAssets()).toEqual(new Map([[IMAGE, 'sha-1']]));
    expect(await bytesOf(await window.fetch(assetUrl(IMAGE)))).toEqual(PNG);
  });

  test("on a device brain is answered from the saved copy only for that brain, on that brain's server", async () => {
    const shownId = crypto.randomUUID();
    const deviceServer = 'http://127.0.0.1:47321';
    enterBrain({
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(shownId)) },
      server: deviceServer,
    });
    const network = stubNetwork(served);
    await save();
    network(unreachable);
    uninstall = installOfflineAssetFallback();
    const shownBrainImage = assetUrl(IMAGE, { version: 'sha-1', brain: shownId });

    expect(await bytesOf(await window.fetch(`${deviceServer}${shownBrainImage}`))).toEqual(PNG);
    for (const url of [
      `${deviceServer}${assetUrl(IMAGE, { version: 'sha-1', brain: crypto.randomUUID() })}`,
      `https://other.example${shownBrainImage}`,
      `http://127.0.0.1:1${shownBrainImage}`,
      `https://other.example${NAMING_NO_BRAIN}`,
    ]) {
      await expect(window.fetch(url), url).rejects.toThrow('Failed to fetch');
    }
  });

  test.each([
    { refusal: '401', status: 401, body: 'Project authentication required', type: undefined },
    { refusal: '403', status: 403, body: 'Project access denied', type: undefined },
    {
      refusal: 'the /v1 JSON 404 for a hidden brain',
      status: 404,
      body: HIDDEN_BRAIN_REFUSAL,
      type: JSON_MEDIA_TYPE,
    },
  ])(
    'refused with $refusal comes back as the refusal, never the saved copy, and asks for an access recheck',
    async ({ status, body, type }) => {
      const network = stubNetwork(served);
      await save();
      network(answering(status, body, type));
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();

      const answered = await window.fetch(assetUrl(IMAGE, { version: 'sha-1' }));

      expect(answered.status).toBe(status);
      expect(await answered.text()).toBe(body);
      await vi.waitFor(() => expect(rechecks()).toBe(1));
    },
  );

  test.each([
    { miss: 'the file', body: ASSET_MISS },
    { miss: 'the route', body: ROUTE_MISS },
  ])(
    'answered with a /v1 JSON 404 that misses $miss comes back unchanged and asks for no access recheck',
    async ({ body }) => {
      const network = stubNetwork(answering(404, body, JSON_MEDIA_TYPE));
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();
      holdClock();

      const answered = await window.fetch(assetUrl(IMAGE, { version: 'sha-1' }));

      expect(answered.status).toBe(404);
      expect(await answered.text()).toBe(body);
      await refusalReadsSettled();
      expect(rechecks()).toBe(0);
      network(refusingHiddenBrain);
      await window.fetch(assetUrl(IMAGE, { version: 'sha-1' }));
      await vi.waitFor(() => expect(rechecks()).toBe(1));
    },
  );

  test('asks for an access recheck when it is refused only if it reads an asset of the shown brain', async () => {
    stubNetwork(denied);
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();

    for (const request of [
      new Request(assetUrl(IMAGE, { version: 'sha-1', brain: OTHER_CLOUD_BRAIN })),
      new Request(`/brains/${CLOUD_BRAIN}/api/pages`),
      new Request(assetUrl(IMAGE), { method: 'POST' }),
    ]) {
      expect((await window.fetch(request)).status).toBe(403);
    }
    expect((await window.fetch(assetUrl(IMAGE), { method: 'POST' })).status).toBe(403);

    expect(rechecks()).toBe(0);
    await window.fetch(new Request(assetUrl(IMAGE)));
    expect(rechecks()).toBe(1);
  });

  test('refused with the hidden-brain 404 comes back before its body arrives, and a refusal that arrives after another brain is shown asks for no access recheck', async () => {
    const body = heldBody();
    const answer = Promise.withResolvers<Response>();
    const network = stubNetwork(() => hiddenBrainRefusal(body.stream));
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();
    holdClock();
    const answeredBefore = await window.fetch(NAMING_NO_BRAIN);
    network(() => answer.promise);
    const answeredAfter = window.fetch(NAMING_NO_BRAIN);

    showOtherBrain();
    body.finish(HIDDEN_BRAIN_REFUSAL);
    answer.resolve(new Response('Project access denied', { status: 403 }));

    expect(await answeredBefore.text()).toBe(HIDDEN_BRAIN_REFUSAL);
    expect((await answeredAfter).status).toBe(403);
    await refusalReadsSettled();
    expect(rechecks()).toBe(0);
    network(denied);
    await window.fetch(NAMING_NO_BRAIN);
    expect(rechecks()).toBe(1);
  });
});

describe('a refused download of a file to save', () => {
  test('asks for an access recheck when the brain is hidden, but not once another brain is shown', async () => {
    const answer = Promise.withResolvers<Response>();
    const network = stubNetwork(() => answer.promise);
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();
    const saving = saveOfflineAsset({ path: IMAGE, version: 'sha-1', size: 4 });

    showOtherBrain();
    answer.resolve(new Response('Project access denied', { status: 403 }));
    expect(await saving).toBe('failed');
    expect(rechecks()).toBe(0);

    network(refusingHiddenBrain);
    expect(await saveOfflineAsset({ path: IMAGE, version: 'sha-1', size: 4 })).toBe('failed');
    await vi.waitFor(() => expect(rechecks()).toBe(1));
  });

  test('while an access check is already running asks for another check once that one ends', async () => {
    stubNetwork(denied);
    uninstall = installOfflineAssetFallback();
    const held: PromiseWithResolvers<void>[] = [];
    onTestFinished(() => {
      for (const check of held) check.resolve();
    });
    onTestFinished(
      registerBrainAccessRecheck(() => {
        const check = Promise.withResolvers<void>();
        held.push(check);
        return check.promise;
      }),
    );
    const earlier = recheckBrainAccess();
    expect(held).toHaveLength(1);

    expect(await saveOfflineAsset({ path: IMAGE, version: 'sha-1', size: 4 })).toBe('failed');
    held[0]?.resolve();
    await earlier;

    await vi.waitFor(() => expect(held).toHaveLength(2));
  });
});

test.each([
  { tag: 'img', range: null, delivery: null },
  { tag: 'video', range: 'bytes=0-0', delivery: 'bytes' },
  { tag: 'audio', range: 'bytes=0-0', delivery: 'bytes' },
] as const)(
  'a $tag that fails to load while the network is unreachable is probed, then shows the saved copy instead',
  async ({ tag, range, delivery }) => {
    const network = stubNetwork(served);
    await save();
    const src = assetUrl(IMAGE, { version: 'sha-1' });
    const media = document.createElement(tag);
    const probes: unknown[] = [];
    network((input, init) => {
      const headers = new Headers(init?.headers);
      probes.push({
        url: String(input),
        method: new Request(input, init).method,
        range: headers.get('range'),
        delivery: headers.get('openknowledge-asset-delivery'),
        shown: media.getAttribute('src'),
      });
      return unreachable(input, init);
    });
    uninstall = installOfflineAssetFallback();
    media.src = src;
    shown.append(media);

    media.dispatchEvent(new Event('error'));

    await vi.waitFor(() => expect(media.getAttribute('src')).toBe('blob:saved-asset'));
    expect(probes).toEqual([
      {
        url: new URL(src, window.location.href).href,
        method: 'GET',
        range,
        delivery,
        shown: src,
      },
    ]);
  },
);

describe('an image that fails to load', () => {
  test('shows a saved SVG from a data URL, never a same-origin blob URL', async () => {
    const network = stubNetwork((input) =>
      servedFrom(
        String(input),
        new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
          status: 200,
          headers: { 'content-type': 'image/svg+xml' },
        }),
      ),
    );
    await save('sha-1', 'images/logo.svg');
    network(unreachable);
    uninstall = installOfflineAssetFallback();

    const image = failToLoad(assetUrl('images/logo.svg', { version: 'sha-1' }));

    await vi.waitFor(() =>
      expect(image.getAttribute('src')?.startsWith('data:image/svg+xml')).toBe(true),
    );
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('from a link naming another version than the saved one keeps its source, and its error reaches its own listeners', async () => {
    const network = stubNetwork(served);
    await save();
    network(unreachable);
    uninstall = installOfflineAssetFallback();
    const src = assetUrl(IMAGE, { version: 'sha-2' });
    const image = showImage(src);
    const delivered = redeliveredErrors(image);

    image.dispatchEvent(new Event('error'));

    await vi.waitFor(() => expect(delivered).toEqual([src]));
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('from a link naming another brain or server is never probed, and its own listeners get its error at once', async () => {
    const network = stubNetwork(served);
    await save();
    let probes = 0;
    network((input, init) => {
      probes += 1;
      return unreachable(input, init);
    });
    uninstall = installOfflineAssetFallback();

    for (const src of [
      assetUrl(IMAGE, { version: 'sha-1', brain: OTHER_CLOUD_BRAIN }),
      onClosedPort(assetUrl(IMAGE, { version: 'sha-1' })),
    ]) {
      const image = showImage(src);
      const delivered = redeliveredErrors(image);

      image.dispatchEvent(new Event('error'));

      expect(delivered).toEqual([src]);
      expect(probes, src).toBe(0);
      expect(image.getAttribute('src')).toBe(src);
    }
  });

  test.each([
    {
      answer: 'refuses with 401',
      network: answering(401, 'Project authentication required'),
      rechecked: 1,
    },
    { answer: 'refuses with 403', network: denied, rechecked: 1 },
    { answer: 'answers with 206', network: answering(206, 'answer', 'image/png'), rechecked: 0 },
    { answer: 'answers with a plain 404', network: answering(404, 'Not found'), rechecked: 0 },
  ])(
    'while the server $answer keeps its source, its error reaches its own listeners, and it asks for $rechecked access rechecks',
    async ({ network: answer, rechecked }) => {
      const network = stubNetwork(served);
      await save();
      network(answer);
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();
      const src = assetUrl(IMAGE, { version: 'sha-1' });
      const image = showImage(src);
      const delivered = redeliveredErrors(image);

      image.dispatchEvent(new Event('error'));

      await vi.waitFor(() => expect(delivered).toEqual([src]));
      expect(rechecks()).toBe(rechecked);
      expect(image.getAttribute('src')).toBe(src);
    },
  );

  test('and whose source changes while its probe is pending keeps the newer source and gets no late error', async () => {
    const network = stubNetwork(served);
    await save();
    const probed = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Response>();
    network((_input, init) => {
      init?.signal?.addEventListener('abort', () =>
        answer.reject(new TypeError('Request cancelled')),
      );
      probed.resolve();
      return answer.promise;
    });
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();
    const image = showImage(assetUrl(IMAGE, { version: 'sha-1' }));
    const lateErrors = redeliveredErrors(image);
    image.dispatchEvent(new Event('error'));
    await probed.promise;

    image.src = PIXEL;
    await image.decode();
    answer.resolve(new Response('Project access denied', { status: 403 }));

    await vi.waitFor(() => expect(rechecks()).toBe(1));
    expect(image.getAttribute('src')).toBe(PIXEL);
    expect(lateErrors).toEqual([]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('from a link naming no brain, refused after another brain is shown, asks for no access recheck', async () => {
    const probed = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Response>();
    const network = stubNetwork(() => {
      probed.resolve();
      return answer.promise;
    });
    uninstall = installOfflineAssetFallback();
    const rechecks = countAccessRechecks();
    const image = showImage(NAMING_NO_BRAIN);
    const delivered = redeliveredErrors(image);
    image.dispatchEvent(new Event('error'));
    await probed.promise;

    showOtherBrain();
    answer.resolve(new Response('Project access denied', { status: 403 }));

    await vi.waitFor(() => expect(delivered).toHaveLength(1));
    expect(rechecks()).toBe(0);
    network(denied);
    failToLoad(assetUrl(IMAGE, { brain: OTHER_CLOUD_BRAIN }));
    await vi.waitFor(() => expect(rechecks()).toBe(1));
  });

  test('and whose probe never answers shows the saved copy once the probe deadline passes, and the probe is abandoned', async () => {
    const network = stubNetwork(served);
    await save();
    const probed = Promise.withResolvers<RequestInit | undefined>();
    network((_input, init) => {
      probed.resolve(init);
      return new Promise<Response>(() => {});
    });
    uninstall = installOfflineAssetFallback();
    holdClock();
    const image = failToLoad(assetUrl(IMAGE, { version: 'sha-1' }));
    const probe = await probed.promise;

    vi.advanceTimersToNextTimer();

    await vi.waitFor(() => expect(image.getAttribute('src')).toBe('blob:saved-asset'));
    expect(probe?.signal?.aborted).toBe(true);
  });

  test.each([
    {
      ending: 'names the hidden brain',
      end: (body: ReturnType<typeof heldBody>) => body.finish(HIDDEN_BRAIN_REFUSAL),
      rechecked: 1,
    },
    {
      ending: 'breaks off',
      end: (body: ReturnType<typeof heldBody>) => body.fail(),
      rechecked: 0,
    },
    {
      ending: 'never arrives',
      end: (body: ReturnType<typeof heldBody>) => {
        vi.advanceTimersToNextTimer();
        return body.cancelled;
      },
      rechecked: 0,
    },
  ])(
    'refused with the hidden-brain 404 gets its error back before the body arrives, and a body that $ending asks for $rechecked access rechecks',
    async ({ end, rechecked }) => {
      const network = stubNetwork(served);
      await save();
      const body = heldBody();
      const probed = Promise.withResolvers<RequestInit | undefined>();
      network((_input, init) => {
        probed.resolve(init);
        return hiddenBrainRefusal(body.stream);
      });
      uninstall = installOfflineAssetFallback();
      const rechecks = countAccessRechecks();
      holdClock();
      const src = assetUrl(IMAGE, { version: 'sha-1' });
      const image = showImage(src);
      const delivered = redeliveredErrors(image);
      image.dispatchEvent(new Event('error'));
      const probe = await probed.promise;

      await vi.waitFor(() => expect(delivered).toEqual([src]));
      expect(rechecks()).toBe(0);
      expect(probe?.signal?.aborted).toBe(false);
      await end(body);

      await vi.waitFor(() => expect(probe?.signal?.aborted).toBe(true));
      expect(rechecks()).toBe(rechecked);
      expect(delivered).toEqual([src]);
      expect(image.getAttribute('src')).toBe(src);
      expect(URL.createObjectURL).not.toHaveBeenCalled();
    },
  );

  test('from its brain server, on another origin, that answers but does not admit this page is not masked by the saved copy', async () => {
    const src = onAnotherOrigin(assetUrl(IMAGE, { version: 'sha-1' }));
    showCloudBrain('usr_1', CLOUD_BRAIN, cloudServerOf(src));
    stubNetwork(served);
    await save();
    await commands.servePathBytes({
      pathname: `/v1/brains/${CLOUD_BRAIN}/assets/download`,
      contentType: 'application/octet-stream',
      body: 'unavailable',
      headers: { 'access-control-allow-origin': SERVER },
    });
    onTestFinished(() => commands.stopServingPathBytes());
    window.fetch = realFetch;
    uninstall = installOfflineAssetFallback();

    const image = showImage(src);
    const delivered = redeliveredErrors(image);
    await new Promise((heard) => image.addEventListener('error', heard, { once: true }));

    expect(delivered).toEqual([src]);
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  test('from its brain server, on another origin, that cannot be reached shows the saved copy', async () => {
    const closed = new URL(onAnotherOrigin(assetUrl(IMAGE, { version: 'sha-1' })));
    closed.port = '1';
    showCloudBrain('usr_1', CLOUD_BRAIN, cloudServerOf(closed.href));
    stubNetwork(served);
    await save();
    window.fetch = realFetch;
    uninstall = installOfflineAssetFallback();

    const image = showImage(closed.href);

    await vi.waitFor(() => expect(image.getAttribute('src')).toBe('blob:saved-asset'));
  });

  test('a saved image stays readable until both readers let go, even when forgotten', async () => {
    vi.mocked(URL.createObjectURL).mockRestore();
    vi.mocked(URL.revokeObjectURL).mockRestore();
    stubNetwork(served);
    await save();
    const href = assetUrl(IMAGE);
    const first = new AbortController();
    const second = new AbortController();
    const url = await readOfflineMediaSource(href, first.signal);
    if (url === null) throw new Error('no saved image');
    expect(await readOfflineMediaSource(href, second.signal)).toBe(url);
    first.abort();
    await forgetOfflineAsset(IMAGE);

    expect(await readOfflineAssetForUrl(href)).toBeNull();
    expect(await bytesOf(await realFetch(url))).toEqual(PNG);
    second.abort();
    await expect(realFetch(url)).rejects.toThrow();
  });

  async function pictureEditor(probe: NetworkAnswer, path = IMAGE) {
    vi.mocked(URL.createObjectURL).mockRestore();
    vi.mocked(URL.revokeObjectURL).mockRestore();
    const pixel = new Uint8Array(await (await realFetch(PIXEL)).arrayBuffer());
    const network = stubNetwork((input) => bytesResponse(input, pixel));
    await save();
    network(probe);
    uninstall = installOfflineAssetFallback();
    const picture = TiptapNode.create({
      name: 'picture',
      group: 'block',
      atom: true,
      renderHTML: () => ['img', { src: assetUrl(path) }],
    });
    const documentPath = 'parked-image.md';
    const provider = new HocuspocusProvider({
      url: 'ws://127.0.0.1:1/collab',
      name: documentPath,
    });
    const ydoc = provider.document;
    const container = document.createElement('div');
    const editor = new Editor({
      element: container,
      extensions: [StarterKit, picture],
      content: { type: 'doc', content: [{ type: 'picture' }] },
    });
    const entry = mountTiptapEditor({
      container,
      documentPath,
      factory: () => ({ editor, ydoc, ytext: ydoc.getText('source'), provider }),
    });
    const page = (mode: 'hidden' | 'visible') => (
      <Activity mode={mode}>
        <EditorContent editor={editor} />
      </Activity>
    );
    const view = render(page('visible'));
    onTestFinished(() => {
      view.unmount();
      evictTiptapEditor(documentPath, 'closed');
    });
    const image = view.container.querySelector('img');
    if (!image) throw new Error('the page did not show its image');
    const detach = () => view.rerender(page('hidden'));
    const park = () => {
      parkTiptapEditor(entry);
      expect(entry.parkingNode?.contains(image)).toBe(true);
    };
    const hide = () => {
      detach();
      park();
    };
    const show = () => {
      view.rerender(page('visible'));
      expect(view.container.querySelector('img')).toBe(image);
    };
    const discard = () => evictTiptapEditor(documentPath, 'closed');
    image.dispatchEvent(new Event('error'));
    return { image, editor, pixel, hide, detach, park, show, discard };
  }

  test('an older read settling cannot strand its replacement when the editor hides', async () => {
    const first = Promise.withResolvers<Response>();
    const started = Promise.withResolvers<AbortSignal>();
    const resume = Promise.withResolvers<void>();
    const { image, pixel, hide, show } = await pictureEditor(async (input, init) => {
      if (String(input).includes('original.png')) {
        started.resolve(issued(init?.signal ?? undefined));
        return first.promise;
      }
      await resume.promise;
      return unreachable(input, init);
    }, 'original.png');
    const older = await started.promise;
    image.src = assetUrl(IMAGE);
    image.dispatchEvent(new Event('error'));
    first.resolve(new Response(null, { status: 410 }));
    await vi.waitFor(() => expect(older.aborted).toBe(true));
    hide();
    resume.resolve();
    await vi.waitFor(() => expect(image.src).toMatch(/^blob:/), { timeout: 5_000 });
    show();
    expect(await bytesOf(await realFetch(image.src))).toEqual(pixel);
  });

  test('a response stalled after its headers is cancelled on eviction, not on hide', async () => {
    const body = heldBody();
    const started = Promise.withResolvers<AbortSignal>();
    const resume = Promise.withResolvers<void>();
    const { hide, discard } = await pictureEditor(async (_input, init) => {
      started.resolve(issued(init?.signal ?? undefined));
      await resume.promise;
      return new Response(body.stream, { headers: { 'content-type': 'image/png' } });
    });
    const probe = await started.promise;
    hide();
    resume.resolve();
    try {
      await vi.waitFor(() => expect(body.stream.locked).toBe(true));
      expect(probe.aborted).toBe(false);
      discard();
      expect(probe.aborted).toBe(true);
    } finally {
      body.fail();
    }
  });

  test.for(['eviction', 'remote deletion', 'pending read'])(
    'a saved image survives editor parking until its last use: %s',
    async (scenario) => {
      const resume = Promise.withResolvers<void>();
      const { image, editor, pixel, hide, detach, park, show, discard } = await pictureEditor(
        async (input, init) => {
          if (scenario === 'pending read') await resume.promise;
          return unreachable(input, init);
        },
      );
      if (scenario === 'pending read') hide();
      resume.resolve();
      await vi.waitFor(() => expect(image.src).toMatch(/^blob:/), { timeout: 5_000 });
      await image.decode();
      const url = image.src;
      if (scenario !== 'pending read') {
        detach();
        await vi.waitFor(() => expect(image.isConnected).toBe(false));
        expect(await bytesOf(await realFetch(url))).toEqual(pixel);
        park();
      }
      await vi.waitFor(() => expect(image.isConnected).toBe(false));
      show();
      expect(await bytesOf(await realFetch(image.src))).toEqual(pixel);
      hide();
      if (scenario === 'remote deletion') {
        editor.commands.clearContent();
        await Promise.resolve();
        expect(editor.isDestroyed).toBe(false);
      } else {
        discard();
      }
      await expect(realFetch(url)).rejects.toThrow();
    },
  );

  test.for(['pending', 'waiting for retry', 'finished'])(
    'returning to an image after replacing it while %s starts a fresh read',
    async (phase) => {
      const network = stubNetwork(served);
      await save();
      const first = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<AbortSignal>();
      network((_input, init) => {
        started.resolve(issued(init?.signal ?? undefined));
        return first.promise;
      });
      uninstall = installOfflineAssetFallback();
      const src = assetUrl(IMAGE);
      const image = showImage(src);
      const delivered = redeliveredErrors(image);
      image.dispatchEvent(new Event('error'));
      const original = await started.promise;
      if (phase !== 'pending') {
        first.resolve(new Response(null, { status: phase === 'finished' ? 410 : 503 }));
        await vi.waitFor(() => expect(delivered).toContain(src));
      }
      image.src = PIXEL;
      await image.decode();
      expect(original.aborted).toBe(phase !== 'pending');
      network(unreachable);
      image.src = src;
      first.resolve(new Response(null, { status: 410 }));
      await vi.waitFor(() => expect(image.src).toBe('blob:saved-asset'), { timeout: 5_000 });
      expect(original.aborted).toBe(true);
    },
  );

  test('removing a direct page picture stops a stalled response body', async () => {
    enterBrain({
      brain: { host: 'device', brainId: issued(parseDeviceBrainId(crypto.randomUUID())) },
      server: location.origin,
    });
    const body = heldBody();
    const started = Promise.withResolvers<AbortSignal>();
    stubNetwork((_input, init) => {
      started.resolve(issued(init?.signal ?? undefined));
      return new Response(body.stream, { headers: { 'content-type': 'image/png' } });
    });
    uninstall = installOfflineAssetFallback();
    const image = failToLoad('/images/direct.png');
    const signal = await started.promise;
    try {
      await vi.waitFor(() => expect(body.stream.locked).toBe(true));
      expect(signal.aborted).toBe(false);
      image.remove();
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
    } finally {
      body.fail();
    }
  });

  test('a restored src stays readable when another density is added to srcset', async () => {
    const { image, pixel, hide, discard } = await pictureEditor(unreachable);
    await vi.waitFor(() => expect(image.src).toMatch(/^blob:/), { timeout: 5_000 });
    await image.decode();
    const url = image.src;
    image.srcset = `${PIXEL} 2x`;
    await Promise.resolve();
    expect(await bytesOf(await realFetch(url))).toEqual(pixel);
    hide();
    discard();
    await vi.waitFor(() => expect(image.isConnected).toBe(false));
    await expect(realFetch(url)).rejects.toThrow();
  });

  test('the last media element to change its source releases the saved copy', async () => {
    const network = stubNetwork(served);
    await save();
    network(unreachable);
    uninstall = installOfflineAssetFallback();
    const image = failToLoad(assetUrl(IMAGE));
    const video = document.createElement('video');
    video.src = assetUrl(IMAGE);
    shown.append(video);
    video.dispatchEvent(new Event('error'));
    await vi.waitFor(
      () => {
        expect(image.src).toBe('blob:saved-asset');
        expect(video.src).toBe(image.src);
      },
      { timeout: 5_000 },
    );
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    image.remove();
    await Promise.resolve();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    video.removeAttribute('src');
    await vi.waitFor(() => expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:saved-asset'));
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  test('leaving a brain releases the current copy once and a late reader cannot release its replacement', async () => {
    const network = stubNetwork(served);
    await save();
    const reader = new AbortController();
    const old = await readOfflineMediaSource(assetUrl(IMAGE), reader.signal);
    expect(old).toBe('blob:saved-asset');
    showOtherBrain();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(old);
    network(served);
    await save();
    const next = new AbortController();
    await readOfflineMediaSource(assetUrl(IMAGE, { brain: OTHER_CLOUD_BRAIN }), next.signal);
    reader.abort();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    next.abort();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  test('shows the bytes of the newest saved version, and the copy it replaced is released once no image shows it', async () => {
    const created: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      created.push(blob as Blob);
      return `blob:saved-${created.length}`;
    });
    const revoked: string[] = [];
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void revoked.push(url));
    const secondBytes = new Uint8Array([137, 80, 78, 71, 2]);
    const network = stubNetwork(served);
    await save('"sha256-a"');
    uninstall = installOfflineAssetFallback();
    const shownFrom = async (version: string, copy: string) => {
      network(unreachable);
      const image = failToLoad(assetUrl(IMAGE, { version }));
      await vi.waitFor(() => expect(image.getAttribute('src')).toBe(copy));
      return image;
    };
    const first = await shownFrom('"sha256-a"', 'blob:saved-1');

    network((input) => bytesResponse(input, secondBytes));
    await save('"sha256-b"');
    await shownFrom('"sha256-b"', 'blob:saved-2');
    expect(await bytesOf(created[1] ?? null)).toEqual(secondBytes);
    expect(revoked).toEqual([]);

    first.remove();
    await vi.waitFor(() => expect(revoked).toEqual(['blob:saved-1']));
    await shownFrom('"sha256-b"', 'blob:saved-2');
    expect(revoked).toEqual(['blob:saved-1']);
  });
});
