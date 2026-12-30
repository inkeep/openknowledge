import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type {
  UploadCallResult,
  UploadClient,
  UploadCreateAnswer,
  UploadDeleteOptions,
  UploadEndOptions,
  UploadPartResponse,
} from '@inkeep/openknowledge-core/uploads';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { focusManager } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';

import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import {
  advanceTime,
  makeTimeSkippable,
} from '../../../tests/foundation/controlled-time.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import {
  assetBytes,
  createdUploadAnswer,
  lifecycleCloud,
  testUploadClient,
  uploadRefusal,
} from '../image-upload/cloud-lifecycle.test-helper';
import type { CloudMarkdownImporter } from '../image-upload/cloud-markdown-import';
import type { CloudUploadConnectivity } from '../image-upload/cloud-upload-queue';

let listing: PageList = pageListDouble();
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, useOptionalPageList: () => listing };
});

const { useAssetUploadViewForPath, usePictureVersion } = await import('./asset-upload-view');
const { __resetCloudUploadQueueForTests, createCloudUploadQueue } = await import(
  '../image-upload/cloud-upload-queue'
);
const { cloudUploadRetryingPaths, cloudUploadWaitingPaths } = await import(
  '../image-upload/cloud-upload-queue-state'
);
const { startCloudSidebarUpload } = await import('@/components/file-tree-cloud-upload');
const { enterBrain, getBrainScopeSignal, switchBrainScope } = await import('@/lib/brain-scope');
const { LOST_CONNECTION_POLL_MS, queryClient, refreshChannelReads } = await import(
  '@/lib/data/query-client'
);

const { BareImg } = await import('./Image');
const { Video } = await import('./Video');
const { Audio } = await import('./Audio');
const { File: FileBlock } = await import('./File');

function UploadView({ path }: { path: string }) {
  return <output data-testid="upload-view">{useAssetUploadViewForPath(path).kind}</output>;
}

const cloudServer = parseCloudServer('https://app.openknowledge.com');
const cloudBrainId = parseCloudBrainId(crypto.randomUUID());
const deviceBrainId = parseDeviceBrainId(crypto.randomUUID());
assert(cloudServer && cloudBrainId && deviceBrainId);
const CLOUD_BRAIN = {
  brain: {
    host: 'cloud',
    account: { server: cloudServer, accountId: 'ada' },
    workspaceId: 'workspace',
    brainId: cloudBrainId,
  },
  name: 'Handbook',
} as const;
const DEVICE_BRAIN = {
  brain: { host: 'device', brainId: deviceBrainId },
  server: 'http://127.0.0.1:4100',
} as const;

const shownView = () => screen.getByTestId('upload-view').textContent;

const ONLINE: CloudUploadConnectivity = { isOnline: () => true, onOnline: () => () => undefined };

async function uploadedHere(name: string): Promise<string> {
  const queue = createCloudUploadQueue({
    client: testUploadClient(lifecycleCloud().fetch),
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  const result = await queue.enqueue(new File([assetBytes('png')], name, { type: 'image/png' }), {
    parentPath: 'docs/note.md',
  }).settled;
  if (result.kind !== 'done') throw new Error(`expected ${name} to finish, got ${result.kind}`);
  return result.path;
}

const listedAs = (path: string, state?: 'uploading' | 'incomplete'): PageList =>
  pageListDouble({
    assetPaths: createTargetNamespace('file', [path]),
    uploadStates: new Map(state === undefined ? [] : [[path, state]]),
  });

const rateLimitedCloud = () =>
  lifecycleCloud({
    refuseCreate: () =>
      uploadRefusal('urn:openknowledge:error:rate-limited', {
        retryAfterSeconds: 60,
      }),
  });

const unavailableCloud = () =>
  lifecycleCloud({
    refuseCreate: () =>
      new Response('unavailable', { status: 503, headers: { 'retry-after': '5' } }),
  });

const pngNamed = (name: string) => new File([assetBytes('png')], name, { type: 'image/png' });

const busyImporter: CloudMarkdownImporter = {
  attachmentFolderPath: async () => './',
  importDocument: async () => ({
    ok: false,
    kind: 'unexpected',
    status: 503,
    body: 'busy',
    retryAfterMs: 5000,
  }),
};

function heldSidebarUpload(cloudFetch: typeof fetch, file: File, markdown?: CloudMarkdownImporter) {
  const queue = createCloudUploadQueue({
    client: testUploadClient(cloudFetch),
    ...(markdown === undefined ? {} : { markdown }),
    sleep: (_ms, signal) =>
      new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      }),
  });
  __resetCloudUploadQueueForTests(queue);
  onTestFinished(() => {
    queue.stopAll();
  });
  void startCloudSidebarUpload(file, 'docs', getBrainScopeSignal()).then(({ settled }) =>
    settled.catch(() => undefined),
  );
  return queue;
}

afterEach(() => {
  cleanup();
  queryClient.clear();
  __resetCloudUploadQueueForTests();
  listing = pageListDouble();
});

test('a file this tab just finished reads as ready while the listing still shows it uploading', async () => {
  const path = await uploadedHere('fresh.png');
  listing = listedAs(path, 'uploading');

  render(<UploadView path={path} />);

  expect(shownView()).toBe('ready');
});

test('a file this tab is retrying after the cloud rate-limited its create reads as retrying, as the file tree shows it', async () => {
  const queue = heldSidebarUpload(rateLimitedCloud().fetch, pngNamed('slow.png'));

  await vi.waitFor(() => expect(cloudUploadRetryingPaths(queue.jobs()).size).toBe(1));
  const [path] = [...cloudUploadRetryingPaths(queue.jobs())];
  if (path === undefined) throw new Error('expected the queue to report one retrying path');

  render(<UploadView path={path} />);

  expect(shownView()).toBe('retrying');
});

test.each([
  { listed: 'a settled file', name: 'logo.png', state: undefined, shown: 'ready' },
  {
    listed: 'a settled file whose name has a #',
    name: 'Report #3.png',
    state: undefined,
    shown: 'ready',
  },
  { listed: 'an uploading file', name: 'logo.png', state: 'uploading', shown: 'retrying' },
  { listed: 'an unfinished file', name: 'logo.png', state: 'incomplete', shown: 'retrying' },
] as const)(
  'when the listing holds $listed at the path of a create this tab is retrying, the open file reads $shown',
  async ({ name, state, shown }) => {
    const path = `docs/${name}`;
    const queue = heldSidebarUpload(rateLimitedCloud().fetch, pngNamed(name));

    await vi.waitFor(() => expect([...cloudUploadRetryingPaths(queue.jobs())]).toEqual([path]));
    listing = listedAs(path, state);

    render(<UploadView path={path} />);

    expect(shownView()).toBe(shown);
  },
);

test('when the listing holds a settled file whose name differs only by case from a create this tab is retrying, the open file reads retrying', async () => {
  const queue = heldSidebarUpload(unavailableCloud().fetch, pngNamed('logo.png'));

  await vi.waitFor(() =>
    expect([...cloudUploadRetryingPaths(queue.jobs())]).toEqual(['docs/logo.png']),
  );
  listing = listedAs('docs/Logo.png');

  render(<UploadView path="docs/logo.png" />);

  expect(shownView()).toBe('retrying');
});

test.each([
  {
    listed: 'a settled text document',
    holding: () =>
      pageListDouble({
        pageMeta: new Map([['docs/notes.json', { size: 7, modified: '', docExt: '' }]]),
      }),
  },
  {
    listed: 'a settled stored file',
    holding: () => pageListDouble({ filePaths: new Set(['docs/notes.json']) }),
  },
])(
  'when the listing holds $listed at the path of an import this tab is retrying, the open file reads ready',
  async ({ holding }) => {
    const queue = heldSidebarUpload(
      lifecycleCloud().fetch,
      new File(['{"a":1}'], 'notes.json', { type: 'application/json' }),
      busyImporter,
    );

    await vi.waitFor(() =>
      expect([...cloudUploadRetryingPaths(queue.jobs())]).toEqual(['docs/notes.json']),
    );
    listing = holding();

    render(<UploadView path="docs/notes.json" />);

    expect(shownView()).toBe('ready');
  },
);

function goOffline() {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => online.mockRestore());
  return () => {
    online.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
  };
}

test('a file this tab is holding offline before its create was sent reads waiting for connection, as the file tree shows it, then retrying once the connection returns to a cloud that rate-limits it', async () => {
  const reconnect = goOffline();
  const queue = heldSidebarUpload(rateLimitedCloud().fetch, pngNamed('offline.png'));

  await vi.waitFor(() =>
    expect([...cloudUploadWaitingPaths(queue.jobs())]).toEqual(['docs/offline.png']),
  );
  expect(cloudUploadRetryingPaths(queue.jobs()).size).toBe(0);

  render(<UploadView path="docs/offline.png" />);

  expect(shownView()).toBe('waiting-for-connection');

  reconnect();

  await vi.waitFor(() => expect(shownView()).toBe('retrying'));
});

test('when the listing holds a settled file at the path of an upload this tab is holding offline, the open file reads ready', async () => {
  goOffline();
  const queue = heldSidebarUpload(lifecycleCloud().fetch, pngNamed('logo.png'));

  await vi.waitFor(() =>
    expect([...cloudUploadWaitingPaths(queue.jobs())]).toEqual(['docs/logo.png']),
  );
  listing = listedAs('docs/logo.png');

  render(<UploadView path="docs/logo.png" />);

  expect(shownView()).toBe('ready');
});

function UploadProgressView({ path }: { path: string }) {
  const view = useAssetUploadViewForPath(path);
  const shown =
    view.kind === 'uploading' && view.local !== undefined
      ? `uploading ${view.local.bytesSent}/${view.local.totalBytes}${view.local.completing ? ' completing' : ''}`
      : view.kind;
  return <output data-testid="upload-view">{shown}</output>;
}

test('a file this tab is sending keeps its progress while a refused part waits to retry, though the file tree reads it as retrying', async () => {
  const cloud = lifecycleCloud();
  const partRefusingFetch = (async (input: RequestInfo | URL, init: RequestInit = {}) =>
    (init.method ?? 'GET') === 'PUT'
      ? new Response('unavailable', { status: 503, headers: { 'retry-after': '5' } })
      : cloud.fetch(input, init)) as typeof fetch;
  const queue = heldSidebarUpload(partRefusingFetch, pngNamed('sending.png'));

  await vi.waitFor(() => {
    expect([...queue.jobs().values()].map((job) => job.phase.kind)).toEqual(['uploading']);
    expect(cloudUploadRetryingPaths(queue.jobs()).size).toBe(1);
  });
  const [path] = [...cloudUploadRetryingPaths(queue.jobs())];
  if (path === undefined) throw new Error('expected the queue to report one retrying path');

  render(<UploadProgressView path={path} />);

  expect(shownView()).toMatch(/^uploading \d+\/\d+$/);
});

test('an unreachable upload part shows Waiting to upload over an uploading listing', async () => {
  const cloud = lifecycleCloud();
  let refusedParts = 0;
  const client = testUploadClient(async (input, init) => {
    if (init.method === 'PUT') {
      refusedParts += 1;
      throw new TypeError('Failed to fetch');
    }
    return cloud.fetch(input, init);
  });
  const queue = createCloudUploadQueue({
    client,
    connectivity: ONLINE,
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  const handle = queue.enqueue(pngNamed('offline.png'), {
    parentPath: 'docs/note.md',
    folder: 'docs',
  });
  onTestFinished(() => {
    handle.cancel();
    queue.stopAll();
  });
  listing = listedAs('docs/offline.png', 'uploading');
  renderWithI18n(<BareImg src="/docs/offline.png" />);
  const status = await screen.findByRole('status', { name: 'offline.png, Waiting to upload' });
  expect(refusedParts).toBeGreaterThan(0);
  expect(status.getAttribute('data-upload-state')).toBe('waiting-for-connection');
  expect(screen.queryByRole('progressbar')).toBeNull();
});

test('the sender can cancel the active upload over an unfinished listing', async () => {
  const cloud = lifecycleCloud();
  const part = Promise.withResolvers<void>();
  const queue = createCloudUploadQueue({
    client: testUploadClient(async (url, init) => {
      if (init.method === 'PUT') await part.promise;
      return cloud.fetch(url, init);
    }),
    connectivity: ONLINE,
  });
  __resetCloudUploadQueueForTests(queue);
  listing = listedAs('docs/sending.png', 'incomplete');
  renderWithI18n(<BareImg src="/docs/sending.png" />);
  expect(
    screen.getByRole('status', { name: "Couldn't finish uploading sending.png" }),
  ).toBeVisible();
  const handle = queue.enqueue(pngNamed('sending.png'), {
    parentPath: 'docs/note.md',
    folder: 'docs',
  });
  onTestFinished(async () => {
    handle.cancel();
    part.resolve();
    await handle.settled;
  });
  await vi.waitFor(() =>
    expect(queue.jobForPath('docs/sending.png')?.phase.kind).toBe('uploading'),
  );
  const strip = await screen.findByRole('status', { name: 'sending.png, Uploading' });
  expect(strip.getAttribute('data-upload-state')).toBe('uploading');
  const cancel = screen.getByRole('button', { name: 'Cancel upload of sending.png' });
  expect(cancel.textContent).toBe('Cancel');
  await userEvent.click(cancel);
  part.resolve();
  await expect(handle.settled).resolves.toEqual({ kind: 'cancelled' });
  expect(screen.queryByRole('progressbar')).toBeNull();
});

function seedListing(states: [string, 'uploading' | 'incomplete'][]) {
  listing = pageListDouble({
    assetPaths: new Set(states.map(([path]) => path)),
    uploadStates: new Map(states),
  });
}

function heldUploadClient() {
  const secondPart = Promise.withResolvers<void>();
  const ends: [string, UploadEndOptions | undefined][] = [];
  const discards: [string, UploadDeleteOptions | undefined][] = [];
  const held = <T,>(
    opened: Promise<void>,
    signal: AbortSignal | undefined,
    value: T,
  ): Promise<UploadCallResult<T>> =>
    new Promise((resolve) => {
      signal?.addEventListener('abort', () =>
        resolve({ ok: false, kind: 'network', error: new Error('aborted') }),
      );
      void opened.then(() => resolve({ ok: true, status: 200, value }));
    });
  const client: UploadClient = {
    async create() {
      const created: UploadCreateAnswer = {
        ...createdUploadAnswer('u1', {
          path: 'assets/clip.mp4',
          name: '/assets/clip.mp4',
          size: 16,
        }),
        mode: 'parts',
        partSize: 8,
        partCount: 2,
        maxConcurrentParts: 1,
      };
      return { ok: true, status: 201, value: created };
    },
    putPart(_uploadId, partNumber, bytes, options) {
      const value: UploadPartResponse = { partNumber, size: bytes.byteLength };
      if (partNumber === 1) return Promise.resolve({ ok: true, status: 200, value });
      return held(secondPart.promise, options.signal, value);
    },
    get() {
      return Promise.reject(new Error('get is not part of this script'));
    },
    complete(_uploadId, options) {
      return new Promise((resolve) => {
        options?.signal?.addEventListener(
          'abort',
          () => resolve({ ok: false, kind: 'network', error: new Error('aborted') }),
          { once: true },
        );
      });
    },
    async end(uploadId, options) {
      ends.push([uploadId, options]);
      return { ok: false, kind: 'network', error: new Error('end is not part of this script') };
    },
    async delete(uploadId, options) {
      discards.push([uploadId, options]);
      return { ok: false, kind: 'network', error: new Error('unanswered in this script') };
    },
  };
  return { client, ends, discards, releaseSecondPart: () => secondPart.resolve() };
}

function startUpload(client: UploadClient) {
  const queue = createCloudUploadQueue({ client, newId: () => 'job-1', connectivity: ONLINE });
  __resetCloudUploadQueueForTests(queue);
  const file = new File([assetBytes('mp4', 16)], 'clip.mp4', { type: 'video/mp4' });
  const handle = queue.enqueue(file, { parentPath: 'notes.md' });
  onTestFinished(async () => {
    queue.stopAll();
    await handle.settled;
  });
  return handle;
}

describe('editor media blocks render the not-ready states instead of the media', () => {
  test('a peer sees "Uploading" in every block kind, with no media element to fetch bytes', () => {
    seedListing([
      ['assets/pic.png', 'uploading'],
      ['assets/clip.mp4', 'uploading'],
      ['assets/talk.mp3', 'uploading'],
      ['assets/report.pdf', 'uploading'],
    ]);
    const { container } = renderWithI18n(
      <>
        <BareImg src="/assets/pic.png" />
        <Video src="/assets/clip.mp4" />
        <Audio src="/assets/talk.mp3" />
        <FileBlock src="/assets/report.pdf" />
      </>,
    );

    const placeholders = screen.getAllByTestId('asset-upload-placeholder');
    expect(placeholders.map((node) => node.getAttribute('data-upload-state'))).toEqual([
      'uploading',
      'uploading',
      'uploading',
      'uploading',
    ]);
    expect(placeholders.map((node) => node.textContent)).toEqual([
      'Uploading',
      'Uploading',
      'Uploading',
      'Uploading',
    ]);
    expect(container.querySelectorAll('img, video, audio, a[href]')).toHaveLength(0);
    expect(screen.queryByTestId('asset-upload-progress')).toBeNull();
    expect(screen.queryByTestId('asset-upload-cancel')).toBeNull();
  });

  test('a ready asset renders its media element with its src in every block kind', () => {
    seedListing([]);
    const { container } = renderWithI18n(
      <>
        <BareImg src="/assets/pic.png" />
        <Video src="/assets/clip.mp4" />
        <Audio src="/assets/talk.mp3" />
        <FileBlock src="/assets/report.pdf" />
      </>,
    );

    expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
    expect(container.querySelector('img')?.getAttribute('src')).toBe('/assets/pic.png');
    expect(container.querySelector('video')?.getAttribute('src')).toBe('/assets/clip.mp4');
    expect(container.querySelector('audio')?.getAttribute('src')).toBe('/assets/talk.mp3');
    expect(container.querySelector('a.ok-file-attachment')?.getAttribute('href')).toBe(
      '/assets/report.pdf',
    );
  });

  test('of the media that the file list leaves out, only what the server does not have says File not found, until it is back', async () => {
    const onServer = new Set(['/assets/linked.mp4', '/assets/linked.mp3']);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input), window.location.href);
      return new Response(null, { status: onServer.has(pathname) ? 206 : 404 });
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    listing = pageListDouble({ assetPaths: new Set(['assets/listed.mp4']) });
    const { container } = renderWithI18n(
      <>
        <Video src="/assets/linked.mp4" />
        <Audio src="/assets/linked.mp3" />
        <Video src="/assets/gone.mp4" />
        <Audio src="/assets/gone.mp3" />
      </>,
    );
    const players = () => [...container.querySelectorAll('video, audio')];
    const playing = () => players().map((player) => player.getAttribute('src'));

    await waitFor(() => expect(screen.getAllByText('File not found')).toHaveLength(2));
    for (const player of players()) fireEvent.error(player);
    expect(playing()).toEqual(['/assets/linked.mp4', '/assets/linked.mp3']);

    onServer.delete('/assets/linked.mp4');
    onServer.add('/assets/gone.mp4');
    refreshChannelReads(['files']);
    await waitFor(() => expect(playing()).toEqual(['/assets/linked.mp3', '/assets/gone.mp4']));

    onServer.delete('/assets/linked.mp3');
    onServer.add('/assets/gone.mp3');
    onTestFinished(() => focusManager.setFocused(undefined));
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await waitFor(() => expect(playing()).toEqual(['/assets/gone.mp4', '/assets/gone.mp3']));
  });

  function cloudAnswers(...answers: (number | 'nothing')[]) {
    window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
    const ask = vi.fn(async () => {
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (typeof answer !== 'number') throw new TypeError('Failed to fetch');
      return new Response(null, { status: answer });
    });
    vi.stubGlobal('fetch', ask);
    onTestFinished(() => {
      vi.unstubAllGlobals();
      window.history.replaceState(null, '', '/');
    });
    listing = pageListDouble({ assetPaths: new Set(['assets/listed.mp4']) });
    return ask;
  }

  test('while its connection is lost, a Cloud brain is asked about a missing file until it answers, and then no more', async () => {
    makeTimeSkippable();
    const ask = cloudAnswers(404, 'nothing', 'nothing', 206);
    renderWithI18n(<Video src="/assets/back.mp4" />);
    expect(await screen.findByText('File not found')).toBeVisible();

    refreshChannelReads(['files']);
    await advanceTime(LOST_CONNECTION_POLL_MS);
    expect(screen.getByText('File not found')).toBeVisible();

    await advanceTime(3 * LOST_CONNECTION_POLL_MS);
    expect(screen.queryByText('File not found')).toBeNull();
    expect(ask).toHaveBeenCalledTimes(4);
  });

  test('a Cloud brain that refuses to say whether a file is there is not asked again by itself, and the block stays', async () => {
    makeTimeSkippable();
    const ask = cloudAnswers(503, 404);
    const { container } = renderWithI18n(<Video src="/assets/gone.mp4" />);

    await advanceTime(3 * LOST_CONNECTION_POLL_MS);
    expect(ask).toHaveBeenCalledOnce();
    expect(container.querySelector('video, [role="alert"]')).not.toBeNull();
    expect(screen.queryByText('File not found')).toBeNull();

    refreshChannelReads(['files']);
    expect(await screen.findByText('File not found')).toBeVisible();
  });

  test.each([
    { media: 'a video', tag: 'video', block: <Video src="/assets/gone.mp4" /> },
    { media: 'a sound', tag: 'audio', block: <Audio src="/assets/gone.mp3" /> },
  ])('Retry on $media also asks again whether its file is there', async ({ tag, block }) => {
    cloudAnswers(503, 404);
    const { container } = renderWithI18n(block);
    const player = container.querySelector(tag);
    if (player !== null) fireEvent.error(player);

    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    expect(await screen.findByText('File not found')).toBeVisible();
  });

  test('a mounted video swaps the placeholder for the player when the upload completes', () => {
    seedListing([['assets/clip.mp4', 'uploading']]);
    const { container, rerender } = renderWithI18n(<Video src="/assets/clip.mp4" />);
    expect(container.querySelector('video')).toBeNull();

    seedListing([]);
    rerender(<Video src="/assets/clip.mp4" />);

    expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
    expect(container.querySelector('video')?.getAttribute('src')).toBe('/assets/clip.mp4');
  });
});

describe('the uploader sees its own upload over the listing', () => {
  test('progress counts bytes sent, and Cancel ends the job cancelled and discards the upload', async () => {
    seedListing([['assets/clip.mp4', 'uploading']]);
    const { client, ends, discards } = heldUploadClient();
    const handle = startUpload(client);
    renderWithI18n(<Video src="/assets/clip.mp4" />);

    await waitFor(() => {
      expect(screen.getByTestId('asset-upload-progress').getAttribute('aria-valuenow')).toBe('50');
    });
    const progress = screen.getByRole('progressbar', { name: 'Upload progress' });
    expect(progress.getAttribute('aria-valuemax')).toBe('100');
    expect(screen.getByTestId('asset-upload-placeholder').getAttribute('role')).toBe('status');

    await userEvent.click(screen.getByTestId('asset-upload-cancel'));

    await expect(handle.settled).resolves.toEqual({ kind: 'cancelled' });
    expect(discards).toEqual([['u1', undefined]]);
    expect(ends).toEqual([]);
    expect(screen.queryByTestId('asset-upload-progress')).toBeNull();
    expect(screen.queryByTestId('asset-upload-cancel')).toBeNull();
    expect(screen.getByTestId('asset-upload-placeholder').textContent).toBe('Uploading');
  });

  test('while the upload completes, the bar is full and Cancel is gone', async () => {
    seedListing([]);
    const { client, releaseSecondPart } = heldUploadClient();
    startUpload(client);
    renderWithI18n(<Video src="/assets/clip.mp4" />);
    await waitFor(() => {
      expect(screen.getByTestId('asset-upload-cancel')).not.toBeNull();
    });

    await act(async () => {
      releaseSecondPart();
    });

    await waitFor(() => {
      expect(screen.queryByTestId('asset-upload-cancel')).toBeNull();
    });
    expect(screen.getByTestId('asset-upload-progress').getAttribute('aria-valuenow')).toBe('100');
    expect(screen.getByTestId('asset-upload-placeholder').getAttribute('data-upload-state')).toBe(
      'uploading',
    );
  });
});

test.each([
  { place: 'a Cloud brain in the browser', brain: CLOUD_BRAIN, desktop: false, asks: 'v1' },
  { place: 'a Cloud brain in the desktop app', brain: CLOUD_BRAIN, desktop: true, asks: null },
  { place: 'a brain on this computer', brain: DEVICE_BRAIN, desktop: false, asks: null },
])(
  'while the live list loads, a picture in $place asks for the version of the saved list: $asks',
  ({ brain, desktop, asks }) => {
    if (desktop) vi.stubGlobal('okDesktop', {});
    onTestFinished(() => {
      switchBrainScope({ brainPath: null });
      vi.unstubAllGlobals();
      listing = pageListDouble();
    });
    enterBrain(brain);
    listing = pageListDouble({
      loading: true,
      savedListing: true,
      unconfirmedAssetVersions: new Map([['map.png', 'v1']]),
    });

    const { result } = renderHook(() => usePictureVersion('map.png'));

    expect(result.current).toEqual(
      asks === null
        ? { kind: 'awaiting-listing' }
        : { kind: 'known', version: asks, saved: 'awaiting-listing' },
    );
  },
);

expectPageListDoublesToConform('useOptionalPageList');
