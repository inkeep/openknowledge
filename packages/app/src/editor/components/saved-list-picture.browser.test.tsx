import { HocuspocusProvider } from '@hocuspocus/provider';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { PageHeader } from '@/components/PageHeader';
import { PageCoverWidget, PageIconWidget } from '@/components/PageHeaderWidgets';
import { PageListProvider } from '@/components/PageListContext';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { __resetBrainListingForTests } from '@/lib/brain-listing';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { __resetDocumentListInflightForTests } from '@/lib/documents-fetch';
import { readOfflineListing } from '@/lib/offline-listing-store';
import { filePageAnswer, uploadedAssetItem } from '@/test-utils/file-items.test-helper';
import {
  framesPassed,
  makeTimeSkippable,
} from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ASSET_LISTING_HOLD_MS } from './asset-upload-view';
import { BareImg } from './Image';

const server = parseCloudServer('https://app.openknowledge.com');
assert(server);
const cloudServer = server;

const PATIENTLY = { timeout: 10_000 };

let pathname: string;
let listed: Readonly<Record<string, string>>;
let listAnswered: PromiseWithResolvers<void>;

function openBrain(): void {
  const uuid = crypto.randomUUID();
  const brainId = parseCloudBrainId(uuid);
  assert(brainId);
  pathname = `/v1/brains/${uuid}/assets/download`;
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: cloudServer, accountId: 'ada' },
      workspaceId: 'workspace',
      brainId,
    },
    name: 'Handbook',
  });
  setBrowserBrainId(uuid);
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', 'ada'));
  const endpoint = createLocalEndpointStandIn();
  installClients(createDesktopClients({ cloudServer, ...endpoint.inputs }));
  endpoint.answerCloud('brains.files.list', async () => {
    await listAnswered.promise;
    return filePageAnswer(
      Object.entries(listed).map(([path, etag]) =>
        uploadedAssetItem(path, { etag, contentType: 'image/png', mediaKind: 'image' }),
      ),
    );
  });
}

function leavePage(): void {
  cleanup();
  __resetDocumentListInflightForTests();
  __resetBrainListingForTests();
}

async function visitedBefore(files: Readonly<Record<string, string>>): Promise<void> {
  listed = files;
  listAnswered = Promise.withResolvers();
  listAnswered.resolve();
  render(<PageListProvider>{null}</PageListProvider>);
  await waitFor(
    async () => expect(await readOfflineListing('page-list')).not.toBeNull(),
    PATIENTLY,
  );
  leavePage();
  listAnswered = Promise.withResolvers();
}

async function serveWidth(width: number): Promise<void> {
  const canvas = new OffscreenCanvas(width, 1);
  canvas.getContext('2d')?.fillRect(0, 0, width, 1);
  const png = await canvas.convertToBlob({ type: 'image/png' });
  const bytes = new Uint8Array(await png.arrayBuffer());
  await commands.servePathBytes({
    pathname,
    contentType: 'image/png',
    body: { base64: btoa(String.fromCharCode(...bytes)) },
  });
}

const requests = async () =>
  (await commands.servedPathsRequested()).filter((path) => path === pathname).length;
const page = (...children: ReactNode[]) => <PageListProvider>{children}</PageListProvider>;
const picture = (path: string) => <BareImg key={path} src={`/${path}`} alt={path} />;
const images = () => [...document.querySelectorAll('img')];
const imageOf = (path: string) => images().find((image) => image.alt === path);
const shown = (image: HTMLImageElement | undefined) =>
  image?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) === true
    ? image.naturalWidth
    : 0;
const versionAsked = (image: HTMLImageElement | undefined) =>
  image && new URL(image.src).searchParams.get('etag');

async function serveNothing(): Promise<void> {
  await commands.servePathBytes({
    pathname,
    status: 404,
    contentType: 'application/json',
    body: '{}',
  });
}

function pageWith(frontmatter: string): HocuspocusProvider {
  const provider = new HocuspocusProvider({ url: 'ws://127.0.0.1:1/collab', name: 'page' });
  onTestFinished(() => provider.destroy());
  provider.document.getText('source').insert(0, `---\n${frontmatter}\n---\n\nBody\n`);
  return provider;
}

beforeEach(openBrain);

afterEach(async () => {
  leavePage();
  listAnswered.resolve();
  await commands.stopServingPathBytes();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

test('pictures, covers and icons ask for the version of the saved list before the live list is in, and not again once it names the same', async () => {
  await visitedBefore({ 'map.png': 'v1', 'unlisted-before.png': 'v1' });
  listed = { 'map.png': 'v1', 'new.png': 'v1' };
  await serveWidth(3);

  render(
    page(
      picture('map.png'),
      <PageHeader key="header" provider={pageWith('cover: /map.png\nicon: /map.png')} />,
      <PageCoverWidget key="cover" keyName="cover" value="/map.png" onCommit={() => {}} />,
      <PageIconWidget key="icon" keyName="icon" value="/map.png" onCommit={() => {}} />,
      picture('new.png'),
    ),
  );

  await waitFor(() => expect(images().map(shown)).toEqual([3, 3, 3, 3, 3]));
  const before = images().map((image) => image.src);
  expect(new Set(images().map(versionAsked))).toEqual(new Set(['v1']));
  const asked = await requests();

  listAnswered.resolve();
  await waitFor(() => expect(shown(imageOf('new.png'))).toBe(3));
  expect(
    images()
      .filter((image) => image.alt !== 'new.png')
      .map((image) => image.src),
  ).toEqual(before);
  expect(await requests()).toBe(asked + 1);
});

test('only a picture that the live list names in another version is asked for again', async () => {
  await visitedBefore({ 'kept.png': 'v1', 'changed.png': 'v1' });
  listed = { 'kept.png': 'v1', 'changed.png': 'v2' };
  await serveWidth(3);
  render(page(picture('kept.png'), picture('changed.png')));
  await waitFor(() => expect(images().map(shown)).toEqual([3, 3]));

  await serveWidth(5);
  listAnswered.resolve();

  await waitFor(() => expect(images().map(shown)).toEqual([3, 5]));
  expect(images().map(versionAsked)).toEqual(['v1', 'v2']);
  expect(await requests()).toBe(1);
});

test('a picture whose saved version the Cloud no longer has stays loading, and is shown once the live list names the new one', async ({
  signal,
}) => {
  await visitedBefore({ 'map.png': 'v1' });
  listed = { 'map.png': 'v2' };
  await serveNothing();
  render(page(picture('map.png')));
  await waitFor(() => expect(imageOf('map.png')?.complete).toBe(true));
  await framesPassed(signal);
  expect(document.querySelector('[data-image-error]')).toBeNull();
  expect(document.querySelector('[data-testid="image-loading-skeleton"]')).not.toBeNull();

  await serveWidth(5);
  listAnswered.resolve();

  await waitFor(() => expect(shown(imageOf('map.png'))).toBe(5));
  expect(document.querySelector('[data-image-error]')).toBeNull();
});

test('when the live list takes too long, only pictures whose saved version failed are asked for in their current version, and keep it when the list fails', async () => {
  makeTimeSkippable();
  await visitedBefore({ 'kept.png': 'v1', 'map.png': 'v1' });
  await serveWidth(3);
  const { rerender } = render(page(picture('kept.png')));
  await waitFor(() => expect(images().map(shown)).toEqual([3]), PATIENTLY);
  await serveNothing();
  rerender(page(picture('kept.png'), picture('map.png')));
  await waitFor(() => expect(imageOf('map.png')?.complete).toBe(true), PATIENTLY);

  await serveWidth(5);
  await vi.advanceTimersByTimeAsync(ASSET_LISTING_HOLD_MS);
  await waitFor(() => expect(images().map(shown)).toEqual([3, 5]), PATIENTLY);
  expect(images().map(versionAsked)).toEqual(['v1', null]);
  const asked = await requests();

  const listFailed = vi.spyOn(console, 'error').mockImplementation(() => {});
  listAnswered.reject(new TypeError('Failed to fetch'));
  await waitFor(() => expect(listFailed).toHaveBeenCalled(), PATIENTLY);
  await framesPassed(new AbortController().signal);
  expect(images().map(shown)).toEqual([3, 5]);
  expect(images().map(versionAsked)).toEqual(['v1', null]);
  expect(await requests()).toBe(asked);
});

test('a picture that was in Trash while the page opened is shown once the live list names it again', async () => {
  await visitedBefore({ 'map.png': 'v1' });
  await serveNothing();
  render(page(picture('map.png')));
  await waitFor(() => expect(imageOf('map.png')?.complete).toBe(true), PATIENTLY);

  await serveWidth(3);
  listAnswered.resolve();

  await waitFor(() => expect(shown(imageOf('map.png'))).toBe(3), PATIENTLY);
  expect(document.querySelector('[data-image-error]')).toBeNull();
});

test('a picture that neither the saved nor the live version can show says so once the live list is in', async () => {
  await visitedBefore({ 'map.png': 'v1' });
  await serveNothing();
  render(page(picture('map.png')));
  await waitFor(() => expect(imageOf('map.png')?.complete).toBe(true));
  expect(document.querySelector('[data-image-error]')).toBeNull();

  listAnswered.resolve();

  await waitFor(() => expect(document.querySelector('[data-image-error]')).not.toBeNull());
});
