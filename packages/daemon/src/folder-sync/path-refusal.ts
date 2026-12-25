import {
  FOLDER_SYNC_LIMITS,
  FolderSyncDocumentPathSchema,
} from '@inkeep/openknowledge-core/public-api';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { PagePathRefusedError } from '../failure-classes.ts';

export function pagePathRefusal(relPath: string): PagePathRefusedError | null {
  return FolderSyncDocumentPathSchema.safeParse(relPath.normalize('NFC')).success
    ? null
    : new PagePathRefusedError(relPath);
}

export function attachmentPathRefused(relPath: string): boolean {
  const path = relPath.normalize('NFC');
  return path.length > FOLDER_SYNC_LIMITS.pathLength || !validateDestinationPath(path).ok;
}
