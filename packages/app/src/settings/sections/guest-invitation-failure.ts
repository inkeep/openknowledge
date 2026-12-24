import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { useLingui } from '@lingui/react/macro';
import { BrainActionError } from '@/lib/data/brain-actions';
import type { BrainAction } from '@/lib/data/settings-access';
import { invitationLimitOf } from '@/lib/data/workspace-actions';
import { unconfirmedResendMessage, useInvitationLimitMessage } from './invitation-failure';

export type GuestInvitationAction = Extract<
  BrainAction,
  'workspaces.invitations.resend' | 'workspaces.invitations.delete'
>;

export function useGuestRefusal() {
  const { t } = useLingui();
  const limitMessage = useInvitationLimitMessage();
  return (error: BrainActionError): string | undefined => {
    const refusal = classifyPublicApiError(error.cause);
    switch (refusal.cause) {
      case 'COMPANY_DOMAIN_GUEST_BLOCKED':
        return t`Company emails require a paid workspace seat.`;
      case 'RECIPIENT_IS_MEMBER':
        return t`Already a workspace member.`;
      case 'RECIPIENT_IS_GUEST':
        return t`Already a guest.`;
      case 'MEMBER_LIMIT':
        return t`This workspace has reached its guest limit.`;
      case 'WORKSPACE_READ_ONLY':
        return t`This workspace is read-only.`;
      case 'ALREADY_INVITED':
        return t`Already invited.`;
      case 'INVITATION_LIMIT': {
        const limit = invitationLimitOf(refusal.data);
        return limit === undefined ? undefined : limitMessage(limit);
      }
      default:
        return undefined;
    }
  };
}

export function useGuestInvitationFailure() {
  const { t } = useLingui();
  const refusalMessage = useGuestRefusal();
  const tryAgain = (action: GuestInvitationAction, email: string): string => {
    switch (action) {
      case 'workspaces.invitations.resend':
        return t`Couldn't resend the invitation to ${email}. Try again.`;
      case 'workspaces.invitations.delete':
        return t`Couldn't cancel the invitation for ${email}. Try again.`;
    }
  };
  const settledElsewhere = (action: GuestInvitationAction, email: string): string => {
    switch (action) {
      case 'workspaces.invitations.resend':
        return t`This invitation is no longer available.`;
      case 'workspaces.invitations.delete':
        return t`${email} already accepted or declined the invitation.`;
    }
  };
  const unanswered = (action: GuestInvitationAction, email: string): string => {
    switch (action) {
      case 'workspaces.invitations.resend':
        return t(unconfirmedResendMessage(email));
      case 'workspaces.invitations.delete':
        return t`It isn't clear whether the invitation for ${email} was canceled. Reload the page to check.`;
    }
  };
  return (error: Error, action: GuestInvitationAction, email: string): string | null => {
    if (!(error instanceof BrainActionError)) return tryAgain(action, email);
    if (error.failure.kind === 'superseded') return null;
    const refusal = refusalMessage(error);
    if (refusal !== undefined) return refusal;
    if (classifyPublicApiError(error.cause).cause === 'INVITATION_UNUSABLE')
      return settledElsewhere(action, email);
    switch (error.failure.kind) {
      case 'hidden':
        return t`This brain is no longer available.`;
      case 'misaddressed':
        return t`This invitation is no longer available.`;
      case 'refused':
        return t`You can't change who has access to this brain.`;
      case 'unanswered':
      case 'unconfirmed':
        return unanswered(action, email);
      case 'declined':
      case 'busy':
      case 'outdated':
      case 'failed':
        return tryAgain(action, email);
    }
  };
}
