import { decomposedPathSegment } from '@inkeep/openknowledge-core/asset-naming';
import { reservedAppFolderOf } from '@inkeep/openknowledge-core/constants/cc1';
import {
  CLOUD_FOLDER_STUCK_NEXT_STEP,
  type CloudAssetRoot,
  type CloudFolderConflictShape,
  type CloudFolderStuckDoc,
  type CloudFolderStuckNextStep,
  type CloudFolderStuckReason,
  carriedHoldCause,
  cloudFolderAttachmentChangeRejected,
  cloudFolderNewAttachmentRejected,
  cloudFolderStuckRecheckable,
  cloudFolderStuckRetryingSlowly,
  cloudFolderStuckStopped,
  cloudFolderWaitingForOpenDocument,
  EMPTIED_CONFLICT_DETAIL,
  isCloudFolderStuckReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  type UploadLimits,
  type UploadRefusal,
  uploadRefusal,
} from '@inkeep/openknowledge-core/uploads';
import { i18n } from '@lingui/core';
import { t } from '@lingui/core/macro';
import { uploadRefusalCopy } from '@/editor/image-upload/upload-refusal-copy';
import { assetFileName } from '@/lib/asset-file-name';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { WAITING_CAUSE_LABELS } from '@/lib/waiting-cause-labels';

function escalatedCopy(): string {
  return t`OpenKnowledge couldn't reconnect this file to its cloud copy`;
}

function rejectedFileNextStep(): string {
  return t`Automatic retries stopped. Your file is kept. Edit it to try again, or report the problem.`;
}

function documentTooLargeToSync(): string {
  return t`This document or its edit history is too large to sync. Copy the content and any unsynced edits to one or more new documents, then check the content and links.`;
}

function rejectedFileReason(): string {
  return t`Couldn't sync this file`;
}

function heldRejectedFileCopy(): CloudFolderStuckRowCopy {
  return { reason: rejectedFileReason(), nextStep: rejectedFileNextStep() };
}

const STUCK_REASON_COPY: Record<
  CloudFolderStuckReason,
  (shape: CloudFolderConflictShape | null, detail: string | null) => string
> = {
  conflict: (shape, detail) => {
    if (shape === 'modify-delete') return t`You changed this file, but it was deleted in the cloud`;
    return detail === EMPTIED_CONFLICT_DETAIL
      ? t`Most of this file's text was deleted, on this device, in the cloud or both`
      : t`You and the cloud both changed this file`;
  },
  'cloud-conflict-markers': () =>
    t`The cloud copy has conflict markers; fix it in the cloud editor`,
  'path-refused': () =>
    t`Couldn't sync this path. Check that it's included in sync and stays inside the folder.`,
  permission: () =>
    t`OpenKnowledge can't access this file — check the permissions on it and its folder`,
  'too-large': () => t`This file is too large to upload`,
  'cloud-open-too-large': documentTooLargeToSync,
  'cloud-open-failed': () =>
    t`The server couldn't open this page, so it wasn't synced. Choose Try again.`,
  'page-too-large': () =>
    t`This document is larger than the document limit, so your change wasn't uploaded`,
  'page-not-utf8': () =>
    t`This page's file isn't saved as UTF-8 text, so your change wasn't uploaded`,
  'cloud-edit-too-large': documentTooLargeToSync,
  'cloud-edit-capacity': () =>
    t`This brain's editing capacity is full. Your local file is kept. Wait for capacity, then choose Try again.`,
  'project-storage-full': () =>
    t`This brain is full, so this change wasn't synced. Delete pages in the app and empty the trash there to free space, then choose Try again.`,
  'page-storage-limit': () =>
    t`This workspace is over its document storage limit (pages and other editable files), so this file wasn't added. Your local file is kept. Delete documents or upgrade the workspace plan, then choose Try again.`,
  'cloud-rejected': escalatedCopy,
  unreachable: escalatedCopy,
  internal: escalatedCopy,
  'unsupported-file': () => t`The cloud can't store this kind of file`,
  'name-refused': () => t`The cloud won't accept this file's name. Rename it to sync it`,
  'reserved-path': () => t`This file is in a folder reserved for the app, so it isn't synced`,
  'cloud-copy-damaged': () => t`The cloud copy of this file is damaged`,
  'cloud-redirected': () =>
    t`The cloud sent this file in a way OpenKnowledge can't accept, so it can't be downloaded`,
  'empty-file': () => t`This file was emptied, so the cloud keeps its earlier copy`,
  'local-copy-damaged': () =>
    t`The copy of this file on this device is damaged, so it wasn't uploaded`,
  'cloud-removed-by-member': () => t`Removed from the cloud`,
  'cloud-folder-deleted': () => t`Its folder was deleted in the cloud`,
  'not-uploader': () =>
    t`Another account started uploading this file, so it continues only when that account signs in on this device`,
  'lost-access': () =>
    t`This account can't make changes in this brain. Sign in again, or ask a brain Owner or Editor for edit access.`,
  'changes-too-often': () => t`This file changes too often to sync`,
  symlink: () => t`This is a link, so it isn't synced`,
  'special-file': () =>
    t`This is a pipe, socket or device rather than a regular file, so it isn't synced`,
  'inbound-floor': () =>
    t`This cloud file would go in .git, a credentials path or a folder OpenKnowledge never syncs, so it isn't synced from the cloud to this computer`,
  'secret-floor': () => t`This looks like a credentials file, so it stays on this computer`,
  'name-clash': () =>
    t`This file's name differs from another file's only by letter case or accents`,
  'name-unsupported-here': () =>
    t`This computer can't hold this file's name, so it isn't written here`,
};

type StuckNextStepKey = CloudFolderStuckNextStep | 'shrink';

const STUCK_NEXT_STEP_COPY: Partial<Record<StuckNextStepKey, (doc: StuckRowFacts) => string>> = {
  shrink: () => t`Make the file smaller to sync it.`,
  'shrink-or-move-out': (doc) => {
    if (doc.limitBytes === undefined)
      return t`Make it smaller and it syncs on its own. To keep it only on this computer, move it out of the synced folder. Moving it out also deletes any copy already in the cloud.`;
    const limit = formatLocalizedFileSize(doc.limitBytes);
    return t`Make it ${limit} or smaller and it syncs on its own. To keep it only on this computer, move it out of the synced folder. Moving it out also deletes any copy already in the cloud.`;
  },
  'shrink-or-keep-as-file': () =>
    t`Make the file smaller, or keep it as a read-only file. Keeping it replaces the shared editable document with a file for everyone in this brain.`,
  'save-as-utf8-or-keep-as-file': () =>
    t`Save the file again as UTF-8 to sync it as a page, or keep it as a read-only file. Keeping it replaces the shared page with a file for everyone in this brain.`,
  'wait-for-quiet': () => t`It syncs once the file stops changing, or choose Try again.`,
  'replace-link': () => t`To sync the file, replace the link with a copy of the file it points to.`,
  'dismiss-if-intended': () =>
    t`Only regular files sync. Dismiss this row if you meant to keep it here.`,
  'move-in-cloud': () =>
    t`Download it from the cloud if you need it here and don't have it. If it holds credentials or nobody needs it in the cloud, first update OpenKnowledge on every computer that syncs this brain, including your teammates'. Then delete the copy in the cloud. On a computer with an older version, that can delete the file too. Replace any credentials it holds.`,
  'rename-if-not-credentials': () =>
    t`If it holds credentials and there's a copy in the cloud, first update OpenKnowledge on every computer that syncs this brain, including your teammates'. Then delete the copy in the cloud. On a computer with an older version, that can delete the file too. Then replace the credentials. If it holds no credentials and no tool needs its exact name, rename it to sync it.`,
  'rename-one': () => t`Rename one of the two files to sync both.`,
  'move-to-other-folder': () => t`Move it to another folder to sync it.`,
  'open-in-browser-or-rename-in-cloud': () =>
    t`Open the brain in the browser to see it, or rename it in the cloud.`,
};

export function cloudFolderStuckReasonCopy(
  reason: string,
  shape: CloudFolderConflictShape | null,
  detail: string | null,
): string {
  return isCloudFolderStuckReason(reason)
    ? STUCK_REASON_COPY[reason](shape, detail)
    : t`This file isn't syncing`;
}

export function cloudFolderStuckGroupReasonCopy(
  doc: Pick<CloudFolderStuckDoc, 'reason' | 'shape' | 'detail'>,
): string {
  if (cloudFolderAttachmentChangeRejected(doc) || cloudFolderNewAttachmentRejected(doc)) {
    return rejectedFileReason();
  }
  const carried = carriedHoldCause(doc);
  return carried === null
    ? cloudFolderStuckReasonCopy(doc.reason, doc.shape, doc.detail)
    : i18n._(WAITING_CAUSE_LABELS[carried]);
}

export interface CloudFolderStuckRowCopy {
  readonly reason: string;
  readonly nextStep: string | null;
}

type StuckRowFacts = Pick<
  CloudFolderStuckDoc,
  | 'relPath'
  | 'reason'
  | 'shape'
  | 'detail'
  | 'limitBytes'
  | 'clashesWith'
  | 'lastSyncedAt'
  | 'canKeepAsFile'
>;

type StuckDocFacts = StuckRowFacts & Pick<CloudFolderStuckDoc, 'owner' | 'attempts' | 'recovery'>;

function stuckRowRefusal(doc: StuckRowFacts): UploadRefusal | undefined {
  const fileName = assetFileName(doc.relPath);
  switch (doc.reason) {
    case 'too-large':
      return doc.limitBytes === undefined
        ? undefined
        : uploadRefusal({ cause: 'too-large', fileName, limitBytes: doc.limitBytes });
    case 'secret-floor':
      return uploadRefusal({ cause: 'path', fileName, pathReason: 'secret-path' });
    case 'name-clash':
      return doc.clashesWith === undefined
        ? undefined
        : uploadRefusal({ cause: 'case-clash', fileName, clashesWith: doc.clashesWith });
    default:
      return undefined;
  }
}

function pageLineCopy(doc: StuckRowFacts, limitBytes: number): string {
  const fileName = escapeNameForDisplay(assetFileName(doc.relPath));
  const limit = formatLocalizedFileSize(limitBytes);
  return t`${fileName} is larger than the ${limit} document limit, so your change wasn't uploaded.`;
}

function churnCopy(doc: StuckRowFacts, lastSyncedAt: number | null): string {
  const fileName = escapeNameForDisplay(assetFileName(doc.relPath));
  if (lastSyncedAt === null) return t`${fileName} changes too often to sync. Not synced yet.`;
  const when = new Intl.DateTimeFormat(i18n.locale || undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(lastSyncedAt);
  return t`${fileName} changes too often to sync. Last synced ${when}.`;
}

function reservedFolderCopy(doc: StuckRowFacts): CloudFolderStuckRowCopy | undefined {
  const folder = reservedAppFolderOf(doc.relPath);
  if (folder === undefined) return undefined;
  const path = escapeNameForDisplay(doc.relPath);
  return {
    reason: t`${path} is in ${folder}, a folder reserved for the app, so it isn't synced.`,
    nextStep: t`Move it out of ${folder} or rename that folder to sync it.`,
  };
}

function inDecomposedFolder(relPath: string): boolean {
  return decomposedPathSegment(relPath.split('/').slice(0, -1).join('/')) !== undefined;
}

function stuckNextStepKey(doc: StuckRowFacts): StuckNextStepKey | undefined {
  if (doc.reason === 'page-too-large' && doc.canKeepAsFile === false) return 'shrink';
  return isCloudFolderStuckReason(doc.reason)
    ? CLOUD_FOLDER_STUCK_NEXT_STEP[doc.reason]
    : undefined;
}

function stuckRowNextStep(doc: StuckRowFacts): string | null {
  const key = stuckNextStepKey(doc);
  const nextStep = key === undefined ? undefined : STUCK_NEXT_STEP_COPY[key];
  return nextStep === undefined ? null : nextStep(doc);
}

function userStuckDocCopy(doc: StuckRowFacts): CloudFolderStuckRowCopy {
  if (cloudFolderAttachmentChangeRejected(doc)) {
    return { reason: rejectedFileReason(), nextStep: null };
  }
  if (cloudFolderNewAttachmentRejected(doc)) return heldRejectedFileCopy();
  const carried = carriedHoldCause(doc);
  if (carried !== null) {
    return {
      reason: i18n._(WAITING_CAUSE_LABELS[carried]),
      nextStep: t`On hold since this brain moved to the cloud. This file doesn't sync until you resolve it.`,
    };
  }
  if (doc.reason === 'changes-too-often' && doc.lastSyncedAt !== undefined) {
    return { reason: churnCopy(doc, doc.lastSyncedAt), nextStep: stuckRowNextStep(doc) };
  }
  if (doc.reason === 'reserved-path') {
    const reserved = reservedFolderCopy(doc);
    if (reserved !== undefined) return reserved;
  }
  if (doc.reason === 'name-refused' && doc.detail !== null && inDecomposedFolder(doc.relPath)) {
    return {
      reason: t`The cloud won't accept the name of this file or of a folder it's in. Rename the file or folder to sync it`,
      nextStep: stuckRowNextStep(doc),
    };
  }
  if (doc.reason === 'page-too-large' && doc.limitBytes !== undefined) {
    return {
      reason: pageLineCopy(doc, doc.limitBytes),
      nextStep: stuckRowNextStep(doc),
    };
  }
  const refusal = stuckRowRefusal(doc);
  if (refusal !== undefined) {
    return { reason: uploadRefusalCopy(refusal).title, nextStep: stuckRowNextStep(doc) };
  }
  return {
    reason: cloudFolderStuckReasonCopy(doc.reason, doc.shape, doc.detail),
    nextStep: stuckRowNextStep(doc),
  };
}

function retryingNextStep(): string {
  return t`Sync tries again on its own, so there's nothing to do.`;
}

function systemStuckDocCopy(doc: StuckDocFacts): CloudFolderStuckRowCopy {
  const recovery = doc.recovery;
  const recheckable = cloudFolderStuckRecheckable(doc);
  if (recovery?.identityUncertain === true) {
    return {
      reason: t`Couldn't confirm this file reached the cloud`,
      nextStep: recheckable
        ? t`Your file is unchanged. Check again looks in the cloud first and uploads only if that can't duplicate the document or overwrite changes.`
        : t`Your file is unchanged. Compare it with the cloud copy before you decide what to keep.`,
    };
  }
  if (cloudFolderStuckStopped(doc) && recovery?.unsentLocalChange === 'deletion') {
    return {
      reason: t`Couldn't sync this deletion`,
      nextStep: t`Automatic retries stopped. This file is no longer in the folder, but its cloud copy wasn't deleted. To delete it, delete the page in the app. To keep it, put the file back in the folder.`,
    };
  }
  if (cloudFolderStuckStopped(doc) && recovery?.localCopy === 'absent') {
    return {
      reason: t`Couldn't sync this file`,
      nextStep: t`Automatic retries stopped. This file isn't in the folder on this device. Report the problem if it should be here.`,
    };
  }
  if (recheckable) {
    return {
      reason: t`Couldn't sync this file`,
      nextStep: t`Automatic retries stopped. Your file is kept. Choose Check again to try once more safely, or edit the file.`,
    };
  }
  if (cloudFolderStuckStopped(doc)) {
    return { reason: t`Couldn't sync this file`, nextStep: rejectedFileNextStep() };
  }
  if (cloudFolderWaitingForOpenDocument(doc)) {
    return {
      reason: t`Waiting to sync`,
      nextStep: t`This brain has reached its limit for open documents. Sync will try again automatically.`,
    };
  }
  if (cloudFolderStuckRetryingSlowly(doc) && recovery?.unsentLocalChange === 'deletion') {
    return {
      reason: t`Couldn't sync this deletion`,
      nextStep: t`This file is no longer in the folder, but its cloud copy wasn't deleted. Sync keeps trying on its own and catches up when the cloud answers.`,
    };
  }
  if (cloudFolderStuckRetryingSlowly(doc) && recovery?.localCopy === 'absent') {
    return {
      reason: t`Couldn't sync this file`,
      nextStep: t`This file isn't in the folder on this device. Sync keeps trying on its own and catches up when the cloud answers.`,
    };
  }
  if (cloudFolderStuckRetryingSlowly(doc)) {
    return {
      reason: t`Couldn't sync this file`,
      nextStep: t`Sync keeps trying on its own and catches up when the cloud answers.`,
    };
  }
  if (recovery === undefined) return { reason: t`Retrying`, nextStep: retryingNextStep() };
  const attempt = doc.attempts;
  const limit = recovery.maxAttempts;
  return { reason: t`Retrying · attempt ${attempt} of ${limit}`, nextStep: retryingNextStep() };
}

export function cloudFolderStuckDocCopy(doc: StuckDocFacts): CloudFolderStuckRowCopy {
  return doc.owner === 'system' ? systemStuckDocCopy(doc) : userStuckDocCopy(doc);
}

export function assetHoldReasonCopy(
  reason: CloudFolderStuckReason,
  root: CloudAssetRoot,
  limits: UploadLimits | undefined,
): string {
  if (root === 'folder' && reason === 'cloud-rejected') return rejectedFileNextStep();
  if (root === 'staging' && reason === 'name-refused') {
    return t`The cloud won't accept this file's name. Remove it and add it again with a different name.`;
  }
  if (reason === 'too-large' && limits !== undefined) {
    const limit = formatLocalizedFileSize(limits.maxSize);
    return t`This file is larger than the ${limit} upload limit.`;
  }
  return cloudFolderStuckReasonCopy(reason, null, null);
}
