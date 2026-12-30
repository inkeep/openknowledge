import {
  ASSET_DELIVERY_BYTES,
  ASSET_DELIVERY_HEADER,
} from '@inkeep/openknowledge-core/constants/asset-links';
import { parseCloudBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  isPublicApiAnswerObject,
  NotFoundResourceSchema,
} from '@inkeep/openknowledge-core/public-api';
import {
  type AssetRequestBrains,
  assetFetchHref,
  parseAssetPathRequest,
} from '@inkeep/openknowledge-core/utils/asset-href';
import type { Editor } from '@tiptap/core';
import { readMemberAsset, shownCloudBrainOnDesktop } from './asset-link';
import type { AssetView } from './asset-view';
import { recheckBrainAccess } from './brain-admission';
import { getBrowserBrainPrincipal } from './brain-capabilities';
import {
  getBrainScopeGeneration,
  getBrainScopeSignal,
  getShownBrain,
  localPageServer,
  registerBrainScopeReset,
} from './brain-scope';
import {
  indexedDbAvailable,
  openStoredDatabase,
  type StoredDatabaseName,
  storedDatabaseName,
} from './browser-storage/indexed-db';
import { type PictureAnswer, readPictureAnswer, recoverPicture } from './picture-recovery';
import { brainStorageScope } from './storage-scope';

interface SavedAsset {
  readonly bytes: ArrayBuffer;
  readonly type: string;
  readonly version: string;
}

export interface ListedAsset {
  readonly viewKind?: AssetView['kind'];
  readonly path: string;
  readonly version: string;
  readonly size: number | null;
}

interface AssetRequest {
  readonly url: URL;
  readonly path: string;
  readonly version: string | undefined;
  readonly brains: AssetRequestBrains;
}

const DATABASE_BASE = 'offline-assets-v1';
const ASSET_STORE = 'assets';
const VERSION_STORE = 'versions';
const DATABASE_VERSION = 2;
const FALLBACK_MARK = 'okOfflineAsset';
const MEDIA_SELECTOR = 'img, video, audio, source';
const MEDIA_PROBE_HEADERS = { Range: 'bytes=0-0', [ASSET_DELIVERY_HEADER]: ASSET_DELIVERY_BYTES };
const PROBE_DEADLINE_MS = 5_000;
const REFUSAL_READ_DEADLINE_MS = 5_000;
const BRAIN_REFUSAL_MEDIA_TYPE = 'application/json';
const BRAIN_REFUSAL_CODE = 'NOT_FOUND';

interface MediaCopy {
  readonly url: string;
  readers: number;
}

interface MediaReader {
  readonly reader: AbortController;
  readonly src: string | null;
  readonly srcset: string | null;
}

const objectUrls = new Map<string, MediaCopy>();
const mediaReaders = new Map<HTMLElement, MediaReader>();
const displayedCopies = new Map<HTMLElement, { url: string; reader: AbortController }>();
const parkedMediaRoots = new WeakSet<Node>();
const mediaChanges = { subtree: true, childList: true, attributeFilter: ['src', 'srcset'] };
let mediaObserver: MutationObserver | undefined;
let networkFetch: typeof fetch | null = null;

registerBrainScopeReset(() => {
  mediaObserver?.disconnect();
  mediaObserver = undefined;
  for (const { reader } of mediaReaders.values()) reader.abort();
  mediaReaders.clear();
  displayedCopies.clear();
  for (const { url } of objectUrls.values()) URL.revokeObjectURL(url);
  objectUrls.clear();
});

function offlineAssetDatabaseName(): StoredDatabaseName | undefined {
  const scope = brainStorageScope();
  if (scope === undefined || getBrowserBrainPrincipal() === null) return undefined;
  return storedDatabaseName(DATABASE_BASE, scope);
}

export function normalizeAssetPath(path: string): string {
  return path.replace(/^\/+/, '');
}

function pageHref(): string {
  return typeof window === 'undefined' ? 'http://localhost' : window.location.href;
}

function assetUrl(raw: string): AssetRequest | null {
  let url: URL;
  try {
    url = new URL(raw, pageHref());
  } catch {
    return null;
  }
  const request = parseAssetPathRequest(url);
  return request === null
    ? null
    : {
        url,
        path: normalizeAssetPath(request.path),
        version: request.etag,
        brains: request.brains,
      };
}

function isShownBrain(brainId: string): boolean {
  const scope = brainStorageScope();
  if (scope?.per !== 'brain' || scope.brain === undefined) return false;
  const named =
    scope.brain.host === 'cloud' ? parseCloudBrainId(brainId) : parseDeviceBrainId(brainId);
  return named === scope.brain.brainId;
}

function shownLocalServer(): string | undefined {
  const shown = getShownBrain();
  return shown === null || shown.kind === 'cloud'
    ? localPageServer(shown)?.origin
    : new URL(shown.server).origin;
}

function servesShownBrain(origin: string): boolean {
  if (origin === new URL(pageHref()).origin) return true;
  const shown = getShownBrain();
  return origin === (shown?.kind === 'cloud' ? shown.brain.account.server : shownLocalServer());
}

function isLocalPageAddress(source: string): boolean {
  const server = shownLocalServer();
  return server !== undefined && source.startsWith(`${server}/`);
}

function namesShownBrain(asset: AssetRequest): boolean {
  if (!servesShownBrain(asset.url.origin)) return false;
  return asset.brains.kind === 'by-id' && asset.brains.ids.every(isShownBrain);
}

function openAssetDatabase(name: StoredDatabaseName): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = openStoredDatabase(name, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      for (const store of [ASSET_STORE, VERSION_STORE]) {
        if (!request.result.objectStoreNames.contains(store))
          request.result.createObjectStore(store);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withAssetStores<T>(
  mode: IDBTransactionMode,
  run: (stores: { assets: IDBObjectStore; versions: IDBObjectStore }) => IDBRequest<T>,
): Promise<T | null> {
  if (!indexedDbAvailable()) return null;
  const name = offlineAssetDatabaseName();
  if (name === undefined) return null;
  try {
    const db = await openAssetDatabase(name);
    try {
      return await new Promise<T>((resolve, reject) => {
        const tx = db.transaction([ASSET_STORE, VERSION_STORE], mode);
        const request = run({
          assets: tx.objectStore(ASSET_STORE),
          versions: tx.objectStore(VERSION_STORE),
        });
        tx.oncomplete = () => resolve(request.result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  } catch (error) {
    if (mode === 'readwrite') console.warn('[offline] could not save offline file', error);
    return null;
  }
}

function isSavedAsset(value: unknown): value is SavedAsset {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<SavedAsset>;
  return (
    Object.prototype.toString.call(record.bytes) === '[object ArrayBuffer]' &&
    typeof record.type === 'string' &&
    typeof record.version === 'string'
  );
}

async function readSavedAsset(path: string): Promise<SavedAsset | null> {
  const stored = await withAssetStores<unknown>('readonly', ({ assets }) =>
    assets.get(normalizeAssetPath(path)),
  );
  return isSavedAsset(stored) ? stored : null;
}

export function savedVersionServes(saved: string, requested: string | undefined): boolean {
  return requested === undefined || requested === saved;
}

async function readSavedAssetFor(asset: AssetRequest): Promise<SavedAsset | null> {
  if (!namesShownBrain(asset)) return null;
  const database = offlineAssetDatabaseName();
  const saved = await readSavedAsset(asset.path);
  if (saved === null || offlineAssetDatabaseName() !== database) return null;
  return savedVersionServes(saved.version, asset.version) ? saved : null;
}

export async function readSavedFileForUrl(url: string): Promise<SavedAsset | null> {
  const asset = assetUrl(url);
  return asset === null ? null : readSavedAssetFor(asset);
}

export async function readOfflineAssetForUrl(url: string): Promise<Blob | null> {
  const saved = await readSavedFileForUrl(url);
  return saved === null ? null : new Blob([saved.bytes], { type: saved.type });
}

export async function listOfflineAssets(): Promise<Map<string, string>> {
  const saved = new Map<string, string>();
  if (!indexedDbAvailable()) return saved;
  const name = offlineAssetDatabaseName();
  if (name === undefined) return saved;
  try {
    const db = await openAssetDatabase(name);
    try {
      await new Promise<void>((resolve, reject) => {
        const request = db
          .transaction(VERSION_STORE, 'readonly')
          .objectStore(VERSION_STORE)
          .openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (cursor === null) {
            resolve();
            return;
          }
          if (typeof cursor.key === 'string' && typeof cursor.value === 'string')
            saved.set(cursor.key, cursor.value);
          cursor.continue();
        };
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  } catch {}
  return saved;
}

export async function forgetOfflineAsset(path: string): Promise<void> {
  const key = normalizeAssetPath(path);
  await withAssetStores('readwrite', ({ assets, versions }) => {
    assets.delete(key);
    return versions.delete(key);
  });
}

export function offlineAssetHasTransport(asset: ListedAsset): boolean {
  return asset.viewKind === 'image' || shownCloudBrainOnDesktop() === null;
}

export async function saveOfflineAsset(
  asset: ListedAsset,
): Promise<'cached' | 'skipped' | 'failed'> {
  const whileShown = getBrainScopeSignal();
  const generation = getBrainScopeGeneration();
  const brain = asset.viewKind === 'image' ? shownCloudBrainOnDesktop() : null;
  let path = asset.path;
  let saved: SavedAsset;
  try {
    const getBytes = networkFetch ?? fetch;
    if (brain !== null) {
      const read = await readMemberAsset(brain, path, whileShown);
      if (read.etag !== asset.version) return 'skipped';
      const response = await getBytes(read.link, { credentials: 'omit', signal: whileShown });
      if (!response.ok) return 'failed';
      path = read.path;
      saved = { bytes: await response.arrayBuffer(), type: read.contentType, version: read.etag };
    } else {
      const href = assetFetchHref(path, asset.version);
      const response = await getBytes(href, {
        headers: { [ASSET_DELIVERY_HEADER]: ASSET_DELIVERY_BYTES },
        signal: whileShown,
      });
      if (!response.ok) {
        const requested = assetUrl(href);
        if (requested !== null)
          void recheckIfRefused(response, () => response, requested, generation);
        return 'failed';
      }
      const served = parseAssetPathRequest(new URL(response.url))?.etag;
      if (served === undefined) return 'failed';
      saved = {
        bytes: await response.arrayBuffer(),
        type: response.headers.get('content-type') ?? '',
        version: served,
      };
    }
  } catch {
    return 'failed';
  }
  if (whileShown.aborted) return 'failed';
  const key = normalizeAssetPath(path);
  const stored = await withAssetStores('readwrite', ({ assets, versions }) => {
    assets.put(saved, key);
    return versions.put(saved.version, key);
  });
  return stored === null ? 'failed' : 'cached';
}

function holdMediaCopy(key: string, copy: MediaCopy, signal: AbortSignal): void {
  copy.readers += 1;
  signal.addEventListener(
    'abort',
    () => {
      copy.readers -= 1;
      if (copy.readers !== 0) return;
      objectUrls.delete(key);
      URL.revokeObjectURL(copy.url);
    },
    { once: true, signal: getBrainScopeSignal() },
  );
}

export function holdOfflineMediaSources(sources: ReadonlySet<string>): () => void {
  const reader = new AbortController();
  for (const [key, copy] of objectUrls) {
    if (sources.has(copy.url)) holdMediaCopy(key, copy, reader.signal);
  }
  return () => reader.abort();
}

function mediaIsHeld(element: HTMLElement): boolean {
  return element.isConnected || parkedMediaRoots.has(element.getRootNode());
}

function stopWatchingIfIdle(): void {
  if (mediaReaders.size === 0 && displayedCopies.size === 0) {
    mediaObserver?.disconnect();
    mediaObserver = undefined;
  }
}

function releaseDetachedMedia(): void {
  for (const [element, { reader, url }] of displayedCopies) {
    if (mediaIsHeld(element) && element.getAttribute('src') === url) continue;
    displayedCopies.delete(element);
    if (!mediaReaders.has(element)) delete element.dataset[FALLBACK_MARK];
    reader.abort();
  }
  for (const [element, { reader, src, srcset }] of mediaReaders) {
    if (
      mediaIsHeld(element) &&
      element.getAttribute('src') === src &&
      element.getAttribute('srcset') === srcset
    )
      continue;
    mediaReaders.delete(element);
    delete element.dataset[FALLBACK_MARK];
    reader.abort();
  }
  stopWatchingIfIdle();
}

export function parkOfflineMedia(editor: Editor, holder: HTMLElement): void {
  if (mediaReaders.size === 0 && displayedCopies.size === 0) return;
  const holdsMedia = () =>
    [...mediaReaders.keys(), ...displayedCopies.keys()].some((media) => holder.contains(media));
  if (editor.isDestroyed || parkedMediaRoots.has(holder) || !holdsMedia()) return;
  const brain = getBrainScopeSignal();
  const stop = () => {
    observer.disconnect();
    parkedMediaRoots.delete(holder);
    editor.off('destroy', stop);
    brain.removeEventListener('abort', stop);
    releaseDetachedMedia();
  };
  const observer = new MutationObserver(() => {
    releaseDetachedMedia();
    if (!holdsMedia()) stop();
  });
  parkedMediaRoots.add(holder);
  editor.on('destroy', stop);
  brain.addEventListener('abort', stop, { once: true });
  observer.observe(holder, mediaChanges);
}

function watchMedia(element: HTMLElement, reader: AbortController): void {
  const previous = mediaReaders.get(element);
  mediaReaders.set(element, {
    reader,
    src: element.getAttribute('src'),
    srcset: element.getAttribute('srcset'),
  });
  previous?.reader.abort();
  if (mediaObserver !== undefined) return;
  mediaObserver = new MutationObserver((changes) => {
    if (changes.some((change) => change.removedNodes.length > 0 || change.type === 'attributes'))
      releaseDetachedMedia();
  });
  mediaObserver.observe(document, mediaChanges);
}

function dataUrlFor(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

function savedMediaUrl(
  path: string,
  saved: SavedAsset,
  signal: AbortSignal,
): string | Promise<string | null> {
  const key = JSON.stringify([path, saved.version]);
  let copy = objectUrls.get(key);
  if (copy === undefined) {
    const blob = new Blob([saved.bytes], { type: saved.type });
    if (blob.type === 'image/svg+xml') return dataUrlFor(blob);
    copy = { url: URL.createObjectURL(blob), readers: 0 };
    objectUrls.set(key, copy);
  }
  holdMediaCopy(key, copy, signal);
  return copy.url;
}

export async function readOfflineMediaSource(
  href: string,
  signal: AbortSignal,
): Promise<string | null> {
  const asset = assetUrl(href);
  if (asset === null || signal.aborted) return null;
  const generation = getBrainScopeGeneration();
  const saved = await readSavedAssetFor(asset);
  if (saved === null || signal.aborted || !stillShows(asset, generation)) return null;
  return savedMediaUrl(asset.path, saved, signal);
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function assetGet(input: RequestInfo | URL, init: RequestInit | undefined): AssetRequest | null {
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  return method.toUpperCase() === 'GET' ? assetUrl(requestUrl(input)) : null;
}

function mediaTypeOf(response: Response): string | undefined {
  return response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
}

function mayNameRefusedBrain(response: Response): boolean {
  return response.status === 404 && mediaTypeOf(response) === BRAIN_REFUSAL_MEDIA_TYPE;
}

function refusedByStatus(response: Response): boolean {
  return response.status === 401 || response.status === 403;
}

function mayRefuseBrainAccess(response: Response): boolean {
  return refusedByStatus(response) || mayNameRefusedBrain(response);
}

function namesRefusedBrain(text: string): boolean {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    return false;
  }
  return (
    isPublicApiAnswerObject(answer) &&
    answer.code === BRAIN_REFUSAL_CODE &&
    NotFoundResourceSchema.safeParse(answer.data).data?.resource === 'brain'
  );
}

async function readRefusalText(response: Response): Promise<string | null> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const expired = Promise.withResolvers<null>();
  const deadline = setTimeout(() => expired.resolve(null), REFUSAL_READ_DEADLINE_MS);
  const read = async (): Promise<string> => {
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  };
  try {
    return await Promise.race([read(), expired.promise]);
  } catch {
    return null;
  } finally {
    clearTimeout(deadline);
    void reader.cancel().catch(() => undefined);
  }
}

function stillShows(asset: AssetRequest, generation: number): boolean {
  return generation === getBrainScopeGeneration() && namesShownBrain(asset);
}

function recheckIfRefused(
  answer: Response,
  readableBody: () => Response,
  asset: AssetRequest,
  generation: number,
): Promise<void> {
  if (!mayRefuseBrainAccess(answer) || !stillShows(asset, generation)) return Promise.resolve();
  if (refusedByStatus(answer)) {
    void recheckBrainAccess('authorization-changed');
    return Promise.resolve();
  }
  return readRefusalText(readableBody()).then((text) => {
    if (text === null) {
      console.warn(
        '[offline] could not read the body of a 404 asset answer, so no access recheck was requested',
      );
      return;
    }
    if (namesRefusedBrain(text) && stillShows(asset, generation))
      void recheckBrainAccess('authorization-changed');
  });
}

type ProbeAnswer = Response | 'unreachable' | 'unanswered';

async function answerTo(
  probe: typeof fetch,
  source: URL,
  signal: AbortSignal,
  headers: HeadersInit | undefined,
): Promise<Response | 'unreachable'> {
  try {
    return await probe(
      source.href,
      source.origin === window.location.origin ? { headers, signal } : { signal, mode: 'no-cors' },
    );
  } catch {
    return 'unreachable';
  }
}

async function probeAsset(
  probe: typeof fetch,
  source: URL,
  signal: AbortSignal,
  headers: HeadersInit | undefined,
): Promise<ProbeAnswer> {
  const expired = Promise.withResolvers<'unanswered'>();
  const deadline = setTimeout(() => expired.resolve('unanswered'), PROBE_DEADLINE_MS);
  try {
    return await Promise.race([answerTo(probe, source, signal, headers), expired.promise]);
  } finally {
    clearTimeout(deadline);
  }
}

interface AssetProbe {
  readonly answer: ProbeAnswer;
  readonly picture: Promise<PictureAnswer>;
}

async function probeFailedLoad(
  probe: typeof fetch,
  asset: AssetRequest,
  generation: number,
  kind: 'picture' | 'srcset' | 'media',
  signal: AbortSignal,
): Promise<AssetProbe> {
  const probing = new AbortController();
  const answer = await probeAsset(
    probe,
    asset.url,
    probing.signal,
    kind === 'media' ? MEDIA_PROBE_HEADERS : undefined,
  );
  if (typeof answer !== 'string' && answer.ok) {
    if (signal.aborted) probing.abort();
    else
      signal.addEventListener('abort', () => probing.abort(), {
        once: true,
        signal: probing.signal,
      });
  }
  const picture =
    kind === 'picture' && !signal.aborted
      ? readPictureAnswer(answer, signal)
      : Promise.resolve<PictureAnswer>({ kind: 'no-picture' });
  const rechecked =
    typeof answer === 'string' ? null : recheckIfRefused(answer, () => answer, asset, generation);
  void Promise.all([picture, rechecked]).finally(() => probing.abort());
  return { answer, picture };
}

function mediaSource(element: Element): string | null {
  if (element instanceof HTMLImageElement) return element.currentSrc || element.src;
  if (element instanceof HTMLMediaElement) return element.currentSrc || element.src;
  if (element instanceof HTMLSourceElement) return element.src;
  return null;
}

function sourceHolds(element: HTMLElement, source: string): () => boolean {
  const src = element.getAttribute('src');
  const srcset = element.getAttribute('srcset');
  return () =>
    mediaIsHeld(element) &&
    element.getAttribute('src') === src &&
    element.getAttribute('srcset') === srcset &&
    mediaSource(element) === source;
}

async function recoverPagePicture(
  image: HTMLImageElement,
  source: string,
  probe: typeof fetch,
  generation: number,
  signal: AbortSignal,
): Promise<void> {
  const src = image.getAttribute('src');
  if (src === null) return;
  const isCurrent = sourceHolds(image, source);
  const ask = async () => {
    const probing = new AbortController();
    const answer = await probeAsset(
      probe,
      new URL(source),
      AbortSignal.any([probing.signal, signal]),
      undefined,
    );
    const picture = await readPictureAnswer(answer, signal);
    probing.abort();
    return picture;
  };
  await recoverPicture(
    image,
    src,
    await ask(),
    ask,
    () => isCurrent() && generation === getBrainScopeGeneration() && isLocalPageAddress(source),
    signal,
  );
}

async function restoreMedia(
  element: HTMLElement,
  source: string,
  asset: AssetRequest,
  event: Event,
  probe: typeof fetch,
  generation: number,
  signal: AbortSignal,
): Promise<void> {
  const src = element.getAttribute('src');
  const stillNamed = sourceHolds(element, source);
  const isCurrent = () => !signal.aborted && stillNamed();
  const unavailable = () => {
    element.dispatchEvent(
      new Event(event.type, {
        bubbles: event.bubbles,
        cancelable: event.cancelable,
        composed: event.composed,
      }),
    );
  };
  const isPicture = element instanceof HTMLImageElement;
  const kind = !isPicture ? 'media' : src === null ? 'srcset' : 'picture';
  const ask = () => probeFailedLoad(probe, asset, generation, kind, signal);
  const probed = await ask();
  const failForNow = async () => {
    unavailable();
    if (!isPicture || src === null) return;
    await recoverPicture(
      element,
      src,
      await probed.picture,
      async () => (await ask()).picture,
      () => isCurrent() && stillShows(asset, generation),
      signal,
    );
  };
  if (!stillNamed()) return;
  if (generation !== getBrainScopeGeneration()) return unavailable();
  if (signal.aborted) return;
  if (typeof probed.answer !== 'string') {
    if (isPicture && probed.answer.status >= 400)
      console.warn('[offline] a picture was refused with status', probed.answer.status);
    return failForNow();
  }
  const saved = await readSavedAssetFor(asset);
  if (!isCurrent() || !stillShows(asset, generation)) return;
  if (saved === null) return failForNow();
  const reader = new AbortController();
  const url = await savedMediaUrl(asset.path, saved, reader.signal);
  if (!isCurrent() || !stillShows(asset, generation)) {
    reader.abort();
    return;
  }
  if (url === null) return failForNow();
  if (probed.answer === 'unanswered')
    console.warn('[offline] showing a saved copy because the server did not answer in time');
  if (element instanceof HTMLSourceElement) {
    element.src = url;
    const media = element.parentElement;
    if (media instanceof HTMLMediaElement) media.load();
  } else if (element instanceof HTMLImageElement || element instanceof HTMLMediaElement) {
    element.removeAttribute('srcset');
    element.src = url;
  }
  if (url.startsWith('blob:')) {
    displayedCopies.get(element)?.reader.abort();
    displayedCopies.set(element, { url, reader });
    mediaReaders.delete(element);
  }
}

function clearAttemptOnSourceChange(element: HTMLElement): void {
  const attempt = element.dataset[FALLBACK_MARK];
  const reset = new MutationObserver(() => {
    reset.disconnect();
    if (element.dataset[FALLBACK_MARK] === attempt && !mediaReaders.has(element))
      delete element.dataset[FALLBACK_MARK];
  });
  reset.observe(element, { attributeFilter: ['src', 'srcset'] });
}

function readMedia(element: HTMLElement, read: (signal: AbortSignal) => Promise<void>): void {
  const reader = new AbortController();
  watchMedia(element, reader);
  void read(reader.signal).finally(() => {
    if (mediaReaders.get(element)?.reader !== reader) return;
    mediaReaders.delete(element);
    stopWatchingIfIdle();
    clearAttemptOnSourceChange(element);
  });
}

export function installOfflineAssetFallback(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  const underlying = window.fetch;
  networkFetch = underlying;
  const fetchWithFallback = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const generation = getBrainScopeGeneration();
    let response: Response;
    try {
      response = await underlying(input, init);
    } catch (error) {
      if ((error as { name?: string }).name === 'AbortError') throw error;
      const asset = assetGet(input, init);
      const saved = asset === null ? null : await readSavedAssetFor(asset);
      if (saved === null) throw error;
      return new Response(saved.bytes, {
        status: 200,
        headers: { 'content-type': saved.type || 'application/octet-stream' },
      });
    }
    const refused = mayRefuseBrainAccess(response) ? assetGet(input, init) : null;
    if (refused !== null)
      void recheckIfRefused(response, () => response.clone(), refused, generation);
    return response;
  }) as typeof fetch;
  for (const symbol of Object.getOwnPropertySymbols(underlying))
    Object.defineProperty(fetchWithFallback, symbol, {
      value: (underlying as unknown as Record<symbol, unknown>)[symbol],
    });
  window.fetch = fetchWithFallback;

  const onError = (event: Event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement) || !target.matches(MEDIA_SELECTOR)) return;
    const source = mediaSource(target);
    if (source === null || target.dataset[FALLBACK_MARK] === source) return;
    const asset = assetUrl(source);
    const generation = getBrainScopeGeneration();
    if (asset === null) {
      if (!(target instanceof HTMLImageElement) || !isLocalPageAddress(source)) return;
      target.dataset[FALLBACK_MARK] = source;
      readMedia(target, (signal) =>
        recoverPagePicture(target, source, underlying, generation, signal),
      );
      return;
    }
    if (!namesShownBrain(asset)) return;
    event.stopImmediatePropagation();
    target.dataset[FALLBACK_MARK] = source;
    readMedia(target, (signal) =>
      restoreMedia(target, source, asset, event, underlying, generation, signal),
    );
  };
  document.addEventListener('error', onError, true);
  return () => {
    document.removeEventListener('error', onError, true);
    if (window.fetch === fetchWithFallback) window.fetch = underlying;
    if (networkFetch === underlying) networkFetch = null;
  };
}
