import type { CloudSignOutPendingChoice } from '@inkeep/openknowledge-core/desktop-bridge';
import { endAccountSession } from '@/lib/data/end-account-session';
import { showBackgroundProcessMessage } from './background-process-message';
import { noteKeptFilesForNextPage, showKeptFilesNotice } from './kept-files-notice';
import { accountBridge } from './window-bridge';

export async function signOutDesktop(
  pending: CloudSignOutPendingChoice,
  signedOut: () => Promise<void>,
) {
  const answer = await accountBridge()
    .signOut({ pending })
    .catch((error: unknown) => {
      console.warn('[desktop-sign-out] the sign-out request failed', error);
      return null;
    });
  if (answer?.kind === 'background-process-needs-you') {
    showBackgroundProcessMessage();
    if (answer.uploadsKept) showKeptFilesNotice();
    return 'needs-you';
  }
  if (answer?.kind !== 'signed-out') return null;
  if (answer.uploadsKept) noteKeptFilesForNextPage();
  await Promise.all([signedOut(), endAccountSession()]);
  return '/';
}
