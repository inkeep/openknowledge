import type { InlineAssetMediaKind } from '@inkeep/openknowledge-core/constants/upload';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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
  REPLACE_MODES,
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

describe.each(REPLACE_MODES)(
  '%s: the asset preview of a file whose bytes are replaced under the same path',
  (mode) => {
    test('the Mermaid file preview reads the new contents once the listing reports them, and nothing new while they are unchanged', async ({
      onTestFinished,
    }) => {
      const locationBefore = location.href;
      const stub = stubListedAssetReplace(mode, { [path]: 'flowchart LR\nA[Old harbor] --> B' });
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
  },
);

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

const MEDIA: PreviewedMedia[] = [
  {
    mediaKind: 'image',
    path: 'assets/pic.png',
    requestUrl: (container) => container.querySelector('section img')?.getAttribute('src') ?? null,
  },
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
async function serveMedia(mode: (typeof REPLACE_MODES)[number], { mediaKind }: PreviewedMedia) {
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

describe.each(REPLACE_MODES)(
  '%s: the asset preview of a file whose bytes are replaced under the same path',
  (mode) => {
    let stub: ListedAssetReplaceStub;

    beforeEach(() => {
      stub = stubListedAssetReplace(mode, {
        ...Object.fromEntries(MEDIA.map((media) => [media.path, ''])),
        [TEXT_PATH]: '{"version": "old"}',
        [MERMAID_PATH]: 'graph TD; old-->bytes',
      });
    });

    afterEach(() => {
      cleanup();
      stub.uninstall();
      pdfRequests.length = 0;
    });

    test.each(MEDIA)(
      'the $mediaKind preview requests the new bytes of the same asset once the listing reports them, and nothing new while they are unchanged',
      async (media) => {
        await serveMedia(mode, media);
        const { container } = renderWithI18n(
          <PageListProvider>
            <AssetListingVersion path={media.path} />
            <AssetPreview assetPath={media.path} mediaKind={media.mediaKind} />
          </PageListProvider>,
        );
        const publication = {
          path: media.path,
          read: () => container.querySelector('[data-listing-version]')?.textContent ?? undefined,
        };
        await stub.announceFilesChanged(publication);
        await waitFor(() => expect(media.requestUrl(container)).not.toBeNull());
        const before = media.requestUrl(container);
        expect(before, `the ${media.mediaKind} preview rendered a request`).not.toBeNull();

        await stub.announceFilesChanged(publication);
        expect(
          media.requestUrl(container),
          'a re-read with unchanged bytes keeps the request',
        ).toBe(before);

        stub.replaceBytes(media.path);
        await stub.announceFilesChanged(publication);

        await waitFor(() =>
          expect(
            media.requestUrl(container),
            `${media.mediaKind} preview request after the bytes changed`,
          ).not.toBe(before),
        );
        expectSameAssetRequest(before ?? '', media.requestUrl(container) ?? '', media.path);
      },
    );

    test('the text preview shows the new contents once the listing reports them, and reads nothing new while they are unchanged', async () => {
      const { container } = renderWithI18n(
        <PageListProvider>
          <AssetListingVersion path={TEXT_PATH} />
          <AssetPreview assetPath={TEXT_PATH} mediaKind="text" />
        </PageListProvider>,
      );
      const shownText = () => container.querySelector('[data-text-viewer]')?.textContent ?? '';
      const publication = {
        path: TEXT_PATH,
        read: () => container.querySelector('[data-listing-version]')?.textContent ?? undefined,
      };
      await waitFor(() => expect(shownText()).toContain('"old"'));
      await stub.announceFilesChanged(publication);
      const readsBefore = stub.textReads(TEXT_PATH);

      await stub.announceFilesChanged(publication);
      expect(stub.textReads(TEXT_PATH), 'a re-read with unchanged bytes reads no text').toBe(
        readsBefore,
      );

      stub.replaceBytes(TEXT_PATH, '{"version": "new"}');
      await stub.announceFilesChanged(publication);

      await waitFor(() =>
        expect(shownText(), 'the text preview after the bytes changed').toContain('"new"'),
      );
    });

    test('a file-change announcement waits for the listing version to publish, not just for the listing to start', async () => {
      const { container } = renderWithI18n(
        <PageListProvider>
          <AssetListingVersion path={MERMAID_PATH} />
        </PageListProvider>,
      );
      const publication = {
        path: MERMAID_PATH,
        read: () => container.querySelector('[data-listing-version]')?.textContent ?? undefined,
      };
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
  },
);

describe.each(['cloud', 'cloud-multipart'] as const)(
  '%s: the asset preview of a file restored from B back to A',
  (mode) => {
    let stub: ListedAssetReplaceStub;

    beforeEach(() => {
      stub = stubListedAssetReplace(mode, {
        ...Object.fromEntries(MEDIA.map((media) => [media.path, ''])),
        [TEXT_PATH]: '{"version": "A"}',
      });
    });

    afterEach(() => {
      cleanup();
      stub.uninstall();
      pdfRequests.length = 0;
    });

    test.each(MEDIA)(
      'the $mediaKind preview names each version by the record ETag the listing reports, and asks for A again after the restore',
      async (media) => {
        await serveMedia(mode, media);
        const { container } = renderWithI18n(
          <PageListProvider>
            <AssetListingVersion path={media.path} />
            <AssetPreview assetPath={media.path} mediaKind={media.mediaKind} />
          </PageListProvider>,
        );
        const listed = () => container.querySelector('[data-listing-version]')?.textContent ?? '';
        const publication = { path: media.path, read: () => listed() || undefined };
        const named = () =>
          new URL(media.requestUrl(container) ?? '', 'http://localhost').searchParams.get('etag');

        await stub.announceFilesChanged(publication);
        await waitFor(() => expect(media.requestUrl(container)).not.toBeNull());
        const atA = media.requestUrl(container);
        const etagA = listed();
        expect(named(), 'A is requested by its record ETag').toBe(etagA);

        stub.replaceBytes(media.path);
        await stub.announceFilesChanged(publication);
        await waitFor(() => expect(media.requestUrl(container)).not.toBe(atA));
        expect(named(), 'B is requested by its record ETag').toBe(listed());

        stub.restoreFirstBytes(media.path);
        await stub.announceFilesChanged(publication);
        await waitFor(() =>
          expect(media.requestUrl(container), 'the restored A is requested as A').toBe(atA),
        );
        expect(named()).toBe(etagA);
      },
    );

    test("the text preview shows A's contents again after the restore", async () => {
      const { container } = renderWithI18n(
        <PageListProvider>
          <AssetListingVersion path={TEXT_PATH} />
          <AssetPreview assetPath={TEXT_PATH} mediaKind="text" />
        </PageListProvider>,
      );
      const shownText = () => container.querySelector('[data-text-viewer]')?.textContent ?? '';
      const publication = {
        path: TEXT_PATH,
        read: () => container.querySelector('[data-listing-version]')?.textContent ?? undefined,
      };
      await waitFor(() => expect(shownText()).toContain('"A"'));
      await stub.announceFilesChanged(publication);

      stub.replaceBytes(TEXT_PATH, '{"version": "B"}');
      await stub.announceFilesChanged(publication);
      await waitFor(() => expect(shownText()).toContain('"B"'));

      stub.restoreFirstBytes(TEXT_PATH);
      await stub.announceFilesChanged(publication);
      await waitFor(() => expect(shownText(), 'the text after the restore').toContain('"A"'));
    });
  },
);
