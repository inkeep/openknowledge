import { useReducer, useRef } from 'react';
import { beginCommentDraftSignOut } from '@/comments/comment-draft-lifecycle';
import { purgeSignedOutCommentDrafts } from '@/comments/comment-draft-sign-out';
import { NOT_SIGNING_OUT, signOutBusy, transitionSignOut } from './sign-out-state';
import { signOutBrowser } from './web-launcher-data';

export type SignOutOutcome = 'busy' | 'refused' | 'leaving';

export function useSignOut(continueTo: (href: string) => void) {
  const [state, dispatch] = useReducer(transitionSignOut, NOT_SIGNING_OUT);
  const attemptInFlight = useRef(false);
  const signOut = async (accountId: string): Promise<SignOutOutcome> => {
    if (attemptInFlight.current) return 'busy';
    attemptInFlight.current = true;
    dispatch({ kind: 'requested' });
    const href = await signOutBrowser();
    if (href === null) {
      attemptInFlight.current = false;
      dispatch({ kind: 'refused' });
      return 'refused';
    }
    dispatch({ kind: 'answered' });
    beginCommentDraftSignOut();
    await purgeSignedOutCommentDrafts(accountId);
    continueTo(href);
    return 'leaving';
  };
  return { busy: signOutBusy(state), failed: state.kind === 'failed', signOut };
}
