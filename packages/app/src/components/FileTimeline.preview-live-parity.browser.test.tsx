import { language } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { cloudAssetContentType, storedAssetMediaKind } from '@inkeep/openknowledge-core/asset-type';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { isTextDocumentName } from '@inkeep/openknowledge-core/constants/upload';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, type Locator, page } from 'vitest/browser';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { brainApiRoute, localApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { assetItem, filePage } from '@/test-utils/file-items.test-helper';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import { AssetPreview } from './AssetPreview';
import { FileTimeline } from './FileTimeline';
import { FileVersionPreviewHost } from './FileVersionPreviewHost';
import { PageListProvider } from './PageListContext';

const BRAIN = '0195ca00-0000-7000-8000-000000000001';
const BRAIN_PATH = `/projects/${BRAIN}`;
const ASSET_PATH = `/v1/brains/${BRAIN}/assets/download`;
const CURRENT_HASH = 'a'.repeat(64);
const OLDER_HASH = 'b'.repeat(64);

type ExpectedPreview =
  | { kind: 'text'; syntax?: 'yaml' | 'json' }
  | { kind: 'mermaid' }
  | { kind: 'card'; label: string; retry: boolean };

interface StoredFile {
  readonly name: string;
  readonly assetClass: string;
  readonly liveBody: string;
  readonly olderBody: string;
}

interface DotfileCase extends StoredFile {
  readonly presentation: string;
  readonly expected: ExpectedPreview;
}

function overDocumentLimit(diagram: string): string {
  const comment = '%% padding\n';
  return `${diagram}\n${comment.repeat(Math.ceil(DOCUMENT_OPEN_BYTE_LIMIT / comment.length))}`;
}

const DOTFILES: readonly DotfileCase[] = [
  {
    name: '.yaml',
    presentation: 'YAML text',
    assetClass: 'text',
    liveBody: 'name: open\nitems: [one]',
    olderBody: 'name: earlier\nitems: [two]',
    expected: { kind: 'text', syntax: 'yaml' },
  },
  {
    name: '.json',
    presentation: 'JSON text',
    assetClass: 'text',
    liveBody: '{"name":"open","items":[1,2]}',
    olderBody: '{"name":"earlier","items":[3,4]}',
    expected: { kind: 'text', syntax: 'json' },
  },
  {
    name: '.gitignore',
    presentation: 'plain text',
    assetClass: 'text',
    liveBody: 'node_modules',
    olderBody: 'dist',
    expected: { kind: 'text' },
  },
  {
    name: '.mmd',
    presentation: 'a Mermaid file too large to draw',
    assetClass: 'text',
    liveBody: overDocumentLimit('graph TD; A[Alpha]-->B[Bravo]'),
    olderBody: overDocumentLimit('graph LR; A[Charlie]-->B[Delta]'),
    expected: { kind: 'mermaid' },
  },
  {
    name: '.thumbs',
    presentation: 'a THUMBS card',
    assetClass: 'generic',
    liveBody: '\0new thumbnails',
    olderBody: '\0old thumbnails',
    expected: { kind: 'card', label: 'THUMBS', retry: false },
  },
  {
    name: '.txt',
    presentation: 'a TXT card',
    assetClass: 'generic',
    liveBody: '\0new notes',
    olderBody: '\0old notes',
    expected: { kind: 'card', label: 'TXT', retry: false },
  },
  {
    name: '.mp4',
    presentation: 'an MP4 card after playback fails',
    assetClass: 'mp4',
    liveBody: '\0\0\0\u0014ftypisom\0\0\0\0isom',
    olderBody: '\0\0\0\u0014ftypisom\0\0\0\u0001isom',
    expected: { kind: 'card', label: 'MP4', retry: true },
  },
];

function olderVersionPath(path: string): string {
  return `/v1/brains/${BRAIN}/assets/${assetIdOf(path)}/versions/${versionIdOf('v1')}/download`;
}

function serveBytes(path: string, assetClass: string, liveBody: string, olderBody: string) {
  const contentType = cloudAssetContentType(assetClass);
  return commands.servePathBytes(
    { pathname: ASSET_PATH, contentType, body: liveBody },
    { pathname: olderVersionPath(path), contentType, body: olderBody },
  );
}

async function mountFileWithHistory({ name, assetClass, liveBody, olderBody }: StoredFile) {
  const path = `settings/${name}`;
  const mediaKind = storedAssetMediaKind({ assetClass, name: path });
  const originalLocation = location.href;
  onTestFinished(async () => {
    history.replaceState(null, '', originalLocation);
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
    await commands.stopServingPathBytes();
  });
  history.replaceState(null, '', `${BRAIN_PATH}/`);
  setBrowserBrainId(BRAIN);

  const listing = filePage([
    assetItem(path, {
      id: assetIdOf(path),
      size: liveBody.length,
      contentType: cloudAssetContentType(assetClass),
      assetClass,
      mediaKind,
      sha256: CURRENT_HASH,
      etag: `"sha256-${CURRENT_HASH}"`,
      updatedAt: '2026-10-02T00:00:00.000Z',
      assetReason: isTextDocumentName(path) ? 'retained_as_asset' : null,
    }),
  ]);

  const olderEntry: AssetVersion = {
    brainId: BRAIN,
    assetId: assetIdOf(path),
    version: versionIdOf('v1'),
    name,
    etag: `"sha256-${OLDER_HASH}"`,
    size: olderBody.length,
    contentType: cloudAssetContentType(assetClass),
    assetClass,
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: '2026-10-01T00:00:00.000Z',
    current: false,
    restoredFrom: null,
  };
  const currentEntry: AssetVersion = {
    ...olderEntry,
    version: versionIdOf('v2'),
    etag: `"sha256-${CURRENT_HASH}"`,
    size: liveBody.length,
    createdAt: '2026-10-02T00:00:00.000Z',
    current: true,
  };

  const network = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const versions = assetVersionsRequest(input);
    if (versions?.kind === 'lookup' && versions.path === path)
      return assetLookupAnswer(versions.path);
    if (versions?.kind === 'list' && versions.assetId === assetIdOf(path))
      return Response.json({ items: [currentEntry, olderEntry], nextCursor: null });
    if (localApiRoute(input) === 'comments/mention-candidates')
      return Response.json({ candidates: [], people: [], peopleComplete: false });
    switch (brainApiRoute(input)) {
      case 'files':
        return Response.json(listing);
      default:
        return network(input, init);
    }
  });
  await serveBytes(path, assetClass, liveBody, olderBody);

  renderWithPersonalSettings(
    <PageListProvider>
      <div className="h-96">
        <FileVersionPreviewHost path={path}>
          <AssetPreview assetPath={path} mediaKind={mediaKind} />
        </FileVersionPreviewHost>
      </div>
      <FileTimeline path={path} onScreen />
    </PageListProvider>,
  );
}

async function openedText(region: Locator, name: string) {
  const editor = region.getByRole('textbox', { name, exact: true });
  await expect.element(editor).toBeVisible();
  const textbox = editor.element();
  assert(textbox instanceof HTMLElement, 'Text editor did not render an HTML textbox');
  const view = EditorView.findFromDOM(textbox) ?? expect.unreachable('Text editor did not mount');
  return view.state;
}

async function expectPreview(region: Locator, { name, expected }: DotfileCase, body: string) {
  switch (expected.kind) {
    case 'text': {
      const text = await openedText(region, name);
      expect(text.doc.toString()).toBe(body);
      expect(text.facet(language)?.name).toBe(expected.syntax);
      break;
    }
    case 'mermaid': {
      await expect.element(region.getByRole('radio', { name: 'Show diagram' })).toBeChecked();
      await expect
        .element(
          region
            .getByRole('alert')
            .getByText(
              `The diagram text is ${body.length} characters long, over the limit of 50000.`,
              { exact: false },
            ),
        )
        .toBeVisible();
      await region.getByRole('radio', { name: 'Show source' }).click();
      expect((await openedText(region, name)).doc.toString()).toBe(body);
      break;
    }
    case 'card': {
      await expect.element(region.getByText(expected.label, { exact: true })).toBeVisible();
      await expect.element(region.getByRole('button', { name: 'Download' })).toBeVisible();
      await expect
        .element(region.getByRole('button', { name: 'View as text' }))
        .not.toBeInTheDocument();
      const retry = region.getByRole('button', { name: 'Retry' });
      if (expected.retry) await expect.element(retry).toBeVisible();
      else await expect.element(retry).not.toBeInTheDocument();
      break;
    }
  }
}

function liveView({ name }: StoredFile): Locator {
  return page.getByRole('region', { name, exact: true });
}

async function openOlderVersion(): Promise<Locator> {
  await page
    .getByRole('list', { name: 'Versions' })
    .getByRole('button', { name: /^(?!.*\bCurrent\b).*Uploaded/ })
    .click();
  return page.getByRole('region', { name: /^Version from / });
}

describe('live and historical file previews agree for dotfiles', () => {
  test.each(DOTFILES)('$name opens as $presentation in both views', async (file) => {
    await mountFileWithHistory(file);
    await expectPreview(liveView(file), file, file.liveBody);

    await expectPreview(await openOlderVersion(), file, file.olderBody);
  });
});

function pdfFilledWith(rgb: string): string {
  const fill = `${rgb} rg 0 0 200 200 re f`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>',
    `<< /Length ${fill.length} >>\nstream\n${fill}\nendstream`,
  ];
  let file = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  const size = objects.length + 1;
  return `${file}xref\n0 ${size}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${file.length}\n%%EOF\n`;
}

function drawnPageColor(region: Locator): readonly number[] | null {
  const canvas = region.query()?.querySelector<HTMLCanvasElement>('canvas.ok-pdf-page');
  if (!canvas || canvas.width === 0) return null;
  const middle = canvas.getContext('2d')?.getImageData(canvas.width / 2, canvas.height / 2, 1, 1);
  return middle === undefined ? null : [...middle.data];
}

const WAV_SAMPLES_PER_SECOND = 8_192;

function silentWav(samples: number): string {
  const little = (value: number, bytes: number) =>
    Array.from({ length: bytes }, (_, index) =>
      String.fromCharCode(Math.floor(value / 256 ** index) % 256),
    ).join('');
  const format = `${little(1, 2)}${little(1, 2)}${little(WAV_SAMPLES_PER_SECOND, 4)}${little(WAV_SAMPLES_PER_SECOND, 4)}${little(1, 2)}${little(8, 2)}`;
  return `RIFF${little(36 + samples, 4)}WAVEfmt ${little(16, 4)}${format}data${little(samples, 4)}${'\0'.repeat(samples)}`;
}

function playableSeconds(region: Locator): number | null {
  const audio = region.query()?.querySelector('audio');
  return audio && audio.readyState >= HTMLMediaElement.HAVE_METADATA ? audio.duration : null;
}

describe('live and historical file previews each play or draw their own bytes', () => {
  test('a PDF is drawn from the file in the live view and from the version in its preview', async () => {
    const report: StoredFile = {
      name: 'report.pdf',
      assetClass: 'pdf',
      liveBody: pdfFilledWith('0 0 1'),
      olderBody: pdfFilledWith('1 0 0'),
    };
    await mountFileWithHistory(report);
    await expect
      .poll(() => drawnPageColor(liveView(report)), { timeout: 10_000 })
      .toEqual([0, 0, 255, 255]);

    const preview = await openOlderVersion();

    await expect.poll(() => drawnPageColor(preview), { timeout: 10_000 }).toEqual([255, 0, 0, 255]);
  });

  test('audio loads from the file in the live view and from the version in its preview', async () => {
    const sound: StoredFile = {
      name: 'sound.wav',
      assetClass: 'wav',
      liveBody: silentWav(2 * WAV_SAMPLES_PER_SECOND),
      olderBody: silentWav(WAV_SAMPLES_PER_SECOND),
    };
    await mountFileWithHistory(sound);
    await expect.poll(() => playableSeconds(liveView(sound)), { timeout: 10_000 }).toBe(2);

    const preview = await openOlderVersion();

    await expect.poll(() => playableSeconds(preview), { timeout: 10_000 }).toBe(1);
  });
});
