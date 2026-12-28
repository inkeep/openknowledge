import { INVITATION_LIFETIME_DAYS } from '@inkeep/openknowledge-core/public-api-values';
import { act, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { Button } from '@/components/ui/base-button';
import { shownNotices as shownToasts } from '@/components/ui/base-toast.test-helper';
import { directBrainMembers } from '@/lib/data/brain-member-page.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { pasteText } from '@/test-utils/chip-fields.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { framesPassed } from '../../../tests/foundation/controlled-time.test-helper';
import { BrainPeopleSection } from './BrainPeopleSection';

function FileAnchor({ children, ...props }: ComponentProps<'a'>) {
  return <a {...props}>{children}</a>;
}

const WORKSPACE_ID = 'ws_acme';
const DOCS_PATH = '/acme/docs';
const DOCS_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';
const PLAYBOOK_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7d';
const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.id,
  workspaceId: WORKSPACE_ID,
  brainId: DOCS_ID,
  brainPath: DOCS_PATH,
};

function inWorkspace(userId: string, name: string, role: 'owner' | 'editor' | 'viewer' | null) {
  return {
    userId: `user_${userId}_00000000000000000000000000`.slice(0, 34),
    name,
    email: `${userId}@example.com`,
    role,
    workspaceIds: [WORKSPACE_ID],
  } as const;
}

const BEA = inWorkspace('bea', 'Bea', null);
const CY = inWorkspace('cy', 'Cy', null);
const ANA = inWorkspace('ana', 'Ana Silva', 'editor');

const OWNER_OF_ACME: SettingsApiWorkspaceSeed = {
  workspaceId: WORKSPACE_ID,
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
};

const MEMBER_OF_ACME: SettingsApiWorkspaceSeed = {
  ...OWNER_OF_ACME,
  role: 'member',
};

function docs(overrides: Partial<SettingsApiBrainSeed> = {}): SettingsApiBrainSeed {
  return {
    brainId: DOCS_ID,
    workspaceId: WORKSPACE_ID,
    name: 'Docs',
    alias: 'docs',
    audience: 'restricted',
    role: 'owner',
    people: [BEA, CY, ANA],
    ...overrides,
  };
}

const PLAYBOOK: SettingsApiBrainSeed = {
  brainId: PLAYBOOK_ID,
  workspaceId: WORKSPACE_ID,
  name: 'Sales Playbook',
  alias: 'sales-playbook',
  audience: 'restricted',
  role: 'owner',
  people: [],
};

function mountPeople(
  brain: SettingsApiBrainSeed = docs(),
  workspace: SettingsApiWorkspaceSeed = OWNER_OF_ACME,
  others: readonly SettingsApiBrainSeed[] = [],
) {
  return mountSettingsSection(
    ({ host, brainPath }) =>
      brainPath === null ? null : (
        <BrainPeopleSection
          host={host}
          scope={SCOPE}
          workspaceName="Acme"
          lostAccess={() => undefined}
          fileLink={(hash) => <FileAnchor href={`/acme/docs/${hash}`} />}
          unavailable={({ retry }) => (
            <div role="alert">
              unavailable
              <Button onClick={retry}>Try again</Button>
            </div>
          )}
        />
      ),
    { brainPath: DOCS_PATH, workspaces: [workspace], brains: [brain, ...others] },
  );
}

type Harness = ReturnType<typeof mountPeople>;

const FIELD = 'Add people by name or email';

async function openInvite(h: Harness): Promise<HTMLElement> {
  await h.user.click(await screen.findByRole('button', { name: 'Add members' }));
  const dialog = await screen.findByRole('dialog', { name: 'Add members to Docs' });
  await within(dialog).findByRole('combobox', { name: FIELD });
  return dialog;
}

function field(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('combobox', { name: FIELD });
}

function row(dialog: HTMLElement, text: string): HTMLElement {
  const found = within(within(dialog).getByRole('list', { name: 'People to invite' }))
    .getAllByRole('listitem')
    .find((item) => item.textContent?.includes(text));
  if (found === undefined) throw new Error(`no row for ${text}`);
  return found;
}

function rows(dialog: HTMLElement): string[] {
  const list = within(dialog).queryByRole('list', { name: 'People to invite' });
  return list === null
    ? []
    : within(list)
        .getAllByRole('listitem')
        .map((item) => item.textContent ?? '');
}

async function choose(h: Harness, dialog: HTMLElement, name: string): Promise<void> {
  await h.user.click(field(dialog));
  await h.user.click(await screen.findByRole('option', { name: new RegExp(name) }));
}

async function chooseAsOwner(h: Harness, dialog: HTMLElement, name: string): Promise<void> {
  await choose(h, dialog, name);
  await vi.waitFor(() => expect(screen.queryAllByRole('option')).toHaveLength(0));
  await h.user.click(within(dialog).getByRole('combobox', { name: `Role for ${name}` }));
  await h.user.click(await screen.findByRole('option', { name: 'Owner' }));
}

async function typeEmail(h: Harness, dialog: HTMLElement, email: string): Promise<void> {
  await h.user.fill(field(dialog), email);
}

async function addEmail(h: Harness, dialog: HTMLElement, email: string): Promise<void> {
  await typeEmail(h, dialog, email);
  await h.user.keyboard('{Enter}');
}

function sent(fake: SettingsApiFake, operation: SettingsApiFake['requests'][number]['operation']) {
  return fake.requests
    .filter((request) => request.operation === operation)
    .map((request) => request.body);
}

describe('Invite people to a brain', () => {
  test('the suggestions say they are the people in the workspace, and that anyone else can be invited by email', async () => {
    const h = mountPeople();
    await openInvite(h);
    const people = await screen.findByRole('group', { name: 'People in Acme' });
    expect(
      within(people)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual([
      expect.stringContaining('Bea'),
      expect.stringContaining('Cy'),
      expect.stringContaining('Ana Silva'),
    ]);
    const footer = await screen.findByText(exactTextContent('New people join Acme as members.'));
    expect(footer).toBeVisible();
    expect(footer.closest('[role="status"]')).not.toBeNull();
  });

  test('a person on the brain with a role this version does not know is offered as already in it', async () => {
    const h = mountPeople();
    await screen.findByRole('button', { name: 'Add members' });
    const members = directBrainMembers('owner', [
      { ...SETTINGS_API_ACCOUNT, userId: SETTINGS_API_ACCOUNT.id, role: 'owner' },
      { ...ANA, role: 'editor' },
    ]);
    h.fake.replaceEveryAnswer('brains.members.list', {
      items: members.map((member) =>
        member.user.id === ANA.userId ? { ...member, role: 'commenter' } : member,
      ),
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    await openInvite(h);
    const people = await screen.findByRole('group', { name: 'People in Acme' });
    await vi.waitFor(() =>
      expect(within(people).getByRole('option', { name: /Ana Silva/ }).textContent).toContain(
        'Already in Docs',
      ),
    );
    expect(within(people).getByRole('option', { name: /Ana Silva/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  test('a new email joins the workspace as a Member with Viewer or Editor on the brain, in one invitation', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await h.user.click(field(dialog));
    await h.user.keyboard('dana@northwind.test');
    const suggestion = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(suggestion.textContent).toContain('New to Acme · joins as a Member');
    await h.user.keyboard('{Enter}');
    expect(
      await within(row(dialog, 'dana@northwind.test')).findByText(
        exactTextContent('Joins Acme as a Member'),
      ),
    ).toBeVisible();
    await choose(h, dialog, 'Bea');
    await vi.waitFor(() => expect(screen.queryAllByRole('option')).toHaveLength(0));

    await h.user.click(
      within(row(dialog, 'dana@northwind.test')).getByRole('combobox', {
        name: 'Role for dana@northwind.test',
      }),
    );
    const editor = await screen.findByRole('option', { name: 'Editor' });
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Viewer',
      'Editor',
    ]);
    await h.user.click(editor);
    await h.user.click(await within(dialog).findByRole('button', { name: 'Invite 2 people' }));

    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(sent(h.fake, 'brains.members.add')).toEqual([
      expect.objectContaining({ members: [{ userId: BEA.userId, role: 'viewer' }] }),
    ]);
    expect(sent(h.fake, 'workspaces.invitations.create')).toEqual([
      expect.objectContaining({
        email: 'dana@northwind.test',
        role: 'member',
        brains: [{ brainId: DOCS_ID, role: 'editor' }],
      }),
    ]);
    await vi.waitFor(() =>
      expect(shownToasts()).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'success', title: 'Invited Bea' }),
          expect.objectContaining({ type: 'success', title: 'Invite sent to dana@northwind.test' }),
        ]),
      ),
    );
  });

  test('a pasted list sorts into members, new people, invalid addresses and people already on the brain, and only the first two are counted', async () => {
    const dee = inWorkspace('dee', 'dee@example.com', null);
    const h = mountPeople(docs({ people: [BEA, CY, ANA, dee] }));
    const dialog = await openInvite(h);
    const tooLong = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(60)}.test`;
    await h.user.click(field(dialog));
    pasteText(
      field(dialog),
      `bea@example.com, dee@example.com, dana@northwind.test, priya@northwind, ${tooLong}, ana@example.com`,
    );
    await vi.waitFor(() => expect(rows(dialog)).toHaveLength(6));

    expect(within(row(dialog, 'Bea')).getByText('bea@example.com')).toBeVisible();
    expect(
      row(dialog, 'dee@example.com').textContent?.split('dee@example.com'),
      'a person whose name is their email is shown by it once',
    ).toHaveLength(2);
    expect(
      await within(row(dialog, 'dana@northwind.test')).findByText(
        exactTextContent('Joins Acme as a Member'),
      ),
    ).toBeVisible();
    for (const invalid of ['priya@northwind', tooLong])
      expect(within(row(dialog, invalid)).getByText('Not a valid email address')).toBeVisible();
    expect(within(row(dialog, 'Ana Silva')).getByText('Already in Docs')).toBeVisible();
    expect(within(row(dialog, 'Ana Silva')).queryByRole('combobox')).toBeNull();
    expect(within(dialog).getByText('6 people')).toBeVisible();

    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 3 people' }));
    await vi.waitFor(() => expect(sent(h.fake, 'workspaces.invitations.create')).toHaveLength(1));
    expect(sent(h.fake, 'brains.members.add')).toEqual([
      expect.objectContaining({
        members: [
          { userId: BEA.userId, role: 'viewer' },
          { userId: dee.userId, role: 'viewer' },
        ],
      }),
    ]);
  });

  test('the seat sentence shows once someone new is listed, in a subscribed workspace', async () => {
    const h = mountPeople(docs(), {
      ...OWNER_OF_ACME,
      plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
      billing: { status: 'active', cancelAt: null },
    });
    const dialog = await openInvite(h);
    await choose(h, dialog, 'Bea');
    expect(within(dialog).queryByTestId('invite-seat-notice')).toBeNull();
    await addEmail(h, dialog, 'dana@northwind.test');
    await vi.waitFor(() =>
      expect(within(dialog).getByTestId('invite-seat-notice').textContent).toBe(
        'Each new person who accepts adds a paid seat.',
      ),
    );
    expect(within(dialog).getByRole('button', { name: 'How seats are billed' })).toBeVisible();
  });

  test('a Member whose email is at no approved domain sees an outsider’s email greyed with why, and cannot add it', async () => {
    const h = mountPeople(docs({ role: 'editor' }), MEMBER_OF_ACME);
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'dana@northwind.test');
    const blocked = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(blocked).toHaveAttribute('aria-disabled', 'true');
    expect(blocked.textContent).toContain(
      "You can invite people only while your email is at one of this workspace's approved company domains. Ask an Owner or Admin to invite them.",
    );
    for (const shown of [field(dialog), blocked])
      expect(
        shown.closest('[data-bug-report-draft]'),
        'a report’s screenshot leaves out the address and the list that repeats it',
      ).not.toBeNull();
    await h.user.keyboard('{Enter}');
    expect(rows(dialog)).toEqual([]);
    await h.user.click(blocked, { force: true });
    expect(rows(dialog)).toEqual([]);

    await h.user.clear(field(dialog));
    await choose(h, dialog, 'Cy');
    expect(rows(dialog)).toHaveLength(1);
  });

  test('while another change to the workspace’s people applies, a new email is greyed with why', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, membersChangeUnsettled: true });
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'dana@northwind.test');
    const blocked = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(blocked).toHaveAttribute('aria-disabled', 'true');
    expect(blocked.textContent).toContain(
      'A permission change is still being applied. Try again in a moment.',
    );
  });

  test('a Member under company access invites people at their own domain, and sees others greyed', async () => {
    const h = mountPeople(docs({ role: 'editor' }), {
      ...MEMBER_OF_ACME,
      canInviteMembers: true,
      companyDomains: ['example.com'],
    });
    const dialog = await openInvite(h);
    expect(
      await screen.findByText(exactTextContent('New people join Acme as members.')),
    ).toBeVisible();
    await typeEmail(h, dialog, 'dana@northwind.test');
    const blocked = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(blocked).toHaveAttribute('aria-disabled', 'true');
    expect(blocked.textContent).toContain(
      'You can invite only people with an @example.com email address.',
    );
    await addEmail(h, dialog, 'kim@example.com');
    expect(
      await within(row(dialog, 'kim@example.com')).findByText(
        exactTextContent('Joins Acme as a Member'),
      ),
    ).toBeVisible();
    await h.user.click(await within(dialog).findByRole('button', { name: 'Invite 1 person' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'workspaces.invitations.create')).toEqual([
        expect.objectContaining({
          email: 'kim@example.com',
          brains: [{ brainId: DOCS_ID, role: 'viewer' }],
        }),
      ]),
    );
  });

  test('when everyone in the workspace is already on the brain, the field still takes an email', async () => {
    const h = mountPeople(docs({ people: [ANA] }));
    const dialog = await openInvite(h);
    expect(
      await screen.findByText(
        exactTextContent(
          'Everyone in Acme is already in Docs. Type an email to invite someone new.',
        ),
      ),
    ).toBeVisible();
    await addEmail(h, dialog, 'dana@northwind.test');
    expect(
      await within(row(dialog, 'dana@northwind.test')).findByText(
        exactTextContent('Joins Acme as a Member'),
      ),
    ).toBeVisible();
    expect(await within(dialog).findByRole('button', { name: 'Invite 1 person' })).toBeEnabled();
  });

  test('a brain everyone in the workspace can edit invites new people as Editors, with no other role to pick', async () => {
    const h = mountPeople(docs({ audience: 'team' }));
    const dialog = await openInvite(h);
    await addEmail(h, dialog, 'dana@northwind.test');
    const invited = row(dialog, 'dana@northwind.test');
    expect(await within(invited).findByText('Editor')).toBeVisible();
    expect(within(invited).queryByRole('combobox')).toBeNull();
    await h.user.click(await within(dialog).findByRole('button', { name: 'Invite 1 person' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'workspaces.invitations.create')).toEqual([
        expect.objectContaining({ brains: [{ brainId: DOCS_ID, role: 'editor' }] }),
      ]),
    );
  });

  test('one refused invitation keeps its row with the reason, while the members are added', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await choose(h, dialog, 'Bea');
    await addEmail(h, dialog, 'dana@northwind.test');
    h.fake.failNext('workspaces.invitations.create', {
      status: 409,
      data: {
        reason: 'invitation_limit',
        retryable: true,
        limit: 'email',
        maximum: 10,
        retryAt: '2026-11-02T12:00:00.000Z',
      },
    });
    await h.user.click(await within(dialog).findByRole('button', { name: 'Invite 2 people' }));
    const reason = await within(dialog).findByRole('alert');
    expect(reason.textContent).toContain('this address reached its limit of 10 invitations');
    expect(rows(dialog)).toHaveLength(1);
    expect(await screen.findByRole('dialog', { name: 'Invited Bea' })).toBeTruthy();
  });

  test('inviting with Enter from the field keeps the focus there, and the list cannot change until it ends', async ({
    signal,
  }) => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'dana@northwind.test');
    await h.user.keyboard('{Enter}');
    await vi.waitFor(() => expect(field(dialog)).toHaveAttribute('aria-expanded', 'false'));
    await within(dialog).findByRole('button', { name: 'Invite 1 person' });
    const waiting = h.fake.hold('workspaces.invitations.create');
    h.fake.failNext('workspaces.invitations.create', { status: 503 });
    await h.user.keyboard('{Enter}');
    await waiting.reached;
    await framesPassed(signal);
    expect(field(dialog)).toHaveFocus();
    await h.user.keyboard('lee@harbor.test{Enter}');
    pasteText(field(dialog), 'kim@harbor.test, sam@harbor.test');
    waiting.release();
    await within(row(dialog, 'dana@northwind.test')).findByRole('alert');
    await framesPassed(signal);
    expect(rows(dialog)).toHaveLength(1);
    expect(field(dialog)).toHaveFocus();
    expect(field(dialog)).toHaveValue('');
    expect(sent(h.fake, 'workspaces.invitations.create')).toHaveLength(1);
  });

  test('going back to the field while invitations are sending leaves the suggestions closed over a refused row', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'dana@northwind.test');
    await h.user.keyboard('{Enter}');
    const waiting = h.fake.hold('workspaces.invitations.create');
    h.fake.failNext('workspaces.invitations.create', { status: 503 });
    await h.user.click(await within(dialog).findByRole('button', { name: 'Invite 1 person' }));
    await waiting.reached;
    await h.user.click(field(dialog));
    waiting.release();
    expect(
      await within(dialog).findByText(
        "Couldn't send the invitation to dana@northwind.test. Try again.",
      ),
    ).toBeVisible();
    expect(field(dialog)).toHaveAttribute('aria-expanded', 'false');
  });

  test('an email typed but not yet added is counted and invited with the rest', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await choose(h, dialog, 'Bea');
    await typeEmail(h, dialog, 'dana@northwind.test');
    const invite = await within(dialog).findByRole('button', {
      name: 'Invite 2 people',
      hidden: true,
    });
    expect(within(dialog).getByText('2 people')).toBeVisible();
    await h.user.click(invite);

    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(sent(h.fake, 'workspaces.invitations.create')).toEqual([
      expect.objectContaining({
        email: 'dana@northwind.test',
        brains: [{ brainId: DOCS_ID, role: 'viewer' }],
      }),
    ]);
  });

  test.each([
    { typed: 'kim@northwind', reason: 'Not a valid email address' },
    { typed: 'ana@example.com', reason: 'Already in Docs' },
    {
      typed: 'lee@harbor.test',
      reason: 'Already invited to Acme. You can add them to Docs once they join.',
    },
    { typed: 'ana@example.com lee@harbor.test', reason: 'Already in Docs' },
  ])(
    'an address typed but not entered that cannot be invited ($typed) stays in the field with why, and the dialog stays open',
    async ({ typed, reason }) => {
      const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [elsewhere()] }, [PLAYBOOK]);
      const dialog = await openInvite(h);
      await choose(h, dialog, 'Bea');
      await typeEmail(h, dialog, typed);
      await h.user.click(
        await within(dialog).findByRole('button', { name: 'Invite 1 person', hidden: true }),
      );

      await vi.waitFor(() => expect(field(dialog)).toHaveFocus());
      expect(field(dialog)).toHaveAccessibleDescription(reason);
      expect(field(dialog)).toHaveValue(typed);
      expect(field(dialog)).toBeInvalid();
      expect(rows(dialog)).toEqual([]);
      expect(sent(h.fake, 'brains.members.add')).toHaveLength(1);

      await typeEmail(h, dialog, 'Kim Lee <kim@northwind.test>');
      expect(field(dialog)).not.toHaveAccessibleDescription();
      await h.user.click(
        await within(dialog).findByRole('button', { name: 'Invite 1 person', hidden: true }),
      );
      await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(sent(h.fake, 'workspaces.invitations.create')).toEqual([
        expect.objectContaining({ email: 'kim@northwind.test' }),
      ]);
    },
  );

  test.each([
    {
      typed: 'kim@northwind.test lee.northwind.test',
      invite: 'Invite 2 people',
      invited: ['kim@northwind.test'],
      left: 'lee.northwind.test',
    },
    {
      typed: 'Kim <kim lee@northwind.test>',
      invite: 'Invite 1 person',
      invited: [],
      left: 'Kim <kim lee@northwind.test>',
    },
  ])(
    'when Make Owner is asked first, only who was counted at Invite is invited and the rest of $typed stays in the field',
    async ({ typed, invite, invited, left }) => {
      const h = mountPeople();
      const dialog = await openInvite(h);
      await chooseAsOwner(h, dialog, 'Bea');
      await typeEmail(h, dialog, typed);
      await h.user.click(await within(dialog).findByRole('button', { name: invite, hidden: true }));
      const asked = await screen.findByRole('alertdialog', { name: 'Make Bea an Owner of Docs?' });
      await h.user.click(within(asked).getByRole('button', { name: 'Make Owner' }));

      await vi.waitFor(() => expect(field(dialog)).toHaveFocus());
      expect(field(dialog)).toHaveValue(left);
      expect(field(dialog)).toHaveAccessibleDescription('Not a valid email address');
      expect(rows(dialog)).toEqual([]);
      expect(sent(h.fake, 'brains.members.add')).toHaveLength(1);
      expect(sent(h.fake, 'workspaces.invitations.create')).toEqual(
        invited.map((email) => expect.objectContaining({ email })),
      );
      await h.user.click(field(dialog));
      await vi.waitFor(() => expect(field(dialog)).toHaveAttribute('aria-expanded', 'true'));
      await h.user.keyboard('{Escape}');
      await vi.waitFor(() => expect(field(dialog)).toHaveAttribute('aria-expanded', 'false'));
      expect(field(dialog)).toHaveValue(left);
    },
  );

  test('an address that turns out to be invitable while Make Owner is asked is not invited with that answer, and stays in the field', async () => {
    const h = mountPeople();
    const reading = h.fake.hold('workspaces.invitations.list', {
      phase: 'request',
      only: (request) => request.params.brainId === undefined,
    });
    onTestFinished(() => reading.release());
    const dialog = await openInvite(h);
    await chooseAsOwner(h, dialog, 'Bea');
    await typeEmail(h, dialog, 'dana@northwind.test');
    await h.user.click(
      await within(dialog).findByRole('button', { name: 'Invite 1 person', hidden: true }),
    );
    const asked = await screen.findByRole('alertdialog', { name: 'Make Bea an Owner of Docs?' });
    reading.release();
    await within(dialog).findByText('2 people');
    await h.user.click(within(asked).getByRole('button', { name: 'Make Owner' }));

    await vi.waitFor(() => expect(field(dialog)).toHaveFocus());
    expect(field(dialog)).toHaveValue('dana@northwind.test');
    expect(rows(dialog)).toEqual([]);
    expect(sent(h.fake, 'brains.members.add')).toHaveLength(1);
    expect(sent(h.fake, 'workspaces.invitations.create')).toEqual([]);
  });

  test('a name typed to search is cleared when the suggestions close, and does not keep the dialog open', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await choose(h, dialog, 'Bea');
    await typeEmail(h, dialog, 'Cy');
    await screen.findByRole('option', { name: /Cy/ });
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(field(dialog)).toHaveValue(''));

    await typeEmail(h, dialog, 'Cy');
    await h.user.click(
      await within(dialog).findByRole('button', { name: 'Invite 1 person', hidden: true }),
    );
    await vi.waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(sent(h.fake, 'brains.members.add')).toEqual([
      expect.objectContaining({ members: [{ userId: BEA.userId, role: 'viewer' }] }),
    ]);
  });

  test('an invitation whose email did not send gets only the warning, and the member added keeps theirs', async () => {
    const h = mountPeople();
    h.fake.invitationEmail = 'failed';
    const dialog = await openInvite(h);
    await choose(h, dialog, 'Bea');
    await addEmail(h, dialog, 'dana@northwind.test');
    await h.user.click(await within(dialog).findByRole('button', { name: 'Invite 2 people' }));

    await vi.waitFor(() =>
      expect(shownToasts()).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          title: "Invitation created, but the email didn't send. Copy the link to share it.",
          description: 'dana@northwind.test',
        }),
      ),
    );
    expect(
      shownToasts()
        .filter((toast) => toast.type === 'success')
        .map((toast) => toast.title),
    ).toEqual(['Invited Bea']);
  });

  test('an address with a pending invitation is greyed before sending, saying what can be done', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending(), elsewhere()] }, [
      PLAYBOOK,
    ]);
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'lee@harbor.test');
    await vi.waitFor(async () => {
      const option = await screen.findByRole('option', { name: /lee@harbor\.test/ });
      expect(option).toHaveAttribute('aria-disabled', 'true');
      expect(option.textContent).toContain(
        'Already invited to Acme. You can add them to Docs once they join.',
      );
    });
    await typeEmail(h, dialog, 'dana@northwind.test');
    const already = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(already).toHaveAttribute('aria-disabled', 'true');
    expect(already.textContent).toContain('Already invited to Docs.');
    expect(within(dialog).getByRole('button', { name: 'Invite', hidden: true })).toBeDisabled();
  });

  test('a Member under company access told after sending that someone else invited the address is told only that, and it is no longer counted', async ({
    signal,
  }) => {
    const h = mountPeople(docs({ role: 'editor' }), {
      ...MEMBER_OF_ACME,
      canInviteMembers: true,
      companyDomains: ['example.com'],
      invitations: [{ ...elsewhere(), id: 'inv_kim', email: 'kim@example.com' }],
    });
    const dialog = await openInvite(h);
    await addEmail(h, dialog, 'kim@example.com');
    await h.user.click(await within(dialog).findByRole('button', { name: 'Invite 1 person' }));
    await vi.waitFor(() =>
      expect(
        within(row(dialog, 'kim@example.com')).getByText(
          exactTextContent('Already invited to Acme.'),
        ),
      ).toBeVisible(),
    );
    const invite = within(dialog).getByRole('button', { name: 'Invite' });
    expect(invite).toBeDisabled();
    await framesPassed(signal);
    expect(invite).toHaveFocus();
    expect(sent(h.fake, 'workspaces.invitations.create')).toHaveLength(1);
  });

  test('a Member under company access sees an address someone else invited to this brain greyed before sending, until that invitation expires', async () => {
    const h = mountPeople(docs({ role: 'editor' }), {
      ...MEMBER_OF_ACME,
      canInviteMembers: true,
      companyDomains: ['example.com'],
      invitations: [
        { ...onlyDocs(), id: 'inv_kim', email: 'kim@example.com' },
        { ...onlyDocs(-1), id: 'inv_lou', email: 'lou@example.com' },
      ],
    });
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'kim@example.com');
    const option = await screen.findByRole('option', { name: /kim@example\.com/ });
    expect(option).toHaveAttribute('aria-disabled', 'true');
    expect(option.textContent).toContain('Already invited to Docs.');

    await typeEmail(h, dialog, 'lou@example.com');
    const suggested = await screen.findByRole('option', { name: /lou@example\.com/ });
    for (const shown of [field(dialog), suggested])
      expect(
        shown.closest('[data-bug-report-draft]'),
        'a report’s screenshot leaves out the address and the list that repeats it',
      ).not.toBeNull();
    await h.user.keyboard('{Enter}');
    await vi.waitFor(() => expect(row(dialog, 'lou@example.com')).toBeVisible());
    expect(await within(dialog).findByRole('button', { name: 'Invite 1 person' })).toBeEnabled();
  });

  test('while the invitations cannot be read, a typed email is not offered as new, and Try again reads them', async () => {
    const h = mountPeople();
    const stop = h.fake.failEvery(
      'workspaces.invitations.list',
      { status: 500 },
      (request) => request.params.brainId === undefined,
    );
    const dialog = await openInvite(h);
    await typeEmail(h, dialog, 'dana@northwind.test');
    await screen.findByText(
      (_, el) =>
        el?.getAttribute('role') === 'status' && el.textContent === 'No one in Acme matches.',
    );
    expect(screen.queryByRole('option', { name: /dana@northwind\.test/ })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Invite', hidden: true })).toBeDisabled();
    await h.user.keyboard('{Escape}');
    const failure = await within(dialog).findByRole('alert');
    expect(failure.textContent).toContain("Couldn't check who's already invited.");

    stop();
    await h.user.click(within(failure).getByRole('button', { name: 'Try again' }));
    await vi.waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull());
    await typeEmail(h, dialog, 'dana@northwind.test');
    const option = await screen.findByRole('option', { name: /dana@northwind\.test/ });
    expect(option.textContent).toContain('New to Acme');
  });

  test('after typing and erasing, Enter adds nobody, not even the person the arrow keys had reached before, until the arrow keys reach one again', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    const closedWithNobody = async () => {
      await vi.waitFor(() => expect(field(dialog)).toHaveAttribute('aria-expanded', 'false'));
      expect(rows(dialog)).toEqual([]);
    };
    await h.user.click(field(dialog));
    await screen.findByRole('option', { name: /Bea/ });
    await h.user.keyboard('b{Backspace}{Enter}');
    await closedWithNobody();

    await h.user.keyboard('b{Backspace}');
    await screen.findByRole('option', { name: /Cy/ });
    await h.user.keyboard('{ArrowDown}b{Backspace}{Enter}');
    await closedWithNobody();

    await h.user.keyboard('b{Backspace}');
    await screen.findByRole('option', { name: /Cy/ });
    await h.user.keyboard('{ArrowDown}{Enter}');
    await vi.waitFor(() => expect(rows(dialog)).toEqual([expect.stringContaining('Cy')]));
  });

  test('after typing and erasing, Enter adds the first person once the mouse is on their row', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await h.user.click(field(dialog));
    await h.user.keyboard('b{Backspace}');

    await h.user.hover(await screen.findByRole('option', { name: /Bea/ }));
    await h.user.keyboard('{Enter}');

    await vi.waitFor(() => expect(rows(dialog)).toEqual([expect.stringContaining('Bea')]));
  });

  test('an address retyped after it is already listed is cleared when the suggestions close', async () => {
    const h = mountPeople();
    const dialog = await openInvite(h);
    await addEmail(h, dialog, 'dana@northwind.test');
    await typeEmail(h, dialog, 'dana@northwind.test');
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(field(dialog)).toHaveValue(''));
    expect(rows(dialog)).toHaveLength(1);
    expect(await within(dialog).findByRole('button', { name: 'Invite 1 person' })).toBeEnabled();
  });
});

type Invitation = NonNullable<SettingsApiWorkspaceSeed['invitations']>[number];

function invitationDates(expiresInDays: number): Pick<Invitation, 'createdAt' | 'expiresAt'> {
  const expiresAt = Date.now() + expiresInDays * 86_400_000;
  return {
    createdAt: new Date(expiresAt - INVITATION_LIFETIME_DAYS * 86_400_000).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

function pending(): Invitation {
  return {
    kind: 'workspace',
    id: 'inv_dana',
    email: 'dana@northwind.test',
    role: 'member',
    status: 'pending',
    ...invitationDates(2),
    brains: [
      { brainId: DOCS_ID, role: 'editor' },
      { brainId: PLAYBOOK_ID, role: 'viewer' },
    ],
  };
}

function onlyDocs(expiresInDays = 1): Invitation {
  return {
    kind: 'workspace',
    id: 'inv_ivy',
    email: 'ivy@harbor.test',
    role: 'member',
    status: 'pending',
    ...invitationDates(expiresInDays),
    brains: [{ brainId: DOCS_ID, role: 'viewer' }],
  };
}

function elsewhere(): Invitation {
  return {
    kind: 'workspace',
    id: 'inv_lee',
    email: 'lee@harbor.test',
    role: 'member',
    status: 'pending',
    ...invitationDates(2),
    brains: [{ brainId: PLAYBOOK_ID, role: 'viewer' }],
  };
}

describe('Invited, on People and access', () => {
  test('lists the pending invitations that give this brain, with the role each gives', async () => {
    mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending(), elsewhere()] }, [PLAYBOOK]);
    const invited = await screen.findByRole('table', { name: 'Invited' });
    const shown = within(invited)
      .getAllByRole('row')
      .slice(1)
      .map((entry) => entry.textContent ?? '');
    expect(shown).toEqual([expect.stringMatching(/dana@northwind\.test.*Invited.*Editor/)]);
    expect(screen.getByRole('heading', { name: 'Invited · 1' })).toBeVisible();
    expect(screen.getByText(/when they accept/).textContent).toBe(
      'They join Acme when they accept, and get their role here.',
    );
  });

  test('lists an invitation whose brain role this version does not know, with no role beside it', async () => {
    mountPeople(
      docs(),
      {
        ...OWNER_OF_ACME,
        invitations: [
          pending(),
          { ...onlyDocs(), brains: [{ brainId: DOCS_ID, role: 'commenter' }] },
        ],
      },
      [PLAYBOOK],
    );
    const invited = await screen.findByRole('table', { name: 'Invited' });
    const roleOf = (email: string) => {
      const entry = within(invited).getByText(email).closest('tr');
      if (entry === null) throw new Error(`no row for ${email}`);
      return within(entry).getAllByRole('cell')[1]?.textContent;
    };
    expect(roleOf('dana@northwind.test')).toBe('Editor');
    expect(roleOf('ivy@harbor.test')).toBe('');
  });

  test('a brain Editor who cannot invite to the workspace sees who is invited, with nothing to change', async () => {
    mountPeople(docs({ role: 'editor' }), { ...MEMBER_OF_ACME, invitations: [pending()] }, [
      PLAYBOOK,
    ]);
    const invited = await screen.findByRole('table', { name: 'Invited' });
    expect(within(invited).getByText('dana@northwind.test')).toBeVisible();
    expect(within(invited).queryByRole('button')).toBeNull();
  });

  test('canceling names the workspace and every brain the invitation gives, and the invitation leaves Invited before the brain’s invitations are read again', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending(), onlyDocs()] }, [
      PLAYBOOK,
    ]);
    const invited = await screen.findByRole('table', { name: 'Invited' });
    await h.user.click(
      await screen.findByRole('button', { name: 'More actions for dana@northwind.test' }),
    );
    const menu = await screen.findByRole('menu');
    await within(menu).findByRole('menuitem', { name: 'Resend invite' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Copy link', 'Resend invite', 'Cancel invitation']);
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Cancel invitation' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Cancel dana@northwind.test’s invitation?',
    });
    expect(confirm).toHaveAccessibleDescription(
      'They won’t join Acme, and they won’t get Docs or Sales Playbook. You can invite them again later.',
    );
    const reread = h.fake.hold('workspaces.invitations.list', {
      phase: 'request',
      only: (request) => request.params.brainId !== undefined,
    });
    onTestFinished(() => reread.release());

    await h.user.click(within(confirm).getByRole('button', { name: 'Cancel invitation' }));
    await reread.reached;

    expect(
      await screen.findByRole('dialog', {
        name: 'Invitation for dana@northwind.test canceled',
      }),
    ).toBeTruthy();
    expect(sent(h.fake, 'workspaces.invitations.delete')).toHaveLength(1);
    expect(within(invited).queryByText('dana@northwind.test')).toBeNull();
    expect(within(invited).getByText('ivy@harbor.test')).toBeTruthy();
    await vi.waitFor(() =>
      expect(screen.getByRole('heading', { name: 'Invited · 1' })).toHaveFocus(),
    );
  });

  test('resending an invitation moves focus to People, since its row is replaced', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending()] }, [PLAYBOOK]);
    const previous = await screen.findByRole('button', {
      name: 'More actions for dana@northwind.test',
    });
    await h.user.click(previous);
    await h.user.click(await screen.findByRole('menuitem', { name: 'Resend invite' }));

    await vi.waitFor(() => expect(previous).not.toBeInTheDocument());
    await screen.findByRole('button', { name: 'More actions for dana@northwind.test' });
    expect(screen.getByRole('heading', { name: 'People with access' })).toHaveFocus();
  });

  test.each(['Resend invite', 'Cancel invitation'])(
    '%s on an invitation that was accepted meanwhile shows the person among those with access',
    async (action) => {
      const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [onlyDocs()] });
      const actions = await screen.findByRole('button', {
        name: 'More actions for ivy@harbor.test',
      });
      const sentInvitations = h.fake.invitations.get(WORKSPACE_ID) ?? [];
      h.fake.invitations.set(
        WORKSPACE_ID,
        sentInvitations.map((invitation) => ({ ...invitation, status: 'accepted' })),
      );
      h.fake.brains.get(DOCS_ID)?.people.push({
        userId: 'user_ivy_0000000000000000000000000',
        name: 'Ivy',
        email: 'ivy@harbor.test',
        workspaceIds: [WORKSPACE_ID],
        role: 'viewer',
      });
      await h.user.click(actions);
      await h.user.click(await screen.findByRole('menuitem', { name: action }));
      if (action === 'Cancel invitation') {
        const confirm = await screen.findByRole('alertdialog');
        await h.user.click(within(confirm).getByRole('button', { name: action }));
      }
      expect(await screen.findByRole('button', { name: 'Viewer, role for Ivy' })).toBeVisible();
      await vi.waitFor(() => expect(screen.queryByRole('table', { name: 'Invited' })).toBeNull());
    },
  );

  test('Resend is offered only when you can share every brain the invitation gives', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending(), onlyDocs()] }, [
      { ...PLAYBOOK, role: 'viewer' },
    ]);
    const openMenu = async (email: string) => {
      await h.user.click(await screen.findByRole('button', { name: `More actions for ${email}` }));
      return screen.findByRole('menu');
    };
    const docsOnly = await openMenu('ivy@harbor.test');
    await within(docsOnly).findByRole('menuitem', { name: 'Resend invite' });
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    const both = await openMenu('dana@northwind.test');
    expect(
      within(both)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Copy link', 'Cancel invitation']);
  });

  test('canceling before the invitation’s other brains can be read says they may go too', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending()] }, [PLAYBOOK]);
    h.fake.failEvery(
      'workspaces.invitations.list',
      { status: 500 },
      (request) => request.params.brainId === undefined,
    );
    await h.user.click(
      await screen.findByRole('button', { name: 'More actions for dana@northwind.test' }),
    );
    await h.user.click(await screen.findByRole('menuitem', { name: 'Cancel invitation' }));
    expect(
      await screen.findByRole('alertdialog', { name: 'Cancel dana@northwind.test’s invitation?' }),
    ).toHaveAccessibleDescription(
      'They won’t join Acme, and they won’t get Docs or any other brain it gives. You can invite them again later.',
    );
  });

  test('when the invitations cannot be read, Invited says so and reads them again', async () => {
    const h = mountPeople(docs(), { ...OWNER_OF_ACME, invitations: [pending()] }, [PLAYBOOK]);
    const stop = h.fake.failEvery(
      'workspaces.invitations.list',
      { status: 500 },
      (request) => request.params.brainId !== undefined,
    );
    const failure = (await screen.findByText("Couldn't load the invitations.")).closest(
      '[role="alert"]',
    );
    if (!(failure instanceof HTMLElement)) throw new Error('no alert');
    stop();
    await h.user.click(within(failure).getByRole('button', { name: 'Try again' }));
    const invited = await screen.findByRole('table', { name: 'Invited' });
    expect(within(invited).getByText('dana@northwind.test')).toBeVisible();
  });

  test('an invitation a Member sends appears under Invited, and they can cancel it there after a confirmation naming its brain', async () => {
    const h = mountPeople(docs({ role: 'editor' }), {
      ...MEMBER_OF_ACME,
      canInviteMembers: true,
      companyDomains: ['example.com'],
    });
    const dialog = await openInvite(h);
    await addEmail(h, dialog, 'kim@example.com');
    await h.user.click(await within(dialog).findByRole('button', { name: 'Invite 1 person' }));
    const invited = await screen.findByRole('table', { name: 'Invited' });
    expect(within(invited).getByText('kim@example.com')).toBeVisible();
    await h.user.click(
      await screen.findByRole('button', { name: 'More actions for kim@example.com' }),
    );
    const menu = await screen.findByRole('menu');
    await within(menu).findByRole('menuitem', { name: 'Cancel invitation' });
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Copy link', 'Cancel invitation']);
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Cancel invitation' }));
    const confirm = await screen.findByRole('alertdialog', {
      name: 'Cancel kim@example.com’s invitation?',
    });
    expect(confirm).toHaveAccessibleDescription(
      'They won’t join Acme, and they won’t get Docs. You can invite them again later.',
    );
    await h.user.click(within(confirm).getByRole('button', { name: 'Cancel invitation' }));
    await vi.waitFor(() => expect(screen.queryByRole('table', { name: 'Invited' })).toBeNull());
    expect(sent(h.fake, 'workspaces.invitations.delete')).toHaveLength(1);
    await vi.waitFor(() =>
      expect(screen.getByRole('heading', { name: 'People with access' })).toHaveFocus(),
    );
  });
});
