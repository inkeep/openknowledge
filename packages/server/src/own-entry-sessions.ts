import { isRestoreSession } from './restore-session.ts';

export const STORED_TEXT_FILE_MIGRATION_SESSION = 'stored-text-file-migration';

const GIT_FENCE_SESSION_PREFIX = 'git-fence:';

export function gitFenceSession(bindingId: string): string {
  return `${GIT_FENCE_SESSION_PREFIX}${bindingId}`;
}

const FOLDER_IMPORT_SESSION_PREFIX = 'import:';

export function folderImportSession(bindingId: string): string {
  return `${FOLDER_IMPORT_SESSION_PREFIX}${bindingId}`;
}

export function isFolderImportSession(session: string): boolean {
  return session.startsWith(FOLDER_IMPORT_SESSION_PREFIX);
}

const FOLDER_CHANGE_SESSION_PREFIX = 'filesync:';

export function folderChangeSession(bindingId: string): string {
  return `${FOLDER_CHANGE_SESSION_PREFIX}${bindingId}`;
}

const FOLDER_REPLACEMENT_PREFIX = `${FOLDER_CHANGE_SESSION_PREFIX}replace:`;

export function folderReplacementSession(bindingId: string): string {
  return `${FOLDER_REPLACEMENT_PREFIX}${bindingId}`;
}

export function isFolderChangeSession(session: string): boolean {
  return (
    session.startsWith(FOLDER_CHANGE_SESSION_PREFIX) || session.startsWith(GIT_FENCE_SESSION_PREFIX)
  );
}

export function isOwnEntrySession(session: string): boolean {
  return (
    isRestoreSession(session) ||
    session.startsWith(FOLDER_REPLACEMENT_PREFIX) ||
    session.startsWith(GIT_FENCE_SESSION_PREFIX) ||
    session === STORED_TEXT_FILE_MIGRATION_SESSION
  );
}
