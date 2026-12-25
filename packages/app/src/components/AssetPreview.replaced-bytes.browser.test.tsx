import type { InlineAssetMediaKind } from '@inkeep/openknowledge-core/constants/upload';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { i18n } from '@/lib/i18n';
import { loadMermaid } from '@/lib/mermaid-renderer';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import audioUrl from '../../tests/stress/_fixtures/real-sound.mp3?url';
import videoUrl from '../../tests/stress/_fixtures/real-video.mp4?url';
import { AssetPreview } from './AssetPreview';
import {
  brainListingFake,
  expectSameAssetRequest,
  type ListedAssetReplaceStub,
  type ReplaceMode,
  stubListedAssetReplace,
} from './listed-asset-replace.test-helper';
import { PageListProvider, usePageList } from './PageListContext';
import { loadCodeHighlightForExtension, textViewerLanguage } from './text-viewer-languages';

vi.mock(
  '@/lib/brain-listing',
  async () => (await import('./listed-asset-replace.test-helper')).brainListingFake,
);

const path = 'notes/flow.mmd';
const originalLocation = location.href;

afterEach(async () => {
  await commands.stopServingPathBytes();
  history.replaceState(null, '', originalLocation);
});

test('the Mermaid file preview reads the new contents once the listing reports them, and nothing new while they are unchanged', async () => {
  const locationBefore = location.href;
  const stub = stubListedAssetReplace('cloud', { [path]: 'flowchart LR\nA[Old harbor] --> B' });
  onTestFinished(() => {
    cleanup();
    stub.uninstall();
    history.replaceState(null, '', locationBefore);
  });

  const { result } = renderHook(usePageList, {
    wrapper: ({ children }) => (
      <I18nProvider i18n={i18n}>
        <PageListProvider>
          {children}
          <AssetPreview assetPath={path} mediaKind="mermaid" />
        </PageListProvider>
      </I18nProvider>
    ),
  });
  const publication = { path, read: () => result.current.assetVersions.get(path) };
  const preview = page.getByRole('region', { name: 'flow.mmd' });
  const oldLabel = preview.getByText('Old harbor', { exact: true });
  const newLabel = preview.getByText('New harbor', { exact: true });
  await expect.element(oldLabel).toBeVisible();
  expect(oldLabel.element().closest('.mw-svg-host > svg')).not.toBeNull();
  await waitFor(() => expect(result.current.loading).toBe(false));
  await stub.announceFilesChanged(publication);
  const reads = stub.textReads(path);
  expect(reads).toBeGreaterThan(0);

  await stub.announceFilesChanged(publication);
  expect(stub.textReads(path)).toBe(reads);
  await expect.element(oldLabel).toBeVisible();

  const renderer = await loadMermaid(document);
  const render = renderer.render.bind(renderer);
  const release = Promise.withResolvers<void>();
  const drawing = vi.spyOn(renderer, 'render').mockImplementationOnce(async (...args) => {
    await release.promise;
    return render(...args);
  });
  try {
    stub.replaceBytes(path, 'flowchart LR\nA[New harbor] --> B');
    await stub.announceFilesChanged(publication);
    await waitFor(() => expect(stub.textReads(path)).toBeGreaterThan(reads));
    await expect.poll(() => drawing.mock.calls.length).toBeGreaterThan(0);
    expect(newLabel.query()).toBeNull();
  } finally {
    release.resolve();
    drawing.mockRestore();
  }
  await expect.element(newLabel).toBeVisible();
  expect(newLabel.element().closest('.mw-svg-host > svg')).not.toBeNull();
  expect(oldLabel.query()).toBeNull();
});

const pdfRequests = vi.hoisted(() => [] as string[]);

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.stub.mjs' },
  getDocument: ({ url }: { url: string }) => {
    pdfRequests.push(url);
    return { promise: new Promise(() => {}), destroy: async () => {} };
  },
}));

interface PreviewedMedia {
  readonly mediaKind: InlineAssetMediaKind;
  readonly path: string;
  readonly requestUrl: (container: HTMLElement) => string | null;
}

const IMAGE: PreviewedMedia = {
  mediaKind: 'image',
  path: 'assets/pic.png',
  requestUrl: (container) => container.querySelector('section img')?.getAttribute('src') ?? null,
};

const MEDIA: readonly PreviewedMedia[] = [
  IMAGE,
  {
    mediaKind: 'video',
    path: 'assets/clip.mp4',
    requestUrl: (container) =>
      container.querySelector('section video')?.getAttribute('src') ?? null,
  },
  {
    mediaKind: 'audio',
    path: 'assets/talk.mp3',
    requestUrl: (container) =>
      container.querySelector('section audio')?.getAttribute('src') ?? null,
  },
  {
    mediaKind: 'pdf',
    path: 'assets/report.pdf',
    requestUrl: () => pdfRequests.at(-1) ?? null,
  },
];

await import('pdfjs-dist');
await loadCodeHighlightForExtension('json', textViewerLanguage('json'));
const readFixture = globalThis.fetch.bind(globalThis);
async function serveMedia(mode: ReplaceMode, { mediaKind }: PreviewedMedia) {
  if (mediaKind === 'pdf') return;
  const pathname =
    mode === 'local' ? '/v1/brains/local/assets/download' : '/v1/brains/p1/assets/download';
  if (mediaKind === 'image') {
    await commands.servePathBytes({
      pathname,
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
    });
    return;
  }
  const response = await readFixture(mediaKind === 'audio' ? audioUrl : videoUrl);
  expect(response.ok).toBe(true);
  const bytes = await response.bytes();
  await commands.servePathBytes({
    pathname,
    contentType: mediaKind === 'audio' ? 'audio/mpeg' : 'video/mp4',
    body: { base64: bytes.toBase64() },
  });
}

const TEXT_PATH = 'notes/data.json';
const MERMAID_PATH = 'notes/flow.mmd';

function AssetListingVersion({ path }: { path: string }) {
  const pageList = usePageList();
  return (
    <output hidden data-listing-version>
      {pageList.assetVersions.get(path)}
    </output>
  );
}

describe('the asset preview of a file whose bytes are replaced under the same path', () => {
  let stub: ListedAssetReplaceStub;

  function listAssets(mode: ReplaceMode) {
    stub = stubListedAssetReplace(mode, {
      ...Object.fromEntries(MEDIA.map((media) => [media.path, ''])),
      [TEXT_PATH]: '{"version": "old"}',
      [MERMAID_PATH]: 'graph TD; old-->bytes',
    });
  }

  afterEach(() => {
    cleanup();
    stub.uninstall();
    pdfRequests.length = 0;
  });

  function publicationOf(path: string, container: HTMLElement) {
    return {
      path,
      read: () => container.querySelector('[data-listing-version]')?.textContent ?? undefined,
    };
  }

  async function previewAcrossReplacement(mode: ReplaceMode, media: PreviewedMedia) {
    listAssets(mode);
    await serveMedia(mode, media);
    const { container } = renderWithI18n(
      <PageListProvider>
        <AssetListingVersion path={media.path} />
        <AssetPreview assetPath={media.path} mediaKind={media.mediaKind} />
      </PageListProvider>,
    );
    const publication = publicationOf(media.path, container);
    const requestUrl = () => media.requestUrl(container);
    await stub.announceFilesChanged(publication);
    await waitFor(() => expect(requestUrl()).not.toBeNull());
    const first = { url: requestUrl(), version: publication.read() };

    await stub.announceFilesChanged(publication);
    expect(requestUrl(), 'a re-read with unchanged bytes keeps the request').toBe(first.url);

    stub.replaceBytes(media.path);
    await stub.announceFilesChanged(publication);
    await waitFor(() =>
      expect(requestUrl(), `${media.mediaKind} preview request after the bytes changed`).not.toBe(
        first.url,
      ),
    );
    expectSameAssetRequest(first.url ?? '', requestUrl() ?? '', media.path);
    return { publication, requestUrl, first };
  }

  test.each([
    ...MEDIA.map((media) => ({ mode: 'cloud' as const, ...media })),
    { mode: 'cloud-multipart' as const, ...IMAGE },
  ])(
    '$mode: the $mediaKind preview keeps its request while the bytes are unchanged, requests each new version by the ETag the listing reports, and requests the first version again once it is restored',
    async ({ mode, ...media }) => {
      const { publication, requestUrl, first } = await previewAcrossReplacement(mode, media);
      const etagOf = (url: string | null) =>
        new URL(url ?? '', 'http://localhost').searchParams.get('etag');
      expect(etagOf(first.url), 'the first version is requested by its ETag').toBe(first.version);
      expect(etagOf(requestUrl()), 'the new version is requested by its ETag').toBe(
        publication.read(),
      );

      stub.restoreFirstBytes(media.path);
      await stub.announceFilesChanged(publication);
      await waitFor(() =>
        expect(requestUrl(), 'the restored version is requested as it was at first').toBe(
          first.url,
        ),
      );
    },
  );

  test('local: the image preview keeps its request while the bytes are unchanged and requests the new bytes once the listing reports them', async () => {
    await previewAcrossReplacement('local', IMAGE);
  });

  async function textAcrossReplacement(mode: ReplaceMode) {
    listAssets(mode);
    const { container } = renderWithI18n(
      <PageListProvider>
        <AssetListingVersion path={TEXT_PATH} />
        <AssetPreview assetPath={TEXT_PATH} mediaKind="text" />
      </PageListProvider>,
    );
    const shownText = () => container.querySelector('[data-text-viewer]')?.textContent ?? '';
    const publication = publicationOf(TEXT_PATH, container);
    await waitFor(() => expect(shownText()).toContain('"old"'));
    await stub.announceFilesChanged(publication);
    const readsBefore = stub.textReads(TEXT_PATH);

    await stub.announceFilesChanged(publication);
    expect(stub.textReads(TEXT_PATH), 'a re-read with unchanged bytes reads no text').toBe(
      readsBefore,
    );

    const file = page.getByRole('region', { name: 'data.json' });
    file.element().focus();
    stub.replaceBytes(TEXT_PATH, '{"version": "new", "more": true}');
    await stub.announceFilesChanged(publication);
    await waitFor(() =>
      expect(shownText(), 'the text preview after the bytes changed').toContain('"new"'),
    );
    expect(file.element(), 'the file a reader was on after its text changed').toHaveFocus();
    return { publication, shownText };
  }

  test('cloud: the text preview reads nothing new while the bytes are unchanged, shows the new contents once the listing reports them with focus still on the file, and shows the first contents again once they are restored', async () => {
    const { publication, shownText } = await textAcrossReplacement('cloud');

    stub.restoreFirstBytes(TEXT_PATH);
    await stub.announceFilesChanged(publication);
    await waitFor(() => expect(shownText(), 'the text after the restore').toContain('"old"'));
  });

  test('local: the text preview reads nothing new while the bytes are unchanged and shows the new contents once the listing reports them, with focus still on the file', async () => {
    await textAcrossReplacement('local');
  });

  test('a file-change announcement waits for the listing version to publish, not just for the listing to start', async () => {
    listAssets('cloud');
    const { container } = renderWithI18n(
      <PageListProvider>
        <AssetListingVersion path={MERMAID_PATH} />
      </PageListProvider>,
    );
    const publication = publicationOf(MERMAID_PATH, container);
    await stub.announceFilesChanged(publication);
    const list = brainListingFake.listBrainEntries.getMockImplementation();
    if (list === undefined) throw new Error('the listing is not stubbed');
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let started = false;
    brainListingFake.listBrainEntries.mockImplementation(async (query, signal) => {
      const listing = await list(query, signal);
      started = true;
      await gate;
      return listing;
    });
    stub.replaceBytes(MERMAID_PATH, 'graph TD; new-->bytes');
    let completed = false;
    const announced = stub.announceFilesChanged(publication).then(() => {
      completed = true;
    });
    try {
      await waitFor(() => expect(started).toBe(true));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(completed).toBe(false);
      release();
      await announced;
      expect(completed).toBe(true);
    } finally {
      release();
      await announced;
    }
  });
});
