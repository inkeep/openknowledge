import {
  sha256Hex,
  type UploadClient,
  type UploadCompleted,
  type UploadCreateAnswer,
  type UploadPartResponse,
} from '@inkeep/openknowledge-core/uploads';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, assert, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { AssetPreview } from '@/components/AssetPreview';
import {
  brainListingFake,
  expectSameAssetRequest,
  REPLACE_MODES,
  stubListedAssetReplace,
} from '@/components/listed-asset-replace.test-helper';
import { PageListProvider } from '@/components/PageListContext';
import { pageListListedRefreshAttempt } from '@/editor/page-list-cache';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { listedEntryOf } from '@/lib/listed-entry';
import { uploadedAssetItem, uploadingAssetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import video from '../../../tests/stress/_fixtures/real-video.mp4?inline';
import { assetBytes, createdUploadAnswer } from '../image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  type CloudUploadConnectivity,
  createCloudUploadQueue,
} from '../image-upload/cloud-upload-queue';
import { Audio } from './Audio';
import { ASSET_LISTING_HOLD_MS } from './asset-upload-view';
import { BareImg } from './Image';
import { Pdf } from './Pdf';
import { Video } from './Video';

vi.mock(
  '@/lib/brain-listing',
  async () => (await import('@/components/listed-asset-replace.test-helper')).brainListingFake,
);

const pdfRequests = vi.hoisted((): string[] => []);

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.stub.mjs' },
  getDocument: ({ url }: { url: string }) => {
    pdfRequests.push(url);
    return { promise: new Promise(() => {}), destroy: async () => {} };
  },
}));

await import('pdfjs-dist');

function lastPdfRequest(path: string): string | null {
  return pdfRequests.findLast((url) => decodeURIComponent(url).includes(path)) ?? null;
}

const CLOUD_DOWNLOAD = '/v1/brains/p1/assets/download';
const LOCAL_DOWNLOAD = '/v1/brains/local/assets/download';
const YOUTUBE_OWN_POSTER = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg';

async function serveVideoBytes() {
  onTestFinished(() => commands.stopServingPathBytes());
  await commands.servePathBytes({
    pathname: CLOUD_DOWNLOAD,
    contentType: 'video/mp4',
    body: { base64: video.slice(video.indexOf(',') + 1) },
  });
}

interface MediaBlock {
  readonly name: string;
  readonly path: string;
  readonly block: ReactNode;
  readonly requestUrl: (shown: HTMLElement) => string | null;
}

const BLOCKS: readonly MediaBlock[] = [
  {
    name: 'image',
    path: 'assets/pic.png',
    block: <BareImg src="/assets/pic.png" alt="pic" />,
    requestUrl: (shown) => shown.querySelector('img')?.getAttribute('src') ?? null,
  },
  {
    name: 'image srcset candidate',
    path: 'assets/pic@2x.png',
    block: <BareImg src="/assets/pic.png" srcset="/assets/pic@2x.png 2x" alt="pic" />,
    requestUrl: (shown) =>
      shown.querySelector('img')?.getAttribute('srcset')?.replace(/ 2x$/, '') ?? null,
  },
  {
    name: 'video',
    path: 'assets/clip.mp4',
    block: <Video src="/assets/clip.mp4" preload="none" />,
    requestUrl: (shown) => shown.querySelector('video')?.getAttribute('src') ?? null,
  },
  {
    name: 'video poster',
    path: 'assets/poster.png',
    block: <Video src="/assets/clip.mp4" poster="/assets/poster.png" preload="none" />,
    requestUrl: (shown) => shown.querySelector('video')?.getAttribute('poster') ?? null,
  },
  {
    name: 'YouTube embed poster',
    path: 'assets/thumb.png',
    block: <Video src="https://www.youtube.com/watch?v=dQw4w9WgXcQ" poster="/assets/thumb.png" />,
    requestUrl: (shown) => {
      const background = shown.querySelector<HTMLElement>('.yt-lite')?.style.backgroundImage ?? '';
      const poster = /url\(["']?([^"')]+)["']?\)/.exec(background)?.[1] ?? null;
      return poster === YOUTUBE_OWN_POSTER ? null : poster;
    },
  },
  {
    name: 'audio',
    path: 'assets/talk.mp3',
    block: <Audio src="/assets/talk.mp3" preload="none" />,
    requestUrl: (shown) => shown.querySelector('audio')?.getAttribute('src') ?? null,
  },
  {
    name: 'PDF',
    path: 'assets/report.pdf',
    block: <Pdf src="/assets/report.pdf" />,
    requestUrl: () => lastPdfRequest('assets/report.pdf'),
  },
  {
    name: 'PDF preview',
    path: 'assets/previewed.pdf',
    block: <AssetPreview assetPath="assets/previewed.pdf" mediaKind="pdf" />,
    requestUrl: () => lastPdfRequest('assets/previewed.pdf'),
  },
  {
    name: 'image preview',
    path: 'assets/preview.png',
    block: <AssetPreview assetPath="assets/preview.png" mediaKind="image" />,
    requestUrl: (shown) => shown.querySelector('img')?.getAttribute('src') ?? null,
  },
];

function pageOf(blocks: readonly MediaBlock[]) {
  return (
    <PageListProvider>
      {blocks.map(({ name, block }) => (
        <section key={name} aria-label={name}>
          {block}
        </section>
      ))}
    </PageListProvider>
  );
}

function requestsOf(blocks: readonly MediaBlock[]): Record<string, string | null> {
  return Object.fromEntries(
    blocks.map(({ name, requestUrl }) => [
      name,
      requestUrl(screen.getByRole('region', { name, hidden: true })),
    ]),
  );
}

function sameForEach<Value>(blocks: readonly MediaBlock[], value: Value): Record<string, Value> {
  return Object.fromEntries(blocks.map(({ name }) => [name, value]));
}

const PIXEL = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>';

async function serveImages(...urls: [string, ...string[]]) {
  onTestFinished(() => commands.stopServingPathBytes());
  const [first, ...others] = urls.map((url) => {
    const { origin, pathname } = new URL(url, window.location.href);
    return {
      pathname,
      ...(origin === window.location.origin ? {} : { origin }),
      contentType: 'image/svg+xml',
      body: PIXEL,
    };
  });
  assert(first);
  await commands.servePathBytes(first, ...others);
}

test.each(REPLACE_MODES)(
  '%s: a media block waits for the file list, requests the version it names, and requests the new bytes each time they are replaced',
  async (mode) => {
    const stub = stubListedAssetReplace(
      mode,
      Object.fromEntries(BLOCKS.map(({ path }) => [path, ''])),
    );
    onTestFinished(() => {
      cleanup();
      stub.uninstall();
      pdfRequests.length = 0;
    });
    await serveImages(
      CLOUD_DOWNLOAD,
      LOCAL_DOWNLOAD,
      YOUTUBE_OWN_POSTER,
      ...BLOCKS.map(({ path }) => `/${path}`),
    );
    render(pageOf(BLOCKS));
    expect(requestsOf(BLOCKS), 'before the first file list').toEqual(sameForEach(BLOCKS, null));

    await waitFor(() => expect(Object.values(requestsOf(BLOCKS))).not.toContain(null));
    const listed = requestsOf(BLOCKS);
    for (const { name, path } of BLOCKS) {
      expect(requestVersion(listed[name]), `the version the ${name} names`).not.toBeNull();
      expect(decodeURIComponent(listed[name] ?? '')).toContain(path);
    }

    await stub.announceFilesChanged();
    expect(requestsOf(BLOCKS), 'after a file list with the same bytes').toEqual(listed);

    let before = listed;
    for (const round of ['first', 'second']) {
      for (const { path } of BLOCKS) stub.replaceBytes(path);
      await stub.announceFilesChanged();
      await waitFor(() => {
        const now = requestsOf(BLOCKS);
        for (const { name } of BLOCKS)
          expect(now[name], `the ${name} after the ${round} replacement`).not.toBe(before[name]);
      });
      const after = requestsOf(BLOCKS);
      for (const { name, path } of BLOCKS)
        expectSameAssetRequest(before[name] ?? '', after[name] ?? '', path);
      before = after;
    }
  },
);

function listedAssetRow(path: string, sha256: string) {
  const ext = path.slice(path.lastIndexOf('.'));
  return {
    kind: 'asset',
    documentPath: path,
    path,
    docExt: ext,
    assetExt: ext,
    size: 4096,
    modified: '2026-10-01T00:00:00.000Z',
    isSymlink: false,
    targetPath: null,
    assetId: `asset-${path}`,
    sha256,
  };
}

describe('cloud: an asset block mounted while the first listing has stalled', () => {
  const LISTED_SHA = '1'.padStart(64, '0');
  let releaseListing: () => void = () => {};

  beforeEach(() => {
    const { promise: listingHeld, resolve } = Promise.withResolvers<void>();
    releaseListing = resolve;
    window.history.replaceState(null, '', '/projects/p1/');
    __resetDocumentListInflightForTests();
    brainListingFake.listBrainEntries.mockImplementation(async () => {
      await listingHeld;
      return listingOf(BLOCKS.map((block) => listedAssetRow(block.path, LISTED_SHA)));
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    releaseListing();
    pdfRequests.length = 0;
    brainListingFake.listBrainEntries.mockReset();
    window.history.replaceState(null, '', '/');
    __resetDocumentListInflightForTests();
  });

  test('it is requested at its plain path once the hold bound has passed, and at the listed version once the listing lands', async () => {
    const blocks = BLOCKS.filter(({ name }) =>
      ['image', 'video', 'PDF', 'PDF preview'].includes(name),
    );
    render(pageOf(blocks));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ASSET_LISTING_HOLD_MS - 1);
    });
    expect(requestsOf(blocks), 'just before the hold bound').toEqual(sameForEach(blocks, null));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    const stalled = requestsOf(blocks);
    for (const { name, path } of blocks) {
      expect(decodeURIComponent(stalled[name] ?? ''), `the stalled ${name}`).toContain(path);
      expect(requestVersion(stalled[name]), `the stalled ${name}`).toBeNull();
    }

    vi.useRealTimers();
    await act(async () => {
      releaseListing();
    });
    await waitFor(() => {
      const landed = requestsOf(blocks);
      for (const { name } of blocks) expect(requestVersion(landed[name]), name).toBe(LISTED_SHA);
    });
  });

  test('an image whose path changes waits the full hold bound for its new path', async () => {
    const image = (src: string) => (
      <PageListProvider>
        <BareImg src={src} alt="pic" />
      </PageListProvider>
    );
    const view = render(image('/assets/pic.png'));
    const imageSrc = () => view.container.querySelector('img')?.getAttribute('src') ?? null;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ASSET_LISTING_HOLD_MS - 1);
    });
    view.rerender(image('/assets/poster.png'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ASSET_LISTING_HOLD_MS - 1);
    });
    expect(imageSrc(), 'the new path once the bound of the old path has passed').toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(requestVersion(imageSrc()), 'the stalled request carries no version').toBeNull();
    expect(decodeURIComponent(imageSrc() ?? '')).toContain('assets/poster.png');
  });
});

const UPLOADED_PATH = 'assets/clip.mp4';

function finishableUploadClient(publish: (asset: ReturnType<typeof uploadedAssetItem>) => void) {
  const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
  let sent = new Uint8Array();
  const client: UploadClient = {
    async create() {
      const created: UploadCreateAnswer = {
        ...createdUploadAnswer('u1', { path: UPLOADED_PATH, name: `/${UPLOADED_PATH}`, size: 16 }),
        mode: 'single',
        partSize: 16,
        partCount: 1,
        maxConcurrentParts: 1,
      };
      return { ok: true, status: 201, value: created };
    },
    async putPart(_uploadId, partNumber, bytes) {
      sent = bytes;
      const value: UploadPartResponse = { partNumber, size: bytes.byteLength };
      return { ok: true, status: 200, value };
    },
    get() {
      return Promise.reject(new Error('get is not part of this script'));
    },
    async complete() {
      await finished;
      const sha256 = await sha256Hex(sent);
      const etag = `"sha256-${sha256}"`;
      const asset = uploadedAssetItem(UPLOADED_PATH, {
        contentType: 'video/mp4',
        mediaKind: 'video',
        size: sent.byteLength,
        sha256,
        etag,
      });
      const value: UploadCompleted = {
        id: 'u1',
        brainId: 'project-1',
        status: 'complete',
        reason: null,
        path: UPLOADED_PATH,
        name: UPLOADED_PATH.slice(UPLOADED_PATH.lastIndexOf('/') + 1),
        size: sent.byteLength,
        mode: 'single',
        partSize: sent.byteLength,
        partCount: 1,
        maxConcurrentParts: 1,
        partsReceived: [],
        expiresAt: '2026-10-02T00:00:00.000Z',
        requestId: null,
        createdBy: { id: 'usr-test', name: '', image: null, email: '' },
        createdAt: '2026-10-01T00:00:00.000Z',
        result: {
          kind: 'asset',
          asset,
          digest: { kind: 'sha256', value: sha256 },
          storedEtag: etag,
          deduped: false,
          storedAssetReason: null,
        },
      };
      publish(asset);
      return { ok: true, status: 200, value };
    },
    end() {
      return Promise.reject(new Error('end is not part of this script'));
    },
    delete() {
      return Promise.reject(new Error('delete is not part of this script'));
    },
  };
  return { client, finish };
}

const ONLINE: CloudUploadConnectivity = {
  isOnline: () => true,
  onOnline: () => () => undefined,
};

describe('cloud: the uploader of a video the listing reported in flight', () => {
  let rows: ReturnType<typeof listedEntryOf>[] = [];

  async function announceFilesChanged() {
    const before = pageListListedRefreshAttempt();
    act(() => emitDocumentsChanged(['files']));
    await waitFor(() => expect(pageListListedRefreshAttempt()).toBeGreaterThan(before));
  }

  beforeEach(() => {
    rows = [];
    window.history.replaceState(null, '', '/projects/p1/');
    __resetDocumentListInflightForTests();
    __resetCloudUploadQueueForTests();
    brainListingFake.listBrainEntries.mockImplementation(async () => listingOf(rows));
  });

  afterEach(() => {
    cleanup();
    brainListingFake.listBrainEntries.mockReset();
    window.history.replaceState(null, '', '/');
    __resetDocumentListInflightForTests();
    __resetCloudUploadQueueForTests();
  });

  test('requests the same asset when the listing reports the completed file, and requests the new bytes once they change', async () => {
    await serveVideoBytes();
    const bytes = assetBytes('mp4', 16);
    const sha256 = await sha256Hex(bytes);
    rows = [listedEntryOf(uploadingAssetItem(UPLOADED_PATH, 'uploading', { size: bytes.length }))];
    const { client, finish } = finishableUploadClient((asset) => {
      rows = [listedEntryOf(asset)];
    });
    const queue = createCloudUploadQueue({
      client,
      newId: () => 'job-1',
      connectivity: ONLINE,
    });
    __resetCloudUploadQueueForTests(queue);
    const upload = queue.enqueue(new File([bytes], 'clip.mp4', { type: 'video/mp4' }), {
      parentPath: 'notes.md',
    });
    const beforeMount = pageListListedRefreshAttempt();
    const { container } = render(
      <PageListProvider>
        <Video src={`/${UPLOADED_PATH}`} />
      </PageListProvider>,
    );
    const videoSrc = () => container.querySelector('video')?.getAttribute('src') ?? null;
    const request = `${CLOUD_DOWNLOAD}?path=${encodeURIComponent(`/${UPLOADED_PATH}`)}`;
    const completedRequest = `${request}&etag=${encodeURIComponent(`"sha256-${sha256}"`)}`;

    try {
      await waitFor(() => expect(pageListListedRefreshAttempt()).toBeGreaterThan(beforeMount));
      expect(videoSrc(), 'the video waits while the upload is in flight').toBeNull();
    } finally {
      await act(async () => {
        finish();
        await upload.settled;
      });
    }
    expect(videoSrc(), 'the completed upload requests its file before the listing refreshes').toBe(
      request,
    );

    await announceFilesChanged();
    expect(videoSrc(), 'the listing confirms the version of the uploaded bytes').toBe(
      completedRequest,
    );
    await announceFilesChanged();
    expect(videoSrc(), 'an unchanged listing keeps the same request').toBe(completedRequest);

    const replacement = assetBytes('mp4', bytes.length + 1);
    const replacementSha = await sha256Hex(replacement);
    const replacementEtag = `"sha256-${replacementSha}"`;
    rows = [
      listedEntryOf(
        uploadedAssetItem(UPLOADED_PATH, {
          contentType: 'video/mp4',
          mediaKind: 'video',
          size: replacement.length,
          sha256: replacementSha,
          etag: replacementEtag,
        }),
      ),
    ];
    await announceFilesChanged();
    expect(videoSrc(), 'the replacement requests its new version').toBe(
      `${request}&etag=${encodeURIComponent(replacementEtag)}`,
    );
  });
});

function requestVersion(src: string | null | undefined): string | null {
  return src == null ? null : versionNamedBy(new URL(src, 'http://localhost'));
}

function versionNamedBy(url: URL): string | null {
  return url.searchParams.get('etag') ?? url.searchParams.get('v');
}
