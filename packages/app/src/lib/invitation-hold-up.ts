import { msg } from '@lingui/core/macro';
import { namedMessage } from '@/lib/named-message';
import {
  definedFailureData,
  type PublicApiFailure,
  type PublicApiModule,
} from '@/lib/public-api-failure-data';

export type InvitationHoldUp =
  | { readonly reason: 'busy' }
  | { readonly reason: 'administrator-required' }
  | { readonly reason: 'workspace-read-only' }
  | { readonly reason: 'brain-access-blocked' }
  | { readonly reason: 'brain-setting-up' };

export type GuestLimit = 'guest-limit' | 'guest-workspace-limit';

export function guestLimitOf(failure: PublicApiFailure): GuestLimit | null {
  if (failure.cause === 'MEMBER_LIMIT') return 'guest-limit';
  if (failure.cause === 'GUEST_WORKSPACE_LIMIT') return 'guest-workspace-limit';
  return null;
}

export function invitationHoldUp(
  publicApi: PublicApiModule,
  failure: PublicApiFailure,
): InvitationHoldUp | null {
  const data = definedFailureData(failure);
  const { reason } = publicApi.decodeRefusal(data);
  if (failure.kind === 'conflict' && reason === 'busy') return { reason: 'busy' };
  if (failure.kind === 'conflict' && reason === 'administrator_required')
    return { reason: 'administrator-required' };
  if (failure.cause === 'WORKSPACE_READ_ONLY') return { reason: 'workspace-read-only' };
  if (failure.kind === 'conflict' && reason === publicApi.REASON.brain_access_blocked)
    return { reason: 'brain-access-blocked' };
  if (failure.kind === 'conflict' && reason === 'brain_setting_up')
    return { reason: 'brain-setting-up' };
  return null;
}

export function invitationHoldUpMessage(holdUp: InvitationHoldUp['reason'], workspace: string) {
  switch (holdUp) {
    case 'busy':
      return namedMessage(
        msg({
          message:
            "Another change to {workspace} was still being applied, so you haven't joined yet. Your invitation still works. Try again in a moment.",
        }),
        { workspace },
      );
    case 'administrator-required':
      return namedMessage(
        msg({
          message:
            "You can't join {workspace} yet. Ask one of its admins to check its members and sharing, or to contact support@openknowledge.com. Your invitation still works.",
        }),
        { workspace },
      );
    case 'workspace-read-only':
      return namedMessage(
        msg({
          message:
            '{workspace} is read-only until a workspace owner subscribes. Your invitation still works once they do.',
        }),
        { workspace },
      );
    case 'brain-access-blocked':
      return namedMessage(
        msg({
          message:
            "A brain in this invitation to {workspace} can't be shared until we fix a problem with it. Your invitation still works once it's fixed.",
        }),
        { workspace },
      );
    case 'brain-setting-up':
      return namedMessage(
        msg({
          message:
            "A brain in your invitation to {workspace} is still being set up, so you haven't joined yet. Your invitation still works. Try again in a moment.",
        }),
        { workspace },
      );
  }
}
