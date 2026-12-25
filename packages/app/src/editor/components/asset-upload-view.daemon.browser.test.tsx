import type {
  CloudAssetFileStatus,
  CloudAssetRoot,
  CloudFolderStuckDoc,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, assert, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { type PageList, pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  removeDaemonUpload,
  retryDaemonUpload,
  revealDaemonUpload,
} from '@/lib/daemon-upload-actions';
import {
  answerAsAnEmptyCloudBrain,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { toast } from '@/lib/toast';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { exposedAccessibilityNodes } from '@/test-utils/chromium-accessibility.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

type ListingState = 'uploading' | 'incomplete';
let listing: PageList | null = null;

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actual,
    useOptionalPageList: () => listing,
  };
});

const { BareImg, Image } = await import('./Image');
const { Video } = await import('./Video');
const { Audio } = await import('./Audio');
const { File: FileBlock } = await import('./File');
const { Pdf } = await import('./Pdf');
const { AssetPreview } = await import('@/components/AssetPreview');
const { PIXEL_PNG } = await import('@/lib/cloud-media-window.test-helper');

const SHOT = 'docs/shot.png';

let host: DesktopCloudHost;

function seedListing(states: [string, ListingState][]): void {
  listing = pageListDouble({
    assetPaths: new Set(states.map(([path]) => path)),
    uploadStates: new Map(states),
  });
}

function seedStatus(
  relPath: string,
  status: CloudAssetFileStatus,
  root: CloudAssetRoot = 'folder',
): void {
  host.seed([{ kind: 'status', root, relPath, status }]);
}

function stuckRow(relPath: string, documentPath: string): CloudFolderStuckDoc {
  return {
    incidentId: `incident-${documentPath}`,
    documentPath,
    relPath,
    reason: 'name-refused',
    owner: 'user',
    shape: null,
    detail: null,
    attempts: 1,
    since: 0,
    nextRetryAt: null,
  };
}

async function placeholder(): Promise<HTMLElement> {
  return waitFor(() => {
    const status = screen.getByTestId('asset-upload-placeholder');
    expect(status.getAttribute('data-upload-state')).not.toBeNull();
    return status;
  });
}

async function placeholderIn(state: string): Promise<HTMLElement> {
  return waitFor(() => {
    const status = screen.getByTestId('asset-upload-placeholder');
    expect(status.getAttribute('data-upload-state')).toBe(state);
    return status;
  });
}

async function confirmRemove(name: string): Promise<void> {
  await userEvent.click(screen.getByRole('button', { name: `Remove ${name}` }));
  const confirmation = await screen.findByRole('alertdialog', {
    name: `Remove ${name} from this computer?`,
  });
  await userEvent.click(within(confirmation).getByRole('button', { name: 'Remove' }));
}

beforeEach(() => {
  listing = null;
  host = installDesktopCloudHost({ bound: true });
  renderWithI18n(<BaseToaster />);
});

afterEach(() => {
  cleanup();
  host.uninstall();
  vi.unstubAllGlobals();
});

describe('a dropped file the cloud does not list yet shows the daemon’s state on the page', () => {
  test.for([
    ['settling', { kind: 'settling' }, 'uploading', 'Uploading'],
    [
      'waiting for connection',
      { kind: 'waiting-for-connection' },
      'waiting-for-connection',
      'Waiting to upload',
    ],
    [
      'storage full',
      { kind: 'leg-paused', cause: 'storage-full' },
      'storage-full',
      'Waiting to upload',
    ],
    [
      'over the project storage limit',
      { kind: 'leg-paused', cause: 'storage-quota' },
      'storage-quota',
      'Waiting to upload',
    ],
    ['rate limited', { kind: 'leg-paused', cause: 'rate-limited' }, 'retrying', 'Uploading'],
    ['retrying', { kind: 'retrying' }, 'retrying', 'Uploading'],
  ] as const)('%s reads as its label with no actions', async ([, status, state, label]) => {
    seedStatus(SHOT, status);
    renderWithI18n(<BareImg src={`/${SHOT}`} />);

    const shown = await placeholderIn(state);
    expect(shown.getAttribute('role')).toBe('status');
    expect(within(shown).getByText(label)).toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  test('a pause because the cloud does not serve the /v1 uploads family reads as cloud-outdated with the explanation that the cloud needs an update and no actions', async () => {
    seedStatus(SHOT, { kind: 'leg-paused', cause: 'cloud-outdated' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);

    await waitFor(() =>
      expect(
        screen.queryByTestId('asset-upload-placeholder')?.getAttribute('data-upload-state'),
      ).toBe('cloud-outdated'),
    );
    const shown = screen.getByTestId('asset-upload-placeholder');
    expect(shown.getAttribute('role')).toBe('status');
    expect(shown).toHaveAccessibleDescription('The cloud needs an update first.');
    expect(within(shown).getByText('The cloud needs an update first.')).not.toBeVisible();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  test('a file whose create the cloud answered reads as Uploading, with no progress and no Cancel', async () => {
    host.seed([
      {
        kind: 'created',
        root: 'folder',
        relPath: SHOT,
        reservedPath: SHOT,
        uploadId: 'u1',
        deduped: false,
      },
    ]);
    renderWithI18n(<BareImg src={`/${SHOT}`} />);

    const shown = await placeholderIn('uploading');
    expect(shown.textContent).toBe('Uploading');
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  test('network and server trouble keeps the waiting explanation', async () => {
    seedStatus(SHOT, { kind: 'retrying' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('retrying');

    host.emit({
      kind: 'status',
      root: 'folder',
      relPath: SHOT,
      status: { kind: 'waiting-for-connection' },
    });
    const shown = await placeholderIn('waiting-for-connection');
    expect(shown).toHaveAccessibleDescription('It uploads once the cloud can be reached.');
    expect(within(shown).getByText('It uploads once the cloud can be reached.')).not.toBeVisible();
  });

  test.for([
    ['cloud-removed-by-member', 'Removed from the cloud', 'Upload again'],
    ['cloud-folder-deleted', 'Its folder was deleted in the cloud', 'Upload again'],
    ['name-refused', "The cloud won't accept this file's name. Rename it to sync it", 'Try again'],
    ['unsupported-file', "The cloud can't store this kind of file", 'Try again'],
    ['empty-file', 'This file was emptied, so the cloud keeps its earlier copy', 'Try again'],
  ] as const)(
    'a file held for %s explains why and offers Reveal in Finder and %s',
    async ([reason, copy, action]) => {
      seedStatus(SHOT, { kind: 'held', reason });
      renderWithI18n(<BareImg src={`/${SHOT}`} />);

      const shown = await placeholderIn('failed');
      expect(shown.getAttribute('role')).toBe('status');
      expect(shown).toHaveAccessibleName("Couldn't sync shot.png");
      expect(screen.getByTestId('asset-upload-failure-reason').textContent).toBe(copy);
      expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
        'Reveal in Finder',
        action,
      ]);
      expect(screen.getAllByRole('button')[1]?.getAttribute('aria-label')).toMatch(
        new RegExp(`^${action}\\b.*shot\\.png$`),
      );
      expect(screen.queryByText('Upload it again to keep it in the brain.')).toBeNull();
    },
  );

  test('a file held as too large explains why and offers Reveal in Finder, with no Try again that would send it unchanged', async () => {
    seedStatus(SHOT, { kind: 'held', reason: 'too-large' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);

    const shown = await placeholderIn('failed');
    expect(shown).toHaveAccessibleName("Couldn't sync shot.png");
    expect(screen.getByTestId('asset-upload-failure-reason').textContent).toBe(
      'This file is too large to upload',
    );
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Reveal in Finder',
    ]);
  });

  test('a file held as too large names the upload limit the brain advertises, once the window learns it', async () => {
    const { CLOUD_UPLOAD_LIMITS } = await import('@inkeep/openknowledge-core/uploads');
    const { setUploadLimits, __resetUploadLimitsForTests } = await import(
      '@/lib/upload-limits-store'
    );
    try {
      seedStatus(SHOT, { kind: 'held', reason: 'too-large' });
      renderWithI18n(<BareImg src={`/${SHOT}`} />);
      await placeholderIn('failed');
      const shown = () => ({
        reason: screen.getByTestId('asset-upload-failure-reason').textContent,
        name: screen.getByTestId('asset-upload-placeholder').getAttribute('aria-label'),
      });
      const beforeTheLimitsArrive = shown();

      act(() => setUploadLimits({ ...CLOUD_UPLOAD_LIMITS, maxSize: 6 * 1024 * 1024 * 1024 }));

      expect({ beforeTheLimitsArrive, afterwards: shown() }).toEqual({
        beforeTheLimitsArrive: {
          reason: 'This file is too large to upload',
          name: "Couldn't sync shot.png",
        },
        afterwards: {
          reason: 'This file is larger than the 6 GiB upload limit.',
          name: "Couldn't sync shot.png",
        },
      });
    } finally {
      __resetUploadLimitsForTests();
    }
  });

  test('every viewer that shows an upload placeholder shows the daemon’s state', async () => {
    host.seed(
      [
        'docs/shot.png',
        'docs/clip.mp4',
        'docs/talk.mp3',
        'docs/report.pdf',
        'docs/slides.pdf',
        'docs/brief.pdf',
      ].map((relPath) => ({
        kind: 'status' as const,
        root: 'folder' as const,
        relPath,
        status: { kind: 'waiting-for-connection' as const },
      })),
    );
    renderWithI18n(
      <>
        <BareImg src="/docs/shot.png" />
        <Video src="/docs/clip.mp4" />
        <Audio src="/docs/talk.mp3" />
        <FileBlock src="/docs/report.pdf" />
        <Pdf src="/docs/slides.pdf" />
        <AssetPreview assetPath="docs/brief.pdf" mediaKind="pdf" />
      </>,
    );

    await waitFor(() =>
      expect(
        screen
          .getAllByTestId('asset-upload-placeholder')
          .map((node) => node.getAttribute('data-upload-state')),
      ).toEqual(Array(6).fill('waiting-for-connection')),
    );
  });

  test('a known asset whose upload did not finish says so and never requests its bytes', () => {
    seedListing([['assets/clip.png', 'incomplete']]);
    const { container } = renderWithI18n(<Image src="/assets/clip.png" alt="" />);

    const placeholder = screen.getByTestId('asset-upload-placeholder');
    expect(placeholder.getAttribute('data-upload-state')).toBe('unfinished');
    expect(placeholder).toHaveAccessibleName("Couldn't finish uploading clip.png");
    expect(container.querySelector('img')).toBeNull();
  });

  test('an unfinished upload names the file in every block kind', () => {
    seedListing([
      ['assets/pic.png', 'incomplete'],
      ['assets/clip.mp4', 'incomplete'],
      ['assets/talk.mp3', 'incomplete'],
      ['assets/report.pdf', 'incomplete'],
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
    expect(placeholders.map((node) => node.getAttribute('aria-label'))).toEqual(
      ['pic.png', 'clip.mp4', 'talk.mp3', 'report.pdf'].map(
        (name) => `Couldn't finish uploading ${name}`,
      ),
    );
    expect(placeholders.map((node) => node.getAttribute('role'))).toEqual([
      'status',
      'status',
      'status',
      'status',
    ]);
    expect(container.querySelectorAll('img, video, audio, a[href]')).toHaveLength(0);
  });

  test('an unfinished text file says so and never fetches its text', () => {
    seedListing([['notes/log.txt', 'incomplete']]);
    const fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    renderWithI18n(<AssetPreview assetPath="notes/log.txt" mediaKind="text" />);

    expect(screen.getByRole('status', { name: "Couldn't finish uploading log.txt" })).toBeVisible();
    expect(fetched).not.toHaveBeenCalled();
  });

  test('a text preview of a file the daemon holds shows the daemon’s failure and reads no text', async () => {
    seedListing([]);
    seedStatus('docs/notes.json', { kind: 'held', reason: 'unsupported-file' });
    const reads: string[] = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      reads.push(String(input));
      return publicApiError(404, 'NOT_FOUND', 'Asset not found.');
    });
    renderWithI18n(<AssetPreview assetPath="docs/notes.json" mediaKind="text" />);

    await placeholderIn('failed');
    expect(screen.getByTestId('asset-upload-failure-reason').textContent).toBe(
      "The cloud can't store this kind of file",
    );
    expect(
      within(screen.getByTestId('asset-upload-placeholder'))
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['Reveal in Finder', 'Try again']);
    expect(reads).toEqual([]);
  });
});

describe('once the cloud lists the upload', () => {
  test.for([
    [true, null],
    [false, 'failed'],
  ] as const)(
    'a listed synced file whose change the cloud rejected shows its cloud copy only when that copy is kept (kept %s)',
    async ([cloudCopyKept, placeholderState]) => {
      listing = pageListDouble({ assetPaths: new Set([SHOT]), uploadStates: new Map() });
      answerAsAnEmptyCloudBrain(host.endpoint, () => PIXEL_PNG);
      seedStatus(
        SHOT,
        cloudCopyKept
          ? { kind: 'held', reason: 'cloud-rejected', cloudCopyKept: true }
          : { kind: 'held', reason: 'cloud-rejected' },
      );
      const { container } = renderWithI18n(<BareImg src={`/${SHOT}`} />);
      await waitFor(() => expect(host.statusListenerCount()).toBe(1));

      if (placeholderState === null) {
        await waitFor(() => {
          const image = container.querySelector('img');
          expect(image?.getAttribute('src')).toBe(PIXEL_PNG);
          expect(image?.complete).toBe(true);
          expect(image?.naturalWidth).toBeGreaterThan(0);
        });
        expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull();
      } else {
        await placeholderIn(placeholderState);
        expect(container.querySelector('img')).toBeNull();
      }
    },
  );

  test.for([
    ['vendor', 'Update OpenKnowledge to keep uploading to this brain.'],
    ['self-managed', 'Rebuild from newer source and reopen the app'],
  ] as const)(
    'an unverified result stops the spinner on a %s build even while the listing says uploading',
    async ([updateEligibility, guidance]) => {
      Object.defineProperty(window.okDesktop?.config, 'updateEligibility', {
        value: updateEligibility,
      });
      seedListing([[SHOT, 'uploading']]);
      renderWithI18n(<BareImg src={`/${SHOT}`} />);
      await placeholderIn('uploading');

      host.emit({
        kind: 'status',
        root: 'folder',
        relPath: SHOT,
        status: { kind: 'leg-paused', cause: 'unverified' },
      });
      const shown = await placeholderIn('unverified');
      expect(within(shown).getByText('Waiting to upload')).toBeVisible();
      expect(shown).toHaveAccessibleDescription(guidance);
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.queryByRole('progressbar')).toBeNull();
    },
  );

  test('its uploading state wins over the daemon’s pre-create state', async () => {
    seedListing([[SHOT, 'uploading']]);
    seedStatus(SHOT, { kind: 'waiting-for-connection' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await waitFor(() => expect(host.statusListenerCount()).toBe(1));
    host.emit({
      kind: 'status',
      root: 'folder',
      relPath: SHOT,
      status: { kind: 'held', reason: 'too-large' },
    });

    const shown = await placeholder();
    expect(shown.getAttribute('data-upload-state')).toBe('uploading');
    expect(shown.textContent).toBe('Uploading');
  });

  test('an unfinished upload reads as did not finish while the daemon only waits', async () => {
    seedListing([[SHOT, 'incomplete']]);
    seedStatus(SHOT, { kind: 'waiting-for-connection' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await waitFor(() => expect(host.statusListenerCount()).toBe(1));

    const shown = await placeholderIn('unfinished');
    expect(shown).toHaveAccessibleName("Couldn't finish uploading shot.png");
    expect(within(shown).getByText('Upload it again to keep it in the brain.')).toBeVisible();
  });

  test('an unfinished upload the daemon holds as failed offers the uploader a retry', async () => {
    seedListing([[SHOT, 'incomplete']]);
    seedStatus(SHOT, { kind: 'held', reason: 'unsupported-file' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);

    await placeholderIn('failed');
    expect(screen.getByRole('button', { name: 'Try again: shot.png' })).toBeTruthy();
  });
});

describe('the failed file’s actions', () => {
  test('a late retry refusal stays out of the new brain and leaves its same-path retry pending', async () => {
    act(() => switchBrainScope({ brainPath: '/acme/first' }));
    host.stick([stuckRow(SHOT, `asset:${SHOT}`)]);
    host.answerRetry({ ok: false, reason: 'busy', message: 'busy' });
    const refusal = [
      { type: 'error', title: 'Folder sync is busy. Try again in a moment.', description: null },
    ];
    await act(() => retryDaemonUpload(SHOT));
    expect(shownNotices()).toEqual(refusal);
    act(() => toast.clearAll());

    const cloud = window.okDesktop?.cloud;
    assert(cloud);
    const retryAsset = cloud.retryAsset;
    const firstReply = Promise.withResolvers<void>();
    const secondReply = Promise.withResolvers<void>();
    let release = firstReply.promise;
    const sent = vi.spyOn(cloud, 'retryAsset').mockImplementation(async (input) => {
      const [result] = await Promise.all([retryAsset(input), release]);
      return result;
    });
    const first = retryDaemonUpload(SHOT);
    const pending = [first];
    try {
      expect(sent.mock.calls).toEqual([[{ relPath: SHOT }]]);
      act(() => switchBrainScope({ brainPath: '/acme/second' }));
      release = secondReply.promise;
      const second = retryDaemonUpload(SHOT);
      pending.push(second);
      expect(sent.mock.calls).toEqual([[{ relPath: SHOT }], [{ relPath: SHOT }]]);

      firstReply.resolve();
      await act(() => first);
      expect(shownNotices()).toEqual([]);
      pending.push(retryDaemonUpload(SHOT));
      expect(sent).toHaveBeenCalledTimes(2);
      secondReply.resolve();
      await act(() => second);
      expect(shownNotices()).toEqual(refusal);
    } finally {
      firstReply.resolve();
      secondReply.resolve();
      await Promise.all(pending);
      sent.mockRestore();
    }
  });

  test.for([
    ['a finished upload on Remove', removeDaemonUpload, 'This file is syncing normally again'],
    ['a missing file on Reveal', revealDaemonUpload, 'This file is no longer in the synced folder'],
    ['a rejected Retry', retryDaemonUpload, "Folder sync couldn't do that. Try again."],
  ] as const)('%s reports the outcome only in the requesting brain', async ([, action, title]) => {
    host.answerRemove({ ok: false, reason: 'not-pending' });
    host.answerReveal({ ok: false, reason: 'not-found' });
    host.failRetries(new Error('the retry handler is gone'));
    act(() => switchBrainScope({ brainPath: '/acme/first' }));
    await act(async () => {
      await action(SHOT);
    });
    expect(shownNotices().map((notice) => notice.title)).toEqual([title]);
    act(() => toast.clearAll());

    await act(async () => {
      const pending = action(SHOT);
      switchBrainScope({ brainPath: '/acme/second' });
      await pending;
    });
    expect(shownNotices()).toEqual([]);
  });

  test('Retry sends only one attempt for that file while the daemon reply is pending', async ({
    onTestFinished,
  }) => {
    host.stick([
      stuckRow('docs/other.png', 'asset:docs/other.png'),
      stuckRow(SHOT, 'asset:docs/shot.png'),
    ]);
    seedStatus(SHOT, { kind: 'held', reason: 'name-refused' });
    const cloud = window.okDesktop?.cloud;
    const retryAsset = cloud?.retryAsset;
    assert(cloud && retryAsset);
    const reply = Promise.withResolvers<void>();
    const sent = vi.spyOn(cloud, 'retryAsset').mockImplementation(async (input) => {
      const result = await retryAsset(input);
      await reply.promise;
      return result;
    });
    onTestFinished(() => {
      reply.resolve();
      sent.mockRestore();
    });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    const retry = page.getByRole('button', { name: 'Try again: shot.png' });
    await retry.click();
    await waitFor(() => expect(host.retries).toEqual(['asset:docs/shot.png']));
    await retry.click();
    expect(host.retries).toEqual(['asset:docs/shot.png']);
    reply.resolve();
    expect(shownNotices()).toEqual([]);
  });

  test('Retry on a file the daemon no longer holds says it is syncing again', async () => {
    seedStatus(SHOT, { kind: 'held', reason: 'name-refused' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    fireEvent.click(screen.getByRole('button', { name: 'Try again: shot.png' }));

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'info', title: 'This file is syncing normally again', description: null },
      ]),
    );
    expect(host.retries).toEqual([]);
  });

  test('Retry that main cannot answer says the sync could not do it, not that the folder is not syncing', async () => {
    host.stick([stuckRow(SHOT, 'asset:docs/shot.png')]);
    seedStatus(SHOT, { kind: 'held', reason: 'name-refused' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');
    host.failRetries(new Error('the retry handler is gone'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    fireEvent.click(screen.getByRole('button', { name: 'Try again: shot.png' }));

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: "Folder sync couldn't do that. Try again.", description: null },
      ]),
    );
    expect(host.retries).toEqual([]);
    consoleError.mockRestore();
  });

  test('a refused Retry says why', async () => {
    host.stick([stuckRow(SHOT, 'asset:docs/shot.png')]);
    host.answerRetry({ ok: false, reason: 'busy', message: 'busy' });
    seedStatus(SHOT, { kind: 'held', reason: 'name-refused' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    fireEvent.click(screen.getByRole('button', { name: 'Try again: shot.png' }));

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: 'Folder sync is busy. Try again in a moment.', description: null },
      ]),
    );
  });

  test('Remove on a file kept outside a synced folder asks first, and Cancel keeps the file', async () => {
    seedStatus(SHOT, { kind: 'held', reason: 'cloud-removed-by-member' }, 'staging');
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    await userEvent.click(screen.getByRole('button', { name: 'Remove shot.png' }));
    const confirmation = await screen.findByRole('alertdialog', {
      name: 'Remove shot.png from this computer?',
    });
    expect(confirmation).toHaveAccessibleDescription(
      "This permanently deletes OpenKnowledge's copy of the file from this computer and takes it out of the pages you added it to.",
    );
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(host.removes).toEqual([]);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Remove shot.png' })).toHaveFocus(),
    );
  });

  test('a confirmed Remove deletes the local file, and the placeholder leaves with it', async () => {
    answerAsAnEmptyCloudBrain(host.endpoint, () => PIXEL_PNG);
    seedStatus(SHOT, { kind: 'held', reason: 'cloud-removed-by-member' }, 'staging');
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    await confirmRemove('shot.png');

    await waitFor(() => expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(host.removes).toEqual([SHOT]);
    expect(shownNotices()).toEqual([]);
  });

  test('Remove on a file a component prop names asks main to remove that file', async () => {
    seedStatus('docs/report.pdf', { kind: 'held', reason: 'cloud-removed-by-member' }, 'staging');
    renderWithI18n(<FileBlock src="/docs/report.pdf" />);
    await placeholderIn('failed');

    await confirmRemove('report.pdf');

    await waitFor(() => expect(host.removes).toEqual(['docs/report.pdf']));
    expect(shownNotices()).toEqual([]);
  });

  test('a refused Remove keeps the question open with the reason, and Remove can be pressed again', async () => {
    answerAsAnEmptyCloudBrain(host.endpoint, () => PIXEL_PNG);
    host.answerRemove({ ok: false, reason: 'disk' });
    seedStatus(SHOT, { kind: 'held', reason: 'cloud-removed-by-member' }, 'staging');
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    await confirmRemove('shot.png');

    const confirmation = screen.getByRole('alertdialog');
    const refusal = "Folder sync couldn't do that. Try again.";
    expect((await within(confirmation).findByRole('alert')).textContent).toBe(refusal);
    await waitFor(() => expect(shownNotices().map((notice) => notice.title)).toEqual([refusal]));
    expect(host.removes).toEqual([SHOT]);

    host.answerRemove({ ok: true });
    await userEvent.click(within(confirmation).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(screen.queryByTestId('asset-upload-placeholder')).toBeNull());
    expect(host.removes).toEqual([SHOT, SHOT]);
  });

  test('a Remove refused for a file Desktop does not recognize says so instead of asking to try again', async () => {
    host.answerRemove({ ok: false, reason: 'not-a-drop' });
    seedStatus(SHOT, { kind: 'held', reason: 'too-large' }, 'staging');
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    await confirmRemove('shot.png');

    expect((await screen.findByRole('alert')).textContent).toBe(
      "OpenKnowledge couldn't confirm this is the file it saved, so it wasn't removed.",
    );
  });

  test('a Remove refused after the upload started again still says why', async () => {
    const reply = Promise.withResolvers<{ ok: false; reason: 'disk' }>();
    const cloud = window.okDesktop?.cloud;
    assert(cloud);
    const removeAsset = vi.spyOn(cloud, 'removeAsset').mockReturnValue(reply.promise);
    seedStatus(SHOT, { kind: 'held', reason: 'lost-access' }, 'staging');
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');
    await confirmRemove('shot.png');

    act(() =>
      host.emit({ kind: 'status', root: 'staging', relPath: SHOT, status: { kind: 'retrying' } }),
    );
    await placeholderIn('retrying');
    reply.resolve({ ok: false, reason: 'disk' });

    expect((await screen.findByRole('alert')).textContent).toBe(
      "Folder sync couldn't do that. Try again.",
    );
    removeAsset.mockRestore();
  });

  test('while Desktop is removing the file the question stays open and busy, and a second press sends nothing', async () => {
    const reply = Promise.withResolvers<{ ok: true }>();
    const cloud = window.okDesktop?.cloud;
    assert(cloud);
    const removeAsset = vi.spyOn(cloud, 'removeAsset').mockReturnValue(reply.promise);
    seedStatus(SHOT, { kind: 'held', reason: 'cloud-removed-by-member' }, 'staging');
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    await confirmRemove('shot.png');
    const confirmation = screen.getByRole('alertdialog');
    const busy = within(confirmation).getByRole('button', { name: 'Removing' });
    expect(busy).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(busy);
    await userEvent.keyboard('{Escape}');
    expect(confirmation).toBeVisible();
    expect(removeAsset).toHaveBeenCalledTimes(1);

    reply.resolve({ ok: true });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    removeAsset.mockRestore();
  });

  test('a Remove refused because the file already finished uploading says it syncs normally and keeps it', async () => {
    host.answerRemove({ ok: false, reason: 'not-pending' });
    seedStatus(SHOT, { kind: 'held', reason: 'cloud-removed-by-member' }, 'staging');
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    await confirmRemove('shot.png');

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'info', title: 'This file is syncing normally again', description: null },
      ]),
    );
    expect(host.removes).toEqual([SHOT]);
  });

  test('Reveal in Finder reveals that file', async () => {
    seedStatus(SHOT, { kind: 'held', reason: 'too-large' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    fireEvent.click(screen.getByRole('button', { name: 'Reveal in Finder: shot.png' }));

    await waitFor(() => expect(host.reveals).toEqual([SHOT]));
    expect(shownNotices()).toEqual([]);
  });

  test('a Reveal in Finder the window refuses never mentions removing the file', async () => {
    host.answerReveal({ ok: false, reason: 'path-escape' });
    seedStatus(SHOT, { kind: 'held', reason: 'too-large' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    fireEvent.click(screen.getByRole('button', { name: 'Reveal in Finder: shot.png' }));

    await waitFor(() =>
      expect(shownNotices().map((notice) => notice.title)).toEqual([
        "Folder sync couldn't do that. Try again.",
      ]),
    );
  });

  test('Reveal in Finder on a file that is gone says so', async () => {
    host.answerReveal({ ok: false, reason: 'not-found' });
    seedStatus(SHOT, { kind: 'held', reason: 'too-large' });
    renderWithI18n(<BareImg src={`/${SHOT}`} />);
    await placeholderIn('failed');

    fireEvent.click(screen.getByRole('button', { name: 'Reveal in Finder: shot.png' }));

    await waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: 'This file is no longer in the synced folder', description: null },
      ]),
    );
  });
});

describe('several upload placeholders on one page name their file for screen readers', () => {
  test('two failed files are told apart by their status and by every action', async () => {
    host.seed([
      {
        kind: 'status',
        root: 'folder',
        relPath: 'docs/diagram.png',
        status: { kind: 'held', reason: 'name-refused' },
      },
      {
        kind: 'status',
        root: 'folder',
        relPath: 'notes/chart.png',
        status: { kind: 'held', reason: 'cloud-removed-by-member' },
      },
    ]);
    renderWithI18n(
      <>
        <BareImg src="/docs/diagram.png" />
        <BareImg src="/notes/chart.png" />
      </>,
    );

    const diagram = await screen.findByRole('status', {
      name: "Couldn't sync diagram.png",
    });
    const chart = screen.getByRole('status', {
      name: "Couldn't sync chart.png",
    });
    expect(
      within(diagram)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Reveal in Finder: diagram.png', 'Try again: diagram.png']);
    expect(
      within(chart)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Reveal in Finder: chart.png', 'Upload again: chart.png']);
    const ax = await exposedAccessibilityNodes();
    for (const [name, retry] of [
      ['diagram.png', 'Try again'],
      ['chart.png', 'Upload again'],
    ]) {
      expect(
        ax.filter((node) => node.role?.value === 'status').map((node) => node.name?.value),
      ).toContain(`Couldn't sync ${name}`);
      const buttons = ax
        .filter((node) => node.role?.value === 'button')
        .map((node) => node.name?.value);
      for (const label of [`Reveal in Finder: ${name}`, `${retry}: ${name}`])
        expect(buttons).toContain(label);
    }
    expect(
      within(diagram).getByRole('button', { name: 'Try again: diagram.png' }).textContent,
    ).toBe('Try again');

    fireEvent.click(screen.getByRole('button', { name: 'Reveal in Finder: chart.png' }));
    await waitFor(() => expect(host.reveals).toEqual(['notes/chart.png']));
  });

  test('every viewer names the file its placeholder stands for', async () => {
    host.seed(
      [
        'docs/shot.png',
        'docs/clip.mp4',
        'docs/talk.mp3',
        'docs/report.pdf',
        'docs/slides.pdf',
        'docs/brief.pdf',
      ].map((relPath) => ({
        kind: 'status' as const,
        root: 'folder' as const,
        relPath,
        status: { kind: 'waiting-for-connection' as const },
      })),
    );
    renderWithI18n(
      <>
        <BareImg src="/docs/shot.png" />
        <Video src="/docs/clip.mp4" />
        <Audio src="/docs/talk.mp3" />
        <FileBlock src="/docs/report.pdf" />
        <Pdf src="/docs/slides.pdf" />
        <AssetPreview assetPath="docs/brief.pdf" mediaKind="pdf" />
      </>,
    );

    await waitFor(() =>
      expect(
        screen
          .getAllByTestId('asset-upload-placeholder')
          .map((node) => node.getAttribute('role') === 'status' && node.getAttribute('aria-label')),
      ).toEqual(
        ['shot.png', 'clip.mp4', 'talk.mp3', 'report.pdf', 'slides.pdf', 'brief.pdf'].map(
          (name) => `${name}, Waiting to upload`,
        ),
      ),
    );
  });
});

expectPageListDoublesToConform('useOptionalPageList');
