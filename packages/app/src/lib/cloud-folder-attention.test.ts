import type {
  CloudFolderActivityRow,
  CloudFolderState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeAll, describe, expect, test } from 'vitest';
import {
  attentionSummary,
  errorRowText,
  folderNoticeWaiting,
  infoRowCopy,
  listedNotices,
  unseenNoticeCount,
  withoutDismissed,
} from './cloud-folder-attention';
import { i18n } from './i18n';

beforeAll(() => {
  i18n.activate('en');
});

function row(overrides: Partial<CloudFolderActivityRow>): CloudFolderActivityRow {
  return {
    id: 'row-1',
    path: 'notes/today.md',
    kind: 'info',
    at: 1,
    detail: null,
    reason: 'delete-lost-to-edit',
    unseen: false,
    ...overrides,
  };
}

function linked(activity: readonly CloudFolderActivityRow[]): CloudFolderState {
  return {
    projectUrl: 'https://cloud.example/acme/field-notes',
    folder: '/Users/sam/OpenKnowledge/Acme/Field notes',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: activity.filter((entry) => entry.unseen).length,
    activity,
    lastError: null,
    lastSyncedAt: 1,
    updatedAt: 1,
  };
}

describe('whether a notice waits for the person', () => {
  test('an unseen notice about a decision on a file waits until it is seen', () => {
    expect(folderNoticeWaiting(linked([row({ unseen: true })]))).toBe(true);
    expect(folderNoticeWaiting(linked([row({ unseen: false })]))).toBe(false);
  });

  test('an unseen error notice that carries no reason waits', () => {
    expect(folderNoticeWaiting(linked([row({ kind: 'error', reason: null, unseen: true })]))).toBe(
      true,
    );
  });

  test('a full list of newer notices still shows the last sign-in error when opened', () => {
    const newer = Array.from({ length: 20 }, (_, i) => row({ id: String(i) }));
    const auth = row({ kind: 'error', reason: 'auth', path: '', unseen: true });
    expect(folderNoticeWaiting(linked([...newer, auth]))).toBe(true);
    const read = linked([...newer, { ...auth, unseen: false }]);
    expect(folderNoticeWaiting(read)).toBe(false);
    expect(listedNotices(read).at(-1)?.reason).toBe('auth');
  });

  test('a past sign-in error cannot hide the only unread file notice', () => {
    const newer = Array.from({ length: 19 }, (_, i) => row({ id: String(i) }));
    const unread = row({ id: 'file', unseen: true });
    const auth = row({ kind: 'error', reason: 'auth', path: '' });
    expect(folderNoticeWaiting(linked([...newer, unread, auth]))).toBe(true);
    const visited = linked([...newer, { ...unread, unseen: false }, auth]);
    expect(listedNotices(visited).map((entry) => entry.id)).toContain('file');
  });

  test('opening settings keeps every notice that prompted the visit listed', () => {
    const unread = Array.from({ length: 20 }, (_, i) => row({ id: String(i), unseen: true }));
    const auth = row({ id: 'auth', kind: 'error', reason: 'auth', path: '' });
    const before = listedNotices(linked([...unread, auth])).map((entry) => entry.id);
    const read = unread.map((entry) => ({ ...entry, unseen: false }));
    const after = listedNotices(linked([...read, auth])).map((entry) => entry.id);
    expect(after).toEqual(expect.arrayContaining(before));
  });

  test('a new sign-in error keeps the dot when an older one was already read', () => {
    const newer = Array.from({ length: 20 }, (_, i) => row({ id: String(i) }));
    const latest = row({ id: 'latest', kind: 'error', reason: 'auth', path: '', unseen: true });
    const older = row({ id: 'older', kind: 'error', reason: 'auth', path: '' });
    const state = linked([...newer, latest, older]);
    expect(folderNoticeWaiting(state)).toBe(true);
    expect(listedNotices(state).map((entry) => entry.id)).toContain('latest');
  });

  test.each(['auth', 'signed-out'] as const)(
    'on a pause for %s, a sign-in error is listed only while a review hold leads the status, and asks to sign in',
    (pauseReason) => {
      const auth = row({ id: 'auth', kind: 'error', reason: 'auth', path: '', unseen: true });
      const paused: CloudFolderState = { ...linked([auth]), phase: 'paused', pauseReason };
      expect(listedNotices(paused)).toEqual([]);

      const held: CloudFolderState = {
        ...paused,
        safety: {
          bindingId: 'binding-1',
          generation: 1,
          phase: 'paused',
          holds: [{ kind: 'bulk-review-required', since: 1, detail: { cause: 'bulk-change' } }],
          rescanRequired: false,
        },
      };
      expect(listedNotices(held).map((entry) => entry.id)).toEqual(['auth']);
      expect(unseenNoticeCount(held)).toBe(1);
      expect(errorRowText(auth, pauseReason)).toBe('Sign in to continue');
    },
  );

  test('a sign-in error from a pause that has ended says it paused sync', () => {
    const auth = row({ id: 'auth', kind: 'error', reason: 'auth', path: '', unseen: true });
    expect(errorRowText(auth, null)).toBe('A sign-in problem paused folder sync');
  });

  test('no rows, or an unseen routine row, leave nothing waiting', () => {
    expect(folderNoticeWaiting(linked([]))).toBe(false);
    expect(folderNoticeWaiting(linked([row({ kind: 'stuck', reason: null, unseen: true })]))).toBe(
      false,
    );
  });

  test('a possible lost edits notice waits until it is dismissed, seen or not', () => {
    const loss = row({ id: 'loss', reason: 'unsaved-edits-may-be-lost', path: '' });
    expect(folderNoticeWaiting(linked([{ ...loss, unseen: true }]))).toBe(true);
    expect(folderNoticeWaiting(linked([{ ...loss, unseen: false }]))).toBe(true);
    expect(unseenNoticeCount(linked([{ ...loss, unseen: true }]))).toBe(0);
  });

  test('an error that only repeats why the folder is paused is not counted', () => {
    const state: CloudFolderState = {
      ...linked([row({ kind: 'error', reason: 'disk-full', detail: 'disk-full', unseen: true })]),
      phase: 'paused',
      pauseReason: 'disk-full',
    };
    expect(unseenNoticeCount(state)).toBe(0);
    expect(folderNoticeWaiting(state)).toBe(false);
  });
});

describe('what an info notice says', () => {
  test.each([
    ['link-delete-lost-to-change', 'Brought back notes because its target changed in the cloud'],
    [
      'link-delete-refused',
      "Brought back notes: this account can't delete it from this brain. Ask a brain Owner or Editor for edit access.",
    ],
    [
      'link-delete-workspace-read-only',
      'Brought back notes: this workspace is read-only until a workspace owner subscribes in Billing.',
    ],
  ] as const)('%s reads: %s', (reason, text) => {
    expect(infoRowCopy(row({ reason, path: 'notes' }))).toBe(text);
  });
});

function stuck(
  incidentId: string,
  overrides: Partial<CloudFolderState['stuck'][number]>,
): CloudFolderState['stuck'][number] {
  return {
    incidentId,
    documentPath: incidentId,
    relPath: incidentId,
    reason: 'conflict',
    owner: 'user',
    shape: null,
    detail: null,
    attempts: 1,
    since: 1,
    nextRetryAt: null,
    ...overrides,
  };
}

const credentials = stuck('.env', { reason: 'secret-floor' });

describe('what the folder says needs the person', () => {
  test('a credentials file kept on this computer is not a file that needs the person', () => {
    expect(attentionSummary({ ...linked([]), stuck: [credentials] })).toBeNull();
  });

  test('a folder where sync gave up on a file, and nothing else is wrong, says so', () => {
    const recovery = {
      lifecycle: 'exhausted',
      stage: 'ordinary',
      stop: 'attempts',
      identityUncertain: false,
      maxAttempts: 6,
      deadlineAt: 1,
    } as const;
    const stopped = stuck('notes/plan.md', { owner: 'system', reason: 'internal', recovery });
    expect(attentionSummary({ ...linked([]), stuck: [stopped] })).toBe("1 file couldn't sync");
  });

  test('a credentials file kept on this computer is left out of the count of files that need the person', () => {
    const conflict = stuck('notes/plan.md', {});
    expect(attentionSummary({ ...linked([]), stuck: [credentials, conflict] })).toBe(
      '1 file needs you',
    );
  });

  test('dismissing the last file that needed the person leaves the folder up to date while a credentials file stays listed', () => {
    const conflict = stuck('notes/plan.md', {});
    const state: CloudFolderState = {
      ...linked([]),
      phase: 'needs-attention',
      stuck: [credentials, conflict],
    };
    expect(withoutDismissed(state, new Set([conflict.incidentId]))).toMatchObject({
      phase: 'up-to-date',
      stuck: [credentials],
    });
  });

  test('dismissing the last file that needed the person leaves an unreachable folder offline', () => {
    const link = stuck('notes/link.md', { reason: 'symlink' });
    const state: CloudFolderState = {
      ...linked([]),
      phase: 'needs-attention',
      reachable: false,
      pending: 2,
      stuck: [credentials, link],
    };
    expect(withoutDismissed(state, new Set([link.incidentId])).phase).toBe('offline');
  });

  test('dismissing the last file that needed the person shows changes still waiting to sync', () => {
    const link = stuck('notes/link.md', { reason: 'symlink' });
    const state: CloudFolderState = {
      ...linked([]),
      phase: 'needs-attention',
      pending: 2,
      stuck: [credentials, link],
    };
    expect(withoutDismissed(state, new Set([link.incidentId])).phase).toBe('syncing');
  });

  test('dismissing the last file that needed the person shows a file folder sync is still retrying', () => {
    const link = stuck('notes/link.md', { reason: 'symlink' });
    const retrying = stuck('notes/plan.md', { reason: 'cloud-open-failed', owner: 'system' });
    const state: CloudFolderState = {
      ...linked([]),
      phase: 'needs-attention',
      stuck: [credentials, link, retrying],
    };
    expect(withoutDismissed(state, new Set([link.incidentId])).phase).toBe('repairing');
  });
});
