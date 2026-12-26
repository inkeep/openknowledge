import { Trans, useLingui } from '@lingui/react/macro';
import { useRef, useState } from 'react';
import { type UnsentComments, unsentCommentsOf } from '@/comments/comment-draft-sign-out';
import {
  renderEntityNameList,
  renderShortNameList,
  SHORT_NAME_LIST_LENGTH,
} from '@/components/entity-name';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { signedInAccountUnacknowledgedWritingNames } from '@/lib/pending-brain-record';

export type SignOutConsent = 'none' | 'writing' | 'comments';

interface SignOutQuestion {
  readonly writingBrains: readonly string[];
  readonly comments: UnsentComments;
  readonly signOut: () => void;
}

export function useSignOutWritingConfirmation() {
  const { i18n } = useLingui();
  const [open, setOpen] = useState(false);
  const [question, setQuestion] = useState<SignOutQuestion | null>(null);
  const [checking, setChecking] = useState(false);
  const checkInFlight = useRef(false);
  const canSignOut = async (
    accountId: string,
    consent: SignOutConsent,
    answered: (consent: SignOutConsent) => void,
  ) => {
    if (checkInFlight.current) return false;
    if (consent === 'comments') return true;
    checkInFlight.current = true;
    setChecking(true);
    const comments = await unsentCommentsOf(accountId);
    checkInFlight.current = false;
    setChecking(false);
    const writingBrains = signedInAccountUnacknowledgedWritingNames();
    if ((consent === 'writing' || writingBrains.length === 0) && comments === 'none') return true;
    setQuestion({
      writingBrains,
      comments,
      signOut: () => answered(comments === 'none' ? 'writing' : 'comments'),
    });
    setOpen(true);
    return false;
  };
  const comments = question?.comments ?? 'none';
  const brains = renderEntityNameList(question?.writingBrains ?? [], i18n.locale);
  const onPages = typeof comments === 'string' ? [] : comments.onPages;
  const pages =
    onPages.length > SHORT_NAME_LIST_LENGTH
      ? renderShortNameList(onPages)
      : renderEntityNameList(onPages, i18n.locale);
  return {
    checking,
    canSignOut,
    dialog: (
      <AlertDialog
        key={comments === 'none' ? 'writing' : 'comments'}
        open={open}
        onOpenChange={setOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle multiline>
              {comments === 'none' ? (
                <Trans>Sign out before your writing reaches {brains}?</Trans>
              ) : (
                <Trans>Sign out and delete any unsent comments?</Trans>
              )}
            </AlertDialogTitle>
            <AlertDialogDescription className="wrap-anywhere">
              {comments === 'none' ? null : (
                <span>
                  {comments === 'unknown' ? (
                    <Trans>
                      OpenKnowledge couldn't check for comments, replies and comment edits that
                      haven't been sent. Signing out deletes any it can reach.
                    </Trans>
                  ) : (
                    <Trans>
                      Comments, replies and comment edits that haven't been sent are deleted from
                      this device when you sign out.
                    </Trans>
                  )}{' '}
                  {onPages.length === 0 ? null : (
                    <span>
                      <Trans>This includes comments on {pages}.</Trans>
                    </span>
                  )}{' '}
                  <span>
                    <Trans>
                      Any that OpenKnowledge has already tried to send stay on this device.
                    </Trans>
                  </span>
                </span>
              )}{' '}
              {question === null || question.writingBrains.length === 0 ? null : (
                <span>
                  <Trans>
                    Page edits that haven't reached a brain yet stay on this device, and are added
                    the next time you sign in here and open the brain you wrote them in.
                  </Trans>
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Stay signed in</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              variant={comments === 'none' ? 'default' : 'destructive'}
              onClick={() => {
                setOpen(false);
                question?.signOut();
              }}
            >
              <Trans>Sign out</Trans>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    ),
  };
}
