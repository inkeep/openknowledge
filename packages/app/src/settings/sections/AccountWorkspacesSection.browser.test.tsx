import { act, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { AccountWorkspacesSection } from './AccountWorkspacesSection';

reduceMotionInThisFile();

const OWNER = {
  userId: SETTINGS_API_ACCOUNT.id,
  name: SETTINGS_API_ACCOUNT.name,
  email: SETTINGS_API_ACCOUNT.email,
  role: 'owner',
  status: 'active',
  removedAt: null,
} as const;

const OTHER_OWNER = {
  ...OWNER,
  userId: 'user_other',
  name: 'Other Owner',
  email: 'other@acme.test',
} as const;

const WORKSPACES: readonly SettingsApiWorkspaceSeed[] = [
  { workspaceId: 'ws_member', alias: 'member', name: 'Member team', role: 'member' },
  { workspaceId: 'ws_admin', alias: 'admin', name: 'Admin team', role: 'admin' },
  {
    workspaceId: 'ws_owner',
    alias: 'owner',
    name: 'Owner team',
    role: 'owner',
    members: [OWNER, OTHER_OWNER],
  },
  {
    workspaceId: 'ws_personal',
    alias: 'personal',
    name: 'Personal workspace',
    kind: 'personal',
    role: 'owner',
  },
  {
    workspaceId: 'ws_only',
    alias: 'only',
    name: 'Only Owner team',
    role: 'owner',
    members: [OWNER],
  },
];

const BRAIN_PERSON = {
  userId: OTHER_OWNER.userId,
  name: OTHER_OWNER.name,
  email: OTHER_OWNER.email,
  workspaceIds: ['ws_owner'],
} as const;

const BRAINS: readonly SettingsApiBrainSeed[] = [
  {
    brainId: 'b0000021-0000-4000-8000-000000000000',
    workspaceId: 'ws_owner',
    name: 'Shared plans',
    alias: 'shared-plans',
    role: 'owner',
    people: [{ ...BRAIN_PERSON, role: 'owner' }],
  },
];

function mountWorkspaces(workspaces = WORKSPACES) {
  const left = vi.fn();
  const harness = mountSettingsSection(
    ({ host }) => (
      <AccountWorkspacesSection
        host={host}
        scope={{ layer: 'account', accountId: SETTINGS_API_ACCOUNT.id }}
        left={left}
      />
    ),
    { workspaces, brains: BRAINS },
  );
  return { ...harness, left };
}

function leaveRequests(fake: SettingsApiFake) {
  return fake.requests.filter((request) => request.operation === 'workspaces.leave');
}

function row(name: string) {
  return within(screen.getByRole('group', { name }));
}

describe('account Workspaces', () => {
  test('an account with no workspaces says so', async () => {
    mountWorkspaces([]);
    expect(await screen.findByText('No workspaces')).toBeVisible();
  });

  test("shows a workspace's description under its name to a member, and none for a workspace without one", async () => {
    mountWorkspaces([
      {
        workspaceId: 'ws_member',
        alias: 'member',
        name: 'Member team',
        role: 'member',
        description: 'Product, design and engineering notes',
      },
      { workspaceId: 'ws_other', alias: 'other', name: 'Other team', role: 'member' },
    ]);
    const described = await screen.findByRole('group', { name: 'Member team' });
    expect(within(described).getByText('Product, design and engineering notes')).toBeVisible();
    expect(described).toHaveAccessibleDescription('Product, design and engineering notes');
    expect(screen.getByRole('group', { name: 'Other team' })).not.toHaveAccessibleDescription();
  });

  test('shows the role or Personal and no Leave for Personal workspaces', async () => {
    const { settled } = mountWorkspaces();
    await screen.findByText('Owner team');
    await settled();
    expect(row('Member team').getByText('Member')).toBeVisible();
    expect(row('Admin team').getByText('Admin')).toBeVisible();
    expect(row('Owner team').getByText('Owner')).toBeVisible();
    expect(row('Personal workspace').getByText('Personal')).toBeVisible();
    for (const name of ['Member team', 'Admin team', 'Owner team'])
      expect(row(name).getByRole('button', { name: `Leave ${name}` })).toHaveAttribute(
        'aria-disabled',
        'false',
      );
    expect(row('Personal workspace').queryByRole('button')).toBeNull();
  });

  test('dims Leave for the only Owner of the workspace and gives the reason to keyboard, pointer and screen-reader users', async () => {
    const { user, fake, settled } = mountWorkspaces();
    const reason = 'Make someone else an Owner first.';
    const button = await screen.findByRole('button', { name: 'Leave Only Owner team' });
    await settled();
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(reason);
    for (const name of ['Member team', 'Admin team', 'Owner team', 'Only Owner team']) {
      await user.tab();
      expect(screen.getByRole('button', { name: `Leave ${name}` })).toHaveFocus();
    }
    expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);
    await act(async () => {
      await user.keyboard('{Enter} ');
      await user.click(button, { force: true });
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(leaveRequests(fake)).toHaveLength(0);
    await user.unhover(button);
    await user.hover(button);
    expect(await screen.findByRole('tooltip')).toHaveTextContent(reason);
  });

  test('confirms leaving and removes the row', async () => {
    const { user, fake, left } = mountWorkspaces();
    await user.click(
      within(await screen.findByRole('group', { name: 'Member team' })).getByRole('button', {
        name: 'Leave Member team',
      }),
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Member team?' });
    expect(
      within(dialog).getByText("You'll lose access to everything in this workspace."),
    ).toBeVisible();
    expect(leaveRequests(fake)).toHaveLength(0);
    const held = fake.hold('workspaces.leave');
    await user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    expect(await within(dialog).findByRole('button', { name: 'Leaving' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    held.release();
    await vi.waitFor(() =>
      expect(screen.queryByRole('group', { name: 'Member team', hidden: true })).toBeNull(),
    );
    expect(leaveRequests(fake)[0]?.params).toMatchObject({ workspaceId: 'ws_member' });
    expect(await screen.findByText(exactTextContent('You left Member team'))).toBeVisible();
    expect(left).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'ws_member' }),
      expect.not.arrayContaining([expect.objectContaining({ id: 'ws_member' })]),
    );
  });

  test('a leave answered 503 under a code this build does not know, after it applied, says you left and removes the row', async () => {
    const { user, fake, left } = mountWorkspaces();
    await user.click(
      within(await screen.findByRole('group', { name: 'Member team' })).getByRole('button', {
        name: 'Leave Member team',
      }),
    );
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Member team?' });
    fake.failNext('workspaces.leave', {
      status: 503,
      code: 'A_CODE_THIS_BUILD_DOES_NOT_KNOW',
      uncheckedData: undefined,
      applied: true,
    });

    await user.click(within(dialog).getByRole('button', { name: 'Leave' }));

    expect(await screen.findByText(exactTextContent('You left Member team'))).toBeVisible();
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByRole('group', { name: 'Member team', hidden: true })).toBeNull();
    expect(leaveRequests(fake)).toHaveLength(1);
    expect(left).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: 'ws_member' }),
      expect.not.arrayContaining([expect.objectContaining({ id: 'ws_member' })]),
    );
  });

  test('an unanswered guest leave stays uncertain and keeps the guest workspace, since the workspace list never holds it', async () => {
    const guest = { workspaceId: 'ws_review', alias: 'review-crew', name: 'Review Crew' };
    const left = vi.fn();
    const { user, fake } = mountSettingsSection(
      ({ host }) => (
        <AccountWorkspacesSection
          host={host}
          scope={{ layer: 'account', accountId: SETTINGS_API_ACCOUNT.id }}
          left={left}
        />
      ),
      {
        workspaces: WORKSPACES,
        brains: BRAINS,
        sharedFilePages: [
          [
            {
              id: '00000000-0000-4000-8000-000000000007',
              brainId: '2b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c70',
              title: 'Roadmap',
              sharedBy: {
                id: 'user-sharer',
                name: 'lead@review.test',
                image: null,
                email: 'sharer@example.test',
              },
              etag: '"grant_1"',
              sharedAt: '2026-11-03T14:29:52.642Z',
              createdAt: '2026-11-03T14:29:52.642Z',
              workspaceId: guest.workspaceId,
              workspaceAlias: guest.alias,
              workspaceName: guest.name,
              workspaceStanding: 'guest' as const,
              url: 'https://example.com/review-crew/handbook#/Roadmap',
            },
          ],
        ],
      },
    );
    await user.click(await screen.findByRole('button', { name: 'Leave Review Crew' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Review Crew?' });
    const sharedFileReads = () =>
      fake.requests.filter((request) => request.operation === 'me.sharedDocuments.list').length;
    const before = sharedFileReads();
    fake.failNext('workspaces.leave', { answer: 'none', applied: false });

    await user.click(within(dialog).getByRole('button', { name: 'Leave' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "It isn't clear whether you left this workspace. Reload the page to check.",
    );
    expect(
      within(dialog).getByText(
        exactTextContent(
          "It isn't clear whether you left this workspace. Reload the page to check.",
        ),
      ),
    ).toBeVisible();
    expect(
      fake.requests
        .filter((request) => request.operation === 'workspaces.leave')
        .map((request) => request.params.workspaceId),
    ).toEqual([guest.workspaceId]);
    expect(screen.queryByText(exactTextContent('You left Review Crew'))).toBeNull();
    expect(left).not.toHaveBeenCalled();
    expect(sharedFileReads()).toBe(before);
    expect(screen.getByRole('button', { name: 'Leave Review Crew', hidden: true })).toBeTruthy();
  });

  test.each(['workspace', 'brain'] as const)(
    'refreshes a changed %s ownership refusal into its remedy',
    async (kind) => {
      const { user, fake } = mountWorkspaces();
      await user.click(await screen.findByRole('button', { name: 'Leave Owner team' }));
      const confirm = await screen.findByRole('alertdialog', { name: 'Leave Owner team?' });
      if (kind === 'workspace') fake.members.set('ws_owner', [OWNER]);
      else {
        const brain = fake.brains.get('b0000021-0000-4000-8000-000000000000');
        if (brain === undefined) throw new Error('prj_shared is not seeded');
        brain.people = [];
      }
      await user.click(within(confirm).getByRole('button', { name: 'Leave' }));
      const remedy = await screen.findByRole('dialog', { name: "You can't leave Owner team yet" });
      expect(leaveRequests(fake)).toHaveLength(1);
      if (kind === 'workspace') {
        expect(remedy).toHaveAccessibleDescription(
          "You're the only Owner of Owner team. Make someone else an Owner first, then leave.",
        );
        await user.click(within(remedy).getByRole('button', { name: 'Got it' }));
        await vi.waitFor(() =>
          expect(
            row('Owner team').getByRole('button', { name: 'Leave Owner team' }),
          ).toHaveAttribute('aria-disabled', 'true'),
        );
      } else {
        expect(
          within(remedy).getByRole('combobox', { name: 'Choose an Owner for Shared plans' }),
        ).toBeVisible();
        expect(within(remedy).getByRole('button', { name: 'Leave Owner team' })).toBeDisabled();
      }
    },
  );

  test('a leave that does not happen says why in the dialog, tells you nothing about having left, and keeps the workspace', async () => {
    const { user, fake, left } = mountWorkspaces();
    const tryAgain = "Couldn't leave Owner team. Try again.";
    const unclear = "It isn't clear whether you left this workspace. Reload the page to check.";
    const lost = { answer: 'none', applied: false } as const;
    const answers: readonly {
      readonly when: string;
      readonly answer: Parameters<SettingsApiFake['failNext']>[1];
      readonly listUnread?: true;
      readonly says: string;
    }[] = [
      {
        when: 'another change is in progress',
        answer: { status: 409, data: { reason: 'busy', retryable: true } },
        says: tryAgain,
      },
      {
        when: 'a brain it changes has a refused access update',
        answer: {
          status: 409,
          data: {
            reason: 'brain_access_blocked',
            brainId: 'b0000021-0000-4000-8000-000000000000',
            retryable: false,
          },
        },
        says: "Couldn't leave this workspace: access to one of your brains can't change until we fix a problem with it.",
      },
      {
        when: 'only support can make the change',
        answer: { status: 409, code: 'ADMINISTRATOR_REQUIRED' },
        says: "Couldn't leave Owner team. Contact support@openknowledge.com.",
      },
      {
        when: 'the server stops waiting on a pending change',
        answer: { status: 503 },
        says: tryAgain,
      },
      {
        when: 'the answer is lost and the workspace is still listed',
        answer: lost,
        says: unclear,
      },
      {
        when: 'your access changed before the leave arrived',
        answer: { status: 403 },
        says: "Couldn't leave this workspace. Your access has changed.",
      },
      {
        when: 'the answer is lost and the workspace list cannot be read back',
        answer: lost,
        listUnread: true,
        says: unclear,
      },
    ];
    await user.click(await screen.findByRole('button', { name: 'Leave Owner team' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Owner team?' });
    for (const [index, { when, answer, listUnread, says }] of answers.entries()) {
      fake.failNext('workspaces.leave', answer);
      if (listUnread) fake.failNext('workspaces.list', { status: 503 });
      await user.click(within(dialog).getByRole('button', { name: 'Leave' }));
      await waitFor(() => expect(within(dialog).getByRole('alert'), when).toHaveTextContent(says));
      expect(leaveRequests(fake), when).toHaveLength(index + 1);
      expect(screen.getByRole('group', { name: 'Owner team', hidden: true }), when).toBeVisible();
    }
    expect(screen.queryByText(exactTextContent('You left Owner team'))).toBeNull();
    expect(left).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});
