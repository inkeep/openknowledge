import { clearSignedOutAccount } from '@inkeep/openknowledge-core/cloud-constants';
import {
  forgetCachedCommentThreadLists,
  forgetEveryCachedCommentThreadList,
} from '@/comments/comment-thread-list-cache';
import { endLocalDiagnosticRecordingForPage } from '../local-diagnostics/recorder';
import { accountWhoseSessionEnds } from '../storage-scope';
import { purgePersistedAccountData } from './persisted-resources';
import { queryClient } from './query-client';
import { endAccountRoots, type SessionAnswerAtSignOut } from './query-roots';

export async function endAccountSession(
  sessionAnswer: SessionAnswerAtSignOut = 'take-away',
): Promise<void> {
  const account = accountWhoseSessionEnds();
  purgePersistedAccountData();
  const cleared = Promise.all([
    clearSignedOutAccount(account),
    endLocalDiagnosticRecordingForPage().catch((error: unknown) => {
      console.warn('[sign-out] the on-device diagnostic recording could not be cleared', error);
    }),
    (account === undefined
      ? forgetEveryCachedCommentThreadList()
      : forgetCachedCommentThreadLists(account)
    ).catch((error: unknown) => {
      console.warn('[sign-out] cached comments could not be cleared', error);
    }),
  ]);
  endAccountRoots(queryClient, sessionAnswer);
  await cleared;
}
