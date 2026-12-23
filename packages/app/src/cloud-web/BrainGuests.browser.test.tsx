import { screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { readMentionPeople } from '@/lib/data/resources/mention-people';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { ACME, HANDBOOK_ID, handbook } from './settings-search.test-helper';
import { shellAccountApi } from './shell-data';

withAppStylesheet();
afterEach(cleanupCloudWeb);
async function openPeople(
  kind: 'personal' | 'team',
  audience: 'team' | 'restricted' = kind === 'team' ? 'team' : 'restricted',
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
    workspaces: [{ ...ACME, kind }],
    brains: [
      {
        ...handbook('owner'),
        audience,
        people: kind === 'team' ? [guest, member] : [guest],
      },
    ],
  });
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
    const pending = await within(dialog).findByRole('table', { name: 'Pending guest invitations' });
    expect(
      fake.requests
        .filter((r) => r.operation === 'workspaces.invitations.create')
        .map((r) => r.body),
    ).toEqual([{ email, kind: 'brain', role: 'viewer', brainId: HANDBOOK_ID }]);
    within(pending).getByText('Viewer');
    expect(within(pending).queryByRole('combobox')).toBeNull();
    await userEvent.click(within(pending).getByRole('button', { name: /Cancel invitation/ }));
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
    const replaced = await within(dialog).findByRole('table', {
      name: 'Pending guest invitations',
    });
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
test('a lost invite response finds the new invitation without claiming delivery or sending again', async () => {
  const { fake, input, submit, dialog } = await openPeople('team');
  renderWithI18n(<BaseToaster />);
  fake.failNext('workspaces.invitations.create', { answer: 'none', applied: true });
  await userEvent.fill(input, 'guest@outside.test');
  await userEvent.click(submit);
  await screen.findByText("Invitation created, but OpenKnowledge couldn't confirm the email sent.");
  await within(dialog).findByRole('table', { name: 'Pending guest invitations' });
  expect(fake.requests.filter((r) => r.operation === 'workspaces.invitations.create')).toHaveLength(
    1,
  );
});

test.each([
  [409, 'MEMBER_LIMIT', {}, 'This workspace has reached its guest limit.'],
  [
    409,
    'WORKSPACE_READ_ONLY',
    { permission: 'can_share', reasons: ['workspace_read_only'] },
    'This workspace is read-only.',
  ],
] as const)(
  'the guest form preserves the address after %i %s',
  async (status, code, data, message) => {
    const { fake, form, input, submit } = await openPeople('team');
    fake.failNext('workspaces.invitations.create', { status, code, data });
    await userEvent.fill(input, 'guest@outside.test');
    await userEvent.click(within(form).getByRole('combobox', { name: 'Guest role' }));
    await userEvent.click(await screen.findByRole('option', { name: 'Editor' }));
    await userEvent.click(submit);
    expect((await within(form).findByRole('alert')).textContent).toBe(message);
    expect(input).toHaveValue('guest@outside.test');
    expect(
      fake.requests.find((r) => r.operation === 'workspaces.invitations.create')?.body,
    ).toMatchObject({ role: 'editor', kind: 'brain' });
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
test('inviting a refused company email as a member keeps the private brain and the chosen role', async () => {
  const { fake, input, submit, form } = await openPeople('team', 'restricted');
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
  await userEvent.click(within(invitation).getByRole('button', { name: 'Send 1 invite' }));
  await expect
    .poll(() =>
      fake.requests
        .filter((r) => r.operation === 'workspaces.invitations.create')
        .map((r) => r.body)
        .at(1),
    )
    .toMatchObject({
      email: 'alex@acme.test',
      role: 'member',
      brains: [{ brainId: HANDBOOK_ID, role: 'editor' }],
    });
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
