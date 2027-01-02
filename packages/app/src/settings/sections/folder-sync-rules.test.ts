import {
  CLOUD_FOLDER_ASSET_NOTICE_REASONS,
  CLOUD_FOLDER_STUCK_REASONS,
  type CloudFolderActivityRow,
  type CloudFolderRecoveryState,
  type CloudFolderState,
  type CloudFolderStuckDoc,
  carriedHoldDetail,
  cloudFolderRestartAction,
  REJECTED_ATTACHMENT_CHANGE_DETAIL,
  REJECTED_NEW_ATTACHMENT_DETAIL,
  RESIDENT_LIMIT_DETAIL,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { beforeAll, describe, expect, test } from 'vitest';
import { errorRowText, infoRowCopy, listedNotices } from '@/lib/cloud-folder-attention';
import {
  cloudFolderBindFailureCopy,
  cloudFolderCommandFailureCopy,
} from '@/lib/cloud-folder-state';
import {
  cloudFolderStuckDocCopy,
  cloudFolderStuckGroupReasonCopy,
  cloudFolderStuckReasonCopy,
} from '@/lib/cloud-folder-stuck-copy';
import { folderLinkOfCloud } from '@/lib/folder-link';
import { i18n } from '@/lib/i18n';

beforeAll(() => {
  i18n.activate('en');
});

function held(overrides: Partial<CloudFolderStuckDoc>): CloudFolderStuckDoc {
  return {
    incidentId: 'incident-1',
    documentPath: 'notes/plan.md',
    relPath: 'notes/plan.md',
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

function recovering(
  recovery: Partial<CloudFolderRecoveryState>,
  overrides: Partial<CloudFolderStuckDoc> = {},
): CloudFolderStuckDoc {
  return held({
    owner: 'system',
    reason: 'unreachable',
    recovery: {
      lifecycle: 'scheduled',
      stage: 'ordinary',
      stop: null,
      identityUncertain: false,
      maxAttempts: 6,
      deadlineAt: 1,
      ...recovery,
    },
    ...overrides,
  });
}

function linked(overrides: Partial<CloudFolderState>): CloudFolderState {
  return {
    projectUrl: 'https://cloud.example/acme/field-notes',
    folder: '/Users/ada/Field notes',
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function notice(overrides: Partial<CloudFolderActivityRow>): CloudFolderActivityRow {
  return {
    id: 'row-1',
    path: 'media/mine.png',
    kind: 'info',
    at: 1,
    detail: null,
    reason: 'asset-kept-both',
    unseen: false,
    ...overrides,
  };
}

describe('what a file sync still works on, or gave up on, says', () => {
  const untilResolved = { retriesUntilResolved: true } as const;
  const retrying = "Sync tries again on its own, so there's nothing to do.";

  test.each<[string, CloudFolderStuckDoc, string, string]>([
    [
      'being retried by a process that reports no attempts',
      held({ owner: 'system', reason: 'internal' }),
      'Retrying',
      retrying,
    ],
    ['on its second try', recovering({}, { attempts: 2 }), 'Retrying · attempt 2 of 6', retrying],
    [
      'one fast try short of slow retries',
      recovering(untilResolved, { attempts: 5 }),
      'Retrying · attempt 5 of 6',
      retrying,
    ],
    [
      'on slow retries',
      recovering(untilResolved, { attempts: 6 }),
      "Couldn't sync this file",
      'Sync keeps trying on its own and catches up when the cloud answers.',
    ],
    [
      'on slow retries and missing here',
      recovering({ ...untilResolved, localCopy: 'absent' }, { attempts: 7 }),
      "Couldn't sync this file",
      "This file isn't in the folder on this device. Sync keeps trying on its own and catches up when the cloud answers.",
    ],
    [
      'on slow retries after it was deleted here',
      recovering(
        { ...untilResolved, localCopy: 'absent', unsentLocalChange: 'deletion' },
        { attempts: 7 },
      ),
      "Couldn't sync this deletion",
      "This file is no longer in the folder, but its cloud copy wasn't deleted. Sync keeps trying on its own and catches up when the cloud answers.",
    ],
    [
      'waiting for the cloud to open it',
      recovering({}, { attempts: 4, detail: RESIDENT_LIMIT_DETAIL }),
      'Waiting to sync',
      'This brain has reached its limit for open documents. Sync will try again automatically.',
    ],
    [
      'stopped, with no word on its local copy',
      recovering({ lifecycle: 'exhausted', stop: 'attempts' }),
      "Couldn't sync this file",
      'Automatic retries stopped. Your file is kept. Edit it to try again, or report the problem.',
    ],
    [
      'stopped and still in the folder',
      recovering({ lifecycle: 'exhausted', stop: 'attempts', localCopy: 'present' }),
      "Couldn't sync this file",
      'Automatic retries stopped. Your file is kept. Choose Check again to try once more safely, or edit the file.',
    ],
    [
      'stopped and missing here for any reason but a deletion',
      recovering({ lifecycle: 'exhausted', stop: 'attempts', localCopy: 'absent' }),
      "Couldn't sync this file",
      "Automatic retries stopped. This file isn't in the folder on this device. Report the problem if it should be here.",
    ],
    [
      'stopped after it was deleted here',
      recovering({
        lifecycle: 'exhausted',
        stop: 'deadline',
        localCopy: 'absent',
        unsentLocalChange: 'deletion',
      }),
      "Couldn't sync this deletion",
      "Automatic retries stopped. This file is no longer in the folder, but its cloud copy wasn't deleted. To delete it, delete the page in the app. To keep it, put the file back in the folder.",
    ],
    [
      'interrupted while it was being created',
      recovering({ lifecycle: 'blocked', identityUncertain: true }),
      "Couldn't confirm this file reached the cloud",
      'Your file is unchanged. Compare it with the cloud copy before you decide what to keep.',
    ],
    [
      'interrupted while it was being created and still in the folder',
      recovering({ lifecycle: 'blocked', identityUncertain: true, localCopy: 'present' }),
      "Couldn't confirm this file reached the cloud",
      "Your file is unchanged. Check again looks in the cloud first and uploads only if that can't duplicate the document or overwrite changes.",
    ],
  ])('a file %s', (_state, doc, reason, nextStep) => {
    expect(cloudFolderStuckDocCopy(doc)).toEqual({ reason, nextStep });
  });
});

describe('what a file that waits for the person says', () => {
  const lastSyncedAt = Date.UTC(2026, 9, 20, 14, 5);
  const when = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
    lastSyncedAt,
  );
  const busy = { reason: 'changes-too-often', relPath: 'logs/new\u202egol.txt' } as const;
  const stopsChanging = 'It syncs once the file stops changing, or choose Try again.';

  test.each<[string, Partial<CloudFolderStuckDoc>, string, string | null]>([
    [
      'deleted in the cloud after it changed here',
      { shape: 'modify-delete' },
      'You changed this file, but it was deleted in the cloud',
      null,
    ],
    [
      'whose upload the cloud rejected',
      { reason: 'cloud-rejected', detail: REJECTED_NEW_ATTACHMENT_DETAIL },
      "Couldn't sync this file",
      'Automatic retries stopped. Your file is kept. Edit it to try again, or report the problem.',
    ],
    [
      'whose change the cloud rejected',
      { reason: 'cloud-rejected', detail: REJECTED_ATTACHMENT_CHANGE_DETAIL },
      "Couldn't sync this file",
      null,
    ],
    [
      'that keeps changing, with the time it last synced',
      { ...busy, lastSyncedAt },
      `new\\u202egol.txt changes too often to sync. Last synced ${when}.`,
      stopsChanging,
    ],
    [
      'that keeps changing and never synced',
      { ...busy, lastSyncedAt: null },
      'new\\u202egol.txt changes too often to sync. Not synced yet.',
      stopsChanging,
    ],
    [
      'in a folder the app reserves',
      { reason: 'reserved-path', relPath: '__file__/x.txt' },
      "__file__/x.txt is in __file__/, a folder reserved for the app, so it isn't synced.",
      'Move it out of __file__/ or rename that folder to sync it.',
    ],
    [
      'over the document limit that cannot be kept as a file',
      {
        reason: 'page-too-large',
        relPath: 'skills/x/notes.md',
        limitBytes: 512 * 1024,
        canKeepAsFile: false,
      },
      "notes.md is larger than the 512 KiB document limit, so your change wasn't uploaded.",
      'Make the file smaller to sync it.',
    ],
    [
      'that looks like credentials',
      { reason: 'secret-floor', relPath: 'deploy/.envrc' },
      '.envrc looks like a credentials file, so it was not uploaded.',
      "If it holds credentials and there's a copy in the cloud, first update OpenKnowledge on every computer that syncs this brain, including your teammates'. Then delete the copy in the cloud. On a computer with an older version, that can delete the file too. Then replace the credentials. If it holds no credentials and no tool needs its exact name, rename it to sync it.",
    ],
    [
      'whose name clashes with a file the host names',
      { reason: 'name-clash', relPath: 'media/photo.png', clashesWith: 'media/Photo.png' },
      'photo.png clashes with media/Photo.png, whose name differs only by letter case or accents.',
      'Rename one of the two files to sync both.',
    ],
    [
      'whose name clashes with a file the host does not name',
      { reason: 'name-clash', relPath: 'media/photo.png' },
      "This file's name differs from another file's only by letter case or accents",
      'Rename one of the two files to sync both.',
    ],
  ])('a file %s', (_state, overrides, reason, nextStep) => {
    expect(cloudFolderStuckDocCopy(held(overrides))).toEqual({ reason, nextStep });
  });

  test('every reason reads as a cause of its own, and one from a newer host still says the file is not syncing', () => {
    const reasonsBySentence = Map.groupBy(CLOUD_FOLDER_STUCK_REASONS, (reason) =>
      cloudFolderStuckReasonCopy(reason, null, null),
    );
    expect([...reasonsBySentence.values()].filter((reasons) => reasons.length > 1)).toEqual([
      ['cloud-open-too-large', 'cloud-edit-too-large'],
      ['cloud-rejected', 'unreachable', 'internal'],
    ]);
    expect(cloudFolderStuckReasonCopy('a-reason-from-a-newer-host', null, null)).toBe(
      "This file isn't syncing",
    );
  });

  test.each<[CloudFolderStuckDoc['reason'], RegExp]>([
    [
      'page-not-utf8',
      /your change wasn't uploaded.*replaces the shared page with a file for everyone/,
    ],
    ['cloud-open-too-large', /Copy the content and any unsynced edits/],
    ['cloud-edit-capacity', /Your local file is kept/],
    ['page-storage-limit', /Your local file is kept/],
    ['project-storage-full', /this change wasn't synced.*empty the trash/],
    ['empty-file', /the cloud keeps its earlier copy/],
    ['local-copy-damaged', /wasn't uploaded/],
    ['special-file', /Dismiss this row if you meant to keep it here/],
    [
      'inbound-floor',
      /isn't synced from the cloud to this computer.*Download it from the cloud if you need it here and don't have it\. If it holds credentials or nobody needs it in the cloud, first update OpenKnowledge on every computer that syncs this brain, including your teammates'\. Then delete the copy in the cloud\. On a computer with an older version, that can delete the file too\. Replace any credentials it holds\./,
    ],
    ['name-unsupported-here', /isn't written here.*rename it in the cloud/],
  ])('a %s hold says what became of the content or what to do about it', (reason, promise) => {
    const { reason: sentence, nextStep } = cloudFolderStuckDocCopy(held({ reason }));
    expect(`${sentence} ${nextStep ?? ''}`).toMatch(promise);
  });

  test.each<[string, Partial<CloudFolderStuckDoc>, string]>([
    [
      'uploads the cloud rejected',
      { reason: 'cloud-rejected', detail: REJECTED_NEW_ATTACHMENT_DETAIL },
      "Couldn't sync this file",
    ],
    [
      'changes the cloud rejected',
      { reason: 'cloud-rejected', detail: REJECTED_ATTACHMENT_CHANGE_DETAIL },
      "Couldn't sync this file",
    ],
    [
      'pages the cloud rejected',
      { reason: 'cloud-rejected', detail: 'rejected by the project' },
      "OpenKnowledge couldn't reconnect this file to its cloud copy",
    ],
    [
      'holds carried over from the move',
      { detail: carriedHoldDetail('hard-link') },
      'Files with a second hard link',
    ],
  ])('a folder of %s is headed by that cause', (_files, overrides, heading) => {
    expect(cloudFolderStuckGroupReasonCopy(held(overrides))).toBe(heading);
  });

  test('a dismissed file still counts as not synced, unless it is meant to stay on this computer', () => {
    const statusWith = (doc: CloudFolderStuckDoc) => folderLinkOfCloud(linked({}), [doc]);
    expect(statusWith(held({ reason: 'cloud-removed-by-member' }))).toMatchObject({
      status: { kind: 'dismissed-files', count: 1 },
    });
    expect(statusWith(held({ reason: 'secret-floor' }))).toMatchObject({
      status: { kind: 'in-sync' },
    });
  });
});

describe('what a folder sync notice says', () => {
  test.each<[CloudFolderActivityRow['reason'], string | null, string]>([
    [
      'asset-kept-both',
      'media/theirs.png',
      "Kept your copy as media/theirs.png. The cloud's version is at media/mine.png",
    ],
    ['asset-kept-both', null, "Kept both your copy and the cloud's version of media/mine.png"],
    [
      'asset-rename-lost-to-rename',
      'media/theirs.png',
      'Used the cloud name media/theirs.png instead of your local name media/mine.png',
    ],
    [
      'asset-delete-lost-to-change',
      'media/theirs.png',
      'Brought back media/theirs.png as media/mine.png because it was renamed in the cloud',
    ],
    [
      'asset-rename-target-occupied',
      'media/theirs.png',
      "Couldn't move media/theirs.png to media/mine.png because another file is already there",
    ],
    [
      'create-collision-suffixed',
      'media/mine (local).png',
      'Renamed to media/mine (local).png — the cloud already had a media/mine.png',
    ],
    ['create-collision-suffixed', null, 'Handled automatically'],
    ['create-collision-suffixed', '', 'Handled automatically'],
    [
      'asset-trashed',
      '/state/trash/media/mine.png',
      'media/mine.png was deleted in the cloud. The local copy was moved to the sync trash',
    ],
    [
      'rename-replacement-saved',
      '/state/trash/media/mine.png',
      'Saved your replacement for media/mine.png to /state/trash/media/mine.png',
    ],
    [
      'delete-lost-to-edit',
      'internal bookkeeping',
      'Brought back media/mine.png — it changed in the cloud after you deleted it',
    ],
    [
      'asset-storage-quota-exceeded',
      '100 GB',
      'media/mine.png is waiting to upload. This brain has reached its 100 GB storage limit',
    ],
    ['a-reason-from-a-newer-host', null, 'Handled automatically'],
  ])('%s with detail %j', (reason, detail, sentence) => {
    expect(infoRowCopy(notice({ reason, detail }))).toBe(sentence);
  });

  test('every asset notice says what happened, with or without a detail, and never prints a detail it does not have', () => {
    const unexplained = CLOUD_FOLDER_ASSET_NOTICE_REASONS.filter((reason) =>
      [null, 'media/theirs.png'].some((detail) =>
        /^Handled automatically$|\bnull\b/.test(infoRowCopy(notice({ reason, detail }))),
      ),
    );
    expect(unexplained).toEqual([]);
  });

  test.each<[string, Partial<CloudFolderActivityRow>, string]>([
    [
      'a known cause',
      { reason: 'disk-full', detail: 'disk-full' },
      'Free up disk space to continue',
    ],
    ['an internal code', { detail: 'write-target-refused' }, 'Folder sync ran into a problem'],
    ['a blank detail', { detail: '   ' }, 'Folder sync ran into a problem'],
    ['no detail', { detail: null }, 'Folder sync ran into a problem'],
    ['a sentence', { detail: 'the cloud refused the write' }, 'the cloud refused the write'],
  ])('an error with %s never shows a code', (_detail, overrides, sentence) => {
    expect(errorRowText(notice({ kind: 'error', reason: null, ...overrides }), null)).toBe(
      sentence,
    );
  });

  test('a missing folder the page already explains is not listed as an error too', () => {
    const missing = notice({ kind: 'error', path: '', reason: 'folder-missing' });
    const safety = {
      bindingId: 'binding-1',
      generation: 1,
      phase: 'paused',
      holds: [{ kind: 'root-missing', since: 1, detail: { cause: 'absent' } }],
      rescanRequired: false,
    } as const;
    expect(listedNotices(linked({ activity: [missing] }))).toEqual([missing]);
    expect(listedNotices(linked({ phase: 'paused', safety, activity: [missing] }))).toEqual([]);
  });

  test('only the newest twenty notices are listed', () => {
    const activity = Array.from({ length: 34 }, (_, index) => notice({ id: `row-${index}` }));
    expect(listedNotices(linked({ activity }))).toEqual(activity.slice(0, 20));
  });
});

describe('what a stopped folder offers', () => {
  test.each<[string, Partial<CloudFolderState>, ReturnType<typeof cloudFolderRestartAction>]>([
    ['in sync', {}, null],
    [
      'waiting to try again',
      { phase: 'paused', startRetry: 'waiting', restartable: false },
      'retry-now',
    ],
    [
      'trying again',
      { phase: 'starting', startRetry: 'starting', restartable: false },
      'retrying-now',
    ],
    ['out of retries', { phase: 'error', startRetry: 'stopped', restartable: true }, 'restart'],
    [
      'missing but restartable',
      { phase: 'paused', pauseReason: 'folder-missing', restartable: true },
      'restart',
    ],
    ['stopped with nothing to restart', { phase: 'error', restartable: false }, null],
    [
      'crashed, from an older background process',
      { phase: 'paused', pauseReason: 'crashed' },
      'restart',
    ],
    ['stopped, from an older background process', { phase: 'error' }, 'restart'],
    ['locked, from an older background process', { phase: 'paused', pauseReason: 'locked' }, null],
  ])('a folder %s', (_state, overrides, action) => {
    expect(cloudFolderRestartAction(linked(overrides))).toBe(action);
  });
});

describe('why a folder choice or command was refused', () => {
  const message = "EACCES: permission denied, realpath '/Volumes/Archive'";

  test('advice from the host outranks its reason, an unsafe place is named, and a cancelled choice says nothing', () => {
    expect(cloudFolderBindFailureCopy({ reason: 'error', message, advice: 'choose-folder' })).toBe(
      "This folder's sync records can't be used, so nothing was uploaded. Choose a new, empty folder to get the cloud copy.",
    );
    expect(
      cloudFolderBindFailureCopy({
        reason: 'unsafe-location',
        unsafeLocation: 'home-directory',
        message,
      }),
    ).toBe("That's your home folder. Choose a folder inside it instead.");
    expect(
      cloudFolderBindFailureCopy({
        reason: 'unsafe-location',
        unsafeLocation: 'volume-root',
        message,
      }),
    ).toBe(
      "That's the top of a mounted disk, disk image or network share. Choose a folder inside it instead.",
    );
    expect(cloudFolderBindFailureCopy({ reason: 'cancelled', message })).toBeNull();
  });

  test('a file over the upload limit is told the limit when the host names one', () => {
    expect(cloudFolderCommandFailureCopy('too-large', 20 * 1024 * 1024)).toBe(
      'This file is larger than the 20 MiB upload limit; make it smaller and try again',
    );
    expect(cloudFolderCommandFailureCopy('too-large')).toBe(
      'This file is larger than the upload limit; make it smaller and try again',
    );
  });
});
