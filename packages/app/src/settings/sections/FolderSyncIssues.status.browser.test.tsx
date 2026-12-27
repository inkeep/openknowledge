import {
  type CloudFolderSafety,
  type CloudFolderSettling,
  type CloudFolderState,
  RESIDENT_LIMIT_DETAIL,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  activityRow,
  BRAIN_URL,
  type Bridge,
  folderState,
  installDesktop,
  LEGACY_RECOVERY,
  openBadge,
  renderFolderSync,
  stuckDoc,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';

const LOSS_COPY =
  'Some unsaved edits may have been lost because folder sync quit before it could save them. Check your recent changes in this folder';

afterEach(() => {
  uninstallDesktop();
});

function report(bridge: Bridge, state: CloudFolderState): void {
  act(() => bridge.emit({ projectUrl: BRAIN_URL, state }));
}

function readyPhase(phase: CloudFolderSafety['phase']): CloudFolderSafety {
  return { bindingId: 'binding-1', generation: 3, phase, holds: [], rescanRequired: false };
}

describe('Folder sync settings: the status under the folder path', () => {
  test('a wait says since when, then names the path still changing, in one line that keeps its full text when cut short', async () => {
    const waiting = (activePath: CloudFolderSettling['activePath']) =>
      folderState({
        phase: 'syncing',
        pending: 2,
        safety: {
          ...readyPhase('settling'),
          settling: {
            phase: 'settling',
            generation: 2,
            outboundOpen: false,
            waitingSinceMs: 1,
            activePath,
            pendingRelevance: 1,
            rescanRequired: false,
            hintCount: 1,
          },
        },
      });
    const bridge = installDesktop(waiting(null));
    renderFolderSync({ badge: false });

    const status = await screen.findByTestId('folder-sync-status');
    expect(status.textContent).toMatch(/^Waiting for changes to finish · Waiting since \S/);
    report(bridge, waiting('notes/busy\u202egpj.md'));
    expect(status.textContent).toBe(
      'Waiting for changes to finish · Still changing: notes/busy\\u202egpj.md',
    );
    expect(status.title).toBe(status.textContent);
    expect(getComputedStyle(status).textOverflow).toBe('ellipsis');
    expect(screen.getAllByText(/Waiting for (local )?changes to finish/)).toHaveLength(1);
  });

  test('files waiting for the cloud to open them read as waiting, not as being fixed, in the header and on the page', async () => {
    const recovering = (path: string, detail: string) =>
      stuckDoc({
        incidentId: `incident ${path}`,
        documentPath: path,
        relPath: path,
        reason: 'unreachable',
        owner: 'system',
        shape: null,
        detail,
      });
    const waiting = recovering('notes/itinerary.md', RESIDENT_LIMIT_DETAIL);
    const retrying = recovering('notes/checklist.md', 'socket hang up');
    const notice = activityRow({ kind: 'info', reason: 'asset-kept-both', unseen: true });
    const repairing = (stuck: CloudFolderState['stuck']) =>
      folderState({ phase: 'repairing', stuck, unseen: 1, activity: [notice] });
    const bridge = installDesktop(repairing([waiting, retrying]));
    renderFolderSync({ at: 'editor' });
    await openBadge();
    const line = await screen.findByTestId('cloud-folder-phase');
    expect(line.textContent).toBe('Retrying sync for 2 files');
    report(bridge, repairing([waiting]));
    expect(line.textContent).toBe('Waiting for the cloud to open 1 document');

    await userEvent.click(screen.getByRole('link', { name: 'Folder settings' }));
    expect((await screen.findByTestId('folder-sync-status')).textContent).toBe(
      'Waiting for the cloud to open more documents',
    );
    expect(screen.getByTestId('cloud-folder-stuck-reason').textContent).toBe('Waiting to sync');
  });

  test('the outcome of applied changes shows beside the reason sync is paused, and stays once nothing holds sync', async () => {
    const applied = { refused: 1, checking: 1, notAttempted: 4, interrupted: true };
    const bridge = installDesktop(
      folderState({
        phase: 'paused',
        safety: {
          ...readyPhase('paused'),
          holds: [{ kind: 'outcome-checking', since: 1, detail: {} }],
          pendingOutcomeCount: 1,
          outcomes: { applied: 3, ...applied },
        },
      }),
    );
    renderFolderSync({ badge: false });

    const outcomes = await screen.findByTestId('cloud-folder-outcomes');
    expect(outcomes.textContent).toMatch(/^Checking whether 1 change was applied/);
    expect(screen.getByTestId('cloud-folder-safety')).toBeVisible();

    report(
      bridge,
      folderState({
        safety: { ...readyPhase('ready'), outcomes: { applied: 2, ...applied, checking: 0 } },
      }),
    );
    expect(within(outcomes).getByTestId('cloud-folder-outcome-applied').textContent).toBe(
      'Applied2',
    );
    expect(within(outcomes).getByTestId('cloud-folder-outcomes-interrupted')).toBeVisible();
    expect(screen.queryByTestId('cloud-folder-safety')).toBeNull();
  });

  test.each([
    { folder: 'no reviewed changes', outcomes: null },
    {
      folder: 'the counts of an earlier review on the page',
      outcomes: { applied: 3, refused: 0, checking: 0, notAttempted: 0, interrupted: false },
    },
  ])(
    'with $folder, uploads that wait for their answers move nothing, and only a result that is unknown is announced',
    async ({ outcomes }) => {
      const sent = (unanswered: number, unknown: number) =>
        folderState({
          phase: 'starting',
          safety: {
            ...readyPhase('ready'),
            pendingOutcomeCount: unanswered,
            unknownOutcomeCount: unknown,
            outcomes,
          },
        });
      const checking = () => screen.queryByTestId('cloud-folder-outcomes-checking');
      const bridge = installDesktop(sent(0, 0));
      renderFolderSync({ badge: false });
      await screen.findByTestId('folder-sync-path');
      let changes = 0;
      const observer = new MutationObserver((records) => {
        changes += records.length;
      });
      observer.observe(screen.getByRole('region', { name: 'Folder sync' }), {
        childList: true,
        characterData: true,
        subtree: true,
      });

      for (const unanswered of [48, 0, 4, 0, 1]) {
        report(bridge, sent(unanswered, 0));
        expect(checking()).toBeNull();
      }
      changes += observer.takeRecords().length;
      expect(changes).toBe(0);

      for (const unanswered of [1, 49]) {
        report(bridge, sent(unanswered, 1));
        expect(checking()?.textContent).toBe('Checking whether 1 change was applied');
      }
      changes += observer.takeRecords().length;
      observer.disconnect();
      expect(changes).toBeGreaterThan(0);
      expect(screen.getAllByRole('status')).toContain(screen.getByTestId('cloud-folder-outcomes'));
      expect(screen.queryByText(/^Not applied because/)).toBeNull();
      report(bridge, sent(0, 0));
      expect(checking()).toBeNull();
    },
  );
});

describe('Folder sync settings: repairing and restarting folder sync', () => {
  test('Repair folder sync asks first, and a refused repair says why in our own words', async () => {
    const bridge = installDesktop(folderState(LEGACY_RECOVERY));
    bridge.repairFolder.mockResolvedValue({ ok: false, reason: 'busy', message: 'lock held' });
    renderFolderSync({ badge: false });

    const repair = { name: 'Repair folder sync' };
    await userEvent.click(await screen.findByRole('button', repair));
    expect(screen.getByTestId('cloud-folder-repair-confirm-text').textContent).toContain(
      'Rescans the folder and reconnects every file that isn',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(bridge.repairFolder).not.toHaveBeenCalled();
    expect(screen.queryByTestId('cloud-folder-outdated-host')).toBeNull();

    await userEvent.click(screen.getByRole('button', repair));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(bridge.repairFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Folder sync is busy. Try again in a moment.',
    );
    expect(document.body.textContent).not.toContain('lock held');
  });

  const WAITING = folderState({
    phase: 'paused',
    pauseReason: 'locked',
    startRetry: 'waiting',
    restartable: false,
  });
  const RETRY_STARTING = folderState({
    phase: 'starting',
    startRetry: 'starting',
    restartable: false,
  });
  const STARTED = folderState({ phase: 'starting', startRetry: null, restartable: false });
  const announced = () => screen.getByTestId('cloud-folder-start-retry-status').textContent;

  test('Retry now keeps focus while the attempt starts, ignores a second press, and comes back if it fails', async () => {
    const bridge = installDesktop(WAITING);
    renderFolderSync({ badge: false });
    const button = await screen.findByRole('button', { name: 'Retry now' });
    expect(screen.getByTestId('cloud-folder-retrying-hint').textContent).toBe(
      'OpenKnowledge keeps trying on its own',
    );
    await userEvent.click(button);
    expect(bridge.retryFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);

    report(bridge, RETRY_STARTING);
    expect(button).toHaveFocus();
    expect(button.textContent).toBe('Retrying');
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(announced()).toBe('Trying again now');
    await userEvent.keyboard('{Enter}');
    expect(bridge.retryFolder).toHaveBeenCalledTimes(1);

    report(bridge, WAITING);
    expect(button).toHaveFocus();
    expect(button.textContent).toBe('Retry now');
    expect(announced()).toBe('OpenKnowledge keeps trying on its own');
  });

  test('Folder sync started again is said only after a retry that worked, with focus on Change folder', async () => {
    const bridge = installDesktop(STARTED);
    renderFolderSync({ badge: false });
    await screen.findByTestId('folder-sync-path');
    expect(announced()).toBe('');

    report(bridge, WAITING);
    screen.getByRole('button', { name: 'Retry now' }).focus();
    report(bridge, RETRY_STARTING);
    report(bridge, STARTED);
    expect(announced()).toBe('Folder sync started again');
    expect(screen.queryByTestId('cloud-folder-retry')).toBeNull();
    expect(screen.getByRole('button', { name: 'Change folder' })).toHaveFocus();
    report(bridge, folderState({ startRetry: null }));
    expect(announced()).toBe('Folder sync started again');
    report(bridge, folderState({ phase: 'offline', startRetry: null, reachable: false }));
    expect(announced()).toBe('');

    report(bridge, RETRY_STARTING);
    report(bridge, folderState({ phase: 'paused', pauseReason: 'auth', startRetry: null }));
    expect(announced()).toBe('');

    report(bridge, folderState({ phase: 'error', startRetry: 'stopped', restartable: true }));
    expect(announced()).toBe('Could not sync, and automatic retries stopped');
    expect(screen.getByRole('button', { name: 'Restart folder sync' })).toBeVisible();
  });

  test('a retry that succeeds after the person moved focus away from Retry now leaves focus where they put it', async () => {
    const bridge = installDesktop(WAITING);
    renderFolderSync({ badge: false });
    (await screen.findByRole('button', { name: 'Retry now' })).focus();
    const stop = screen.getByRole('button', { name: 'Stop syncing' });
    stop.focus();
    report(bridge, STARTED);

    expect(screen.queryByTestId('cloud-folder-retry')).toBeNull();
    expect(stop).toHaveFocus();
  });
});

describe('Folder sync settings: possible lost edits', () => {
  const LOSS_ROW = activityRow({
    id: 'a0',
    path: '',
    kind: 'info',
    reason: 'unsaved-edits-may-be-lost',
    unseen: true,
  });
  const newerRows = Array.from({ length: 25 }, (_, index) =>
    activityRow({ id: `a${index + 1}`, kind: 'info', reason: 'asset-kept-both' }),
  );

  test('a loss notice behind many newer rows stays above files and notices, unseen, through a new notice and the next visit', async () => {
    const state = folderState({
      phase: 'needs-attention',
      unseen: 1,
      activity: [...newerRows, LOSS_ROW],
      stuck: [stuckDoc()],
    });
    const bridge = installDesktop(state);
    const view = renderFolderSync({ badge: false });

    const notice = await screen.findByTestId('cloud-folder-loss-notice');
    expect(notice.textContent).toContain(LOSS_COPY);
    const list = screen.getByTestId('cloud-folder-notices');
    expect(list.textContent).not.toContain(LOSS_COPY);
    for (const later of [screen.getByTestId('cloud-folder-stuck'), list])
      expect(notice.compareDocumentPosition(later)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    await act(async () => {});
    expect(bridge.markFolderSeen).not.toHaveBeenCalled();

    const arrived = activityRow({ id: 'a99', kind: 'info', reason: 'asset-trashed', unseen: true });
    report(bridge, { ...state, unseen: 2, activity: [arrived, ...state.activity] });
    await vi.waitFor(() => expect(bridge.markFolderSeen).toHaveBeenCalledTimes(1));
    expect(notice).toBeVisible();

    view.unmount();
    renderFolderSync({ badge: false });
    expect((await screen.findByTestId('cloud-folder-loss-notice')).textContent).toContain(
      LOSS_COPY,
    );
  });

  test('a loss notice that arrives is announced, survives a Dismiss the host refuses, and leaves with focus on Change folder', async () => {
    const bridge = installDesktop(folderState());
    bridge.dismissFolderActivity.mockRejectedValueOnce(new Error('relay unavailable'));
    renderFolderSync({ badge: false });
    await screen.findByTestId('folder-sync-path');
    const announcement = screen.getByTestId('folder-sync-loss-announcement');
    expect(announcement).toHaveRole('status');
    expect(announcement.textContent).toBe('');

    report(bridge, folderState({ unseen: 1, activity: [LOSS_ROW] }));
    expect(screen.getByTestId('folder-sync-loss-announcement')).toBe(announcement);
    expect(announcement.textContent).toBe(LOSS_COPY);

    const dismiss = screen.getByRole('button', { name: 'Dismiss the notice about unsaved edits' });
    await userEvent.click(dismiss);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Could not dismiss the notice. Try again.',
    );
    expect(screen.getByTestId('cloud-folder-loss-notice').textContent).toContain(LOSS_COPY);

    await userEvent.click(dismiss);
    const asked = [{ projectUrl: BRAIN_URL, rowId: 'a0' }];
    expect(bridge.dismissFolderActivity.mock.calls).toEqual([asked, asked]);
    report(bridge, folderState());
    expect(screen.queryByTestId('cloud-folder-loss-notice')).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Change folder' })).toHaveFocus(),
    );
  });
});
