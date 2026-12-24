import { createPublicApiClient, ERROR_STATUSES } from '@inkeep/openknowledge-core/public-api';
import { QueryClient } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import {
  BrainActionError,
  cancelBrainInvitation,
  executeBrainAction,
  inviteBrainGuest,
  resendBrainInvitation,
} from '@/lib/data/brain-actions';
import { cloudBrainAnswer } from '@/lib/data/clients/cloud-answers.test-helper';
import { showEachTestOnPage } from '@/lib/data/page-globals.test-helper';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import type { SettingsWriteClients } from '@/lib/data/settings-write';
import { useGuestInvitationFailure, useGuestRefusal } from './guest-invitation-failure';

const GUEST = 'guest@outside.test';
const BRAIN_ID = 'brn_01jcx3r7m8e9fq2v5w6yz0abcd';
const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: 'user_runner',
  workspaceId: 'ws_runner',
  brainId: BRAIN_ID,
  brainPath: '/acme/docs',
};

type Refusal = readonly [code: keyof typeof ERROR_STATUSES, data?: object];

showEachTestOnPage('https://app.test/acme/docs/');

function serverRefusingWith([code, data]: Refusal): SettingsWriteClients {
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://app.test',
    fetch: async (url) =>
      new URL(url).pathname === `/v1/brains/${BRAIN_ID}`
        ? Response.json(
            cloudBrainAnswer({
              brainId: BRAIN_ID,
              workspaceId: SCOPE.workspaceId,
              alias: 'docs',
            }),
          )
        : Response.json(
            { defined: true, code, message: 'Refused by the test server.', data },
            { status: ERROR_STATUSES[code] },
          ),
  });
  return { accountApi: api, brainApi: () => api };
}

async function refusalOf(action: Promise<unknown>): Promise<BrainActionError> {
  const error = await action.then(
    () => expect.unreachable('the server refused it'),
    (reason: unknown) => reason,
  );
  if (!(error instanceof BrainActionError)) throw error;
  return error;
}

function saidBy(useMessage: () => string | null | undefined): string | null | undefined {
  let said: string | null | undefined;
  function Reader() {
    said = useMessage();
    return null;
  }
  renderToStaticMarkup(<Reader />);
  return said;
}

test.each<readonly [...Refusal, string]>([
  ['COMPANY_DOMAIN_GUEST_BLOCKED', {}, 'Company emails require a paid workspace seat.'],
  ['MEMBER_LIMIT', {}, 'This workspace has reached its guest limit.'],
  ['INVITATION_UNUSABLE', {}, 'This invitation is no longer available.'],
  ['NOT_FOUND', { resource: 'invitation' }, 'This invitation is no longer available.'],
])('a resend the server refuses with %s says why', async (code, data, message) => {
  const error = await refusalOf(
    executeBrainAction(
      new QueryClient(),
      serverRefusingWith([code, data]),
      resendBrainInvitation,
      SCOPE,
      'inv_guest',
    ),
  );

  expect(
    saidBy(() => useGuestInvitationFailure()(error, 'workspaces.invitations.resend', GUEST)),
  ).toBe(message);
});

test('a cancellation the guest got ahead of says they already answered', async () => {
  const error = await refusalOf(
    executeBrainAction(
      new QueryClient(),
      serverRefusingWith(['INVITATION_UNUSABLE', {}]),
      cancelBrainInvitation,
      SCOPE,
      'inv_guest',
    ),
  );

  expect(
    saidBy(() => useGuestInvitationFailure()(error, 'workspaces.invitations.delete', GUEST)),
  ).toBe('guest@outside.test already accepted or declined the invitation.');
});

test.each<readonly [...Refusal, string]>([
  ['MEMBER_LIMIT', {}, 'This workspace has reached its guest limit.'],
  [
    'WORKSPACE_READ_ONLY',
    { permission: 'can_share', reasons: ['workspace_read_only'] },
    'This workspace is read-only.',
  ],
  ['RECIPIENT_IS_MEMBER', {}, 'Already a workspace member.'],
  ['RECIPIENT_IS_GUEST', { userId: 'user_guest' }, 'Already a guest.'],
  ['ALREADY_INVITED', {}, 'Already invited.'],
])('an invitation the server refuses with %s says why', async (code, data, message) => {
  const error = await refusalOf(
    executeBrainAction(
      new QueryClient(),
      serverRefusingWith([code, data]),
      inviteBrainGuest,
      SCOPE,
      { email: GUEST, role: 'viewer' },
    ),
  );

  expect(saidBy(() => useGuestRefusal()(error))).toBe(message);
});
