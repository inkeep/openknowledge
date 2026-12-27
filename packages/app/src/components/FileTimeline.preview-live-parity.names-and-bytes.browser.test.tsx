import { EditorView } from '@codemirror/view';
import type { InlineAssetMediaKind } from '@inkeep/openknowledge-core/constants/upload';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { extensionOf } from '@inkeep/openknowledge-core/utils/extension';
import { I18nProvider } from '@lingui/react';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { BrainListing, BrainListingQuery } from '@/lib/brain-listing';
import { listingOf } from '@/lib/brain-listing.test-helper';
import { i18n } from '@/lib/i18n';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { localApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';

const listBrainEntries =
  vi.fn<(query: BrainListingQuery, signal?: AbortSignal) => Promise<BrainListing>>();
vi.doMock('@/lib/brain-listing', () => ({ listBrainEntries }));

const { AssetPreview } = await import('./AssetPreview');
const { FileTimeline } = await import('./FileTimeline');
const { FileVersionPreviewHost } = await import('./FileVersionPreviewHost');
const { PageListProvider } = await import('./PageListContext');
const { getPageListCache } = await import('@/editor/page-list-cache');
const { __resetDocumentListInflightForTests } = await import('@/lib/documents-fetch');
const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
const { __resetServerCapabilitiesStoreForTests } = await import('@/lib/server-capabilities-store');

const BRAIN = 'p1';
const FOLDER = 'settings';

interface NamedFile {
  readonly name: string;
  readonly assetClass: string;
  readonly contentType: string;
  readonly routeMediaKind: InlineAssetMediaKind | null;
  readonly body: string;
}

type Shown =
  | { readonly viewer: 'text' | 'mermaid'; readonly extension: string | null }
  | { readonly viewer: 'card'; readonly label: string | null };

const SPACE_AFTER_ITS_EXTENSION: NamedFile = {
  name: 'config.json ',
  assetClass: 'text',
  contentType: 'application/octet-stream',
  routeMediaKind: null,
  body: '{"name": "open"}\n',
};

interface TextShown {
  readonly extension: string | null;
  readonly text: string;
}

type Reading =
  | ({ readonly opens: 'text' } & TextShown)
  | { readonly opens: 'card'; readonly viewAsText: 'not offered' | TextShown };

type HeldBytes = Pick<NamedFile, 'body' | 'contentType' | 'assetClass'>;

interface HeldVersion {
  readonly called: string;
  readonly name: string;
  readonly routeMediaKind: InlineAssetMediaKind | null;
  readonly held: HeldBytes;
  readonly beside: HeldBytes;
  readonly as: string;
  readonly reading: Reading;
}

const LATER_TEXT: HeldBytes = {
  body: 'written later\n',
  contentType: 'application/octet-stream',
  assetClass: 'text',
};

const FIRST_RTF = '{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Times;}} First RTF}\n';
const SECOND_RTF = '{\\rtf1\\ansi\\deff0 {\\fonttbl {\\f0 Times;}} Second RTF}\n';

const HELD_VERSIONS: readonly HeldVersion[] = [
  {
    called: 'an empty .csv',
    name: 'empty.csv',
    routeMediaKind: null,
    held: { body: '', contentType: 'text/csv', assetClass: 'csv' },
    beside: LATER_TEXT,
    as: 'as a card offering its text',
    reading: { opens: 'card', viewAsText: { extension: 'csv', text: '' } },
  },
  {
    called: 'RTF text',
    name: 'letter.rtf',
    routeMediaKind: null,
    held: { body: FIRST_RTF, contentType: 'text/rtf', assetClass: 'rtf' },
    beside: { body: SECOND_RTF, contentType: 'text/rtf', assetClass: 'rtf' },
    as: 'as a card offering its text',
    reading: { opens: 'card', viewAsText: { extension: 'rtf', text: FIRST_RTF } },
  },
  {
    called: 'an empty .json',
    name: 'empty.json',
    routeMediaKind: 'text',
    held: { body: '', contentType: 'application/json', assetClass: 'json' },
    beside: LATER_TEXT,
    as: 'as text at once',
    reading: { opens: 'text', extension: 'json', text: '' },
  },
];

function fileHolding(version: HeldVersion, bytes: HeldBytes): NamedFile {
  return { name: version.name, routeMediaKind: version.routeMediaKind, ...bytes };
}

const SHA256 = 'a'.repeat(64);
const originalFetch = globalThis.fetch;

function pathOf(file: NamedFile): string {
  return `${FOLDER}/${file.name}`;
}

function versionOf(
  file: NamedFile,
  id: string,
  minutesAgo: number,
  current: boolean,
): AssetVersion {
  return {
    brainId: BRAIN,
    assetId: assetIdOf(pathOf(file)),
    version: id,
    name: file.name,
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: file.body.length,
    contentType: file.contentType,
    assetClass: file.assetClass,
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    current,
    restoredFrom: null,
  } satisfies AssetVersion;
}

function serve(file: NamedFile): void {
  serveHistory(file, file);
}

function serveHistory(current: NamedFile, older: NamedFile): void {
  const held = new Map([
    [versionIdOf('v3'), current],
    [versionIdOf('v2'), older],
  ]);
  const versions = [
    versionOf(current, versionIdOf('v3'), 1, true),
    versionOf(older, versionIdOf('v2'), 60, false),
  ];
  listBrainEntries.mockImplementation(async () =>
    listingOf([
      {
        kind: 'asset',
        path: pathOf(current),
        docExt: '',
        assetExt: extensionOf(pathOf(current)),
        mediaKind: null,
        size: current.body.length,
        modified: '2026-10-01T00:00:00.000Z',
        sha256: SHA256,
        assetClass: current.assetClass,
      },
    ]),
  );
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request =
      input instanceof Request
        ? input
        : new Request(new URL(String(input), 'http://localhost'), init);
    const url = new URL(request.url);
    const asked = assetVersionsRequest(request);
    if (asked?.kind === 'lookup') return assetLookupAnswer(asked.path);
    const assetId = assetIdOf(pathOf(current));
    const ofFile = asked !== null && asked.assetId === assetId;
    if (ofFile && asked.kind === 'list')
      return Response.json({ items: versions, nextCursor: null });
    const versionDownload = new RegExp(
      `^/v1/brains/${BRAIN}/assets/${assetId}/versions/([^/]+)/download$`,
    );
    const versionBytes = versionDownload.exec(url.pathname)?.[1];
    if (versionBytes !== undefined || url.pathname === `/v1/brains/${BRAIN}/assets/download`) {
      const file =
        versionBytes === undefined ? current : held.get(decodeURIComponent(versionBytes));
      if (file === undefined) return new Response(null, { status: 404 });
      return request.method === 'HEAD'
        ? new Response(null, { status: 200 })
        : new Response(file.body, { status: 200 });
    }
    if (localApiRoute(request) === 'comments/mention-candidates')
      return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
}

function cardNameIn(scope: HTMLElement, name: string): HTMLElement | null {
  return (
    within(scope)
      .queryAllByText(name)
      .find((shown) => shown.getAttribute('data-slot') !== 'entity-name') ?? null
  );
}

function shownIn(scope: HTMLElement, name: string): Shown | null {
  const diagram = scope.querySelector('[data-mermaid-file-viewer-state="loaded"]');
  if (diagram !== null)
    return {
      viewer: 'mermaid',
      extension: diagram.getAttribute('data-mermaid-file-viewer-extension'),
    };
  const text = scope.querySelector('[data-text-viewer-state="loaded"]');
  if (text !== null)
    return { viewer: 'text', extension: text.getAttribute('data-text-viewer-extension') };
  const cardName = cardNameIn(scope, name.trim());
  if (cardName === null) return null;
  return { viewer: 'card', label: cardName.previousElementSibling?.textContent ?? null };
}

async function settledShown(scope: () => HTMLElement, file: NamedFile): Promise<Shown> {
  return waitFor(() => {
    const shown = shownIn(scope(), file.name);
    if (shown === null) throw new Error(`nothing shown yet for ${file.name}`);
    return shown;
  });
}

async function textShownIn(scope: () => HTMLElement): Promise<TextShown> {
  return waitFor(() => {
    const viewer = scope().querySelector<HTMLElement>('[data-text-viewer-state="loaded"]');
    const editor = viewer === null ? null : EditorView.findFromDOM(viewer);
    if (viewer === null || editor === null) throw new Error('no text shown yet');
    return {
      extension: viewer.getAttribute('data-text-viewer-extension'),
      text: editor.state.doc.toString(),
    };
  });
}

async function readingIn(scope: () => HTMLElement, name: string): Promise<Reading> {
  const opens = await waitFor(() => {
    if (scope().querySelector('[data-text-viewer-state="loaded"]') !== null) return 'text' as const;
    if (cardNameIn(scope(), name) !== null) return 'card' as const;
    throw new Error(`nothing shown yet for ${name}`);
  });
  if (opens === 'text') return { opens, ...(await textShownIn(scope)) };
  const viewAsText = within(scope()).queryByRole('button', { name: 'View as text' });
  if (viewAsText === null) return { opens, viewAsText: 'not offered' };
  fireEvent.click(viewAsText);
  return { opens, viewAsText: await textShownIn(scope) };
}

async function liveView(file: NamedFile): Promise<HTMLElement> {
  const view = render(
    <I18nProvider i18n={i18n}>
      <PageListProvider>
        <AssetPreview assetPath={pathOf(file)} mediaKind={file.routeMediaKind} />
      </PageListProvider>
    </I18nProvider>,
  );
  await waitFor(() => expect(getPageListCache()?.assetPaths?.has(pathOf(file))).toBe(true));
  return view.container;
}

async function liveViewShows(file: NamedFile): Promise<Shown> {
  const container = await liveView(file);
  return settledShown(() => container, file);
}

async function versionPreview(file: NamedFile, version: string): Promise<HTMLElement> {
  const view = render(
    <I18nProvider i18n={i18n}>
      <div data-testid="viewer" className="relative">
        <FileVersionPreviewHost path={pathOf(file)}>
          <div />
        </FileVersionPreviewHost>
      </div>
      <FileTimeline path={pathOf(file)} onScreen />
    </I18nProvider>,
  );
  const row = await waitFor(() => {
    const found = view.container.querySelector<HTMLElement>(`[data-version="${version}"]`);
    if (found === null) throw new Error(`no row for ${version}`);
    return within(found).getByTestId('file-version-row');
  });
  fireEvent.click(row);
  return waitFor(() => {
    const found = view
      .getByTestId('viewer')
      .querySelector<HTMLElement>(`[data-file-version-preview="${version}"]`);
    if (found === null) throw new Error(`no preview of ${version}`);
    return found;
  });
}

async function olderVersionPreviewShows(file: NamedFile): Promise<Shown> {
  const preview = await versionPreview(file, versionIdOf('v2'));
  return settledShown(() => preview, file);
}

beforeEach(() => {
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
  __resetDocumentListInflightForTests();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  listBrainEntries.mockReset();
  window.history.replaceState(null, '', '/');
  setBrowserBrainId(null);
  __resetDocumentListInflightForTests();
  __resetServerCapabilitiesStoreForTests();
});

describe('a file whose name has no extension', () => {
  const LICENSE: NamedFile = {
    name: 'LICENSE',
    assetClass: 'generic',
    contentType: 'application/octet-stream',
    routeMediaKind: null,
    body: 'license terms',
  };

  test('the live file view and an older version label its card with the same translated word', async () => {
    serve(LICENSE);
    const live = await liveViewShows(LICENSE);
    cleanup();
    __resetDocumentListInflightForTests();

    expect(live).toEqual({ viewer: 'card', label: 'File' });
    expect(await olderVersionPreviewShows(LICENSE)).toEqual(live);
  });
});

test('an older version of a file with a space after its extension previews with the viewer and extension of its live file view', async () => {
  serve(SPACE_AFTER_ITS_EXTENSION);
  const live = await liveViewShows(SPACE_AFTER_ITS_EXTENSION);
  expect(live.viewer, 'the live file view opened its text').toBe('text');
  cleanup();
  __resetDocumentListInflightForTests();

  expect(await olderVersionPreviewShows(SPACE_AFTER_ITS_EXTENSION)).toEqual(live);
});

test.for(HELD_VERSIONS)(
  '$called opens $as, in the live file view and as an older version',
  async (version) => {
    const file = fileHolding(version, version.held);
    const beside = fileHolding(version, version.beside);
    serveHistory(file, beside);
    const live = await liveView(file);
    expect(await readingIn(() => live, file.name)).toEqual(version.reading);
    cleanup();
    __resetDocumentListInflightForTests();

    serveHistory(beside, file);
    const preview = await versionPreview(file, versionIdOf('v2'));
    expect(await readingIn(() => preview, file.name)).toEqual(version.reading);
  },
);

interface NotTextRefusal {
  readonly note: string | null;
  readonly noteFocused: boolean;
  readonly cardNamesFile: boolean;
  readonly viewAsTextOffered: boolean;
}

async function notTextRefusalIn(scope: () => HTMLElement, name: string): Promise<NotTextRefusal> {
  const note = await waitFor(() => within(scope()).getByTestId('not-text-note'));
  await waitFor(() => expect(document.activeElement).toBe(note));
  return {
    note: note.getAttribute('role') === 'alert' ? note.textContent : null,
    noteFocused: document.activeElement === note,
    cardNamesFile: cardNameIn(scope(), name) !== null,
    viewAsTextOffered: within(scope()).queryByRole('button', { name: 'View as text' }) !== null,
  };
}

async function viewAsTextRefusalIn(
  scope: () => HTMLElement,
  name: string,
): Promise<NotTextRefusal> {
  fireEvent.click(
    await waitFor(() => within(scope()).getByRole('button', { name: 'View as text' })),
  );
  return notTextRefusalIn(scope, name);
}

function notTextRefusalOf(name: string): NotTextRefusal {
  return {
    note: `${name} holds binary data or text in an encoding other than UTF-8, so it can't be shown as text. Download it to open it in another app.`,
    noteFocused: true,
    cardNamesFile: true,
    viewAsTextOffered: false,
  };
}

describe('a version whose bytes are not text', () => {
  const RTF_WITH_BINARY: NamedFile = {
    name: 'letter.rtf',
    assetClass: 'rtf',
    contentType: 'text/rtf',
    routeMediaKind: null,
    body: '{\\rtf1\\ansi {\\pict\\bin4 \u0000\u0001\u0002\u0003}}\n',
  };
  const UTF16_XML: NamedFile = {
    name: 'feed.xml',
    assetClass: 'xml',
    contentType: 'application/xml',
    routeMediaKind: 'text',
    body: '﻿<\u0000?\u0000x\u0000m\u0000l\u0000',
  };

  test('an older version of RTF holding binary data says why View as text is refused, as the live file view does', async () => {
    serve(RTF_WITH_BINARY);
    const preview = await versionPreview(RTF_WITH_BINARY, versionIdOf('v2'));

    expect(await viewAsTextRefusalIn(() => preview, RTF_WITH_BINARY.name)).toEqual(
      notTextRefusalOf(RTF_WITH_BINARY.name),
    );
  });

  test('an older version of XML held as UTF-16 says why it cannot be shown as text, as the live file view does', async () => {
    serve(UTF16_XML);
    const preview = await versionPreview(UTF16_XML, versionIdOf('v2'));

    expect(await notTextRefusalIn(() => preview, UTF16_XML.name)).toEqual(
      notTextRefusalOf(UTF16_XML.name),
    );
  });
});

interface UndisplayableImageOutcome {
  readonly imagesTried: number;
  readonly placeholderShown: boolean;
  readonly cardLabel: string | null;
  readonly cardTitle: string | null;
  readonly retryShowsTheImageAgain: boolean;
}

function imagesMountedNamed(name: string): () => readonly HTMLImageElement[] {
  const mounted: HTMLImageElement[] = [];
  const collect = (records: readonly MutationRecord[]) => {
    for (const record of records)
      for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        for (const image of [node, ...node.querySelectorAll('img')])
          if (image instanceof HTMLImageElement && image.alt === name && !mounted.includes(image))
            mounted.push(image);
      }
  };
  const observer = new MutationObserver(collect);
  observer.observe(document.body, { childList: true, subtree: true });
  onTestFinished(() => observer.disconnect());
  return () => {
    collect(observer.takeRecords());
    return [...mounted];
  };
}

async function undisplayableImageOutcomeIn(
  show: () => Promise<HTMLElement>,
  name: string,
): Promise<UndisplayableImageOutcome> {
  const mounted = imagesMountedNamed(name);
  const shown = await show();
  const failed: HTMLImageElement[] = [];
  const placeholder = () => within(shown).queryByText("Image couldn't be displayed");
  const retryButton = () => within(shown).queryByRole('button', { name: 'Retry' });
  let retry: HTMLElement | null = null;
  while (retry === null) {
    const next = await waitFor(() => {
      const card = retryButton();
      if (card !== null) return card;
      const image = shown.querySelector('img');
      if (image !== null && !failed.includes(image)) return image;
      throw new Error(
        placeholder() === null
          ? `no new image of ${name} and no Retry yet`
          : `"Image couldn't be displayed" is showing for ${name} instead of its card with Retry`,
      );
    });
    if (next instanceof HTMLImageElement) {
      failed.push(next);
      fireEvent.error(next);
    } else {
      retry = next;
    }
  }
  const tried = mounted();
  const cardTitle = within(shown).getByRole('alert');
  const outcome = {
    imagesTried: tried.length,
    placeholderShown: placeholder() !== null,
    cardLabel: cardTitle.previousElementSibling?.textContent ?? null,
    cardTitle: cardTitle.textContent,
  };
  fireEvent.click(retry);
  const again = await waitFor(() => {
    const image = mounted().find((candidate) => !tried.includes(candidate));
    if (image === undefined) throw new Error(`no new image of ${name} yet`);
    return image;
  });
  return { ...outcome, retryShowsTheImageAgain: !tried.includes(again) };
}

describe('a version whose image cannot be displayed', () => {
  const EMPTY_PNG: NamedFile = {
    name: 'photo.png',
    assetClass: 'png',
    contentType: 'image/png',
    routeMediaKind: 'image',
    body: '',
  };
  const CARD_WITH_RETRY: UndisplayableImageOutcome = {
    imagesTried: 2,
    placeholderShown: false,
    cardLabel: 'PNG',
    cardTitle: "Couldn't load photo.png",
    retryShowsTheImageAgain: true,
  };

  test('an older version tries the image once more, then shows its card with Retry, as the live file view does', async () => {
    serve(EMPTY_PNG);

    expect(
      await undisplayableImageOutcomeIn(
        () => versionPreview(EMPTY_PNG, versionIdOf('v2')),
        EMPTY_PNG.name,
      ),
    ).toEqual(CARD_WITH_RETRY);
  });
});
