import type { PublicApiOutputs, UnknownVariant } from '@inkeep/openknowledge-core/public-api';
import { INVITATION_EMAIL_DELIVERIES } from '@inkeep/openknowledge-core/public-api-values';

export type InvitationEmailAnswer = Pick<
  Exclude<PublicApiOutputs['workspaces']['invitations']['create'], { kind: 'unknown' }>,
  'id' | 'emailDelivery' | 'invitationUrl'
>;

export interface InvitationLinkNeeded {
  readonly kind: 'not-sent' | 'unconfirmed';
  readonly invitationId: string | null;
  readonly invitationUrl: string | null;
}

export type InvitationEmail = { readonly kind: 'sent' } | InvitationLinkNeeded;

export function classifyInvitationEmail(
  answer: InvitationEmailAnswer | UnknownVariant,
): InvitationEmail {
  const { id, invitationUrl, emailDelivery } = 'raw' in answer ? answer.raw : answer;
  const invitationId = typeof id === 'string' ? id : null;
  const protocol = typeof invitationUrl === 'string' ? URL.parse(invitationUrl)?.protocol : null;
  const link =
    typeof invitationUrl === 'string' && (protocol === 'https:' || protocol === 'http:')
      ? invitationUrl
      : null;
  switch (INVITATION_EMAIL_DELIVERIES.find((known) => known === emailDelivery)) {
    case 'sent':
      return { kind: 'sent' };
    case 'failed':
    case 'off':
      return { kind: 'not-sent', invitationId, invitationUrl: link };
    case undefined:
      return { kind: 'unconfirmed', invitationId, invitationUrl: link };
  }
}
