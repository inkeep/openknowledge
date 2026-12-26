import type { CloudSignOutPendingChoice } from '@inkeep/openknowledge-core/desktop-bridge';
import { useLingui } from '@lingui/react/macro';
import { type RegisteredRouter, useRouter } from '@tanstack/react-router';
import { createContext, type ReactNode, use, useEffect, useRef, useState } from 'react';
import { beginCommentDraftSignOut } from '@/comments/comment-draft-lifecycle';
import { purgeSignedOutCommentDrafts } from '@/comments/comment-draft-sign-out';
import { useSignOutPendingUploads } from '@/components/cloud/SignOutPendingUploadsDialog';
import { signOutBrowser } from '@/components/launcher/web-launcher-data';
import { getBrainScope } from '@/lib/brain-scope';
import {
  beginBrainSessionSignOut,
  cancelBrainSessionSignOut,
  finishRetainedBrainSignOut,
  leaveDocument,
  navigateAfterBrainSave,
} from '@/lib/brain-session-ended';
import { type ToastId, toast } from '@/lib/toast';
import { signOutDesktop } from './desktop-window/desktop-sign-out';
import { accountBridge } from './desktop-window/window-bridge';
import {
  type SignOutConsent,
  useSignOutWritingConfirmation,
} from './use-sign-out-writing-confirmation';

interface WindowSignOut {
  readonly busy: boolean;
  readonly signingOut: boolean;
  readonly request: (accountId: string, refused: () => void, switchAccount?: () => void) => void;
}

const SignOutQuestions = createContext<WindowSignOut | null>(null);

export function ShellSignOutQuestions({ children }: { children: ReactNode }) {
  const router: RegisteredRouter | null = useRouter({ warn: false });
  const desktop = router?.options.context?.windowKind !== undefined;
  const uploads = useSignOutPendingUploads(desktop ? () => accountBridge().signOutPending() : null);
  const writing = useSignOutWritingConfirmation();
  const [signingOut, setSigningOut] = useState(false);
  const inFlight = useRef(false);

  const request: WindowSignOut['request'] = (accountId, refused, switchAccount) => {
    if (inFlight.current) return;
    const signOut = async (pending: CloudSignOutPendingChoice, consent: SignOutConsent) => {
      const answered = (next: SignOutConsent) => {
        if (pending === 'discard') uploads.confirm((choice) => void signOut(choice, next));
        else void signOut(pending, next);
      };
      if (inFlight.current) return;
      inFlight.current = true;
      if (!(await writing.canSignOut(accountId, consent, answered))) {
        inFlight.current = false;
        return;
      }
      setSigningOut(true);
      const began = !desktop && beginBrainSessionSignOut();
      const savesBrain = getBrainScope().brainPath !== null;
      let leaving = false;
      const signedOut = () => {
        leaving = true;
        beginCommentDraftSignOut();
        return purgeSignedOutCommentDrafts(accountId);
      };
      await navigateAfterBrainSave(async () => {
        if (savesBrain && !(await writing.canSignOut(accountId, consent, answered))) return false;
        const href = desktop
          ? await signOutDesktop(pending, signedOut)
          : await signOutBrowser(signedOut);
        if (href === null) {
          refused();
          return false;
        }
        if (href === 'needs-you') return false;
        await leaveDocument(switchAccount ?? (() => window.location.assign(href)));
        return finishRetainedBrainSignOut();
      }, 'sign-out');
      if (!leaving) {
        if (began) cancelBrainSessionSignOut();
        inFlight.current = false;
        setSigningOut(false);
      }
    };
    uploads.confirm((pending) => void signOut(pending, 'none'));
  };
  return (
    <SignOutQuestions value={{ busy: writing.checking || signingOut, signingOut, request }}>
      {children}
      {writing.dialog}
      {uploads.dialog}
    </SignOutQuestions>
  );
}

export function useShellSignOut(accountId: string, switchAccount?: () => void) {
  const { t } = useLingui();
  const host = use(SignOutQuestions);
  if (!host) throw new Error('Sign out requires ShellSignOutQuestions');
  const [failed, setFailed] = useState(false);
  const shownFailure = useRef<ToastId | null>(null);
  const ownerGone = useRef(false);
  useEffect(() => {
    ownerGone.current = false;
    return () => {
      ownerGone.current = true;
      if (shownFailure.current !== null) toast.clear(shownFailure.current);
    };
  }, []);
  const requestSignOut = () => {
    setFailed(false);
    host.request(accountId, refused, switchAccount);
  };
  const refused = () => {
    if (switchAccount && !ownerGone.current) {
      setFailed(true);
      return;
    }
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
              onSelect: requestSignOut,
            },
          },
    });
  };
  return { busy: host.busy, signingOut: host.signingOut, requestSignOut, failed };
}
