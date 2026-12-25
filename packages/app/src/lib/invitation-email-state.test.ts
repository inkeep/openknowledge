import { describe, expect, it } from 'vitest';
import { classifyInvitationEmail } from './invitation-email-state';

const invitationId = 'inv_1';
const invitationUrl = 'https://cloud.test/invitations/inv_1';

describe('classifyInvitationEmail', () => {
  it.each([
    ['sent', { kind: 'sent' }],
    ['failed', { kind: 'not-sent', invitationId, invitationUrl }],
    ['off', { kind: 'not-sent', invitationId, invitationUrl }],
    [
      'a delivery value this client does not know',
      { kind: 'unconfirmed', invitationId, invitationUrl },
    ],
  ] as const)('reads %s', (emailDelivery, expected) => {
    expect(classifyInvitationEmail({ id: invitationId, invitationUrl, emailDelivery })).toEqual(
      expected,
    );
  });

  it('reads the delivery of an unfamiliar invitation kind', () => {
    expect(
      classifyInvitationEmail({
        kind: 'unknown',
        raw: { id: invitationId, kind: 'group', emailDelivery: 'failed', invitationUrl },
      }),
    ).toEqual({ kind: 'not-sent', invitationId, invitationUrl });
  });
});
