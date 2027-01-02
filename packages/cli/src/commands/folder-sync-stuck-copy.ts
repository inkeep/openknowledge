import {
  type CloudFolderStuckReason,
  EMPTIED_CONFLICT_DETAIL,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import { brainCliProduct } from '../brain/running-product.ts';

interface StuckFileCopy {
  readonly detail: string;
  readonly next: string;
}

const KEEP_LOCAL =
  'To keep it only on this computer, move it out of the synced folder. Moving it out also deletes any copy already in the cloud.';

const chooseInSettings = (action: string) =>
  `choose ${action} for it in the folder sync settings of the ${brainCliProduct().productName} app.`;

export function oversizedFileCopy({
  limitBytes,
  sizeBytes,
}: {
  readonly limitBytes: number | undefined;
  readonly sizeBytes: number | undefined;
}): StuckFileCopy {
  const limit = limitBytes === undefined ? null : formatFileSize(limitBytes);
  const size = sizeBytes === undefined ? null : formatFileSize(sizeBytes);
  const limitName = limit === null ? 'upload limit' : `${limit} upload limit`;
  if (limitBytes !== undefined && sizeBytes !== undefined && sizeBytes <= limitBytes)
    return {
      detail: `Sync held this file as too large. It is now ${size}, within the ${limitName}.`,
      next: "Unless sync is paused, it checks a changed file again on its own, so run status again in a minute. If it's still listed then, make the file smaller.",
    };
  return {
    detail:
      size === null
        ? `This file is larger than the ${limitName}.`
        : size === limit
          ? `This file is just over the ${limitName}.`
          : `This file is ${size}, larger than the ${limitName}.`,
    next: `Make it ${limit === null ? 'smaller' : `${limit} or smaller`} and it syncs on its own. ${KEEP_LOCAL}`,
  };
}

const CONFLICT_CODES: ReadonlySet<string> = new Set([
  'block-conflict',
  'create-collision-diverged',
  'dropped-local-line',
  'name-taken',
  'repair-divergence',
  EMPTIED_CONFLICT_DETAIL,
]);

export function stuckCodeCopy({
  reason,
  detail,
}: {
  readonly reason: CloudFolderStuckReason | null;
  readonly detail: string | null;
}): StuckFileCopy | null {
  if (reason === 'cloud-conflict-markers' && detail === 'conflict-markers')
    return stuckReasonCopy(reason);
  if (reason !== 'conflict' || detail === null || !CONFLICT_CODES.has(detail)) return null;
  const copy = stuckReasonCopy(reason);
  return copy === null || detail !== EMPTIED_CONFLICT_DETAIL
    ? copy
    : { ...copy, detail: "Most of this file's text was deleted, here, in the cloud or both." };
}

export function stuckReasonCopy(
  reason: Exclude<CloudFolderStuckReason, 'too-large'>,
): StuckFileCopy | null {
  switch (reason) {
    case 'conflict':
      return {
        detail: "The copies here and in the cloud differ, and sync can't tell which to keep.",
        next: `To pick the version to keep, ${chooseInSettings('Resolve')}`,
      };
    case 'cloud-conflict-markers':
      return {
        detail: 'The cloud copy has conflict markers.',
        next: 'Remove the markers from the page in the cloud and it syncs on its own.',
      };
    case 'path-refused':
      return {
        detail: "Sync can't use this path.",
        next: "Check that it's included in sync and stays inside the folder.",
      };
    case 'permission':
      return {
        detail: "Sync can't access this file.",
        next: `Fix the permissions on it and its folder, then ${chooseInSettings('Try again')}`,
      };
    case 'unsupported-file':
      return { detail: "The cloud can't store this kind of file.", next: KEEP_LOCAL };
    case 'name-refused':
      return {
        detail: "The cloud won't accept this file's name.",
        next: 'Rename it to sync it.',
      };
    case 'reserved-path':
      return {
        detail: 'This file is in a folder reserved for the app.',
        next: 'Move it to another folder to sync it.',
      };
    case 'cloud-copy-damaged':
      return {
        detail: 'The cloud copy of this file is damaged.',
        next: `To fetch it once more, ${chooseInSettings('Download again')}`,
      };
    case 'cloud-redirected':
      return {
        detail: "The cloud sent this file in a way sync can't accept, so it can't be downloaded.",
        next: `To fetch it once more, ${chooseInSettings('Download again')}`,
      };
    case 'empty-file':
      return {
        detail: 'This file was emptied, so the cloud keeps its earlier copy.',
        next: 'Put its content back and it syncs on its own.',
      };
    case 'local-copy-damaged':
      return {
        detail: "The copy of this file on this computer is damaged, so it wasn't uploaded.",
        next: 'Replace it with a good copy and it syncs on its own.',
      };
    case 'cloud-removed-by-member':
      return {
        detail: 'This file was removed from the cloud. The copy here is kept.',
        next: `To put it back in the cloud, ${chooseInSettings('Upload again')}`,
      };
    case 'cloud-folder-deleted':
      return {
        detail: "This file's folder was deleted in the cloud. The copy here is kept.",
        next: `To put it back in the cloud, ${chooseInSettings('Upload again')}`,
      };
    case 'not-uploader':
      return {
        detail: 'Another account started uploading this file.',
        next: 'Sign in to that account on this computer to continue the upload.',
      };
    case 'lost-access':
      return {
        detail: "This account can't make changes in this brain.",
        next: `Sign in again, or ask a brain Owner or Editor for edit access. Then ${chooseInSettings('Try again')}`,
      };
    case 'changes-too-often':
      return {
        detail: 'This file changes too often to sync.',
        next: 'It syncs on its own once it stops changing.',
      };
    case 'symlink':
      return {
        detail: "This is a link, so it isn't synced.",
        next: 'To sync the file, replace the link with a copy of the file it points to.',
      };
    case 'special-file':
      return {
        detail: "This is a pipe, socket or device, so it isn't synced.",
        next: 'Only regular files sync. Leave it if you meant to keep it here.',
      };
    case 'inbound-floor':
      return {
        detail:
          "This cloud file would go in .git, a credentials path or a folder that never syncs, so it isn't synced from the cloud to this computer.",
        next: "Download it from the cloud if you need it here and don't have it. If it holds credentials or nobody needs it in the cloud, first update OpenKnowledge on every computer that syncs this brain, including your teammates'. Then delete the copy in the cloud. On a computer with an older version, that can delete the file too. Replace any credentials it holds.",
      };
    case 'secret-floor':
      return {
        detail: 'This looks like a credentials file.',
        next: "If it holds credentials and there's a copy in the cloud, first update OpenKnowledge on every computer that syncs this brain, including your teammates'. Then delete the copy in the cloud. On a computer with an older version, that can delete the file too. Then replace the credentials. If it holds no credentials and no tool needs its exact name, rename it to sync it.",
      };
    case 'name-clash':
      return {
        detail: "This file's name differs from another file's only by letter case or accents.",
        next: 'Rename one of the two files to sync both.',
      };
    case 'name-unsupported-here':
      return {
        detail: "This computer can't hold this file's name, so it isn't written here.",
        next: 'Open the brain in the browser to see it, or rename it in the cloud.',
      };
    case 'cloud-open-too-large':
    case 'cloud-open-failed':
    case 'page-too-large':
    case 'page-not-utf8':
    case 'cloud-edit-too-large':
    case 'cloud-edit-capacity':
    case 'project-storage-full':
    case 'page-storage-limit':
    case 'cloud-rejected':
    case 'unreachable':
    case 'internal':
      return null;
  }
}
