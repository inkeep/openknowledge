import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import type { WorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import { createRef } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import type { FileInvitationForYou, InvitationForYou, JoinRow } from '@/lib/invitations-for-you';
import { acceptFileInvitationForYou } from '@/lib/invitations-for-you-actions';
import { fileInvitationOpenMessage } from '@/lib/invitations-for-you-messages';
import { messageContent } from '@/lib/named-message';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { CreateWorkspaceActions, mayCreate } from './CreateWorkspaceActions';
import { initialCreateForm, transitionCreateForm } from './create-form-state';
import { InvitePeopleFields } from './InvitePeople';
import { JoinWorkspaces } from './JoinWorkspaces';
import { type JoinRowResult, joinRow } from './join-row';
import { SETUP_ACTION_IDLE } from './setup-action-state';
import { createSetupWorkspace, type InviteOutcome } from './setup-workspace';

type Answer = () => Response;

const refusal =
  (status: number, code: string, data?: Record<string, unknown>): Answer =>
  () =>
    publicApiError(status, code, code, data);

const dropped: Answer = () => {
  throw new TypeError('Failed to fetch');
};

function answering(answer: Answer): PublicApiClient {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => answer(),
  });
}

function goOffline() {
  vi.stubGlobal('navigator', { onLine: false });
}

beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: 'https://cloud.example.test' as CloudServer,
      onSignedIn: () => {},
    }),
  );
});

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://cloud.example.test' } });
});

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

const INVITER = {
  id: 'user-inviter',
  name: 'Ada Park',
  image: null,
  email: 'inviter@example.test',
};
const WHEN = '2027-01-01T12:00:00.000Z';
const INVITED: InvitationForYou = {
  kind: 'workspace',
  id: 'i-acme',
  workspaceId: 'w-acme',
  workspaceAlias: 'acme',
  workspaceName: 'Acme',
  invitedBy: INVITER,
  email: 'ana@example.test',
  role: 'member',
  status: 'pending',
  acceptedByYou: false,
  brains: [],
  member: false,
  createdAt: WHEN,
  expiresAt: WHEN,
};
const ROWS = {
  company: {
    kind: 'company',
    workspace: { id: 'w-acme', name: 'Acme', alias: 'acme', domain: 'inkeep.test' },
  },
  invitation: { kind: 'invitation', invitation: INVITED },
} as const satisfies Record<JoinRow['kind'], JoinRow>;

function joinList(rows: readonly JoinRow[], result?: JoinRowResult, truncated = false) {
  return renderedMessageText(
    <JoinWorkspaces
      api={answering(dropped)}
      accountId="u"
      rows={rows}
      showHeading={false}
      failure={result?.kind === 'failed' ? result.failure : null}
      onFailure={() => {}}
      onRowRemoved={() => {}}
      truncated={truncated}
      invitationsUnavailable={false}
      onRetryInvitations={() => {}}
      onJoin={() => {}}
      onSignedOut={() => {}}
      focusPageHeading={() => {}}
      action={SETUP_ACTION_IDLE}
      onAction={() => {}}
    />,
  );
}

const PAYMENT =
  "The payment for your seat in Acme didn't go through. We've let the owners know. Try again later.";
const BILLING =
  "Billing for Acme needs attention, so you can't join yet. Ask a workspace owner to contact support at support@openknowledge.com; trying again won't help.";
const NO_SEAT = 'We could not add you to Acme right now. Try again in a moment.';
const UNCONFIRMED = 'OpenKnowledge did not confirm whether you joined Acme. Joining again is safe.';
const BUSY = 'OpenKnowledge is temporarily unavailable. Try again in a few minutes.';
const OFFLINE = 'You appear to be offline. Check your connection and try again.';
const AT_LIMIT =
  "You're a member of the maximum number of workspaces. Leave one of them, then try again.";
const seat = (seatRefusal: string) => refusal(409, 'SEAT_BILLING_REFUSED', { seatRefusal });

describe('a workspace that could not be joined says why, and stays in the list unless it is gone', () => {
  test.each<[JoinRow['kind'], string, Answer, string, 'listed' | 'gone']>([
    [
      'company',
      'not found',
      refusal(404, 'NOT_FOUND'),
      'You can no longer join Acme. Ask one of its admins for an invitation.',
      'gone',
    ],
    [
      'company',
      'forbidden',
      refusal(403, 'FORBIDDEN'),
      "Your pending invitation to Acme can't be used yet. Ask one of its admins to check the invitation.",
      'listed',
    ],
    [
      'company',
      'at the membership limit',
      refusal(409, 'WORKSPACE_MEMBERSHIP_LIMIT'),
      AT_LIMIT,
      'listed',
    ],
    ['company', 'a conflict', refusal(409, 'CONFLICT'), "Couldn't join Acme. Try again.", 'listed'],
    [
      'company',
      'an administrator needed',
      refusal(409, 'ADMINISTRATOR_REQUIRED'),
      "Couldn't join Acme. Ask one of its admins to check its members and sharing, or to contact support@openknowledge.com.",
      'listed',
    ],
    ['company', 'an outage', refusal(503, 'SERVICE_UNAVAILABLE'), BUSY, 'listed'],
    ['company', 'a failed seat payment', seat('payment_failed'), PAYMENT, 'listed'],
    ['company', 'blocked seat billing', seat('billing_blocked'), BILLING, 'listed'],
    [
      'company',
      'no seat to be had',
      refusal(503, 'BILLING_UNAVAILABLE', { seat: true }),
      NO_SEAT,
      'listed',
    ],
    [
      'company',
      'a brain that cannot be shared',
      refusal(409, 'BRAIN_ACCESS_BLOCKED', {}),
      "A brain in this invitation to Acme can't be shared until we fix a problem with it. Your invitation still works once it's fixed.",
      'listed',
    ],
    [
      'company',
      'a brain still being set up',
      refusal(409, 'BRAIN_SETTING_UP'),
      "A brain in your invitation to Acme is still being set up, so you haven't joined yet. Your invitation still works. Try again in a moment.",
      'listed',
    ],
    ['company', 'no answer', dropped, UNCONFIRMED, 'listed'],
    [
      'invitation',
      'no longer usable',
      refusal(409, 'INVITATION_UNUSABLE'),
      'This invitation to Acme can no longer be used. Ask Ada Park (inviter@example.test) to send you a new one.',
      'gone',
    ],
    ['invitation', 'a failed seat payment', seat('payment_failed'), PAYMENT, 'listed'],
    ['invitation', 'blocked seat billing', seat('billing_blocked'), BILLING, 'listed'],
    [
      'invitation',
      'no seat to be had',
      refusal(503, 'BILLING_UNAVAILABLE', { seat: true }),
      NO_SEAT,
      'listed',
    ],
    [
      'invitation',
      'another change being applied',
      refusal(409, 'CONCURRENT_OPERATION', {}),
      "Another change to Acme was still being applied, so you haven't joined yet. Your invitation still works. Try again in a moment.",
      'listed',
    ],
    [
      'invitation',
      'an administrator needed',
      refusal(409, 'ADMINISTRATOR_REQUIRED'),
      "You can't join Acme yet. Ask one of its admins to check its members and sharing, or to contact support@openknowledge.com. Your invitation still works.",
      'listed',
    ],
    [
      'invitation',
      'a read-only workspace',
      refusal(409, 'WORKSPACE_READ_ONLY', { reasons: ['workspace_read_only'] }),
      'Acme is read-only until a workspace owner subscribes. Your invitation still works once they do.',
      'listed',
    ],
    [
      'invitation',
      'at the membership limit',
      refusal(409, 'WORKSPACE_MEMBERSHIP_LIMIT'),
      AT_LIMIT,
      'listed',
    ],
    ['invitation', 'no answer', dropped, UNCONFIRMED, 'listed'],
  ])('%s: %s', async (kind, _answer, answer, message, listed) => {
    const result = await joinRow(answering(answer), 'u', ROWS[kind]);
    expect(result).toMatchObject({ kind: 'failed', rowGone: listed === 'gone' });
    expect(joinList([], result)).toBe(message);
  });

  test.each(['company', 'invitation'] as const)(
    'while offline, a %s join that reaches Cloud goes through and one that does not says so',
    async (kind) => {
      goOffline();
      const joined = () =>
        Response.json({
          ...INVITED,
          status: 'accepted',
          member: true,
          acceptedByYou: true,
          membershipState: 'applied',
        });
      expect(await joinRow(answering(joined), 'u', ROWS[kind])).toMatchObject({ kind: 'joined' });
      const result = await joinRow(answering(dropped), 'u', ROWS[kind]);
      expect(result).toMatchObject({ kind: 'failed', rowGone: false });
      expect(joinList([], result)).toBe(OFFLINE);
    },
  );

  test('a list cut short says that there may be more', () => {
    expect(joinList([ROWS.company], undefined, true)).toContain(
      'Only the first 500 are listed. There may be more workspaces you can join.',
    );
    expect(joinList([ROWS.company])).not.toContain('Only the first');
  });
});

const SHARED_FILE: FileInvitationForYou = {
  kind: 'document',
  id: 'finv-roadmap',
  documentId: '3f6b8d21-9c4e-4a7b-b2d5-1e8f0c6a9d34',
  email: 'ana@example.test',
  role: 'viewer',
  status: 'pending',
  acceptedByYou: false,
  workspaceId: 'w-northwind',
  workspaceAlias: 'northwind',
  brainId: '7a1c0e44-2b9d-4f3e-8c51-6d2e9b0a4f17',
  brainAlias: 'handbook',
  workspaceName: 'Northwind',
  invitedBy: INVITER,
  documentTitle: 'Q4 roadmap',
  path: storedDocumentPath('Q4 roadmap.md'),
  createdAt: WHEN,
  expiresAt: WHEN,
};

test.each([
  [
    'INVITATION_UNUSABLE',
    'This invitation to Q4 roadmap can no longer be used. Ask Ada Park (inviter@example.test) to share it again.',
  ],
  ['MEMBER_LIMIT', 'Ask a workspace Owner to free up a spot for you.'],
  ['GUEST_WORKSPACE_LIMIT', "Leave a workspace where you're a Guest, then try again."],
  ['CONCURRENT_OPERATION', 'A permission change is still being applied. Try again in a moment.'],
  ['WORKSPACE_READ_ONLY', 'This workspace is read-only until a workspace owner subscribes.'],
  [
    'ADMINISTRATOR_REQUIRED',
    'This invitation cannot be accepted right now. If this keeps happening, contact support at support@openknowledge.com.',
  ],
  [
    'BRAIN_ACCESS_BLOCKED',
    "The file in this invitation can't be shared until we fix a problem with its brain.",
    { brainId: SHARED_FILE.brainId },
  ],
])(
  'a shared file the server refuses with %s says what to do',
  async (code, message, data?: { brainId: string }) => {
    const result = await acceptFileInvitationForYou(
      answering(refusal(409, code, data)),
      'u',
      SHARED_FILE.id,
    );
    if (result.ok) throw new Error('the file opened');
    const shown = fileInvitationOpenMessage(SHARED_FILE, result.reason);
    expect(shown && renderedMessageText(messageContent(shown))).toBe(message);
  },
);

const FORM = initialCreateForm({
  start: 'team',
  asksAboutPerson: true,
  personName: 'Ada Park',
  teamName: 'Acme',
  companyDomain: null,
});
const NOT_CREATED = 'Your workspace could not be created. Try again.';
const MAYBE_CREATED = 'OpenKnowledge did not confirm whether your workspace was created.';

describe('a workspace that could not be created says why', () => {
  const create = (answer: Answer, kind: WorkspaceKind = 'team') =>
    createSetupWorkspace(
      answering(answer),
      { kind, teamName: 'Acme', companyAccessDomain: null },
      crypto.randomUUID(),
    );
  async function shownAfter(answer: Answer, kind?: WorkspaceKind) {
    const result = await create(answer, kind);
    if (result.ok) throw new Error('the workspace was created');
    if (result.reason === 'signed-out') return 'signs in again';
    const form = transitionCreateForm(FORM, { kind: 'refused', refusal: result });
    if (form.failure === null) return form.nameProblem;
    const actions = <CreateWorkspaceActions form={form} action={SETUP_ACTION_IDLE} />;
    return { text: renderedMessageText(actions), mayCreate: mayCreate(form, SETUP_ACTION_IDLE) };
  }
  const mayTryAgain = (message: string) => ({
    text: `${message}Create workspace`,
    mayCreate: true,
  });
  const sameAgain = mayTryAgain(`${MAYBE_CREATED} Try again. You won't get a second one.`);
  const mustCheckFirst = {
    text: `${MAYBE_CREATED} Check your workspaces before you try again.Check your workspacesCreate workspace`,
    mayCreate: false,
  };
  const badGateway = () => new Response('<html>Bad Gateway</html>', { status: 502 });

  test.each<[string, Answer, Awaited<ReturnType<typeof shownAfter>>]>([
    [
      'at the personal workspace limit',
      refusal(409, 'PERSONAL_WORKSPACE_LIMIT'),
      mayTryAgain('You already have a personal workspace.'),
    ],
    ['at the membership limit', refusal(409, 'WORKSPACE_MEMBERSHIP_LIMIT'), mayTryAgain(AT_LIMIT)],
    [
      'at the ownership limit',
      refusal(409, 'OWNED_WORKSPACE_LIMIT'),
      mayTryAgain(
        "You've reached the limit for workspaces you can own. Leave or delete one first.",
      ),
    ],
    ['an outage', refusal(503, 'SERVICE_UNAVAILABLE'), mayTryAgain(BUSY)],
    ['forbidden', refusal(403, 'FORBIDDEN'), mayTryAgain(NOT_CREATED)],
    ['a refused team name', refusal(400, 'BAD_REQUEST'), 'rejected'],
    ['the session ended', refusal(401, 'UNAUTHORIZED'), 'signs in again'],
    ['no answer', dropped, sameAgain],
    ['a gateway failure', badGateway, sameAgain],
    ['a key already used', refusal(409, 'IDEMPOTENCY_KEY_REUSED'), mustCheckFirst],
  ])('%s', async (_answer, answer, shown) => {
    expect(await shownAfter(answer)).toEqual(shown);
  });

  test('a refused request for a personal workspace is not about its name', async () => {
    expect(await shownAfter(refusal(400, 'BAD_REQUEST'), 'personal')).toEqual(
      mayTryAgain(NOT_CREATED),
    );
  });

  test('while offline, a create that reaches Cloud goes through, one that does not may be sent again, and a gateway failure stays unconfirmed', async () => {
    goOffline();
    const created = () =>
      Response.json({ workspace: { id: 'w', kind: 'team' }, membershipState: 'applied' });
    expect(await create(created)).toMatchObject({ ok: true });
    expect(await shownAfter(dropped)).toEqual(mayTryAgain(OFFLINE));
    expect(await shownAfter(badGateway)).toEqual(sameAgain);
  });
});

describe('what an invited address is told', () => {
  const url = 'https://cloud.example.test/invitations/i-1';
  const retryAt = '2026-12-01T18:30:00.000Z';
  const time = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(retryAt),
  );
  test.each<[string, InviteOutcome, string]>([
    ['sent', { status: 'sent' }, 'Invitation created.'],
    [
      'not emailed, with a link',
      { status: 'not-emailed', invitationUrl: url },
      "Invitation created, but the email didn't send. Copy the link to share it. [Copy link]",
    ],
    [
      'not emailed',
      { status: 'not-emailed', invitationUrl: null },
      "Invitation created, but the email didn't send.",
    ],
    [
      'email not confirmed, with a link',
      { status: 'email-unconfirmed', invitationUrl: url },
      "Invitation created, but OpenKnowledge couldn't confirm the email sent. Copy the link to share it. [Copy link]",
    ],
    [
      'email not confirmed',
      { status: 'email-unconfirmed', invitationUrl: null },
      "Invitation created, but OpenKnowledge couldn't confirm the email sent.",
    ],
    [
      'not confirmed',
      { status: 'unconfirmed' },
      'Not confirmed: check Members in your workspace settings before you invite this address again.',
    ],
    [
      'address limit',
      { status: 'limit', limit: 'email', maximum: 10, retryAt },
      `Not sent: this address reached its limit of 10 invitations from this workspace in 24 hours. Try again after ${time}.`,
    ],
    [
      'your own limit',
      { status: 'limit', limit: 'inviter', maximum: 100, retryAt },
      `Not sent: you reached your limit of 100 invitations in 24 hours. Try again after ${time}.`,
    ],
    [
      'workspace limit',
      { status: 'limit', limit: 'workspace', maximum: 10, retryAt },
      `Not sent: this workspace reached its limit of 10 invitations in 24 hours. Try again after ${time}.`,
    ],
    ['busy', { status: 'busy' }, "Couldn't send the invitation to bo@acme.com. Try again."],
    ['already a member', { status: 'already-member' }, 'Already a member'],
    ['already invited', { status: 'already-invited' }, 'Pending invite'],
    [
      'not allowed',
      { status: 'forbidden' },
      'Not sent: you cannot invite people to this workspace.',
    ],
    ['workspace gone', { status: 'gone' }, 'This workspace is no longer available.'],
  ])('%s', (_name, outcome, message) => {
    const text = renderedMessageText(
      <InvitePeopleFields
        fieldRef={createRef()}
        invite={{
          entries: [],
          setEntries: () => {},
          entryProblem: () => null,
          problems: [],
          results: [{ email: 'bo@acme.com', outcome }],
          ownDomain: 'acme.com',
          sending: false,
          offline: false,
          done: true,
          send: async () => {},
        }}
      />,
    );
    expect(text.replace('Copy linkCopied', ' [Copy link]')).toBe(`bo@acme.com${message}`);
  });
});
