import { screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { noticeTitlesUntilNow, shownNotices } from '@/components/ui/base-toast.test-helper';
import { readMentionPeople } from '@/lib/data/mention-people';
import { queryClient } from '@/lib/data/query-client';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiOperation,
} from '@/lib/data/settings-api.test-helper';
import { notePageAccountChanged, resetPageAccountForTests } from '@/lib/page-account';
import { absoluteTime } from '@/lib/time-display';
import { MOTIONS, preferMotion } from '../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { ACME, HANDBOOK_ID, handbook } from './settings-search.test-helper';
import { shellAccountApi } from './shell-data';

withAppStylesheet();
afterEach(cleanupCloudWeb);

type GuestInvitation = NonNullable<SettingsApiBrainSeed['guestInvitations']>[number];

function guestInvitation(
  email: string,
  invitedDaysAgo: number,
  overrides: Partial<GuestInvitation> = {},
): GuestInvitation {
  const day = 86_400_000;
  const createdAt = Date.now() - invitedDaysAgo * day;
  return {
    id: `inv_${email.split('@')[0]}`,
    email,
    role: 'viewer',
    status: 'pending',
    createdAt: new Date(createdAt).toISOString(),
    expiresAt: new Date(createdAt + 30 * day).toISOString(),
    ...overrides,
  };
}

const LOST = 'lost@outside.test';
const LAPSED = 'lapsed@outside.test';

function sent(fake: SettingsApiFake, operation: SettingsApiOperation) {
  return fake.requests.filter((request) => request.operation === operation);
}

function invitationsTable(dialog: HTMLElement): Promise<HTMLElement> {
  return within(dialog).findByRole('table', { name: 'Invitations' });
}

function shownInvitations(dialog: HTMLElement): string[] {
  const table = within(dialog).queryByRole('table', { name: 'Invitations' });
  return table === null
    ? []
    : within(table)
        .getAllByRole('row')
        .slice(1)
        .map((row) => row.textContent ?? '');
}

async function openInvitationMenu(dialog: HTMLElement, email: string): Promise<HTMLElement> {
  const trigger = await within(dialog).findByRole('button', { name: `More actions for ${email}` });
  await userEvent.click(trigger);
  return screen.findByRole('menu');
}

async function chooseInvitationAction(
  dialog: HTMLElement,
  email: string,
  action: string,
): Promise<void> {
  const menu = await openInvitationMenu(dialog, email);
  await userEvent.click(within(menu).getByRole('menuitem', { name: action }));
}

async function openPeople(
  kind: 'personal' | 'team',
  {
    audience = kind === 'team' ? 'team' : 'restricted',
    guestInvitations = [],
    host = 'owner',
  }: {
    readonly audience?: 'team' | 'restricted';
    readonly guestInvitations?: readonly GuestInvitation[];
    readonly host?: 'owner' | 'member who edits the brain';
  } = {},
) {
  await page.viewport(1280, 800);
  const guest = {
    userId: 'usr_leo000000001',
    name: 'Leo Park',
    email: 'leo@private.test',
    role: 'viewer' as const,
    workspaceIds: [],
    guestOf: [ACME.workspaceId],
  };
  const member = {
    userId: 'usr_ana000000001',
    name: 'Ana Kim',
    email: 'ana@acme.test',
    role: 'editor' as const,
    workspaceIds: [ACME.workspaceId],
  };
  const shell = renderCloudWebAt('/acme/handbook/?settings=people', {
    workspaces: [{ ...ACME, kind, role: host === 'owner' ? 'owner' : 'member' }],
    brains: [
      {
        ...handbook(host === 'owner' ? 'owner' : 'editor'),
        audience,
        guestInvitations,
        people: kind === 'team' ? [guest, member] : [guest],
      },
    ],
  });
  await shell.shownAt('/acme/handbook/');
  const dialog = await screen.findByRole('dialog', { name: 'People and access' });
  const form = await within(dialog).findByRole('form', { name: 'Invite a guest to Handbook' });
  const input = within(form).getByRole('textbox', { name: 'Email address' });
  const submit = within(form).getByRole('button', { name: 'Invite' });
  return { fake: shell.fake, form, input, submit, dialog };
}
test.each(['personal', 'team'] as const)(
  '%s invites a guest to one brain, and changes the role by canceling and inviting again',
  async (kind) => {
    const { fake, form, input, submit, dialog } = await openPeople(kind);
    const email = 'guest@outside.test';
    await Promise.all(dialog.getAnimations().map((animation) => animation.finished));
    expect((await axe.run(form)).violations).toEqual([]);
    await userEvent.fill(input, email);
    await userEvent.click(submit);
    const pending = await invitationsTable(dialog);
    expect(
      fake.requests
        .filter((r) => r.operation === 'workspaces.invitations.create')
        .map((r) => r.body),
    ).toEqual([{ email, kind: 'brain', role: 'viewer', brainId: HANDBOOK_ID }]);
    within(pending).getByText('Viewer');
    expect(within(pending).queryByRole('combobox')).toBeNull();
    await chooseInvitationAction(dialog, email, 'Cancel invitation');
    await expect.poll(() => within(dialog).queryByText(email)).toBeNull();

    renderWithI18n(<BaseToaster />);
    fake.invitationEmail = 'failed';
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => written.mockRestore());
    await userEvent.fill(input, email);
    await userEvent.click(within(form).getByRole('combobox', { name: 'Guest role' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Editor' }));
    await userEvent.click(submit);
    const warning = await screen.findByRole('dialog', {
      name: "Invitation created, but the email didn't send. Copy the link to share it.",
    });
    await userEvent.click(within(warning).getByRole('button', { name: 'Copy link' }));
    await expect
      .poll(() => written.mock.calls)
      .toEqual([['https://cloud.test/invitations/inv_brain_2']]);
    const replaced = await invitationsTable(dialog);
    await within(replaced).findByText('Editor');
    expect(
      fake.requests
        .filter((r) => r.operation === 'workspaces.invitations.delete')
        .map((r) => r.params.invitationId),
    ).toEqual(['inv_brain_1']);
    expect(
      fake.requests
        .filter((r) => r.operation === 'workspaces.invitations.list')
        .every((r) => ['brain', 'workspace'].includes(r.params.kind ?? '')),
    ).toBe(true);
  },
);
test.each([
  ['personal', 'owner', 'reduce'],
  ['team', 'member who edits the brain', 'no-preference'],
] as const)(
  'in a %s workspace the %s sees every unanswered guest invitation and can resend one that expired (motion: %s)',
  async (kind, host, motion) => {
    await preferMotion(motion);
    const { fake, dialog } = await openPeople(kind, {
      host,
      guestInvitations: [
        guestInvitation(LAPSED, 40),
        guestInvitation('declined@outside.test', 3, { status: 'declined' }),
        guestInvitation(LOST, 2, { role: 'editor' }),
        guestInvitation('canceled@outside.test', 1, { status: 'canceled' }),
        guestInvitation('accepted@outside.test', 1, { status: 'accepted' }),
      ],
    });
    renderWithI18n(<BaseToaster />);
    const table = await invitationsTable(dialog);
    await expect
      .poll(() => shownInvitations(dialog))
      .toEqual([
        expect.stringMatching(/lost@outside\.testInvitedInvited .+ · Expires .+Editor$/),
        expect.stringMatching(/lapsed@outside\.testExpiredInvited .+ · Expired .+Viewer$/),
      ]);
    await Promise.all(dialog.getAnimations().map((animation) => animation.finished));
    expect((await axe.run(table)).violations).toEqual([]);

    const menu = await openInvitationMenu(dialog, LAPSED);
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Resend invite', 'Cancel invitation']);
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Resend invite' }));

    await expect
      .poll(shownNotices)
      .toEqual([{ type: 'success', title: `Invite resent to ${LAPSED}`, description: null }]);
    expect(sent(fake, 'workspaces.invitations.resend').map((r) => r.params.invitationId)).toEqual([
      'inv_lapsed',
    ]);
    await expect
      .poll(() => shownInvitations(dialog))
      .toEqual([
        expect.stringMatching(/lapsed@outside\.testInvitedInvited .+ · Expires .+Viewer$/),
        expect.stringMatching(/lost@outside\.testInvited/),
      ]);
    await expect
      .poll(() => document.activeElement)
      .toBe(within(dialog).getByRole('heading', { name: 'Invite a guest to Handbook' }));
  },
);

test('a resend whose email did not send offers the new link, and the next resend takes that link away', async () => {
  const { fake, dialog } = await openPeople('team', {
    guestInvitations: [guestInvitation(LOST, 2)],
  });
  renderWithI18n(<BaseToaster />);
  const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  onTestFinished(() => written.mockRestore());
  fake.invitationEmail = 'failed';
  await chooseInvitationAction(dialog, LOST, 'Resend invite');
  const warning = await screen.findByRole('dialog', {
    name: "Invitation renewed, but the email didn't send. Copy the link to share it.",
  });
  const copy = within(warning).getByRole('button', { name: 'Copy link' });
  await userEvent.click(copy);
  await expect
    .poll(() => written.mock.calls)
    .toEqual([['https://cloud.test/invitations/inv_brain_2']]);

  fake.invitationEmail = 'sent';
  await chooseInvitationAction(dialog, LOST, 'Resend invite');
  await screen.findByRole('dialog', { name: `Invite resent to ${LOST}` });
  await expect.poll(() => copy.isConnected).toBe(false);
});

const RETRY_AT = '2026-12-24T18:30:00.000Z';
const RETRY_TIME = absoluteTime(RETRY_AT, 'en', 'mediumDateTime');

test('a refused resend says why and keeps the invitation listed', async () => {
  const { fake, dialog } = await openPeople('team', {
    host: 'member who edits the brain',
    guestInvitations: [guestInvitation(LAPSED, 40)],
  });
  renderWithI18n(<BaseToaster />);
  fake.failNext('workspaces.invitations.resend', {
    status: 409,
    code: 'INVITATION_LIMIT',
    data: { limit: 'email_resends', maximum: 10, retryAt: RETRY_AT },
  });
  await chooseInvitationAction(dialog, LAPSED, 'Resend invite');
  await expect.poll(shownNotices).toEqual([
    {
      type: 'error',
      title: `Not resent: this address reached its limit of 10 resends an hour. Try again after ${RETRY_TIME}.`,
      description: null,
    },
  ]);
  expect(shownInvitations(dialog)).toEqual([expect.stringMatching(/lapsed@outside\.testExpired/)]);
});

test.each([
  ['is canceled', undefined],
  ['is not found', { status: 404, code: 'NOT_FOUND', data: { resource: 'invitation' } }],
] as const)(
  'resending an invitation another host canceled, when the server answers that it %s, says it is gone and takes it off the list',
  async (_answer, failure) => {
    const { fake, dialog } = await openPeople('team', {
      guestInvitations: [guestInvitation(LAPSED, 40), guestInvitation(LOST, 2)],
    });
    renderWithI18n(<BaseToaster />);
    const menu = await openInvitationMenu(dialog, LAPSED);
    await shellAccountApi(SETTINGS_API_ACCOUNT.id).workspaces.invitations.delete({
      workspaceId: ACME.workspaceId,
      invitationId: 'inv_lapsed',
    });
    if (failure !== undefined) fake.failNext('workspaces.invitations.resend', failure);
    await userEvent.click(within(menu).getByRole('menuitem', { name: 'Resend invite' }));
    await expect
      .poll(shownNotices)
      .toEqual([
        { type: 'error', title: 'This invitation is no longer available.', description: null },
      ]);
    await expect
      .poll(() => shownInvitations(dialog))
      .toEqual([expect.stringMatching(/lost@outside\.testInvited/)]);
  },
);

test('an invitation being resent cannot be changed until the server answers', async () => {
  const { fake, dialog } = await openPeople('team', {
    guestInvitations: [guestInvitation(LOST, 2)],
  });
  renderWithI18n(<BaseToaster />);
  const resend = fake.hold('workspaces.invitations.resend');
  onTestFinished(() => resend.release());
  const actions = await within(dialog).findByRole('button', { name: `More actions for ${LOST}` });
  await chooseInvitationAction(dialog, LOST, 'Resend invite');
  await resend.reached;
  expect(actions.isConnected).toBe(true);
  expect(actions).toBeDisabled();
  resend.release();
  await screen.findByRole('dialog', { name: `Invite resent to ${LOST}` });
});

test('a host who lost the right to share the brain is told so when resending', async () => {
  const { fake, dialog } = await openPeople('team', {
    guestInvitations: [guestInvitation(LOST, 2)],
  });
  renderWithI18n(<BaseToaster />);
  const menu = await openInvitationMenu(dialog, LOST);
  fake.setBrainRole(HANDBOOK_ID, 'viewer');
  await userEvent.click(within(menu).getByRole('menuitem', { name: 'Resend invite' }));
  await expect.poll(shownNotices).toEqual([
    {
      type: 'error',
      title: "You can't change who has access to this brain.",
      description: null,
    },
  ]);
});

test.each([
  [
    'the server had resent it',
    true,
    {
      type: 'error',
      title: `It isn't clear whether the invite to ${LAPSED} was resent.`,
      description: null,
    },
    /lapsed@outside\.testInvited/,
  ],
  [
    'the server had not resent it',
    false,
    {
      type: 'error',
      title: `Couldn't resend the invitation to ${LAPSED}. Try again.`,
      description: null,
    },
    /lapsed@outside\.testExpired/,
  ],
] as const)(
  'a resend whose answer was lost reads the list to learn that %s',
  async (_outcome, applied, notice, row) => {
    const { fake, dialog } = await openPeople('team', {
      guestInvitations: [guestInvitation(LAPSED, 40)],
    });
    renderWithI18n(<BaseToaster />);
    fake.failNext('workspaces.invitations.resend', { answer: 'none', applied });
    await chooseInvitationAction(dialog, LAPSED, 'Resend invite');
    await expect.poll(shownNotices).toEqual([notice]);
    await expect.poll(() => shownInvitations(dialog)).toEqual([expect.stringMatching(row)]);
    expect(sent(fake, 'workspaces.invitations.resend')).toHaveLength(1);
  },
);

test.each(MOTIONS)(
  'canceling a guest invitation says so and moves focus to the invite form (motion: %s)',
  async (motion) => {
    await preferMotion(motion);
    const { fake, dialog } = await openPeople('team', {
      guestInvitations: [guestInvitation(LAPSED, 40)],
    });
    renderWithI18n(<BaseToaster />);
    await chooseInvitationAction(dialog, LAPSED, 'Cancel invitation');
    await expect
      .poll(shownNotices)
      .toEqual([
        { type: 'success', title: `Invitation for ${LAPSED} canceled`, description: null },
      ]);
    await expect.poll(() => shownInvitations(dialog)).toEqual([]);
    expect(sent(fake, 'workspaces.invitations.delete').map((r) => r.params.invitationId)).toEqual([
      'inv_lapsed',
    ]);
    await expect
      .poll(() => document.activeElement)
      .toBe(within(dialog).getByRole('heading', { name: 'Invite a guest to Handbook' }));
  },
);

test.each([
  [
    { status: 409, code: 'INVITATION_UNUSABLE', data: {} },
    `${LOST} already accepted or declined the invitation.`,
    1,
  ],
  [{ answer: 'none', applied: false }, `Couldn't cancel the invitation for ${LOST}. Try again.`, 1],
  [
    { answer: 'none', applied: true },
    `It isn't clear whether the invitation for ${LOST} was canceled. Reload the page to check.`,
    0,
  ],
] as const)(
  'a cancellation answered with %o says why and shows what the server still lists',
  async (failure, title, listed) => {
    const { fake, dialog } = await openPeople('team', {
      guestInvitations: [guestInvitation(LOST, 2)],
    });
    renderWithI18n(<BaseToaster />);
    fake.failNext('workspaces.invitations.delete', failure);
    await chooseInvitationAction(dialog, LOST, 'Cancel invitation');
    await expect.poll(shownNotices).toEqual([{ type: 'error', title, description: null }]);
    await expect.poll(() => shownInvitations(dialog)).toHaveLength(listed);
  },
);

test('after a cancellation fails, closing the menu again puts keyboard focus back on its button', async () => {
  const { fake, dialog } = await openPeople('team', {
    guestInvitations: [guestInvitation(LOST, 2)],
  });
  fake.failNext('workspaces.invitations.delete', { answer: 'none', applied: false });
  await chooseInvitationAction(dialog, LOST, 'Cancel invitation');
  await expect
    .element(within(dialog).getByRole('heading', { name: 'Invite a guest to Handbook' }))
    .toHaveFocus();
  const trigger = within(dialog).getByRole('button', { name: `More actions for ${LOST}` });
  await expect.element(trigger).toBeEnabled();

  await expect.element(await openInvitationMenu(dialog, LOST)).toHaveFocus();
  await userEvent.keyboard('{Escape}');

  await expect.element(trigger).toHaveFocus();
});

test('an expired invitation to the same person does not stand in for a new one whose answer was lost', async () => {
  const { fake, form, input, submit, dialog } = await openPeople('team', {
    guestInvitations: [guestInvitation(LAPSED, 40)],
  });
  renderWithI18n(<BaseToaster />);
  await expect.poll(() => shownInvitations(dialog)).toHaveLength(1);
  fake.failNext('workspaces.invitations.create', { answer: 'none', applied: false });
  await userEvent.fill(input, LAPSED);
  await userEvent.click(submit);
  expect((await within(form).findByRole('alert')).textContent).toBe(
    'Check the invitation list and try again.',
  );
  expect(input).toHaveValue(LAPSED);
  expect(shownNotices()).toEqual([]);
});

test('a lost invite response finds the new invitation without claiming delivery or sending again', async () => {
  const { fake, input, submit, dialog } = await openPeople('team');
  renderWithI18n(<BaseToaster />);
  fake.failNext('workspaces.invitations.create', { answer: 'none', applied: true });
  await userEvent.fill(input, 'guest@outside.test');
  await userEvent.click(submit);
  await screen.findByText("Invitation created, but OpenKnowledge couldn't confirm the email sent.");
  await invitationsTable(dialog);
  expect(fake.requests.filter((r) => r.operation === 'workspaces.invitations.create')).toHaveLength(
    1,
  );
});

const WORKSPACE_LIMIT = {
  status: 409,
  code: 'INVITATION_LIMIT',
  data: { limit: 'workspace', maximum: 100, retryAt: RETRY_AT },
} as const;
const WORKSPACE_LIMIT_WORDS = `Not sent: this workspace reached its limit of 100 invitations in 24 hours. Try again after ${RETRY_TIME}.`;

test('a refused invitation says why on the guest form and keeps the address', async () => {
  const { fake, form, input, submit } = await openPeople('team');
  renderWithI18n(<BaseToaster />);
  fake.failNext('workspaces.invitations.create', WORKSPACE_LIMIT);
  await userEvent.fill(input, 'guest@outside.test');
  await userEvent.click(within(form).getByRole('combobox', { name: 'Guest role' }));
  await userEvent.click(await screen.findByRole('option', { name: 'Editor' }));
  await userEvent.click(submit);
  expect((await within(form).findByRole('alert')).textContent).toBe(WORKSPACE_LIMIT_WORDS);
  expect(await noticeTitlesUntilNow()).toEqual([]);
  expect(input).toHaveValue('guest@outside.test');
  expect(
    fake.requests.find((r) => r.operation === 'workspaces.invitations.create')?.body,
  ).toMatchObject({ role: 'editor', kind: 'brain' });
});

const INVITATION_FAILURES = {
  'its email fails': (fake: SettingsApiFake) => {
    fake.invitationEmail = 'failed';
  },
  'it is refused': (fake: SettingsApiFake) =>
    fake.failNext('workspaces.invitations.create', WORKSPACE_LIMIT),
};

async function inviteAndHoldTheAnswer(failure: keyof typeof INVITATION_FAILURES) {
  const { fake, form, input, submit, dialog } = await openPeople('team');
  renderWithI18n(<BaseToaster />);
  INVITATION_FAILURES[failure](fake);
  const answer = fake.hold('workspaces.invitations.create');
  onTestFinished(() => answer.release());
  await userEvent.fill(input, 'guest@outside.test');
  await userEvent.click(submit);
  await answer.reached;
  return { answer, form, dialog };
}

async function leavePeopleBeforeTheAnswer(failure: keyof typeof INVITATION_FAILURES) {
  const { answer, form, dialog } = await inviteAndHoldTheAnswer(failure);
  await userEvent.click(within(dialog).getByRole('link', { name: 'General' }));
  await screen.findByRole('dialog', { name: 'General' });
  expect(form).not.toBeInTheDocument();
  return answer;
}

test('a guest invitation still offers its link after leaving People when its email fails', async () => {
  const answer = await leavePeopleBeforeTheAnswer('its email fails');
  answer.release();

  const warning = await screen.findByRole('dialog', {
    name: "Invitation created, but the email didn't send. Copy the link to share it.",
  });
  expect(within(warning).getByRole('button', { name: 'Copy link' })).toBeVisible();
});

test('a guest invitation refused after leaving People says why and for whom', async () => {
  const answer = await leavePeopleBeforeTheAnswer('it is refused');
  answer.release();

  await expect
    .poll(shownNotices)
    .toEqual([{ type: 'error', title: WORKSPACE_LIMIT_WORDS, description: 'guest@outside.test' }]);
});

test('a guest invitation refused while settings are still closing says why and for whom', async () => {
  await preferMotion('no-preference');
  const slowExit = document.head.appendChild(document.createElement('style'));
  slowExit.textContent =
    '[data-slot="dialog-content"][data-closed]{animation-duration:60s!important}';
  onTestFinished(() => slowExit.remove());
  const { answer, form, dialog } = await inviteAndHoldTheAnswer('it is refused');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
  await expect.poll(() => dialog.hasAttribute('data-closed')).toBe(true);
  answer.release();

  await expect.poll(() => within(form).queryByRole('alert', { hidden: true })).not.toBeNull();
  await expect
    .poll(shownNotices)
    .toEqual([{ type: 'error', title: WORKSPACE_LIMIT_WORDS, description: 'guest@outside.test' }]);
});

test.each(['its email fails', 'it is refused'] as const)(
  'a guest invitation shows nothing to the next account when %s',
  async (failure) => {
    onTestFinished(resetPageAccountForTests);
    const answer = await leavePeopleBeforeTheAnswer(failure);
    notePageAccountChanged();
    expect(queryClient.isMutating()).toBe(1);
    answer.release();

    await expect.poll(() => queryClient.isMutating()).toBe(0);
    expect(await noticeTitlesUntilNow()).toEqual([]);
  },
);

test('a company email stays in the guest field and opens a separate member invitation without sending it', async () => {
  const { fake, input, submit, form } = await openPeople('team');
  fake.failNext('workspaces.invitations.create', {
    status: 403,
    code: 'COMPANY_DOMAIN_GUEST_BLOCKED',
  });
  await userEvent.fill(input, 'alex@acme.test');
  await userEvent.click(submit);
  await userEvent.click(await within(form).findByRole('button', { name: 'Invite as member' }));
  const invitation = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
  expect(invitation.textContent).toContain('alex@acme.test');
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => invitation.isConnected).toBe(false);
  expect(input).toHaveValue('alex@acme.test');
  expect(fake.requests.filter((r) => r.operation === 'workspaces.invitations.create')).toHaveLength(
    1,
  );
});
test('inviting a refused company email as a member sends that invite alone, stays open when it fails, and keeps the private brain and the chosen role', async () => {
  const { fake, input, submit, form } = await openPeople('team', {
    audience: 'restricted',
  });
  fake.failNext('workspaces.invitations.create', {
    status: 403,
    code: 'COMPANY_DOMAIN_GUEST_BLOCKED',
  });
  await userEvent.fill(input, 'alex@acme.test');
  await userEvent.click(within(form).getByRole('combobox', { name: 'Guest role' }));
  await userEvent.click(await screen.findByRole('option', { name: 'Editor' }));
  await userEvent.click(submit);
  await userEvent.click(await within(form).findByRole('button', { name: 'Invite as member' }));
  const invitation = await screen.findByRole('dialog', { name: 'Invite people to Acme' });
  await within(invitation).findByRole('button', { name: /Added to/ });
  const sendInvite = within(invitation).getByRole('button', { name: 'Send 1 invite' });
  fake.failNext('workspaces.invitations.create', { status: 503 });
  await userEvent.click(sendInvite);
  await expect.poll(() => within(invitation).queryByRole('alert')).not.toBeNull();

  await userEvent.click(sendInvite);
  await expect.poll(() => invitation.isConnected).toBe(false);
  await expect.poll(() => queryClient.isMutating()).toBe(0);
  const asMember = {
    email: 'alex@acme.test',
    role: 'member',
    brains: [{ brainId: HANDBOOK_ID, role: 'editor' }],
  };
  expect(
    fake.requests.filter((r) => r.operation === 'workspaces.invitations.create').map((r) => r.body),
  ).toMatchObject([{ kind: 'brain', role: 'editor' }, asMember, asMember]);
});
test('a Guest never inherits Team Editor, can change Viewer and Editor, and can lose brain access', async () => {
  const { fake, dialog } = await openPeople('team');
  const row = await within(dialog).findByRole('row', { name: /Leo Park/ });
  expect(row.textContent).toContain('Guest');
  expect(row.textContent).toContain('leo@private.test');
  expect(within(dialog).getByRole('row', { name: /Ana Kim/ }).textContent).toContain('Member');
  const pick = async (from: string, to: string) => {
    await userEvent.click(
      await within(row).findByRole('button', { name: `${from}, role for Leo Park` }),
    );
    expect(screen.queryByRole('menuitemradio', { name: 'Owner' })).toBeNull();
    await userEvent.click(await screen.findByRole('menuitemradio', { name: to }));
  };
  fake.failNext('brains.members.update', { status: 409, code: 'RECIPIENT_EDITOR_LIMIT' });
  await pick('Viewer', 'Editor');
  await within(row).findByText('Editor access is unavailable. Keep Viewer access.');
  await pick('Viewer', 'Editor');
  await pick('Editor', 'Viewer');
  await within(row).findByRole('button', { name: 'Viewer, role for Leo Park' });
  await userEvent.click(within(row).getByRole('button', { name: 'More actions for Leo Park' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove from brain' }));
  const confirm = await screen.findByRole('alertdialog', {
    name: 'Remove Leo Park from Handbook?',
  });
  await userEvent.click(within(confirm).getByRole('button', { name: 'Remove' }));
  await expect.poll(() => row.isConnected).toBe(false);
  expect(fake.requests.filter((r) => r.operation === 'brains.members.remove')).toHaveLength(1);
});

test('members can mention Guest Editors and inherited commenters, but not Guest Viewers', async () => {
  const { workspaceId } = ACME;
  renderCloudWebAt('/acme', {
    workspaces: [ACME],
    brains: [
      {
        ...handbook('owner'),
        audience: 'team',
        people: [
          {
            userId: 'usr_ana000000001',
            name: 'Ana',
            email: 'ana@acme.test',
            role: null,
            workspaceIds: [workspaceId],
          },
          {
            userId: 'usr_bea000000001',
            name: 'Bea',
            email: 'bea@acme.test',
            role: 'viewer',
            workspaceIds: [workspaceId],
          },
          {
            userId: 'usr_leo000000001',
            name: 'Leo',
            email: 'leo@outside.test',
            role: 'editor',
            workspaceIds: [],
            guestOf: [workspaceId],
          },
          {
            userId: 'usr_max000000001',
            name: 'Max',
            email: 'max@outside.test',
            role: 'viewer',
            workspaceIds: [],
            guestOf: [workspaceId],
          },
        ],
      },
    ],
  });
  const api = shellAccountApi(SETTINGS_API_ACCOUNT.id);
  const { items } = await api.brains.mentionCandidates.list({ brainId: HANDBOOK_ID });
  const { candidates } = await readMentionPeople(api, HANDBOOK_ID, undefined);
  const emails = ['ana@acme.test', 'bea@acme.test', 'leo@outside.test', SETTINGS_API_ACCOUNT.email];
  expect(items.map(({ user }) => user.email)).toEqual(emails);
  expect(candidates.map(({ email }) => email)).toEqual(emails);
});
