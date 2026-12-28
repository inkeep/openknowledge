import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  activityRow,
  BRAIN_URL,
  folderState,
  inFolderSyncSettings,
  installDesktop,
  openBadge,
  renderFolderSync,
  stuckDoc,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { cloudFolderStateIsRead } from '@/lib/cloud-folder-state';
import { hasActiveNotices, toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';

afterEach(() => {
  uninstallDesktop();
});

const STORAGE_FULL = activityRow({
  id: 'storage-full',
  path: 'media/a.png',
  kind: 'info',
  reason: 'asset-storage-full',
  unseen: true,
});

describe('Folder sync settings notices', () => {
  test('lists only notices about decisions on files and errors, with a relative time', async () => {
    const now = Date.now();
    installDesktop(
      folderState({
        activity: [
          activityRow({ id: 'reached', path: 'notes/today.md', kind: 'reached-cloud', at: now }),
          activityRow({
            id: 'kept',
            path: 'media/photo.png',
            kind: 'info',
            reason: 'asset-kept-both',
            at: now - 60_000,
          }),
          activityRow({ id: 'down', path: 'notes/yesterday.md', kind: 'downloaded', at: now }),
          activityRow({
            id: 'failed',
            path: 'notes/broken.md',
            kind: 'error',
            detail: 'the cloud refused the write',
            at: now - 3 * 60_000,
          }),
          activityRow({ id: 'new', path: 'notes/new.md', kind: 'created-locally', at: now }),
        ],
      }),
    );
    renderFolderSync();

    const list = await screen.findByRole('list', { name: 'Folder sync notices' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      "Kept both your copy and the cloud's version of media/photo.png1 minute ago",
      'notes/broken.mdErrorthe cloud refused the write3 minutes ago',
    ]);
  });

  test('a cloud deletion shows where the copy went and reveals that copy', async () => {
    const path = 'media/coast.png';
    const trashedPath =
      '/Users/ada/.openknowledge/daemon/9a61347c81cd43c29f50c37fd2e4893e588fb33720c62feefdebd392283a82e9/trash/e68dae25-aa0c-4229-a870-a92b09029376/media/coast.png';
    const bridge = installDesktop(
      folderState({
        activity: [
          activityRow({ path, kind: 'info', reason: 'asset-trashed', detail: trashedPath }),
        ],
      }),
    );
    renderFolderSync();

    const list = await screen.findByRole('list', { name: 'Folder sync notices' });
    expect(within(list).getByText(trashedPath)).toBeVisible();
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
    renderWithI18n(<BaseToaster />);
    const reveal = within(list).getByRole('button', { name: 'Reveal in Finder media/coast.png' });
    await userEvent.click(reveal);
    expect(bridge.revealAsset).toHaveBeenCalledWith({ trashedPath });
    bridge.revealAsset.mockResolvedValueOnce({ ok: false, reason: 'not-found' });
    await userEvent.click(reveal);
    const message = await screen.findByText(/Couldn't find the local copy of/);
    expect(message).toHaveTextContent("Couldn't find the local copy of media/coast.png.");
    expect(within(message).getByRole('code')).toHaveAttribute('translate', 'no');
    act(() => toast.clearAll());
  });

  test('a long file name in an error shortens, and still leaves room for the word Error and what went wrong', async () => {
    const name = 'research/2026/field-notes-from-the-northern-survey-expedition-final.pdf';
    const cause = 'The cloud refused this file because it is larger than the upload limit';
    installDesktop(
      folderState({ activity: [activityRow({ path: name, kind: 'error', detail: cause })] }),
    );
    renderFolderSync();

    const list = await screen.findByRole('list', { name: 'Folder sync notices' });
    const row = within(list).getByRole('listitem');
    const shown = within(row).getByTitle(name);
    expect(shown.scrollWidth).toBeGreaterThan(shown.clientWidth);
    expect(getComputedStyle(shown).textOverflow).toBe('ellipsis');
    expect(shown.getBoundingClientRect().width).toBeGreaterThanOrEqual(64);
    expect(within(row).getByText('Error')).toBeVisible();
    expect(within(row).getByTitle(cause).getBoundingClientRect().width).toBeGreaterThanOrEqual(40);
    expect(list.scrollWidth).toBeLessThanOrEqual(list.clientWidth);
  });

  test('full cloud storage is told quietly: a dot in the header, no toast and no file listed as failed, until Folder settings shows it', async () => {
    const bridge = installDesktop(folderState({ phase: 'syncing', pending: 2 }));
    const { router } = renderFolderSync({ at: 'editor' });
    await vi.waitFor(() => expect(cloudFolderStateIsRead(BRAIN_URL)).toBe(true));
    act(() =>
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ phase: 'syncing', pending: 2, unseen: 1, activity: [STORAGE_FULL] }),
      }),
    );

    const trigger = await screen.findByRole('button', { name: 'Folder sync: Syncing' });
    expect(trigger.textContent).toBe('');
    expect(within(trigger).getByTestId('folder-link-unseen')).toBeVisible();
    expect(hasActiveNotices()).toBe(false);
    await userEvent.click(trigger);
    expect((await screen.findByTestId('cloud-folder-needs-you')).textContent).toBe(
      '1 new notice about your files',
    );
    expect(bridge.markFolderSeen).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('link', { name: 'Folder settings' }));
    await expect.poll(() => inFolderSyncSettings(router)).toBe(true);
    const list = await screen.findByRole('list', { name: 'Folder sync notices' });
    expect(
      within(list).getByText(
        "The cloud is out of storage. New files will upload once there's room",
      ),
    ).toBeVisible();
    expect(screen.queryByTestId('cloud-folder-stuck')).toBeNull();
    await waitFor(() =>
      expect(bridge.markFolderSeen).toHaveBeenCalledWith({ projectUrl: BRAIN_URL }),
    );
    await waitFor(() => expect(screen.queryByTestId('cloud-folder-badge')).toBeNull());
  });

  test('a notice that arrives while Folder sync settings is open is listed and marked seen there', async () => {
    const bridge = installDesktop(folderState());
    renderFolderSync();
    await screen.findByTestId('folder-sync-path');
    expect(bridge.markFolderSeen).not.toHaveBeenCalled();

    act(() =>
      bridge.emit({
        projectUrl: BRAIN_URL,
        state: folderState({ unseen: 1, activity: [STORAGE_FULL] }),
      }),
    );

    await waitFor(() =>
      expect(bridge.markFolderSeen).toHaveBeenCalledWith({ projectUrl: BRAIN_URL }),
    );
    expect(screen.getByRole('list', { name: 'Folder sync notices' })).toBeVisible();
    expect(screen.queryByTestId('cloud-folder-badge')).toBeNull();
  });

  test('a settings search that draws Folder sync to look for matches marks no notice seen', async () => {
    const bridge = installDesktop(folderState({ unseen: 1, activity: [STORAGE_FULL] }));
    renderFolderSync({ search: 'notices' });

    expect(await screen.findByRole('list', { name: 'Folder sync notices' })).toBeInTheDocument();
    await act(async () => {});

    expect(bridge.markFolderSeen).not.toHaveBeenCalled();
  });

  test('under a review hold, only the current sign-in error asks to sign in and an earlier one keeps its history', async () => {
    const signIn = { kind: 'error', path: '', reason: 'auth' } as const;
    installDesktop(
      folderState({
        phase: 'paused',
        pauseReason: 'auth',
        safety: {
          bindingId: 'binding-1',
          generation: 1,
          phase: 'paused',
          holds: [{ kind: 'bulk-review-required', since: 1, detail: { cause: 'bulk-change' } }],
          rescanRequired: false,
        },
        activity: [
          activityRow({ ...signIn, id: 'current' }),
          activityRow({ ...signIn, id: 'earlier' }),
        ],
      }),
    );
    renderFolderSync();

    const list = await screen.findByRole('list', { name: 'Folder sync notices' });
    expect(
      within(list)
        .getAllByTestId('cloud-folder-notice-detail')
        .map((detail) => detail.textContent),
    ).toEqual(['Sign in to continue', 'A sign-in problem paused folder sync']);
  });
});

const RAW_UNSAFE_NAME_CHARACTER = /[\p{Cc}\p{Bidi_Control}]/u;
const PAGE_FORMATTING_WHITESPACE = /^[\t\n ]*$/;

function rawUnsafeNameHits(root: HTMLElement): string[] {
  const hits: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    if (PAGE_FORMATTING_WHITESPACE.test(text)) continue;
    if (RAW_UNSAFE_NAME_CHARACTER.test(text)) hits.push(`text:${text}`);
  }
  for (const element of root.querySelectorAll('[title], [aria-label]')) {
    for (const attribute of ['title', 'aria-label']) {
      const value = element.getAttribute(attribute);
      if (value !== null && RAW_UNSAFE_NAME_CHARACTER.test(value))
        hits.push(`@${attribute}:${value}`);
    }
  }
  return hits;
}

test('names holding control or bidi characters show escaped in every part of the page and in the header popover', async () => {
  const link = (incidentId: string, relPath: string) =>
    stuckDoc({ incidentId, documentPath: relPath, relPath, reason: 'symlink', shape: null });
  installDesktop(
    folderState({
      phase: 'needs-attention',
      folder: '/Users/ada/Field\u202Eston',
      lastError: 'Could not read c1\u0085ctl.txt',
      stuck: [
        link('one', 'one/report\u202Efdp.exe'),
        link('a', 'two\u202Eowt/a.md'),
        link('b', 'two\u202Eowt/b.md'),
      ],
      activity: [
        activityRow({ id: 'bidi', path: 'invoice\u202Egpj.exe', kind: 'error', detail: null }),
        activityRow({
          id: 'c1',
          path: 'c1\u0085ctl.txt',
          kind: 'error',
          detail: 'c1\u0085ctl.txt is held',
        }),
        activityRow({
          id: 'collision',
          path: 'notes/plan\u202Edm.exe',
          kind: 'info',
          reason: 'create-collision-suffixed',
          detail: 'notes/plan (local)\u202Edm.exe',
        }),
      ],
    }),
  );
  renderFolderSync();

  const list = await screen.findByTestId('cloud-folder-notices');
  expect(within(list).getByTitle('invoice\\u202egpj.exe').textContent).toBe(
    'invoice\\u202egpj.exe',
  );
  expect(within(list).getByTitle('c1\\u0085ctl.txt is held')).toBeVisible();
  expect(list.textContent).toContain(
    'Renamed to notes/plan (local)\\u202edm.exe — the cloud already had a notes/plan\\u202edm.exe',
  );
  expect(screen.getByTestId('cloud-folder-stuck-path').textContent).toBe(
    'one/report\\u202efdp.exe',
  );
  expect(screen.getByTitle('two\\u202eowt/').textContent).toBe('two\\u202eowt/');
  expect(screen.getByTestId('folder-sync-path').title).toBe('/Users/ada/Field\\u202eston');
  expect(screen.getByText('Could not read c1\\u0085ctl.txt')).toBeVisible();

  await openBadge();
  expect((await screen.findByTestId('cloud-folder-path')).title).toBe(
    '/Users/ada/Field\\u202eston',
  );
  expect(rawUnsafeNameHits(document.body)).toEqual([]);
});
