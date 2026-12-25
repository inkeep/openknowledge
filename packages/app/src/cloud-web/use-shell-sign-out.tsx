import { useLingui } from '@lingui/react/macro';
import { type RegisteredRouter, useRouter } from '@tanstack/react-router';
import { type ReactNode, useEffect, useRef } from 'react';
import { beginCommentDraftSignOut } from '@/comments/comment-draft-lifecycle';
import { purgeSignedOutCommentDrafts } from '@/comments/comment-draft-sign-out';
import { useSignOutPendingUploads } from '@/components/cloud/SignOutPendingUploadsDialog';
import { type SignOutOutcome, useSignOut } from '@/components/launcher/use-sign-out';
import { type ToastId, toast } from '@/lib/toast';
import { useDesktopSignOut } from './desktop-window/desktop-sign-out';
import { accountBridge } from './desktop-window/window-bridge';
import { useSignOutWritingConfirmation } from './use-sign-out-writing-confirmation';

export interface ShellSignOut {
  readonly busy: boolean;
  readonly signingOut: boolean;
  readonly requestSignOut: () => void;
  readonly dialogs: ReactNode;
}

export function useShellSignOut(
  accountId: string,
  signOutOnTheWeb: (() => void) | null,
): ShellSignOut {
  const { t } = useLingui();
  const webSignOut = useSignOut((href) => window.location.assign(href));
  const desktopSignOut = useDesktopSignOut(async () => {
    beginCommentDraftSignOut();
    await purgeSignedOutCommentDrafts(accountId);
  });
  const router: RegisteredRouter | null = useRouter({ warn: false });
  const desktopWindow = router?.options.context?.windowKind !== undefined;
  const pendingUploads = useSignOutPendingUploads(
    desktopWindow ? () => accountBridge().signOutPending() : null,
  );

  const shownFailure = useRef<ToastId | null>(null);
  const ownerGone = useRef(false);
  useEffect(() => {
    ownerGone.current = false;
    return () => {
      ownerGone.current = true;
      if (shownFailure.current !== null) toast.clear(shownFailure.current);
    };
  }, []);
  const writingConfirmation = useSignOutWritingConfirmation();
  const signOutFromShell = async (signOut: () => Promise<SignOutOutcome | 'needs-you'>) => {
    if ((await signOut()) !== 'refused') return;
    if (shownFailure.current !== null) toast.clear(shownFailure.current);
    shownFailure.current = toast.show({
      title: t`You couldn't be signed out. Try again.`,
      tone: 'error',
      lifetime: { kind: 'until-closed' },
      actions: ownerGone.current
        ? undefined
        : {
            main: {
              kind: 'retry',
              label: t`Try again`,
              onSelect: () =>
                void writingConfirmation.confirmSignOut(
                  accountId,
                  () => void signOutFromShell(signOut),
                ),
            },
          },
    });
  };
  const signOutAction = desktopWindow
    ? () =>
        pendingUploads.confirm(
          (pending) => void signOutFromShell(() => desktopSignOut.signOut(pending)),
        )
    : (signOutOnTheWeb ?? (() => void signOutFromShell(() => webSignOut.signOut(accountId))));
  const signingOut = desktopWindow ? desktopSignOut.busy : webSignOut.busy;

  return {
    busy: writingConfirmation.checking || signingOut,
    signingOut,
    requestSignOut: () => void writingConfirmation.confirmSignOut(accountId, signOutAction),
    dialogs: (
      <>
        {writingConfirmation.dialog}
        {pendingUploads.dialog}
      </>
    ),
  };
}
