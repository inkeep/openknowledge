import { MarkdownManager } from '@inkeep/openknowledge-core';
import type {
  CloudAssetFileStatus,
  CloudAssetStatusEntry,
  CloudAssetStatusEvent,
  CloudLocalRenderFile,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { defaultScheduler, notifyManager, onlineManager } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { Extension, type JSONContent } from '@tiptap/core';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { resetArrivingAssetLinks } from '@/lib/arriving-asset-links';
import {
  type CloudMediaWindow,
  objectLink,
  PIXEL_PNG,
  showCloudBrainInDesktopWindow,
} from '@/lib/cloud-media-window.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import audioFixture from '../../../tests/stress/_fixtures/real-sound.mp3?url';
import videoFixture from '../../../tests/stress/_fixtures/real-video.mp4?url';
import type { EditorClipboard } from '../clipboard/index';

const listing = pageListDouble();

vi.mock('../../components/PageListContext', () => ({
  useOptionalPageList: () => listing,
}));

const pdfDocuments: string[] = [];
let pdfLoadError: Error | null = null;

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: { workerSrc: 'pdf.worker.mjs' },
  getDocument: ({ url }: { url: string }) => {
    pdfDocuments.push(url);
    return {
      promise:
        pdfLoadError === null
          ? Promise.resolve({ numPages: 0, destroy: async () => undefined })
          : Promise.reject(pdfLoadError),
      destroy: async () => undefined,
    };
  },
}));

const { Image } = await import('./Image');
const { ImageViewer } = await import('../image-viewer/ImageViewer');
const { Video } = await import('./Video');
const { Audio } = await import('./Audio');
const { File } = await import('./File');
const { Pdf } = await import('./Pdf');
await import('pdfjs-dist');
const { sharedExtensions } = await import('../extensions/shared');
const { setEditorPath } = await import('../extensions/doc-context');
const { uploadDecorationPlugin } = await import('../image-upload/index');
const { createEditorClipboard } = await import('../clipboard/index');

const PREFIX = 'ok-local-asset://0123456789abcdef0123456789abcdef/';
const CLOUD_BRAIN_PATH = '/projects/0195ca00-0000-7000-8000-0000000000d1';
const WAITING: CloudAssetStatusEntry = {
  kind: 'status',
  relPath: 'docs/shot.png',
  root: 'staging',
  status: { kind: 'waiting-for-connection' },
};

afterEach(() => {
  cleanup();
  resetArrivingAssetLinks();
  listing.assetPaths = new Set();
  listing.filePaths = new Set();
  listing.loading = false;
  pdfDocuments.length = 0;
  pdfLoadError = null;
  window.history.replaceState(null, '', '/');
});

function localFile(root: 'staging' | 'folder', path: string): CloudLocalRenderFile {
  return { path, root, url: `${PREFIX}${root}/${path}` };
}

function desktopRendering(...files: CloudLocalRenderFile[]): CloudMediaWindow {
  const shown = showCloudBrainInDesktopWindow();
  shown.local.renderLocally({ prefix: PREFIX, files });
  shown.answerLinks(() => PIXEL_PNG);
  return shown;
}

function listed(...paths: string[]): void {
  listing.assetPaths = new Set(paths);
  listing.filePaths = new Set(paths);
}

function placeholderStates(): (string | null)[] {
  return screen
    .queryAllByTestId('asset-upload-placeholder')
    .map((placeholder) => placeholder.getAttribute('data-upload-state'));
}

function imageSource(alt: string): string | null {
  return screen.getByAltText(alt).getAttribute('src');
}

function sourcesOf(selector: string): () => readonly string[] {
  const seen: string[] = [];
  const note = (value: string | null) => {
    if (value !== null && value !== '' && seen.at(-1) !== value) seen.push(value);
  };
  const read = (records: readonly MutationRecord[]) => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target instanceof Element && record.target.matches(selector)) {
          note(record.oldValue);
          note(record.target.getAttribute('src'));
        }
        continue;
      }
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches(selector)) note(node.getAttribute('src'));
        for (const inner of node.querySelectorAll(selector)) note(inner.getAttribute('src'));
      }
    }
  };
  const observer = new MutationObserver(read);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['src'],
    attributeOldValue: true,
  });
  onTestFinished(() => observer.disconnect());
  return () => {
    read(observer.takeRecords());
    return [...seen];
  };
}

function everShown(selector: string): () => boolean {
  let shown = document.querySelector(selector) !== null;
  const observer = new MutationObserver(() => {
    if (document.querySelector(selector) !== null) shown = true;
  });
  observer.observe(document.body, { subtree: true, childList: true, attributes: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    observer.takeRecords();
    if (document.querySelector(selector) !== null) shown = true;
    return shown;
  };
}

function DesktopPage() {
  return (
    <>
      <Image
        src="/docs/shot.png"
        alt="shot"
        srcset="/docs/shot.png 1x, /docs/shot@2x.png 2x"
        loading="eager"
      />
      <Video src="/docs/clip.mp4" preload="auto" />
      <Audio src="/docs/song.mp3" preload="auto" />
      <Pdf src="/docs/report.pdf" />
    </>
  );
}

const DESKTOP_PAGE_FILES = ['docs/shot.png', 'docs/clip.mp4', 'docs/song.mp3', 'docs/report.pdf'];

test('media waiting for the network show from disk beside their waiting state, even before the file list is there', async () => {
  const sources = ['img[alt="shot"]', 'video', 'audio'].map(sourcesOf);
  listing.loading = true;
  desktopRendering(...DESKTOP_PAGE_FILES.map((path) => localFile('staging', path))).local.seed(
    DESKTOP_PAGE_FILES.map((relPath) => ({ ...WAITING, relPath })),
  );
  renderWithI18n(<DesktopPage />);

  await waitFor(() =>
    expect([...sources.map((shown) => shown()[0]), pdfDocuments[0]]).toEqual(
      DESKTOP_PAGE_FILES.map((path) => `${PREFIX}staging/${path}`),
    ),
  );
  expect(screen.getByAltText('shot').getAttribute('srcset')).toBeNull();
  await waitFor(() =>
    expect(placeholderStates()).toEqual(DESKTOP_PAGE_FILES.map(() => 'waiting-for-connection')),
  );
});

test('in a browser tab, a pasted image comes from the server and shows no waiting state', () => {
  window.history.replaceState(null, '', `${CLOUD_BRAIN_PATH}/docs/note`);
  listed('docs/shot.png');
  renderWithI18n(<Image src="/docs/shot.png" alt="shot" />);

  expect(imageSource('shot')).toBe(
    '/v1/brains/0195ca00-0000-7000-8000-0000000000d1/assets/download?path=%2Fdocs%2Fshot.png',
  );
  expect(placeholderStates()).toEqual([]);
});

test.each([
  ['settled', { kind: 'settled', relPath: 'docs/shot.png', finalPath: 'docs/shot.png' }],
  [
    'answered as a copy of bytes the cloud already holds',
    {
      kind: 'created',
      relPath: 'docs/shot.png',
      root: 'staging',
      reservedPath: 'docs/shot.png',
      uploadId: null,
      deduped: true,
    },
  ],
] as const satisfies readonly (readonly [string, CloudAssetStatusEvent])[])(
  'an image whose upload is %s keeps showing, never as not found, until the file list has it',
  async (_label, settle) => {
    const sources = sourcesOf('img[alt="shot"]');
    const desktop = desktopRendering(localFile('staging', 'docs/shot.png'));
    desktop.local.seed([WAITING]);
    renderWithI18n(<Image src="/docs/shot.png" alt="shot" />);
    await waitFor(() => expect(sources()).toContain(`${PREFIX}staging/docs/shot.png`));
    const notFound = everShown('[data-image-error-kind="not-found"]');
    const shownWhilePending = screen.getByAltText('shot');

    desktop.local.renderLocally({ prefix: PREFIX, files: [] });
    const asked = desktop.local.asks();
    act(() => desktop.local.emit(settle));

    await waitFor(() => expect(desktop.local.asks()).toBeGreaterThan(asked));
    await waitFor(() => expect(imageSource('shot')).toBe(PIXEL_PNG));
    expect(screen.getByAltText('shot')).toBe(shownWhilePending);
    expect(notFound()).toBe(false);
    expect(placeholderStates()).toEqual([]);
  },
);

test('an image with no source is shown as not found', async () => {
  renderWithI18n(<Image src={undefined} alt="undefined image" />);

  await waitFor(() =>
    expect(screen.getByTestId('image-slot')).toHaveAttribute('data-image-error-kind', 'not-found'),
  );
});

describe('when the Cloud link of a waiting file cannot be read', () => {
  function offlineWith(files: Readonly<Record<string, string>>) {
    const desktop = showCloudBrainInDesktopWindow();
    desktop.local.renderLocally({
      prefix: PREFIX,
      files: Object.entries(files).map(([path, url]) => ({ path, root: 'staging', url })),
    });
    desktop.local.seed(Object.keys(files).map((relPath) => ({ ...WAITING, relPath })));
    const previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    notifyManager.setScheduler(queueMicrotask);
    const mayAnswer = Promise.withResolvers<void>();
    onTestFinished(() => {
      onlineManager.setOnline(previousOnline);
      notifyManager.setScheduler(defaultScheduler);
      mayAnswer.resolve();
    });
    desktop.endpoint.answerCloud('brains.assets.lookup', async () => {
      await mayAnswer.promise;
      return desktop.endpoint.stateAnswer('cloud_unreachable');
    });
    return {
      refuseLinks: async (count: number) => {
        mayAnswer.resolve();
        await waitFor(() =>
          expect(
            queryClient
              .getQueryCache()
              .getAll()
              .filter(
                ({ meta, state }) => meta?.diagnostic === 'asset-link' && state.status === 'error',
              ),
          ).toHaveLength(count),
        );
      },
    };
  }

  async function fileBytes(url: string) {
    return new Uint8Array(await (await fetch(url)).arrayBuffer());
  }

  test('an image, video and song that show from disk stay', async ({ task }) => {
    const local = {
      'docs/shot.png': objectLink(await fileBytes(PIXEL_PNG), 'image/png'),
      'docs/clip.mp4': objectLink(await fileBytes(videoFixture), 'video/mp4'),
      'docs/song.mp3': objectLink(await fileBytes(audioFixture), 'audio/mpeg'),
    };
    const { refuseLinks } = offlineWith(local);
    const { container } = renderWithI18n(
      <>
        <Image src="/docs/shot.png" alt="shot" loading="eager" />
        <Video src="/docs/clip.mp4" preload="auto" />
        <Audio src="/docs/song.mp3" preload="auto" />
      </>,
    );
    const expectShown = () => {
      const [image, ...media] = ['img[alt="shot"]', 'video', 'audio'].map((tag) =>
        container.querySelector<HTMLImageElement | HTMLMediaElement>(tag),
      );
      expect([image, ...media].map((element) => element?.getAttribute('src'))).toEqual(
        Object.values(local),
      );
      for (const element of media)
        expect(element instanceof HTMLMediaElement && element.readyState).toBeGreaterThanOrEqual(2);
    };
    await waitFor(expectShown, { timeout: task.timeout / 2 });

    await refuseLinks(3);
    expectShown();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('media whose copy on disk is broken load until then, and are unavailable after', async () => {
    const broken = (type: string) => objectLink(new TextEncoder().encode('broken'), type);
    pdfLoadError = new Error('local PDF failed');
    const { refuseLinks } = offlineWith({
      'docs/shot.png': broken('image/png'),
      'docs/clip.mp4': broken('video/mp4'),
      'docs/song.mp3': broken('audio/mpeg'),
      'docs/report.pdf': broken('application/pdf'),
    });
    const { container } = renderWithI18n(
      <>
        <Image src="/docs/shot.png" alt="shot" loading="eager" />
        <Video src="/docs/clip.mp4" preload="auto" />
        <Audio src="/docs/song.mp3" preload="auto" />
        <Pdf src="/docs/report.pdf" />
      </>,
    );
    await waitFor(() => expect(imageSource('shot')).toBeNull());
    expect(screen.getByRole('status', { name: 'Loading image' })).toBeVisible();
    expect(screen.queryByRole('img', { name: "Image couldn't be displayed: shot" })).toBeNull();

    await refuseLinks(4);
    await waitFor(() => expect(screen.getAllByRole('alert')).toHaveLength(4));
    expect(container.querySelector('img[alt="shot"], video, audio, .ok-pdf')).toBeNull();
  });
});

describe('a local render URL written into the document', () => {
  const authored = `${PREFIX}staging/docs/shot.png`;

  test('renders nothing, however it is written, even when the window renders that path from disk', async () => {
    const desktop = desktopRendering(localFile('staging', 'docs/shot.png'));
    const { container } = renderWithI18n(
      <>
        <Image src={authored} alt="authored" />
        <Image src={` OK-LOCAL-ASSET://${authored.slice('ok-local-asset://'.length)}`} alt="case" />
        <Image src={authored.replace('local', 'lo\tcal')} alt="tab" />
        <Video src={authored} />
        <Audio src={authored} />
        <File src={authored} name="authored" />
        <Pdf src={authored} />
      </>,
    );
    await waitFor(() => expect(desktop.local.asks()).toBeGreaterThan(0));

    expect(container.querySelector('img, video, audio, a, canvas, .ok-pdf')).toBeNull();
    expect(container.innerHTML).not.toContain('ok-local-asset');
    expect(pdfDocuments).toEqual([]);
    expect(desktop.local.writes).toEqual([]);
  });

  test('is dropped from an image’s srcset and a video’s poster', async () => {
    desktopRendering();
    listed('docs/shot.png', 'docs/clip.mp4');
    const { container } = renderWithI18n(
      <>
        <Image src="/docs/shot.png" alt="shot" srcset={`${authored} 2x, /docs/shot.png 1x`} />
        <Video src="/docs/clip.mp4" poster={authored} />
      </>,
    );

    await waitFor(() => expect(imageSource('shot')).toBe(PIXEL_PNG));
    expect(screen.getByAltText('shot').getAttribute('srcset')).toBeNull();
    expect(container.querySelector('video')?.getAttribute('poster')).not.toBe(authored);
    expect(container.innerHTML).not.toContain('ok-local-asset');
  });
});

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

function EditorHost({
  onEditor,
  content,
  clipboard,
}: {
  onEditor: (editor: Editor) => void;
  content: JSONContent;
  clipboard?: EditorClipboard;
}) {
  const editor = useEditor({
    extensions: [...sharedExtensions, uploadDecoration],
    content,
    editorProps: clipboard?.editorProps ?? {},
    immediatelyRender: true,
    onCreate: ({ editor: created }) => clipboard?.attach(created.view),
  });
  const [portalTarget] = useState(() => document.createElement('div'));
  useEffect(() => {
    document.body.appendChild(portalTarget);
    return () => portalTarget.remove();
  }, [portalTarget]);
  useEffect(() => {
    if (editor !== null) onEditor(editor);
  }, [editor, onEditor]);
  return createPortal(<EditorContent editor={editor} />, portalTarget);
}

const STAGED_PDF = 'docs/report.pdf';
const STAGED_PDF_URL = `${PREFIX}staging/${STAGED_PDF}`;
const markdown = new MarkdownManager({ extensions: sharedExtensions });

function stagedPdfStatus(status: CloudAssetFileStatus): CloudAssetStatusEntry {
  return { kind: 'status', relPath: STAGED_PDF, root: 'staging', status };
}

async function mountedPage(content: JSONContent, clipboard?: EditorClipboard): Promise<Editor> {
  let editor: Editor | null = null;
  renderWithI18n(
    <EditorHost
      content={content}
      clipboard={clipboard}
      onEditor={(mounted) => {
        editor = mounted;
      }}
    />,
  );
  await waitFor(() => expect(editor).not.toBeNull());
  const mounted = editor as Editor | null;
  if (mounted === null) throw new Error('the editor never mounted');
  setEditorPath(mounted, 'docs/note');
  return mounted;
}

describe('a staged PDF in the page', () => {
  test('embedded as a PDF viewer pasted into the page, it opens from disk through pdf.js beside its waiting state', async () => {
    desktopRendering(localFile('staging', STAGED_PDF)).local.seed([
      stagedPdfStatus({ kind: 'waiting-for-connection' }),
    ]);
    const editor = await mountedPage(
      { type: 'doc', content: [{ type: 'paragraph' }] },
      createEditorClipboard({}),
    );
    const embed = `<Pdf src="/${STAGED_PDF}" />`;
    const clipboardData = new Map([
      ['text/x-gfm', embed],
      ['text/plain', embed],
    ]);

    act(() => {
      editor.view.dom.dispatchEvent(
        Object.assign(new Event('paste', { bubbles: true, cancelable: true }), {
          clipboardData: {
            types: [...clipboardData.keys()],
            files: { length: 0 },
            getData: (type: string) => clipboardData.get(type) ?? '',
          },
        }),
      );
    });

    expect(markdown.serialize(editor.getJSON())).toContain(embed);
    await waitFor(() => expect(pdfDocuments.at(-1)).toBe(STAGED_PDF_URL));
    await waitFor(() => expect(placeholderStates()).toEqual(['waiting-for-connection']));
    expect(document.querySelector('.ok-pdf')).not.toBeNull();
  });
});

test('the viewer copy of an image rendered from disk cannot start a native drag, since it sits outside the editor that moves the page image', async () => {
  const local = `${PREFIX}folder/docs/shot.png`;
  const image = {
    element: document.createElement('img'),
    src: local,
    alt: 'from disk',
    caption: 'from disk',
    name: 'shot.png',
    authoredSrc: null,
    assetPath: null,
    crossOrigin: undefined,
    referrerPolicy: undefined,
  };
  renderWithI18n(
    <ImageViewer
      images={[image]}
      index={0}
      open
      onPage={() => false}
      onOpenChange={() => {}}
      onClosed={() => {}}
    />,
  );

  await waitFor(() =>
    expect(document.querySelector('[data-image-viewer-stage] img[alt="from disk"]')).not.toBeNull(),
  );
  expect(
    document
      .querySelector('[data-image-viewer-stage] img[alt="from disk"]')
      ?.getAttribute('draggable'),
  ).toBe('false');
});

expectPageListDoublesToConform('useOptionalPageList');
