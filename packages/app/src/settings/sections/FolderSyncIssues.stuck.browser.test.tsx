import {
  type CloudAssetStatusEntry,
  type CloudFolderCommandResult,
  type CloudFolderStuckDoc,
  type CloudFolderStuckReason,
  type CloudFolderUploadRecheckOutcome,
  carriedHoldDetail,
  REJECTED_ATTACHMENT_CHANGE_DETAIL,
  REJECTED_NEW_ATTACHMENT_DETAIL,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { createBrowserHistory } from '@tanstack/react-router';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import {
  activityRow,
  BRAIN_URL,
  folderState,
  inFolderSyncSettings,
  installDesktop,
  LEGACY_RECOVERY,
  openBadge,
  renderFolderSync,
  SETTINGS_PATH,
  stuckDoc,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { currentRoute, subscribeRoute } from '@/lib/app-route';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import {
  dismissCloudFolderIncident,
  dismissedCloudFolderIncidents,
} from '@/lib/cloud-folder-dismissals';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { takeReportBugPrefill } from '@/lib/report-bug-prefill';
import { hasActiveNotices, toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

const shownNotices = vi.hoisted(() => [] as import('@/lib/toast').Notice[]);

vi.mock(import('@/lib/toast'), async (load) => {
  const actual = await load();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show(notice) {
        shownNotices.push(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  uninstallDesktop();
  toast.clearAll();
  shownNotices.length = 0;
});

function heldFile(
  relPath: string,
  reason: CloudFolderStuckReason,
  overrides: Partial<CloudFolderStuckDoc> = {},
): CloudFolderStuckDoc {
  return stuckDoc({
    incidentId: `incident ${relPath}`,
    documentPath: `asset:${relPath}`,
    relPath,
    reason,
    shape: null,
    ...overrides,
  });
}

function heldStatus(relPath: string, reason: CloudFolderStuckReason): CloudAssetStatusEntry {
  return { kind: 'status', relPath, root: 'folder', status: { kind: 'held', reason } };
}

function recovery(
  overrides: Partial<NonNullable<CloudFolderStuckDoc['recovery']>> = {},
): NonNullable<CloudFolderStuckDoc['recovery']> {
  return {
    lifecycle: 'scheduled',
    stage: 'ordinary',
    stop: null,
    identityUncertain: false,
    maxAttempts: 6,
    deadlineAt: Date.UTC(2026, 11, 1, 9, 30),
    ...overrides,
  };
}

const STOPPED = { lifecycle: 'exhausted', stop: 'attempts' } as const;

function machineDoc(
  relPath: string,
  recovering: Partial<NonNullable<CloudFolderStuckDoc['recovery']>>,
  overrides: Partial<CloudFolderStuckDoc> = {},
): CloudFolderStuckDoc {
  return heldFile(relPath, 'internal', {
    owner: 'system',
    attempts: 6,
    recovery: recovery(recovering),
    ...overrides,
  });
}

function rowOf(relPath: string): HTMLElement {
  const row = screen
    .getAllByTestId('cloud-folder-stuck-row')
    .find((item) => within(item).getByTestId('cloud-folder-stuck-path').textContent === relPath);
  if (row === undefined) throw new Error(`no row for ${relPath}`);
  return row;
}

function offered(row: HTMLElement): (string | null)[] {
  return Array.from(
    row.querySelectorAll('a, button'),
    (control) => control.getAttribute('aria-label')?.replace(/ for .*$/, '') ?? control.textContent,
  );
}

async function press(name: string): Promise<void> {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
}

function listedItems(list: HTMLElement): string[][] {
  return Array.from(list.querySelectorAll<HTMLElement>(':scope > li'), (item) =>
    item.dataset.testid === 'cloud-folder-stuck-group'
      ? [
          'group',
          within(item).getByTestId('cloud-folder-stuck-group-folder').textContent,
          within(item).getByTestId('cloud-folder-stuck-group-count').textContent,
          within(item).getByTestId('cloud-folder-stuck-group-reason').textContent,
        ]
      : ['row', within(item).getByTestId('cloud-folder-stuck-path').textContent],
  );
}

async function expandGroup(folder: string): Promise<HTMLElement> {
  const group = screen
    .getAllByTestId('cloud-folder-stuck-group')
    .find(
      (item) => within(item).getByTestId('cloud-folder-stuck-group-folder').textContent === folder,
    );
  if (group === undefined) throw new Error(`no folder row for ${folder}`);
  await userEvent.click(within(group).getByRole('button', { expanded: false }));
  await within(group).findAllByTestId('cloud-folder-stuck-row');
  return group;
}

describe('Folder sync settings: what a file that is not syncing offers', () => {
  const DIAGNOSE = ['Open folder', 'Copy details', 'Report problem'];
  const KEEP_AS_FILE = ['Keep as read-only file', 'Reveal in Finder', 'Dismiss'];
  const OFFERED: Record<CloudFolderStuckReason, readonly string[]> = {
    conflict: ['Resolve'],
    'cloud-conflict-markers': ['Open in cloud', 'Try again'],
    'cloud-open-too-large': ['Try again', 'Open folder'],
    'cloud-open-failed': ['Try again', 'Open folder'],
    'page-too-large': KEEP_AS_FILE,
    'page-not-utf8': KEEP_AS_FILE,
    'cloud-edit-too-large': ['Try again', 'Open folder'],
    'cloud-edit-capacity': ['Try again', 'Open folder'],
    'project-storage-full': ['Try again', 'Open folder'],
    'page-storage-limit': ['Try again', 'Open folder'],
    'path-refused': ['Open folder'],
    permission: ['Open folder', 'Try again'],
    'cloud-rejected': DIAGNOSE,
    unreachable: DIAGNOSE,
    internal: DIAGNOSE,
    'too-large': ['Reveal in Finder', 'Dismiss'],
    'unsupported-file': ['Open folder'],
    'name-refused': ['Open folder'],
    'reserved-path': ['Open folder'],
    'cloud-copy-damaged': ['Download again', 'Report problem'],
    'cloud-redirected': ['Download again', 'Report problem'],
    'empty-file': ['Open folder'],
    'local-copy-damaged': ['Open folder'],
    'cloud-removed-by-member': ['Upload again', 'Open folder'],
    'cloud-folder-deleted': ['Upload again', 'Open folder'],
    'not-uploader': ['Upload with this account', 'Open folder'],
    'lost-access': ['Try again', 'Open folder'],
    'changes-too-often': ['Try again', 'Reveal in Finder'],
    symlink: ['Reveal in Finder', 'Dismiss'],
    'special-file': ['Reveal in Finder', 'Dismiss'],
    'inbound-floor': ['Dismiss'],
    'secret-floor': ['Reveal in Finder', 'Dismiss'],
    'name-clash': ['Open folder', 'Dismiss'],
    'name-unsupported-here': ['Dismiss'],
  };

  test('each reason offers only the actions that can help it, and Open in cloud leads to the document', async () => {
    const everyReason = Object.keys(OFFERED) as CloudFolderStuckReason[];
    const newerReason: string = 'a-reason-from-a-newer-host';
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          ...everyReason.map((reason) => heldFile(`${reason}/a.md`, reason)),
          heldFile('skills/a.md', 'page-too-large', { canKeepAsFile: false }),
          heldFile('accents/a.md', 'name-refused', { detail: 'accents has decomposed accents' }),
          heldFile('newer/a.md', newerReason as CloudFolderStuckReason),
        ],
      }),
    );
    renderFolderSync();
    await screen.findByTestId('cloud-folder-stuck');

    expect(
      Object.fromEntries(everyReason.map((reason) => [reason, offered(rowOf(`${reason}/a.md`))])),
    ).toEqual(OFFERED);
    expect(offered(rowOf('skills/a.md'))).toEqual(['Reveal in Finder', 'Dismiss']);
    expect(offered(rowOf('accents/a.md'))).toEqual(['Open folder', 'Copy details']);
    expect(offered(rowOf('newer/a.md'))).toEqual(['Open folder', 'Dismiss']);
    expect(
      screen
        .getByRole('link', { name: 'Open in cloud cloud-conflict-markers/a.md' })
        .getAttribute('href'),
    ).toContain('#/cloud-conflict-markers/a.md');
  });

  test.each([
    ['win32', 'Reveal in File Explorer'],
    ['linux', 'Open containing folder'],
  ] as const)('on %s a file is shown in its folder by %s', async (platform, label) => {
    installDesktop(
      folderState({ phase: 'needs-attention', stuck: [heldFile('docs/a.md', 'symlink')] }),
      { platform },
    );
    renderFolderSync();
    await screen.findByTestId('cloud-folder-stuck');

    expect(offered(rowOf('docs/a.md'))).toEqual([label, 'Dismiss']);
  });

  test('each action asks the host for the file it sits on', async () => {
    const bridge = installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          heldFile('a/page.md', 'cloud-conflict-markers'),
          heldFile('b/photo.png', 'cloud-redirected'),
          heldFile('c/photo.png', 'cloud-copy-damaged'),
          heldFile('d/latin.md', 'page-not-utf8'),
          heldFile('e/app.log', 'changes-too-often'),
          heldFile('f/x.txt', 'path-refused'),
        ],
      }),
    );
    renderFolderSync();
    await screen.findByTestId('cloud-folder-stuck');

    await press('Try again a/page.md');
    await press('Download again b/photo.png');
    await press('Download again c/photo.png');
    await press('Keep as read-only file d/latin.md');
    await press('Try again e/app.log');
    await press('Reveal in Finder e/app.log');
    await press('Open folder f/x.txt');

    const asked = (documentPath: string) => [{ projectUrl: BRAIN_URL, documentPath }];
    expect(bridge.retryFolderDoc.mock.calls).toEqual([
      asked('asset:a/page.md'),
      asked('asset:b/photo.png'),
      asked('asset:e/app.log'),
    ]);
    expect(bridge.repairFolderDoc.mock.calls).toEqual([asked('asset:c/photo.png')]);
    expect(bridge.resolveFolderDoc.mock.calls).toEqual([
      [
        {
          projectUrl: BRAIN_URL,
          documentPath: 'asset:d/latin.md',
          resolution: { strategy: 'file' },
        },
      ],
    ]);
    expect(bridge.revealAsset.mock.calls).toEqual([[{ relPath: 'e/app.log' }]]);
    expect(bridge.openFolder.mock.calls).toEqual([[{ projectUrl: BRAIN_URL }]]);
  });

  test('Resolve leaves settings for the conflicted document in the editor and resolves nothing itself', async () => {
    const previousAddress = window.location.href;
    const previousState: unknown = window.history.state;
    window.history.replaceState(null, '', `${SETTINGS_PATH}#/notes/previous`);
    const history = createBrowserHistory();
    let openedRoute = currentRoute();
    const unsubscribe = subscribeRoute(() => {
      openedRoute = currentRoute();
    });
    onTestFinished(() => {
      unsubscribe();
      history.destroy();
      window.history.replaceState(previousState, '', previousAddress);
    });
    const bridge = installDesktop(folderState({ phase: 'needs-attention', stuck: [stuckDoc()] }));
    const { router } = renderFolderSync({ history });
    await screen.findByTestId('cloud-folder-stuck');
    expect(inFolderSyncSettings(router)).toBe(true);

    await page.getByRole('link', { name: 'Resolve notes/plan.md' }).click();

    await expect.poll(() => inFolderSyncSettings(router)).toBe(false);
    expect(router.state.location.hash).toBe('/notes/plan.md');
    await expect.poll(() => openedRoute).toBe('#/notes/plan.md');
    expect(bridge.resolveFolderDoc).not.toHaveBeenCalled();
  });

  test('a file whose upload is held is marked, and offers to upload it again only where that can help', async () => {
    const rejected = { detail: REJECTED_NEW_ATTACHMENT_DETAIL };
    const changeRejected = { detail: REJECTED_ATTACHMENT_CHANGE_DETAIL };
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          heldFile('removed/clip.png', 'cloud-removed-by-member'),
          heldFile('huge/clip.mov', 'too-large'),
          heldFile('rejected/clip.png', 'cloud-rejected', rejected),
          heldFile('early/clip.png', 'cloud-rejected', rejected),
          heldFile('changed/clip.png', 'cloud-rejected', changeRejected),
          heldFile('other/clip.png', 'conflict', { shape: 'both-modified' }),
        ],
      }),
      {
        assetStatuses: [
          heldStatus('removed/clip.png', 'cloud-removed-by-member'),
          heldStatus('huge/clip.mov', 'too-large'),
          heldStatus('rejected/clip.png', 'cloud-rejected'),
          heldStatus('changed/clip.png', 'cloud-rejected'),
          heldStatus('other/clip.png', 'name-refused'),
        ],
      },
    );
    renderFolderSync();
    await screen.findByTestId('cloud-folder-stuck');
    await waitFor(() => expect(rowOf('removed/clip.png').dataset.attention).toBe('true'));

    const retryRejected = ['Try again', 'Reveal in Finder', 'Report problem', 'Dismiss'];
    expect(
      screen
        .getAllByTestId('cloud-folder-stuck-row')
        .map((row) => [
          within(row).getByTestId('cloud-folder-stuck-path').textContent,
          row.dataset.attention,
          offered(row),
        ]),
    ).toEqual([
      ['removed/clip.png', 'true', ['Upload again', 'Reveal in Finder', 'Dismiss']],
      ['huge/clip.mov', 'true', ['Reveal in Finder', 'Dismiss']],
      ['rejected/clip.png', 'true', retryRejected],
      ['early/clip.png', undefined, retryRejected],
      ['changed/clip.png', 'true', DIAGNOSE],
      ['other/clip.png', undefined, ['Resolve']],
    ]);
  });

  test('a refused command says why in our own words, keeps the row, and leaves the raw message to Copy details', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const bridge = installDesktop(
      folderState({
        ...LEGACY_RECOVERY,
        phase: 'needs-attention',
        stuck: [heldFile('notes/big.md', 'page-too-large'), heldFile('notes/plan.md', 'internal')],
      }),
    );
    bridge.resolveFolderDoc.mockResolvedValue({
      ok: false,
      reason: 'too-large',
      limitBytes: 20 * 1024 * 1024,
      message: 'lock held by pid 4',
    } satisfies CloudFolderCommandResult);
    renderFolderSync();
    await screen.findByTestId('cloud-folder-stuck');

    await press('Keep as read-only file notes/big.md');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'This file is larger than the 20 MiB upload limit; make it smaller and try again',
    );
    expect(rowOf('notes/big.md')).toBeVisible();
    expect(document.body.textContent).not.toContain('lock held');
    await press('Copy details for notes/plan.md');
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(String(writeText.mock.calls[0]?.[0])).toContain('message: lock held by pid 4');

    expect(offered(rowOf('notes/plan.md'))).toEqual(['Repair this file', ...DIAGNOSE]);
    await press('Repair this file notes/plan.md');
    expect(bridge.repairFolderDoc).toHaveBeenCalledWith({
      projectUrl: BRAIN_URL,
      documentPath: 'asset:notes/plan.md',
    });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  test('Copy details and Report problem carry what sync recorded, and a report never names the file', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const copiedAfter = async (path: string) => {
      const earlier = writeText.mock.calls.length;
      await press(`Copy details for ${path}`);
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(earlier + 1));
      return String(writeText.mock.calls[earlier]?.[0]).split('\n');
    };
    const reportsOpened: string[] = [];
    onTestFinished(
      subscribeLocalMenuAction(['report-bug'], (action) => {
        reportsOpened.push(action);
      }),
    );
    const reportedAfter = async (path: string) => {
      const earlier = reportsOpened.length;
      await press(`Report problem ${path}`);
      expect(reportsOpened.slice(earlier)).toEqual(['report-bug']);
      return (takeReportBugPrefill()?.text ?? '').split('\n');
    };
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          machineDoc(
            'stopped.md',
            { ...STOPPED, localCopy: 'absent', unsentLocalChange: 'deletion' },
            { incidentId: 'incident-1', detail: "could not delete 'stopped.md'" },
          ),
          machineDoc('slow.md', { retriesUntilResolved: true }, { incidentId: 'incident-2' }),
          heldFile('photo.png', 'cloud-copy-damaged', {
            incidentId: 'incident-3',
            failedCheck: 'download-digest-mismatch',
          }),
          heldFile('media/old.png', 'cloud-copy-damaged', { incidentId: 'incident-4' }),
        ],
      }),
    );
    renderFolderSync();
    await screen.findByTestId('cloud-folder-stuck');
    expect(screen.getByRole('button', { name: 'Copy details for stopped.md' })).toMatchTextContent(
      'Copy details',
    );

    const recorded = [
      'reason: internal',
      'owner: system',
      'attempts: 6',
      'recovery: exhausted',
      'attempt limit: 6',
      'stopped by: attempts',
      'local copy: absent',
      'unsent local change: deletion',
      'no new attempts after: 2026-12-01T09:30:00.000Z',
    ];
    expect(await copiedAfter('stopped.md')).toEqual(
      expect.arrayContaining([
        'incident: incident-1',
        "detail: could not delete 'stopped.md'",
        ...recorded,
      ]),
    );
    expect(await copiedAfter('slow.md')).toEqual(
      expect.arrayContaining(['attempt limit: none', 'no new attempts after: none']),
    );

    const stopped = await reportedAfter('stopped.md');
    expect(stopped).toEqual(
      expect.arrayContaining(['Cloud sync incident incident-1', ...recorded]),
    );
    expect(stopped.join('\n')).not.toMatch(/stopped\.md|failed check/);
    const damaged = await reportedAfter('photo.png');
    expect(damaged).toContain('failed check: download-digest-mismatch');
    expect(damaged.join('\n')).not.toContain('photo.png');
    expect(await reportedAfter('media/old.png')).toContain('failed check: not recorded');
  });

  test('a background process that does not report automatic recovery asks for a restart and keeps its repair controls', async () => {
    installDesktop(
      folderState({
        automaticRecovery: undefined,
        phase: 'needs-attention',
        stuck: [heldFile('notes/plan.md', 'internal')],
      }),
    );
    renderFolderSync();

    expect((await screen.findByTestId('cloud-folder-outdated-host')).textContent).toBe(
      "Restart OpenKnowledge to finish updating folder sync. Until then, files that fail to sync won't recover on their own.",
    );
    expect(screen.getByTestId('cloud-folder-repair')).toBeVisible();
    expect(offered(rowOf('notes/plan.md'))).toContain('Repair this file');
  });

  test('a long path wraps so the whole file name stays on screen, with the folder shown before it', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(480, 800);
    const name = 'walkthrough-final-cut-with-captions-and-chapter-markers.mp4';
    const relPath = `Recordings/2026-12 review/session two/${name}`;
    installDesktop(
      folderState({ phase: 'needs-attention', stuck: [heldFile(relPath, 'symlink')] }),
    );
    renderFolderSync();

    const row = await screen.findByTestId('cloud-folder-stuck-row');
    const path = within(row).getByTestId('cloud-folder-stuck-path');
    expect(path.textContent).toBe(relPath);
    expect(path.scrollWidth).toBeLessThanOrEqual(path.clientWidth);
    const box = row.getBoundingClientRect();
    for (const glyphs of within(path).getByText(name).getClientRects()) {
      expect(glyphs.width).toBeGreaterThan(0);
      expect(glyphs.left).toBeGreaterThanOrEqual(box.left);
      expect(glyphs.right).toBeLessThanOrEqual(box.right);
    }
    expect(within(row).getByRole('button', { name: `Reveal in Finder ${relPath}` })).toBeVisible();
  });
});

describe('Folder sync settings: files sync recovers on its own', () => {
  const STUCK = 'notes/stuck.md';
  const stopped = machineDoc(STUCK, { ...STOPPED, localCopy: 'present' });
  const retrying = machineDoc(STUCK, {}, { attempts: 1 });

  function installStopped(answer?: Promise<CloudFolderUploadRecheckOutcome>) {
    const bridge = installDesktop(folderState({ phase: 'needs-attention', stuck: [stopped] }));
    if (answer !== undefined) bridge.recheckFolderUpload.mockReturnValue(answer);
    const report = (stuck: readonly CloudFolderStuckDoc[]) =>
      act(() => bridge.emit({ projectUrl: BRAIN_URL, state: folderState({ stuck }) }));
    return { bridge, report };
  }

  async function recheckControls() {
    return {
      checkAgain: await screen.findByRole('button', { name: `Check again ${STUCK}` }),
      answer: screen.getByTestId('cloud-folder-stuck-recheck-answer'),
    };
  }

  test('a file offers nothing while sync retries it, diagnostics once that stops helping, and Check again only while it is still in the folder', async () => {
    const uncertain = { lifecycle: 'blocked', identityUncertain: true } as const;
    const DIAGNOSE = ['Open folder', 'Copy details', 'Report problem'];
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          machineDoc('retrying.md', {}, { attempts: 2 }),
          machineDoc('slow.md', { retriesUntilResolved: true }),
          machineDoc('stopped.md', STOPPED),
          machineDoc('stopped-here.md', { ...STOPPED, localCopy: 'present' }),
          machineDoc('uncertain.md', uncertain),
          machineDoc('uncertain-here.md', { ...uncertain, localCopy: 'present' }),
        ],
      }),
    );
    renderFolderSync();
    await screen.findByTestId('cloud-folder-stuck');

    expect(
      Object.fromEntries(
        ['retrying', 'slow', 'stopped', 'stopped-here', 'uncertain', 'uncertain-here'].map(
          (name) => [name, offered(rowOf(`${name}.md`))],
        ),
      ),
    ).toEqual({
      retrying: [],
      slow: DIAGNOSE,
      stopped: DIAGNOSE,
      'stopped-here': ['Check again', ...DIAGNOSE],
      uncertain: DIAGNOSE,
      'uncertain-here': ['Check again', ...DIAGNOSE],
    });
    const row = within(rowOf('retrying.md'));
    expect(row.getByText('Retrying · attempt 2 of 6')).toBeVisible();
    expect(row.getByText("Sync tries again on its own, so there's nothing to do.")).toBeVisible();
  });

  test('Check again asks the host to check that path, says so until it answers, and keeps focus; a later refusal takes the answer away', async () => {
    const pending = Promise.withResolvers<CloudFolderUploadRecheckOutcome>();
    const { bridge } = installStopped(pending.promise);
    renderFolderSync();
    const { checkAgain, answer } = await recheckControls();
    expect(answer).toHaveRole('status');
    expect(answer.textContent).toBe('');

    await userEvent.click(checkAgain);
    await waitFor(() => expect(answer.textContent).toBe('Checking the cloud…'));
    expect(checkAgain).toHaveAttribute('aria-disabled', 'true');
    expect(checkAgain).toHaveFocus();
    await act(async () => pending.resolve({ ok: true, result: 'wait' }));
    await waitFor(() =>
      expect(answer.textContent).toBe(
        "Folder sync isn't ready to check this file. Try again in a moment.",
      ),
    );
    expect(checkAgain).not.toHaveAttribute('aria-disabled', 'true');
    expect(checkAgain).toHaveFocus();
    expect(bridge.recheckFolderUpload.mock.calls).toEqual([
      [{ projectUrl: BRAIN_URL, relPath: STUCK }],
    ]);
    expect(bridge.retryFolderDoc).not.toHaveBeenCalled();
    expect(bridge.repairFolderDoc).not.toHaveBeenCalled();

    bridge.recheckFolderUpload.mockResolvedValue({ ok: false, reason: 'busy', message: 'locked' });
    await userEvent.click(checkAgain);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Folder sync is busy. Try again in a moment.',
    );
    expect(answer.textContent).toBe('');
  });

  test('an answer to Check again stays with the path it was for, and goes once the file is retried', async () => {
    const { report } = installStopped(Promise.resolve({ ok: true, result: 'compare' }));
    renderFolderSync();
    const { checkAgain, answer } = await recheckControls();
    await userEvent.click(checkAgain);
    await waitFor(() =>
      expect(answer.textContent).toBe(
        'Trying again could duplicate the document or overwrite changes. Compare your file with the brain in the app, where the document may be at another path, before you change either copy.',
      ),
    );
    expect(screen.queryByRole('alert')).toBeNull();

    report([{ ...stopped, relPath: 'archive/stuck.md' }]);
    expect(rowOf('archive/stuck.md')).toContainElement(answer);
    expect(answer.textContent).toBe('');

    report([stopped]);
    expect(answer.textContent).not.toBe('');
    report([retrying]);
    expect(rowOf(STUCK)).toBeVisible();
    expect(screen.queryByTestId('cloud-folder-stuck-recheck-answer')).toBeNull();
  });

  test('a Check again keeps saying the cloud is being checked while the row retries, and its answer outlives the row', async () => {
    const pending = Promise.withResolvers<CloudFolderUploadRecheckOutcome>();
    const { report } = installStopped(pending.promise);
    renderFolderSync();
    renderWithI18n(<BaseToaster />);
    const { checkAgain, answer } = await recheckControls();
    await userEvent.click(checkAgain);
    await waitFor(() => expect(answer.textContent).toBe('Checking the cloud…'));

    report([retrying]);
    expect(rowOf(STUCK).dataset.recovery).toBe('scheduled');
    expect(answer).toBeVisible();
    expect(answer.textContent).toBe('Checking the cloud…');

    report([]);
    expect(screen.queryByTestId('cloud-folder-stuck-row')).toBeNull();
    await act(async () => pending.resolve({ ok: true, result: 'not-stopped' }));
    await expect
      .element(
        page.getByText('stuck.md is no longer stopped, so there was nothing to check', {
          exact: true,
        }),
      )
      .toBeVisible();
  });

  test('an answer to Check again goes when the person switches brains, and one that arrives after the switch is not shown', async () => {
    const home = getBrainScope();
    onTestFinished(() => switchBrainScope(home));
    const late = Promise.withResolvers<CloudFolderUploadRecheckOutcome>();
    const { bridge } = installStopped();
    bridge.recheckFolderUpload
      .mockResolvedValueOnce({ ok: true, result: 'synced' })
      .mockReturnValueOnce(late.promise);
    renderFolderSync();
    renderWithI18n(<BaseToaster />);
    const { checkAgain } = await recheckControls();

    await userEvent.click(checkAgain);
    await expect.element(page.getByText('stuck.md is synced', { exact: true })).toBeVisible();
    expect(hasActiveNotices()).toBe(true);
    act(() => switchBrainScope({ brainPath: '/acme/second' }));
    expect(hasActiveNotices()).toBe(false);

    await waitFor(() => expect(checkAgain).not.toHaveAttribute('aria-disabled', 'true'));
    await userEvent.click(checkAgain);
    await waitFor(() => expect(bridge.recheckFolderUpload).toHaveBeenCalledTimes(2));
    act(() => switchBrainScope({ brainPath: '/acme/third' }));
    await act(async () => late.resolve({ ok: true, result: 'synced' }));
    await waitFor(() => expect(checkAgain).not.toHaveAttribute('aria-disabled', 'true'));
    expect(shownNotices).toHaveLength(1);
  });
});

describe('Folder sync settings: dismissing a file', () => {
  const CLIP = 'media/clip.png';
  const clip = heldFile(CLIP, 'cloud-removed-by-member');
  const clipHeld = { assetStatuses: [heldStatus(CLIP, 'cloud-removed-by-member')] };

  test('Dismiss hides a file and its warning, still after the page opens again, until the file fails anew', async () => {
    const bridge = installDesktop(
      folderState({ phase: 'needs-attention', stuck: [clip] }),
      clipHeld,
    );
    const view = renderFolderSync();
    expect((await screen.findByTestId('cloud-folder-badge')).dataset.phase).toBe('needs-attention');

    await press(`Dismiss ${CLIP}`);
    expect(screen.queryByTestId('cloud-folder-stuck-row')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
    expect(screen.getByTestId('folder-sync-status').textContent).toBe('1 file not synced');
    expect(screen.getByRole('button', { name: 'Change folder' })).toHaveFocus();

    view.unmount();
    renderFolderSync();
    expect((await screen.findByTestId('folder-sync-status')).textContent).toBe('1 file not synced');
    expect(screen.queryByTestId('cloud-folder-stuck-row')).toBeNull();
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();

    act(() =>
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({
          phase: 'needs-attention',
          stuck: [{ ...clip, incidentId: 'incident-again' }],
        }),
      }),
    );
    expect(rowOf(CLIP)).toBeVisible();
    expect(screen.getByTestId('folder-sync-status').textContent).toBe('Needs attention');
  });

  test('a dismissed file stays listed with its reason, and Show again brings it back with focus on it', async () => {
    installDesktop(folderState({ phase: 'needs-attention', stuck: [clip] }), clipHeld);
    renderFolderSync();
    await screen.findByTestId('cloud-folder-stuck');
    expect(screen.queryByTestId('cloud-folder-dismissed')).toBeNull();
    await press(`Dismiss ${CLIP}`);

    const disclosure = screen.getByRole('button', { name: 'Dismissed 1 file' });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(disclosure);
    const dismissed = within(screen.getByRole('list', { name: 'Dismissed' }));
    expect(dismissed.getByText('Removed from the cloud')).toBeVisible();
    await press(`Show again ${CLIP}`);

    expect(rowOf(CLIP)).toContainElement(document.activeElement as HTMLElement);
    expect(screen.queryByTestId('cloud-folder-dismissed')).toBeNull();
    expect(screen.getByTestId('folder-sync-status').textContent).toBe('Needs attention');
  });

  test('Show again on a file that returns to a closed folder group moves focus to that group', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [heldFile('docs/a.md', 'symlink'), heldFile('docs/b.md', 'symlink')],
      }),
    );
    renderFolderSync();
    await screen.findByTestId('cloud-folder-stuck');
    await expandGroup('docs/');
    await press('Dismiss docs/a.md');
    await press('Dismissed 1 file');
    await press('Show again docs/a.md');

    const group = await screen.findByTestId('cloud-folder-stuck-group');
    expect(group.dataset.count).toBe('2');
    expect(group).toContainElement(document.activeElement as HTMLElement);
  });

  test('dismissing one file moves focus to the row that takes its place, a conflict’s Resolve link included, and leaves the warning the others need, also while files sync', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        pending: 2,
        stuck: [
          clip,
          machineDoc('notes/stopped.md', STOPPED),
          stuckDoc(),
          heldFile('linked-notes.txt', 'symlink'),
        ],
      }),
      clipHeld,
    );
    renderFolderSync();
    const trigger = await openBadge();
    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe(
      "3 files need you · 1 file couldn't sync",
    );

    await press(`Dismiss ${CLIP}`);
    expect(rowOf('notes/stopped.md')).toContainElement(document.activeElement as HTMLElement);
    await press('Dismiss linked-notes.txt');
    const resolve = page.getByRole('link', { name: 'Resolve notes/plan.md' });
    await expect.element(resolve).toHaveFocus();
    await expect.element(resolve).toHaveAttribute('href', '/team/field-notes#/notes/plan.md');
    await expect.element(resolve).not.toHaveAttribute('aria-current');
    expect(rowOf('notes/plan.md')).toBeVisible();
    expect(trigger.getAttribute('aria-label')).toBe('Folder sync: Needs attention');
    await openBadge();
    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe(
      "1 file needs you · 1 file couldn't sync",
    );
  });

  test('the header popover does not call the folder in sync while a dismissed file is not synced', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [clip],
        unseen: 1,
        activity: [activityRow({ id: 'unseen-row', kind: 'info', reason: null, unseen: true })],
      }),
    );
    dismissCloudFolderIncident(BRAIN_URL, clip.incidentId);
    renderFolderSync({ at: 'editor' });

    await userEvent.click(
      await screen.findByRole('button', { name: 'Folder sync: 1 file not synced' }),
    );
    expect((await screen.findByTestId('cloud-folder-phase')).textContent).toBe('1 file not synced');
  });
});

describe('Folder sync settings: files grouped by folder and reason', () => {
  test('files share a closed folder row when they share a folder and a cause, and a file sync still works on keeps a row of its own', async () => {
    const conflict = (relPath: string, overrides: Partial<CloudFolderStuckDoc> = {}) =>
      heldFile(relPath, 'conflict', { shape: 'both-modified', ...overrides });
    const moved = { detail: carriedHoldDetail('hard-link') };
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: [
          heldFile('docs/a.md', 'symlink'),
          heldFile('notes/c.md', 'symlink'),
          heldFile('docs/b.md', 'symlink'),
          heldFile('docs/.env', 'secret-floor'),
          heldFile('AGENTS.md', 'symlink'),
          heldFile('GEMINI.md', 'symlink'),
          conflict('plans/a.md'),
          conflict('plans/b.md', { shape: 'modify-delete' }),
          conflict('plans/c.md'),
          conflict('plans/d.md', moved),
          conflict('plans/e.md', { ...moved, shape: 'delete-modify' }),
          conflict('plans/f.md', { detail: carriedHoldDetail('outside-file') }),
          conflict('plans/g.md', { detail: 'suspect-emptying' }),
          conflict('plans/h.md', { detail: 'suspect-emptying' }),
          machineDoc('busy/a.md', {}),
          machineDoc('busy/b.md', {}),
        ],
      }),
      { assetStatuses: [heldStatus('docs/b.md', 'symlink')] },
    );
    renderFolderSync();
    const list = await screen.findByRole('list', { name: 'Files that are not syncing' });

    expect(listedItems(list)).toEqual([
      ['group', 'docs/', '2 files', "This is a link, so it isn't synced"],
      ['row', 'notes/c.md'],
      ['row', 'docs/.env'],
      ['group', 'Top of the brain', '2 files', "This is a link, so it isn't synced"],
      ['group', 'plans/', '2 files', 'You and the cloud both changed this file'],
      ['row', 'plans/b.md'],
      ['group', 'plans/', '2 files', 'Files with a second hard link'],
      ['row', 'plans/f.md'],
      [
        'group',
        'plans/',
        '2 files',
        "Most of this file's text was deleted, on this device, in the cloud or both",
      ],
      ['row', 'busy/a.md'],
      ['row', 'busy/b.md'],
    ]);
    const groups = screen.getAllByTestId('cloud-folder-stuck-group');
    for (const group of groups)
      expect(within(group).getByRole('button')).toHaveAttribute('aria-expanded', 'false');
    await waitFor(() =>
      expect(groups.map((group) => group.dataset.attention)).toEqual([
        'true',
        undefined,
        undefined,
        undefined,
        undefined,
      ]),
    );
    const docs = await expandGroup('docs/');
    expect(
      within(docs)
        .getAllByTestId('cloud-folder-stuck-row')
        .map((row) => row.dataset.attention),
    ).toEqual([undefined, 'true']);
  });

  test('an open folder row shows each file with its next step, and Dismiss takes only that file, until the last one gets a row of its own', async () => {
    installDesktop(
      folderState({
        phase: 'needs-attention',
        stuck: ['docs/a.md', 'docs/b.md', 'docs/c.md'].map((path) => heldFile(path, 'symlink')),
      }),
    );
    renderFolderSync();
    const list = await screen.findByTestId('cloud-folder-stuck');
    const group = await expandGroup('docs/');
    expect(
      within(group)
        .getAllByTestId('cloud-folder-stuck-row')
        .map((row) => [
          within(row).getByTestId('cloud-folder-stuck-path').textContent,
          within(row).getByTestId('cloud-folder-stuck-next-step').textContent,
          offered(row),
        ]),
    ).toEqual(
      ['docs/a.md', 'docs/b.md', 'docs/c.md'].map((path) => [
        path,
        'To sync the file, replace the link with a copy of the file it points to.',
        ['Reveal in Finder', 'Dismiss'],
      ]),
    );

    await press('Dismiss docs/b.md');
    expect(group.dataset.count).toBe('2');
    expect([...dismissedCloudFolderIncidents(BRAIN_URL)]).toEqual(['incident docs/b.md']);
    expect(screen.getByRole('button', { name: 'Reveal in Finder docs/c.md' })).toHaveFocus();

    await press('Dismiss docs/c.md');
    expect(listedItems(list)).toEqual([['row', 'docs/a.md']]);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Reveal in Finder docs/a.md' })).toHaveFocus(),
    );
  });
});
