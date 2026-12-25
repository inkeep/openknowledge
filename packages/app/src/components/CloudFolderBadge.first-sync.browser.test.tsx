import type {
  CloudFolderState,
  CloudFolderTransfer,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  dismissCloudFolderIncident,
  restoreCloudFolderIncident,
} from '@/lib/cloud-folder-dismissals';
import { cloudFolderStateIsRead, getCloudFolderState } from '@/lib/cloud-folder-state';
import { FIRST_SYNC_SETTLE_MS } from '@/lib/first-folder-sync';
import {
  activityRow,
  BRAIN_URL,
  type Bridge,
  folderState,
  installDesktop,
  openBadge,
  renderBadge,
  renderFolderSync,
  stuckDoc,
  uninstallDesktop,
} from './CloudFolderBadge.test-helper';

afterEach(() => {
  uninstallDesktop();
});

function firstSync(overrides: Partial<CloudFolderState>): CloudFolderState {
  return folderState({ lastSyncedAt: null, ...overrides });
}

function push(bridge: Bridge, state: CloudFolderState | null): void {
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state }));
}

async function stateRead(phase: CloudFolderState['phase']): Promise<void> {
  await waitFor(() => expect(getCloudFolderState(BRAIN_URL)?.phase).toBe(phase));
  await act(async () => {});
}

async function badgeGone(): Promise<void> {
  await waitFor(() => expect(screen.queryByTestId('cloud-folder-badge')).toBeNull());
}

function useHeaderClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

async function readUnderHeaderClock(): Promise<void> {
  for (let flush = 0; flush < 20 && !cloudFolderStateIsRead(BRAIN_URL); flush += 1) {
    await act(async () => {});
  }
  expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(true);
}

function settle(): void {
  act(() => vi.advanceTimersByTime(FIRST_SYNC_SETTLE_MS));
}

function header(): string | null {
  return screen.queryByTestId('cloud-folder-badge')?.getAttribute('aria-label') ?? null;
}

function row(): string | null {
  return screen.queryByTestId('folder-sync-status')?.textContent ?? null;
}

function transfer(
  direction: CloudFolderTransfer['direction'],
  documents: number,
  assets: number,
): CloudFolderTransfer {
  return {
    direction,
    documents: { done: documents, total: 2830 },
    assets: { done: assets, total: 2412 },
  };
}

const NOTHING: CloudFolderTransfer = {
  direction: 'both',
  documents: { done: 0, total: 0 },
  assets: { done: 0, total: 0 },
};

function uploading(documents: number, assets: number): CloudFolderState {
  return firstSync({ phase: 'downloading', transfer: transfer('upload', documents, assets) });
}

function finished(overrides: Partial<CloudFolderState> = {}): CloudFolderState {
  return folderState({
    lastSyncedAt: Date.now(),
    transfer: transfer('upload', 2830, 2412),
    ...overrides,
  });
}

describe('the header during the first sync of a folder', () => {
  test('shows an icon with no words, and the popover counts documents and assets apart', async () => {
    installDesktop(uploading(2830, 1028));
    renderBadge();
    const trigger = await screen.findByRole('button', { name: 'Folder sync: Uploading' });
    expect(trigger.textContent).toBe('');

    await userEvent.click(trigger);
    expect((await screen.findByTestId('folder-sync-progress')).textContent).toContain(
      'All 2,830 uploaded',
    );
    expect(screen.getByRole('progressbar', { name: 'Assets' })).toHaveAttribute(
      'aria-valuenow',
      '42',
    );
    expect(screen.queryByRole('progressbar', { name: 'Documents' })).toBeNull();
    expect(screen.getByText('1,028 of 2,412 uploaded')).toBeVisible();
  });

  test.each([
    ['download', '1,204 of 2,830 downloaded', '312 of 2,412 downloaded'],
    ['both', '1,204 of 2,830 synced', '312 of 2,412 synced'],
  ] as const)('words a %s transfer as one', async (direction, documents, assets) => {
    installDesktop(firstSync({ phase: 'downloading', transfer: transfer(direction, 1204, 312) }));
    renderBadge();
    await openBadge();
    expect(await screen.findByText(documents)).toBeVisible();
    expect(screen.getByText(assets)).toBeVisible();
  });

  test('a kind with no files has no row', async () => {
    installDesktop(
      firstSync({
        phase: 'downloading',
        transfer: {
          direction: 'upload',
          documents: { done: 1, total: 4 },
          assets: { done: 0, total: 0 },
        },
      }),
    );
    renderBadge();
    await openBadge();
    expect(await screen.findByText('1 of 4 uploaded')).toBeVisible();
    expect(screen.queryByText('Assets')).toBeNull();
  });

  test('says it is checking once every file is transferred, and finding files before any are counted', async () => {
    const bridge = installDesktop(firstSync({ phase: 'starting' }));
    renderBadge();
    await openBadge();
    expect(await screen.findByRole('progressbar', { name: 'Finding files' })).toBeVisible();
    expect(screen.getByText('Counting what needs to sync')).toBeVisible();

    push(bridge, firstSync({ phase: 'downloading', transfer: transfer('upload', 2830, 2412) }));
    expect(await screen.findByRole('progressbar', { name: 'Checking files' })).toBeVisible();
    expect(screen.getByText('Making sure this folder and the cloud match')).toBeVisible();
    expect(screen.queryByText('Documents')).toBeNull();
  });

  test('stays while offline partway through, with the counts it reached', async () => {
    installDesktop(
      firstSync({
        phase: 'offline',
        reachable: false,
        transfer: transfer('upload', 2830, 1028),
      }),
    );
    renderBadge();
    await userEvent.click(await screen.findByRole('button', { name: 'Folder sync: Offline' }));
    expect(await screen.findByText('Offline. Resumes when you reconnect.')).toBeVisible();
    expect(screen.getByText('1,028 of 2,412 uploaded')).toBeVisible();
  });

  test('says under the counts that a held file needs the person', async () => {
    installDesktop({ ...uploading(2830, 1028), phase: 'syncing', stuck: [stuckDoc()] });
    renderBadge();
    await openBadge();
    await screen.findByText('1,028 of 2,412 uploaded');
    expect(screen.getByTestId('cloud-folder-needs-you').textContent).toBe('1 file needs you');
  });

  test('a possible lost edits warning stays in sight beside a held file', async () => {
    const loss = activityRow({ path: '', kind: 'info', reason: 'unsaved-edits-may-be-lost' });
    installDesktop({
      ...uploading(2830, 1028),
      phase: 'syncing',
      stuck: [stuckDoc()],
      activity: [loss],
    });
    renderBadge();
    await openBadge();
    await screen.findByText('1,028 of 2,412 uploaded');
    expect(screen.getByTestId('cloud-folder-needs-you').textContent).toContain(
      'Some unsaved edits may have been lost',
    );
    expect(screen.getByTestId('cloud-folder-attention-file')).toBeVisible();
  });

  test('leaves the header as soon as the folder is in sync', async () => {
    const bridge = installDesktop(uploading(2830, 1028));
    renderBadge();
    await screen.findByRole('button', { name: 'Folder sync: Uploading' });
    push(bridge, finished());
    await badgeGone();
  });

  test('an open popover shows both rows finished, then the button goes when it closes', async () => {
    const bridge = installDesktop(uploading(2830, 1028));
    renderBadge();
    await openBadge();
    await screen.findByText('1,028 of 2,412 uploaded');

    push(bridge, finished());
    const done = await screen.findByTestId('folder-sync-finished');
    expect(done.textContent).toBe('DocumentsAll 2,830 uploadedAssetsAll 2,412 uploaded');
    expect(header()).toBe('Folder sync: In sync');

    await userEvent.click(document.body);
    await badgeGone();
  });

  test('closing a finished popover with Escape keeps the button until focus leaves it', async () => {
    const bridge = installDesktop(uploading(2830, 1028));
    renderBadge();
    await openBadge();
    push(bridge, finished());
    await screen.findByTestId('folder-sync-finished');
    await waitFor(() =>
      expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true),
    );

    await userEvent.keyboard('{Escape}');
    const trigger = screen.getByTestId('cloud-folder-badge');
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    await userEvent.tab();
    await badgeGone();
  });

  test.each([
    { when: 'the upload', state: uploading(2830, 1028) },
    { when: 'a pause', state: firstSync({ phase: 'paused', pauseReason: 'signed-out' }) },
  ])(
    'keeps the button that got the keyboard during $when until focus leaves it, also while another window is in front',
    async ({ state }) => {
      const bridge = installDesktop(state);
      renderBadge();
      const trigger = await screen.findByTestId('cloud-folder-badge');
      act(() => trigger.focus());
      push(bridge, uploading(2830, 1028));
      await screen.findByRole('button', { name: 'Folder sync: Uploading' });
      fireEvent.focusOut(trigger);

      push(bridge, finished());
      await screen.findByRole('button', { name: 'Folder sync: In sync' });
      expect(document.activeElement).toBe(trigger);
      await userEvent.tab();
      await badgeGone();
    },
  );

  test('tells a screen reader when it goes on to checking and when it is done, and nothing about a later sync', async () => {
    useHeaderClock();
    const bridge = installDesktop(uploading(2830, 1028));
    renderBadge();
    await readUnderHeaderClock();
    const said = () => screen.getByTestId('first-sync-announcement').textContent;
    expect(said()).toBe('');

    push(bridge, uploading(2830, 2412));
    expect(said()).toBe('Folder sync: Checking files');
    push(bridge, finished());
    expect(said()).toBe('');
    settle();
    expect(said()).toBe('Folder sync: In sync');

    push(bridge, folderState({ phase: 'syncing', pending: 1 }));
    expect(said()).toBe('');
    push(bridge, folderState());
    expect(said()).toBe('');
  });

  test('tells a screen reader about the step on screen also beside a file that the person dismissed', async () => {
    useHeaderClock();
    const file = stuckDoc();
    const bridge = installDesktop({ ...uploading(2830, 1028), stuck: [file] });
    renderBadge();
    await readUnderHeaderClock();
    onTestFinished(() => restoreCloudFolderIncident(BRAIN_URL, file.incidentId));
    act(() => dismissCloudFolderIncident(BRAIN_URL, file.incidentId));
    push(bridge, {
      ...uploading(2830, 2412),
      phase: 'needs-attention',
      pending: 1,
      stuck: [file],
    });
    expect(header()).toBe('Folder sync: Checking files');
    expect(screen.getByTestId('first-sync-announcement').textContent).toBe(
      'Folder sync: Checking files',
    );
  });

  test('says once that a first sync without files is done, also when a page changes right after it', async () => {
    useHeaderClock();
    const bridge = installDesktop(firstSync({ phase: 'downloading', transfer: NOTHING }));
    renderBadge();
    await readUnderHeaderClock();
    const said = () => screen.getByTestId('first-sync-announcement').textContent;

    push(bridge, finished({ transfer: NOTHING }));
    expect(said()).toBe('');
    push(bridge, folderState({ phase: 'syncing', pending: 1 }));
    push(bridge, finished({ transfer: NOTHING }));
    expect(said()).toBe('');
    settle();
    expect(said()).toBe('Folder sync: In sync');
  });

  test('a popover opened while the first sync is paused stays open once it resumes and finishes', async () => {
    const bridge = installDesktop(firstSync({ phase: 'paused', pauseReason: 'signed-out' }));
    renderBadge();
    await openBadge();
    push(bridge, uploading(2830, 1028));
    await screen.findByText('1,028 of 2,412 uploaded');

    push(bridge, finished());
    expect(await screen.findByTestId('folder-sync-finished')).toBeVisible();
  });

  test('a file notice waiting when the sync finishes leaves the finished counts in the open popover', async () => {
    const bridge = installDesktop(uploading(2830, 1028));
    renderBadge();
    await openBadge();
    push(
      bridge,
      finished({
        unseen: 1,
        activity: [activityRow({ kind: 'info', reason: 'asset-kept-both', unseen: true })],
      }),
    );
    expect((await screen.findByTestId('folder-sync-finished')).textContent).toContain(
      'All 2,830 uploaded',
    );
    expect(screen.getByTestId('cloud-folder-needs-you')).toBeVisible();
  });

  test('a finished first sync that had no files says In sync in the open popover', async () => {
    const bridge = installDesktop(firstSync({ phase: 'downloading', transfer: NOTHING }));
    renderBadge();
    await openBadge();
    push(bridge, finished({ transfer: NOTHING }));
    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toContain('In sync');
  });

  test('unlinking with the popover open forgets it, so linking the same folder again leaves no button once in sync', async () => {
    const bridge = installDesktop(uploading(2830, 1028));
    renderBadge();
    await openBadge();
    push(bridge, null);
    await badgeGone();

    push(bridge, uploading(0, 0));
    await screen.findByRole('button', { name: 'Folder sync: Uploading' });
    push(bridge, finished());
    await badgeGone();
  });

  test('a routine sync stays out of the header once the first one has settled', async () => {
    useHeaderClock();
    const bridge = installDesktop(uploading(0, 0));
    renderBadge();
    await readUnderHeaderClock();
    expect(header()).toBe('Folder sync: Uploading');

    push(bridge, finished());
    settle();
    push(bridge, folderState({ phase: 'syncing', pending: 1 }));
    expect(header()).toBeNull();
  });

  test('stays out of the header during a routine sync of a folder that has synced before', async () => {
    installDesktop(folderState({ phase: 'syncing', pending: 3 }));
    renderBadge();
    await stateRead('syncing');
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
  });
});

describe('the Folder sync settings row during the first sync of a folder', () => {
  test('counts documents and assets while it runs, then shows only the folder path once in sync', async () => {
    const bridge = installDesktop(uploading(2830, 1028));
    renderFolderSync({ badge: false });
    expect(await screen.findByText('1,028 of 2,412 uploaded')).toBeVisible();
    expect(row()).toBeNull();

    push(bridge, finished());
    await waitFor(() => expect(screen.queryByTestId('folder-sync-progress')).toBeNull());
    expect(screen.getByTestId('folder-sync-path')).toBeVisible();
    expect(row()).toBeNull();
  });

  test.each(['syncing', 'downloading'] as const)(
    'a routine sync that is %s shows no status line or progress',
    async (phase) => {
      installDesktop(folderState({ phase, pending: 3 }));
      renderFolderSync({ badge: false });
      await screen.findByTestId('folder-sync-path');
      expect(row()).toBeNull();
      expect(screen.queryByTestId('folder-sync-progress')).toBeNull();
    },
  );
});
