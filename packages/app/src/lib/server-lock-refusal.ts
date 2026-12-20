import type { BrainOpenFailure } from '@inkeep/openknowledge-core/shell-bridge';
import { t } from '@lingui/core/macro';

type LockRefusal = Extract<BrainOpenFailure, { kind: 'cannot-open' }>['lockRefusal'];

export function serverLockRefusalMessage(refusal: LockRefusal): string | undefined {
  if (!refusal) return;
  const { lockPath } = refusal;
  switch (refusal.reason) {
    case 'foreign-owner':
      return t`The server lock at ${lockPath} is a symbolic link or belongs to another account. If another account started OpenKnowledge for this folder, stop it from that account. Only remove the lock and try again after confirming that no OpenKnowledge server is using this folder.`;
    case 'busy':
      return t`Another program has the server lock file at ${lockPath} open. Close that program or wait, then try again.`;
    case 'read-error':
      return t`Couldn't read the server lock. Check that ${lockPath} is a regular file you can read and that you have access to its folder, then try again.`;
    case 'remove-error':
      return t`Couldn't remove the server lock at ${lockPath}. Check your permissions for the file and its parent folder, then try again.`;
    case 'directory-obstruction': {
      const { directory } = refusal;
      return t`Couldn't read the server lock because ${directory} is not a regular folder. Confirm that no OpenKnowledge server is using this folder. Then move ${directory} aside without moving what it links to, and create a regular folder at that path. If it was a link whose target is still available, copy any files you need from that target into the new folder. Then close this brain's windows and open the folder again.`;
    }
  }
  refusal satisfies never;
}
