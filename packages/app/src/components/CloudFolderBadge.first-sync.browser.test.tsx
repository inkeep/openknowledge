import type { CloudFolderState } from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cloudFolderStateIsRead, getCloudFolderState } from '@/lib/cloud-folder-state';
import { FIRST_SYNC_SETTLE_MS } from '@/lib/first-folder-sync';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  BRAIN_URL,
  type Bridge,
  folderState,
  installDesktop,
  renderBadge,
  renderFolderSync,
  uninstallDesktop,
} from './CloudFolderBadge.test-helper';
import { CloudFolderFirstSyncRecorder } from './CloudFolderFirstSyncRecorder';

afterEach(() => {
  uninstallDesktop();
});

function firstSync(overrides: Partial<CloudFolderState>): CloudFolderState {
  return folderState({ lastSyncedAt: null, ...overrides });
}

function push(bridge: Bridge, state: CloudFolderState): void {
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

describe('the header during the first sync of a folder', () => {
  test('shows progress, then done once the folder has stayed in sync, until the person moves on from it', async () => {
    useHeaderClock();
    const bridge = installDesktop(
      firstSync({ phase: 'starting', progress: { done: 3, total: 10 } }),
    );
    renderBadge();
    await readUnderHeaderClock();
    expect(header()).toBe('Folder sync: Checking 3 of 10');

    push(bridge, firstSync({ phase: 'syncing', pending: 7 }));
    expect(header()).toBe('Folder sync: Syncing 7');

    push(bridge, folderState({ lastSyncedAt: Date.now() }));
    expect(header()).toBeNull();
    settle();
    expect(header()).toBe('Folder sync: In sync');
    vi.useRealTimers();

    const done = screen.getByRole('button', { name: 'Folder sync: In sync' });
    await userEvent.click(done);
    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toMatch(/^In sync · /);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(done));

    push(bridge, folderState({ phase: 'syncing', pending: 3 }));
    await stateRead('syncing');
    expect(screen.getByTestId('cloud-folder-badge')).toBe(done);
    expect(document.activeElement).toBe(done);

    await userEvent.tab();
    await badgeGone();

    push(bridge, folderState());
    await stateRead('up-to-date');
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
  });

  test('once the first sync is done, a routine sync stays out of the header even before anyone has looked', async () => {
    useHeaderClock();
    const bridge = installDesktop(firstSync({ phase: 'syncing', pending: 2 }));
    renderBadge();
    await readUnderHeaderClock();
    expect(header()).toBe('Folder sync: Syncing 2');

    push(bridge, folderState({ lastSyncedAt: Date.now() }));
    settle();
    expect(header()).toBe('Folder sync: In sync');

    push(bridge, folderState({ phase: 'syncing', pending: 1 }));
    expect(header()).toBeNull();
    push(bridge, folderState());
    expect(header()).toBe('Folder sync: In sync');
  });

  test('stays out of the header during a routine sync of a folder that has synced before', async () => {
    installDesktop(folderState({ phase: 'syncing', pending: 3 }));
    renderBadge();
    await stateRead('syncing');
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
  });

  test('a first sync that finishes while the badge is not mounted still shows done once it is', async () => {
    useHeaderClock();
    const bridge = installDesktop(firstSync({ phase: 'syncing', pending: 2 }));
    const recorder = renderWithI18n(<CloudFolderFirstSyncRecorder />);
    await readUnderHeaderClock();
    push(bridge, folderState({ lastSyncedAt: Date.now() }));
    settle();
    recorder.unmount();
    vi.useRealTimers();

    renderBadge();
    expect((await screen.findByRole('button', { name: 'Folder sync: In sync' })).textContent).toBe(
      'In sync',
    );
  });
});

describe('the Folder sync settings row during the first sync of a folder', () => {
  test('reads the count while it runs and says all files synced once it finishes, without consuming the header badge', async () => {
    useHeaderClock();
    const bridge = installDesktop(
      firstSync({ phase: 'downloading', progress: { done: 3, total: 10 } }),
    );
    renderFolderSync();
    await readUnderHeaderClock();
    for (let flush = 0; flush < 20 && row() === null; flush += 1) {
      await act(async () => {});
    }
    expect(row()).toBe('3 of 10 files available');

    push(bridge, folderState({ lastSyncedAt: Date.now() }));
    expect(row()).toBe('In sync');
    settle();
    expect(row()).toBe('In sync · All files synced');
    await act(async () => {});
    expect(header()).toBe('Folder sync: In sync');
  });

  test('reads plain In sync for a folder that has synced before', async () => {
    installDesktop(folderState());
    renderFolderSync({ badge: false });

    await waitFor(() => expect(row()).toBe('In sync'));
  });
});
