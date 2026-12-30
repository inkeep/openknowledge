import { notifyManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { directBrainMembers } from '@/lib/data/brain-member-page.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { type SettingsLayerScope, settingsKeys } from '@/lib/data/settings-keys';
import { workspaceActiveMembersReadOptions } from '@/lib/data/settings-reads';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { thisPageCloudServer } from '@/lib/storage-scope';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { expectDialogSays } from '../kit/dialog-answer.test-helper';
import { BrainPeopleSection } from './BrainPeopleSection';

reduceMotionInThisFile();

function FileAnchor({ children, ...props }: ComponentProps<'a'>) {
  return <a {...props}>{children}</a>;
}

const WORKSPACE_ID = 'ws_acme';
const DOCS_PATH = '/acme/docs';
const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';
const SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.id,
  workspaceId: WORKSPACE_ID,
  brainId: BRAIN_ID,
  brainPath: DOCS_PATH,
};

const ALEX = {
  userId: 'user_alex_000000000000000000000000',
  name: 'Alex',
  email: 'alex@acme.test',
  workspaceIds: [WORKSPACE_ID],
} as const;
const BEA = {
  userId: 'user_bea_0000000000000000000000000',
  name: 'Bea',
  email: 'bea@acme.test',
  workspaceIds: [WORKSPACE_ID],
} as const;
const CY = {
  userId: 'user_cy_00000000000000000000000000',
  name: 'Cy',
  email: 'cy@acme.test',
  workspaceIds: [WORKSPACE_ID],
} as const;

function docs(overrides: Partial<SettingsApiBrainSeed>): SettingsApiBrainSeed {
  return {
    brainId: BRAIN_ID,
    workspaceId: WORKSPACE_ID,
    name: 'Docs',
    alias: 'docs',
    audience: 'team',
    role: 'owner',
    people: [],
    ...overrides,
  };
}

const READ_ONLY_ACCESS = {
  state: 'read_only',
  readOnlyAt: '2026-10-01T00:00:00.000Z',
} as const;

function mountPeople(
  seed: SettingsApiBrainSeed,
  lostAccess: () => void = () => undefined,
  access?: SettingsApiWorkspaceSeed['access'],
) {
  return mountSettingsSection(
    ({ host, brainPath }) =>
      brainPath === null ? null : (
        <BrainPeopleSection
          host={host}
          scope={SCOPE}
          workspaceName="Acme"
          lostAccess={lostAccess}
          fileLink={(hash) => <FileAnchor href={`/acme/docs/${hash}`} />}
          unavailable={({ retry }) => (
            <div role="alert">
              unavailable
              <Button onClick={retry}>Try again</Button>
            </div>
          )}
        />
      ),
    {
      brainPath: DOCS_PATH,
      workspaces: [
        {
          workspaceId: WORKSPACE_ID,
          name: 'Acme',
          alias: 'acme',
          role: 'member',
          ...(access === undefined ? {} : { access }),
        },
      ],
      brains: [seed],
    },
  );
}

type Harness = ReturnType<typeof mountPeople>;

function sent(fake: SettingsApiFake, operation: SettingsApiFake['requests'][number]['operation']) {
  return fake.requests.filter((request) => request.operation === operation);
}

function peopleRows(behindDialog = false): string[] {
  const table = screen.getByRole('table', {
    name: /^People with (direct )?access$/,
    hidden: behindDialog,
  });
  return within(table)
    .getAllByRole('row', { hidden: behindDialog })
    .slice(1)
    .map((row) => within(row).getAllByRole('cell', { hidden: behindDialog })[0]?.textContent ?? '');
}

const DEE = {
  userId: 'user_dee_0000000000000000000000000',
  name: 'Dee',
  email: 'dee@acme.test',
  workspaceIds: [WORKSPACE_ID],
} as const;

const PEOPLE_FIELD = 'Add people by name or email';

async function refreshBrainOnly(
  h: Harness,
  change: Partial<Pick<SettingsApiBrainSeed, 'workspaceId' | 'audience'>>,
): Promise<void> {
  const state = h.fake.brains.get(BRAIN_ID);
  if (state === undefined) throw new Error('Expected the Docs brain');
  state.brain = { ...state.brain, ...change };
  await act(() =>
    h.queries.invalidateQueries({
      queryKey: settingsKeys(SCOPE.accountId).brain(BRAIN_ID),
      exact: true,
    }),
  );
}

async function failMembersRefresh(h: Harness): Promise<void> {
  h.fake.failNext('brains.members.list', { status: 500 });
  await act(() =>
    h.queries.invalidateQueries({ queryKey: settingsKeys(SCOPE.accountId).brainMembers(BRAIN_ID) }),
  );
}

async function openLeave(h: Harness): Promise<HTMLElement> {
  const menu = await openActionsMenu(h, SETTINGS_API_ACCOUNT.name);
  await h.user.click(within(menu).getByRole('menuitem', { name: 'Leave brain' }));
  return screen.findByRole('alertdialog', { name: 'Leave Docs?' });
}

async function openMakePrivate(h: Harness): Promise<HTMLElement> {
  await h.user.click(await generalAccess());
  await h.user.click(await screen.findByRole('option', { name: /Only people added/ }));
  return screen.findByRole('alertdialog', { name: 'Make Docs private?' });
}

async function losingRows(dialog: HTMLElement): Promise<string[]> {
  const table = await within(dialog).findByRole('table');
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((row) => within(row).getAllByRole('cell')[0]?.textContent ?? '');
}

function keepRoleButton(dialog: HTMLElement, name: string): Promise<HTMLElement> {
  return within(dialog).findByRole('button', { name: roleName(name) });
}

async function keep(h: Harness, dialog: HTMLElement, name: string, role: string): Promise<void> {
  await h.user.click(await keepRoleButton(dialog, name));
  const label = roleName(name);
  const menu = page.getByRole('menu', { name: label });
  const choice = menu.getByRole('menuitemradio', { name: role, exact: true });
  await waitFor(() => {
    within(dialog).getByRole('button', { name: label, expanded: true });
    choice.element();
  });
  await h.user.click(choice);
}

function describedBy(dialog: HTMLElement): string {
  return (dialog.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
}

const LONG_PEOPLE = [
  {
    userId: 'user_long_lead_000000000000000000',
    name: 'Lead Review Account',
    email: 'lead-review-account@long-mail.example',
    workspaceIds: [WORKSPACE_ID],
    role: null,
  },
  {
    userId: 'user_long_writer_0000000000000000',
    name: 'Writer Review Account',
    email: 'writer-review-account@long-mail.example',
    workspaceIds: [WORKSPACE_ID],
    role: null,
  },
  {
    userId: 'user_long_reader_0000000000000000',
    name: 'Reader Review Account',
    email: 'reader-review-account@long-mail.example',
    workspaceIds: [WORKSPACE_ID],
    role: null,
  },
] as const;

async function fitsWhole(text: HTMLElement): Promise<boolean> {
  const { fontStyle, fontWeight, fontSize, fontFamily } = getComputedStyle(text);
  const font = `${fontStyle} ${fontWeight} ${fontSize} ${fontFamily}`;
  const shown = text.textContent ?? '';
  await document.fonts.load(font, shown);
  expect(document.fonts.check(font, shown)).toBe(true);
  return text.scrollWidth <= text.clientWidth;
}

async function shownWhole(control: HTMLElement, dialog: HTMLElement): Promise<boolean> {
  const box = control.getBoundingClientRect();
  const frame = scrollingAncestor(await within(dialog).findByRole('table')).getBoundingClientRect();
  return (
    control.scrollWidth <= control.clientWidth && box.left >= frame.left && box.right <= frame.right
  );
}

function scrolls(element: Element): boolean {
  return element.scrollHeight > element.clientHeight + 1;
}

function scrollingAncestor(element: HTMLElement): HTMLElement {
  let current = element.parentElement;
  while (current !== null && getComputedStyle(current).overflowY !== 'auto')
    current = current.parentElement;
  if (current === null) throw new Error('The table has no scrolling ancestor.');
  return current;
}

async function openInvite(h: Harness): Promise<HTMLElement> {
  await h.user.click(await screen.findByRole('button', { name: 'Add members' }));
  const dialog = await screen.findByRole('dialog', { name: 'Add members to Docs' });
  await within(dialog).findByRole('combobox', { name: PEOPLE_FIELD });
  return dialog;
}

async function pick(h: Harness, dialog: HTMLElement, name: string): Promise<void> {
  await h.user.click(within(dialog).getByRole('combobox', { name: /Add (people|more)/ }));
  await h.user.click(await screen.findByRole('option', { name: new RegExp(name) }));
}

async function openInviteRole(
  h: Harness,
  dialog: HTMLElement,
  person: string,
): Promise<HTMLElement> {
  await vi.waitFor(() => expect(screen.queryAllByRole('option')).toHaveLength(0));
  const role = within(dialog).getByRole('combobox', { name: `Role for ${person}` });
  await h.user.click(role);
  await screen.findByRole('option', { name: 'Editor' });
  return role;
}

async function chooseRole(
  h: Harness,
  dialog: HTMLElement,
  person: string,
  role: string,
): Promise<void> {
  await openInviteRole(h, dialog, person);
  await h.user.click(screen.getByRole('option', { name: role }));
}

async function generalAccess(): Promise<HTMLElement> {
  return screen.findByRole('combobox', { name: 'Workspace access' });
}

function roleName(name: string): RegExp {
  return new RegExp(`, role for ${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\. .+)?$`);
}

function roleLabelBehindDialog(name: string): string | undefined {
  return [...document.querySelectorAll('button[aria-label]')]
    .map((button) => button.getAttribute('aria-label') ?? '')
    .find((label) => roleName(name).test(label));
}

function roleButton(name: string): Promise<HTMLElement> {
  return screen.findByRole('button', { name: roleName(name) });
}

async function openRoleMenu(h: Harness, name: string): Promise<HTMLElement> {
  await h.user.click(await roleButton(name));
  return screen.findByRole('menu');
}

async function openActionsMenu(h: Harness, name: string): Promise<HTMLElement> {
  await h.user.click(await screen.findByRole('button', { name: `More actions for ${name}` }));
  return screen.findByRole('menu');
}

function menuItemDisabled(item: HTMLElement): boolean {
  return item.getAttribute('aria-disabled') === 'true' || item.hasAttribute('data-disabled');
}

function roleChoices(menu: HTMLElement): (string | null)[] {
  return within(menu)
    .getAllByRole('menuitemradio')
    .map((item) => item.textContent);
}

async function openRemoval(
  h: Harness,
  name: string,
  item: 'Remove from brain' | 'Remove role',
): Promise<HTMLElement> {
  const menu = await openActionsMenu(h, name);
  await h.user.click(within(menu).getByRole('menuitem', { name: item }));
  return screen.findByRole('alertdialog', { name: new RegExp(`^Remove ${name}`) });
}

function expectWorkspaceAccessToRead(value: string): void {
  const access = within(screen.getByRole('region', { name: 'Workspace access' }));
  expect(access.getByText(value, { exact: true })).toBeTruthy();
  expect(access.queryByRole('combobox')).toBeNull();
}

describe('Brain People and access', () => {
  test.each([
    {
      workspace: 'writable',
      access: undefined,
      teamDescription: 'Everyone in Acme can open and edit',
      confirmation: 'Everyone in Acme can open and edit it.',
      success: 'Everyone in Acme can edit Docs',
    },
    {
      workspace: 'read-only',
      access: READ_ONLY_ACCESS,
      teamDescription: 'Everyone in Acme can open',
      confirmation: 'Everyone in Acme can open it.',
      success: 'Everyone in Acme can open Docs',
    },
  ])(
    'opening a private brain in a $workspace workspace describes what everyone can do',
    async ({ access, teamDescription, confirmation, success }) => {
      const h = mountPeople(
        docs({ audience: 'restricted', people: [{ ...ALEX, role: 'viewer' }] }),
        undefined,
        access,
      );
      await h.user.click(await generalAccess());
      const team = await screen.findByRole('option', { name: /Everyone in Acme/ });
      expect.soft(team).toHaveAccessibleName(`Everyone in Acme ${teamDescription}`);
      await h.user.click(team);
      const dialog = await screen.findByRole('alertdialog', {
        name: 'Open Docs to everyone in Acme?',
      });
      expect
        .soft(dialog)
        .toHaveAccessibleDescription(
          `${confirmation} Guests still see only what's shared with them.`,
        );
      expect(sent(h.fake, 'brains.audience.switch')).toHaveLength(0);
      await h.user.click(within(dialog).getByRole('button', { name: 'Open to everyone' }));
      expect(await screen.findByRole('dialog', { name: success })).toBeTruthy();
      expect(sent(h.fake, 'brains.audience.switch').map((request) => request.body)).toEqual([
        expect.objectContaining({ audience: 'team', keep: [] }),
      ]);
      await vi.waitFor(async () =>
        expect((await generalAccess()).textContent).toContain('Everyone in Acme'),
      );
      expect.soft(await generalAccess()).toHaveAccessibleDescription(teamDescription);
    },
  );

  test.for([
    {
      app: 'web',
      bridge: undefined,
      message:
        "This version of OpenKnowledge can't read who can open this brain. Reload the page to get the latest version.",
    },
    {
      app: 'desktop',
      bridge: { config: { cloudServer: thisPageCloudServer() } },
      message:
        "This version of OpenKnowledge can't read who can open this brain. Update OpenKnowledge to continue.",
    },
  ])(
    'in the $app app, a brain audience this version does not know says how to get a version that can read it instead of guessing who can open it',
    async ({ bridge, message }) => {
      if (bridge !== undefined) {
        vi.stubGlobal('okDesktop', bridge);
        onTestFinished(() => {
          vi.unstubAllGlobals();
        });
      }
      const h = mountPeople(docs({ audience: 'team', people: [{ ...ALEX, role: 'owner' }] }));
      await screen.findByRole('region', { name: 'Workspace access' });
      h.fake.replaceEveryAnswer('brains.audience.get', {
        brainId: BRAIN_ID,
        workspaceId: SCOPE.workspaceId,
        audience: 'organization',
        etag: '"audience-1"',
        inheritedMembers: [],
      });
      await act(() => h.queries.invalidateQueries());

      expect((await screen.findByRole('alert')).textContent).toBe(message);
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      expect(screen.queryByRole('region', { name: 'Workspace access' })).toBeNull();
    },
  );

  test('a read-only workspace Editor sees that everyone can open the brain', async () => {
    mountPeople(
      docs({ audience: 'team', role: 'editor', people: [{ ...ALEX, role: 'owner' }] }),
      undefined,
      READ_ONLY_ACCESS,
    );
    const region = await screen.findByRole('region', { name: 'Workspace access' });
    const description = await within(region).findByText(/^Everyone in Acme can /);
    expect(description.textContent).toBe('Everyone in Acme can open');
  });

  test('a named Viewer in a brain open to everyone shows the Editor access they have, and the menu keeps Viewer checked but greyed out with the reason', async () => {
    const h = mountPeople(docs({ audience: 'team', people: [{ ...ALEX, role: 'viewer' }] }));
    const trigger = await roleButton('Alex');
    expect(trigger.textContent).toContain('Editor');
    expect(trigger.getAttribute('aria-label')).toBe(
      'Editor, role for Alex. Everyone in Acme can edit this brain.',
    );
    const menu = await openRoleMenu(h, 'Alex');
    expect(roleChoices(menu)).toEqual(['Viewer', 'Editor', 'Owner']);
    const viewer = within(menu).getByRole('menuitemradio', { name: 'Viewer' });
    expect(viewer.getAttribute('aria-checked')).toBe('true');
    expect(viewer.getAttribute('aria-disabled')).toBe('true');
    expect(
      within(menu).getByRole('menuitemradio', { name: 'Editor' }).getAttribute('aria-checked'),
    ).toBe('false');
    expect(menu.textContent).toContain(
      'Everyone in Acme can edit this brain, so Viewer has no effect right now.',
    );
  });

  test('a Guest Viewer in a brain open to everyone keeps a Viewer role that still counts, and removing them leaves only pages shared separately', async () => {
    const h = mountPeople(docs({ audience: 'team', people: [{ ...ALEX, role: 'viewer' }] }));
    await roleButton('Alex');
    const members = directBrainMembers('owner', [
      { ...SETTINGS_API_ACCOUNT, userId: SETTINGS_API_ACCOUNT.id, role: 'owner' },
      { ...ALEX, role: 'viewer' },
    ]);
    h.fake.replaceEveryAnswer('brains.members.list', {
      items: members.map((member) =>
        member.user.id === ALEX.userId ? { ...member, kind: 'guest' } : member,
      ),
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    const trigger = await screen.findByRole('button', { name: 'Viewer, role for Alex' });
    expect(trigger.textContent).toContain('Viewer');
    const menu = await openRoleMenu(h, 'Alex');
    const viewer = within(menu).getByRole('menuitemradio', { name: 'Viewer' });
    expect(viewer.getAttribute('aria-checked')).toBe('true');
    expect(viewer.getAttribute('aria-disabled')).not.toBe('true');
    expect(document.body.textContent).not.toContain('has no effect right now');
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    const dialog = await openRemoval(h, 'Alex', 'Remove from brain');
    expect(dialog).toHaveAccessibleName('Remove Alex from Docs?');
    expect(dialog.textContent).toContain('They lose access to it, except pages shared separately.');
  });

  test('in a read-only workspace an Owner can still change Workspace access and a member’s role, but cannot invite people, and a named Viewer counts as a Viewer', async () => {
    const h = mountPeople(
      docs({ audience: 'team', role: 'owner', people: [{ ...ALEX, role: 'viewer' }] }),
      undefined,
      READ_ONLY_ACCESS,
    );
    const role = await roleButton('Alex');
    expect(role.getAttribute('aria-label')).toBe('Viewer, role for Alex');
    expect(role.textContent).toContain('Viewer');
    expect((await generalAccess()).hasAttribute('data-disabled')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Add members' })).toBeNull();
    const menu = await openRoleMenu(h, 'Alex');
    expect(roleChoices(menu)).toEqual(['Viewer', 'Editor', 'Owner']);
    expect(menuItemDisabled(within(menu).getByRole('menuitemradio', { name: 'Editor' }))).toBe(
      false,
    );
    expect(document.body.textContent).not.toContain('has no effect right now');
    expect(screen.queryByRole('img', { name: /can edit this brain/, hidden: true })).toBeNull();
  });

  test('in a read-only workspace an Editor can still change and remove a Viewer’s role, which the brain allows, and nothing on an Owner’s row', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        role: 'editor',
        people: [
          { ...ALEX, role: 'owner' },
          { ...BEA, role: 'viewer' },
        ],
      }),
      undefined,
      READ_ONLY_ACCESS,
    );
    expect(await screen.findByText('Alex')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add members' })).toBeNull();
    expect(screen.queryByRole('button', { name: roleName('Alex') })).toBeNull();
    expect(screen.queryByRole('button', { name: 'More actions for Alex' })).toBeNull();

    const menu = await openRoleMenu(h, 'Bea');
    expect(menuItemDisabled(within(menu).getByRole('menuitemradio', { name: 'Editor' }))).toBe(
      false,
    );
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    const dialog = await openRemoval(h, 'Bea', 'Remove from brain');
    expect(within(dialog).getByRole('button', { name: 'Remove' })).toBeEnabled();
  });

  test('a raised role says why without opening a menu, for readers who cannot change roles', async () => {
    mountPeople(
      docs({
        audience: 'team',
        role: 'viewer',
        people: [
          { ...ALEX, role: 'viewer' },
          { ...BEA, role: 'editor' },
        ],
      }),
    );
    const table = await screen.findByRole('table', { name: 'People with direct access' });
    await within(table).findByText('Alex');
    const mark = { name: 'Everyone in Acme can edit this brain' };
    const row = within(table).getByText('Alex').closest('tr');
    const editorRow = within(table).getByText('Bea').closest('tr');
    if (row === null || editorRow === null) throw new Error('No row for Alex or Bea');
    expect(within(row).getByRole('img', mark)).toBeTruthy();
    expect(within(editorRow).queryByRole('img', mark)).toBeNull();
    expect(row.textContent).toContain('Editor');
    expect(document.body.textContent).toContain(
      'Everyone in Acme can edit this brain, so Viewer has no effect right now.',
    );
  });

  test('a brain role this version does not know shows no role, and its menu is named for the person', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'editor' }] }));
    await roleButton('Alex');
    const members = directBrainMembers('owner', [
      { ...SETTINGS_API_ACCOUNT, userId: SETTINGS_API_ACCOUNT.id, role: 'owner' },
      { ...ALEX, role: 'editor' },
    ]);
    h.fake.replaceEveryAnswer('brains.members.list', {
      items: members.map((member) =>
        member.user.id === ALEX.userId ? { ...member, role: 'commenter' } : member,
      ),
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    const trigger = await screen.findByRole('button', { name: 'Role for Alex' });
    expect(trigger.textContent).toBe('');
  });

  test('a named Viewer in a private brain shows Viewer with no mark and no note', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'viewer' }] }));
    const trigger = await roleButton('Alex');
    expect(trigger.textContent).toContain('Viewer');
    expect(trigger.getAttribute('aria-label')).toBe('Viewer, role for Alex');
    const menu = await openRoleMenu(h, 'Alex');
    expect(roleChoices(menu)).toEqual(['Viewer', 'Editor', 'Owner']);
    expect(
      within(menu).getByRole('menuitemradio', { name: 'Viewer' }).getAttribute('aria-disabled'),
    ).not.toBe('true');
    expect(menu.textContent).not.toContain('has no effect right now');
  });

  test('an Editor cannot change Workspace access, is not offered Owner and cannot touch an Owner row', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        role: 'editor',
        people: [
          { ...ALEX, role: 'owner' },
          { ...BEA, role: 'viewer' },
        ],
      }),
    );
    expect(await screen.findByText('Alex')).toBeTruthy();
    expectWorkspaceAccessToRead('Only people added');
    expect(screen.queryByRole('button', { name: roleName('Alex') })).toBeNull();
    const menu = await openRoleMenu(h, 'Bea');
    expect(within(menu).queryByRole('menuitemradio', { name: 'Owner' })).toBeNull();
    expect(menuItemDisabled(within(menu).getByRole('menuitemradio', { name: 'Editor' }))).toBe(
      false,
    );
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('menu')).toBeNull());

    const own = await openRoleMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(within(own).getByRole('menuitemradio', { name: 'Viewer' }));
    expect(
      await screen.findByRole('alertdialog', { name: 'Change your role to Viewer?' }),
    ).toHaveAccessibleDescription(
      "You'll only be able to read Docs. Only an Owner or Editor can give you edit access again.",
    );
  });

  test('changing a role in a brain that is gone says so and leaves its settings', async () => {
    const lostAccess = vi.fn();
    const h = mountPeople(
      docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }),
      lostAccess,
    );
    const menu = await openRoleMenu(h, 'Bea');
    h.fake.failNext('brains.members.update', { status: 404 });
    h.fake.failEvery('brains.get', { status: 404 });
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    expect(
      await screen.findByRole('dialog', { name: 'This brain is no longer available.' }),
    ).toBeTruthy();
    expect(lostAccess).toHaveBeenCalledOnce();
  });

  test('a changed role is sent with the version of the role it replaces, shows at once and stays while the answer and the next read of the list are still out', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: 'viewer' },
          { ...CY, role: 'viewer' },
        ],
      }),
    );
    const answer = h.fake.hold('brains.members.update', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const menu = await openRoleMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await answer.reached;
    expect(
      sent(h.fake, 'brains.members.update').map(({ params, body }) => [params.userId, body]),
    ).toEqual([[BEA.userId, { role: 'editor', ifMatch: '"role-1"' }]]);

    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Editor'));
    expect((await roleButton('Cy')).textContent).toContain('Viewer');

    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    answer.release();
    await reread.reached;
    expect(
      await screen.findByRole('dialog', { name: "Bea's role changed to Editor" }),
    ).toBeTruthy();
    expect((await roleButton('Bea')).textContent).toContain('Editor');
  });

  test('a read of the list that lands while the change is out does not end the new role when the answer comes', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }));
    const menu = await openRoleMenu(h, 'Bea');
    const request = h.fake.hold('brains.members.update', { phase: 'request' });
    onTestFinished(() => request.release());
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await request.reached;
    await act(() =>
      h.queries.invalidateQueries({
        queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).brainMembers(BRAIN_ID),
      }),
    );
    expect((await roleButton('Bea')).textContent).toContain('Editor');

    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    request.release();
    expect(
      await screen.findByRole('dialog', { name: "Bea's role changed to Editor" }),
    ).toBeTruthy();
    await reread.reached;

    expect((await roleButton('Bea')).textContent).toContain('Editor');
  });

  test('a role change the server refuses goes back to the role held before the list is read again and names the failure', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }));
    h.fake.failNext('brains.members.update', { status: 500 });
    const answer = h.fake.hold('brains.members.update', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const menu = await openRoleMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await answer.reached;
    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Editor'));
    const check = h.fake.hold('brains.members.list', { phase: 'request' });
    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => {
      check.release();
      reread.release();
    });

    answer.release();
    await check.reached;
    check.release();

    expect(
      await screen.findByRole('dialog', { name: "Couldn't change Bea's role. Try again." }),
    ).toBeTruthy();
    await reread.reached;
    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Viewer'));
  });

  test('a second change made while the first still waits for its read of the list shows the second role', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'owner' }] }));
    const first = await openRoleMenu(h, 'Alex');
    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => reread.release());
    await h.user.click(within(first).getByRole('menuitemradio', { name: 'Editor' }));
    expect(
      await screen.findByRole('dialog', { name: "Alex's role changed to Editor" }),
    ).toBeTruthy();
    await reread.reached;
    expect((await roleButton('Alex')).textContent).toContain('Editor');
    const answer = h.fake.hold('brains.members.update', { phase: 'answer' });
    onTestFinished(() => answer.release());

    const second = await openRoleMenu(h, 'Alex');
    await h.user.click(within(second).getByRole('menuitemradio', { name: 'Viewer' }));
    await answer.reached;

    await vi.waitFor(async () =>
      expect((await roleButton('Alex')).textContent).toContain('Viewer'),
    );
  });

  test('a role change whose outcome is unknown goes back to the role held, says it is unclear, and can be sent again', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }));
    const menu = await openRoleMenu(h, 'Bea');
    h.fake.failNext('brains.members.update', { answer: 'none', applied: false });
    h.fake.failNext('brains.members.list', { answer: 'none', applied: false });
    const check = h.fake.hold('brains.members.list', { phase: 'request' });
    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => {
      check.release();
      reread.release();
    });
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    await check.reached;
    check.release();
    await reread.reached;

    expect(
      await screen.findByText(
        "It isn't clear whether the change was saved. Check the list before trying again.",
      ),
    ).toBeTruthy();
    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Viewer'));

    const again = await openRoleMenu(h, 'Bea');
    await h.user.click(within(again).getByRole('menuitemradio', { name: 'Editor' }));

    expect(
      await screen.findByRole('dialog', { name: "Bea's role changed to Editor" }),
    ).toBeTruthy();
  });

  test('a named Viewer sees inherited Editor access without a role picker and can still leave', async () => {
    const h = mountPeople(docs({ audience: 'team', people: [{ ...ALEX, role: 'owner' }] }));
    await roleButton('Alex');
    const members = directBrainMembers(
      'editor',
      [
        { ...SETTINGS_API_ACCOUNT, userId: SETTINGS_API_ACCOUNT.id, role: 'viewer' },
        { ...ALEX, role: 'owner' },
      ],
      SETTINGS_API_ACCOUNT.id,
    );
    h.fake.replaceEveryAnswer('brains.members.list', {
      items: members,
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    const own = within(await screen.findByRole('row', { name: /Sam/ }));
    expect(await own.findByText('Editor')).toBeVisible();
    expect(own.queryByRole('button', { name: roleName(SETTINGS_API_ACCOUNT.name) })).toBeNull();
    expect(await openLeave(h)).toHaveAccessibleDescription(
      'You keep Editor access as a member of Acme.',
    );
  });

  test('a role menu with no role this version knows to change to shows the role without a menu', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'editor' }] }));
    await roleButton('Alex');
    const members = directBrainMembers('owner', [
      { ...SETTINGS_API_ACCOUNT, userId: SETTINGS_API_ACCOUNT.id, role: 'owner' },
      { ...ALEX, role: 'editor' },
    ]);
    h.fake.replaceEveryAnswer('brains.members.list', {
      items: members.map((member) =>
        member.user.id === ALEX.userId
          ? {
              ...member,
              capabilities: {
                ...member.capabilities,
                changeRole: { allowed: true, reasons: [], assignableRoles: ['commenter'] },
              },
            }
          : member,
      ),
      nextCursor: null,
    });
    await act(() => h.queries.invalidateQueries());

    await vi.waitFor(() =>
      expect(screen.queryByRole('button', { name: roleName('Alex') })).toBeNull(),
    );
    const row = screen.getByText('Alex').closest('tr');
    if (row === null) throw new Error('No row for Alex');
    expect(row.textContent).toContain('Editor');
    expect(within(row).getByRole('button', { name: 'More actions for Alex' })).toBeTruthy();
  });

  test('in a read-only workspace Remove role and Leave brain promise only that the brain still opens', async () => {
    const h = mountPeople(
      docs({
        role: 'editor',
        people: [
          { ...ALEX, role: 'owner' },
          { ...BEA, role: 'viewer' },
        ],
      }),
      undefined,
      READ_ONLY_ACCESS,
    );
    const menu = await openActionsMenu(h, 'Bea');
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Remove role' }));
    const removal = await screen.findByRole('alertdialog', { name: "Remove Bea's role?" });
    expect(removal).toHaveAccessibleDescription(
      'They can still open this brain as a member of Acme.',
    );
    await h.user.click(within(removal).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await openLeave(h)).toHaveAccessibleDescription(
      'You can still open this brain as a member of Acme.',
    );
  });

  test('Remove from brain asks first, stays open on Escape while it is sent, and drops the row before the list is read again', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: 'editor' },
          { ...CY, role: 'viewer' },
        ],
      }),
    );
    const cancelled = await openRemoval(h, 'Bea', 'Remove from brain');
    expect(cancelled).toHaveAccessibleName('Remove Bea from Docs?');
    expect(cancelled.textContent).toContain(
      'They lose access to it, except pages shared separately.',
    );
    await h.user.click(within(cancelled).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('button', { name: 'More actions for Bea' }),
      ),
    );
    expect(sent(h.fake, 'brains.members.remove')).toEqual([]);

    const dialog = await openRemoval(h, 'Bea', 'Remove from brain');
    const answer = h.fake.hold('brains.members.remove');
    const reread = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => {
      answer.release();
      reread.release();
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await answer.reached;
    await h.user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog', { name: 'Remove Bea from Docs?' })).toBe(dialog);
    answer.release();
    await reread.reached;

    expect(await screen.findByRole('dialog', { name: 'Bea removed' })).toBeTruthy();
    expect(peopleRows().some((row) => row.includes('Bea'))).toBe(false);
    expect(peopleRows().some((row) => row.includes('Cy'))).toBe(true);
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'People with access' }),
      ),
    );
    expect(
      sent(h.fake, 'brains.members.remove').map(({ params }) => [params.userId, params.ifMatch]),
    ).toEqual([[BEA.userId, '"role-1"']]);
  });

  test('Remove role in a brain open to everyone says they keep Editor access, and stays disabled until retry resolves the conflicting audience', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...ALEX, role: 'editor' },
          { ...BEA, role: 'editor' },
        ],
      }),
    );
    const done = await openRemoval(h, 'Alex', 'Remove role');
    await h.user.click(within(done).getByRole('button', { name: 'Remove role' }));
    expect(await screen.findByRole('dialog', { name: "Alex's role removed" })).toBeTruthy();
    expect(peopleRows().some((row) => row.includes('Alex'))).toBe(false);
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));

    const dialog = await openRemoval(h, 'Bea', 'Remove role');
    expect(dialog).toHaveAccessibleName("Remove Bea's role?");
    expect(dialog.textContent).toContain('They keep Editor access as a member of Acme.');
    const remove = within(dialog).getByRole('button', { name: 'Remove role' });
    expect(remove).toBeEnabled();
    await refreshBrainOnly(h, { audience: 'restricted' });
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    expect(remove).toBeDisabled();
    const audience = h.fake.hold('brains.audience.get', { phase: 'request' });
    onTestFinished(() => audience.release());
    await h.user.click(retry);
    await audience.reached;
    expect(remove).toBeDisabled();
    audience.release();
    await within(dialog).findByText('They lose access to it, except pages shared separately.');
    expect(sent(h.fake, 'brains.members.remove').map(({ params }) => params.userId)).toEqual([
      ALEX.userId,
    ]);
  });

  test('a removal that was not done keeps the person and says why, and one whose answer was lost after it landed counts as done', async () => {
    const lostAccess = vi.fn();
    const h = mountPeople(
      docs({ audience: 'restricted', people: [{ ...BEA, role: 'editor' }] }),
      lostAccess,
    );
    const dialog = await openRemoval(h, 'Bea', 'Remove from brain');
    const remove = () => h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    const listed = () => peopleRows(true).some((row) => row.includes('Bea'));

    h.fake.failNext('brains.members.remove', { answer: 'none', applied: false });
    h.fake.failNext('brains.members.list', { answer: 'none', applied: false });
    await remove();
    await expectDialogSays(
      dialog,
      "It isn't clear whether the change was saved. Check the list before trying again.",
    );
    expect(listed()).toBe(true);

    h.fake.failNext('brains.members.remove', { status: 500 });
    await remove();
    await expectDialogSays(dialog, "Couldn't remove Bea. Try again.");
    expect(listed()).toBe(true);

    h.fake.failNext('brains.members.remove', { status: 404 });
    await remove();
    await expectDialogSays(dialog, 'Who has access changed. Check the list and try again.');
    expect(lostAccess).not.toHaveBeenCalled();

    h.fake.failNext('brains.members.remove', { answer: 'none', applied: true });
    await remove();
    expect(await screen.findByRole('dialog', { name: 'Bea removed' })).toBeTruthy();
    await vi.waitFor(() => expect(peopleRows().some((row) => row.includes('Bea'))).toBe(false));
  });

  test('Leave project in a Team project calls leave, drops your row and keeps you on the page', async () => {
    const lostAccess = vi.fn();
    const h = mountPeople(
      docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }),
      lostAccess,
    );
    const dialog = await openLeave(h);
    expect(dialog.textContent).toContain('You keep Editor access as a member of Acme.');
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await vi.waitFor(() => expect(sent(h.fake, 'brains.leave')).toHaveLength(1));
    await vi.waitFor(() =>
      expect(peopleRows().some((row) => row.includes(SETTINGS_API_ACCOUNT.name))).toBe(false),
    );
    expect(lostAccess).not.toHaveBeenCalled();
  });

  test('after a leave that found no role, Leave waits for current access even across Cancel', async () => {
    const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
    const dialog = await openLeave(h);
    h.fake.failNext('brains.leave', { status: 404 });
    const reread = h.fake.hold('brains.audience.get', { phase: 'request' });
    onTestFinished(() => reread.release());
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await reread.reached;
    await expectDialogSays(dialog, 'Who has access changed. Check the list and try again.');
    expect(within(dialog).getByRole('button', { name: 'Leave' })).toBeDisabled();
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    const reopened = await openActionsMenu(h, SETTINGS_API_ACCOUNT.name);
    const leave = within(reopened).getByRole('menuitem', { name: 'Leave brain' });
    expect(menuItemDisabled(leave)).toBe(true);
    reread.release();
    await vi.waitFor(() => expect(menuItemDisabled(leave)).toBe(false));
    expect(sent(h.fake, 'brains.leave')).toHaveLength(1);
  });

  test('Leave requires a new confirmation after your direct role changes', async () => {
    const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
    const dialog = await openLeave(h);
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.roleRevisions.set(SETTINGS_API_ACCOUNT.id, 2);
    await act(() => h.queries.invalidateQueries());
    await expectDialogSays(dialog, 'Who has access changed. Check the list and try again.');
    expect(within(dialog).getByRole('button', { name: 'Leave' })).toBeDisabled();
    expect(sent(h.fake, 'brains.leave')).toHaveLength(0);
  });

  test('a transfer that keeps Team access retires Leave and directs the user to the brain list', async () => {
    const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
    await openLeave(h);
    await refreshBrainOnly(h, { workspaceId: 'ws_other' });
    await screen.findByText('This brain moved to another workspace. Open it from the brain list.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(sent(h.fake, 'brains.leave')).toHaveLength(0);
  });

  test('a new workspace in the preview alone retires Open to everyone even if the brain stays Restricted', async () => {
    const h = mountPeople(docs({ audience: 'restricted' }));
    await h.user.click(await generalAccess());
    await h.user.click(await screen.findByRole('option', { name: /Everyone in Acme/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('button', { name: 'Open to everyone' })).toBeEnabled();
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.brain = { ...state.brain, workspaceId: 'ws_other' };
    await act(() =>
      h.queries.invalidateQueries({
        queryKey: settingsKeys(SCOPE.accountId).brainAudience(BRAIN_ID),
        exact: true,
      }),
    );
    await screen.findByText('This brain moved to another workspace. Open it from the brain list.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.queries.getQueryData(settingsKeys(SCOPE.accountId).brain(BRAIN_ID))).toMatchObject({
      workspaceId: SCOPE.workspaceId,
      audience: 'restricted',
    });
    expect(sent(h.fake, 'brains.audience.switch')).toHaveLength(0);
  });

  test('when only the brain read reports Restricted, Leave waits for agreement and a new confirmation', async () => {
    const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
    const dialog = await openLeave(h);
    await refreshBrainOnly(h, { audience: 'restricted' });
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    const leave = within(dialog).getByRole('button', { name: 'Leave' });
    expect(leave).toBeDisabled();
    await h.user.click(retry);
    await within(dialog).findByText('Who has access changed. Check the list and try again.');
    expect(leave).toBeDisabled();
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect((await openLeave(h)).textContent).toContain(
      "You'll lose access to it, except pages shared separately.",
    );
    expect(sent(h.fake, 'brains.leave')).toHaveLength(0);
  });

  test('an otherwise valid Leave confirmation waits for a background read to finish', async () => {
    const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
    const dialog = await openLeave(h);
    const leave = within(dialog).getByRole('button', { name: 'Leave' });
    expect(leave).toBeEnabled();
    const members = h.fake.hold('brains.members.list', { phase: 'request' });
    onTestFinished(() => members.release());
    const refresh = h.queries.invalidateQueries({
      queryKey: settingsKeys(SCOPE.accountId).brainMembers(BRAIN_ID),
    });
    await members.reached;
    await vi.waitFor(() => expect(leave).toBeDisabled());
    members.release();
    await refresh;
    await vi.waitFor(() => expect(leave).toBeEnabled());
  });

  test('a failed background read preserves a pending Leave and its uncertain outcome', async () => {
    const h = mountPeople(docs({ role: 'editor', people: [{ ...ALEX, role: 'owner' }] }));
    const dialog = await openLeave(h);
    const answer = h.fake.hold('brains.leave', { phase: 'answer' });
    onTestFinished(() => answer.release());
    h.fake.failNext('brains.leave', { answer: 'none', applied: false });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await answer.reached;
    await failMembersRefresh(h);
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    await h.user.click(retry);
    await vi.waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(screen.getByRole('alertdialog', { name: 'Leave Docs?' })).toBe(dialog);
    expect(within(dialog).getByRole('button', { name: 'Leaving' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    answer.release();
    await within(dialog).findByText(
      "It isn't clear whether the change was saved. Check the list before trying again.",
    );
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    expect(within(dialog).getByRole('button', { name: 'Leave' })).toBeDisabled();
    expect(sent(h.fake, 'brains.leave')).toHaveLength(1);
  });

  test('Leave project in a private project leaves the project once you have left', async () => {
    const lostAccess = vi.fn();
    const h = mountPeople(
      docs({ audience: 'restricted', role: 'viewer', people: [{ ...ALEX, role: 'owner' }] }),
      lostAccess,
    );
    const dialog = await openLeave(h);
    expect(dialog.textContent).toContain(
      "You'll lose access to it, except pages shared separately.",
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await vi.waitFor(() => expect(lostAccess).toHaveBeenCalledOnce());
    expect(sent(h.fake, 'brains.leave')).toHaveLength(1);
  });

  test('the only Owner is offered no other role, and Leave brain explains the fix instead of leaving', async () => {
    const h = mountPeople(docs({ role: 'owner', people: [{ ...ALEX, role: 'editor' }] }));
    await roleButton('Alex');
    expect(screen.queryByRole('button', { name: roleName(SETTINGS_API_ACCOUNT.name) })).toBeNull();
    const menu = await openActionsMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(within(menu).getByRole('menuitem', { name: 'Leave brain' }));
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Docs yet" });
    expect(within(dialog).getByText(/Make someone else an Owner first, then leave\./)).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await h.user.click(within(dialog).getByRole('button', { name: 'Got it' }));
    await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent(h.fake, 'brains.leave')).toEqual([]);
  });

  test('a leave refused for the last Owner, or for a brain that needs a fix, says so in the confirm', async () => {
    const h = mountPeople(docs({ role: 'owner', people: [{ ...ALEX, role: 'owner' }] }));
    const dialog = await openLeave(h);
    expect(within(dialog).queryByRole('alert')).toBeNull();
    const leave = () => h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    h.fake.failNext('brains.leave', {
      status: 409,
      data: { reason: 'last_owner', retryable: false },
    });
    await leave();
    await expectDialogSays(dialog, 'Make someone else an Owner first.');

    h.fake.failNext('brains.leave', {
      status: 409,
      data: { reason: 'brain_access_blocked', brainId: 'brain-1', retryable: false },
    });
    await leave();
    await expectDialogSays(
      dialog,
      "Access to this brain can't change until we fix a problem with it.",
    );
  });

  test('Make private names who loses access, and named roles stay as they were', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...BEA, role: 'viewer' },
          { ...ALEX, role: 'editor' },
          { ...CY, role: null },
          { ...DEE, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    expect(await within(dialog).findByText('2 people will lose access')).toBeTruthy();
    await within(dialog).findByRole('table', { name: '2 people will lose access' });
    expect(describedBy(dialog)).toContain('2 people will lose access');
    expect(describedBy(dialog)).toContain(
      "They aren't added to this brain. Pick a role to keep someone.",
    );
    expect(describedBy(dialog)).not.toContain('cy@acme.test');
    const retained = within(dialog).getByRole('region', {
      name: 'People who will keep direct access',
    });
    expect(within(retained).getByText('Alex')).toBeVisible();
    expect(within(retained).getByText('Bea')).toBeVisible();
    expect(
      within(retained)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([expect.stringMatching(/Alex.*Editor/), expect.stringMatching(/Bea.*Viewer/)]);
    expect(dialog.textContent).toContain(
      'Files shared directly, or opened to everyone in Acme, stay shared.',
    );
    expect(await losingRows(dialog)).toEqual([
      expect.stringContaining('Cycy@acme.test'),
      expect.stringContaining('Deedee@acme.test'),
    ]);
    expect(within(dialog).getByText('cy@acme.test')).toBeTruthy();
    expect((await keepRoleButton(dialog, 'Cy')).textContent).toContain('No access');
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.audience.switch').map((request) => request.body)).toEqual([
        expect.objectContaining({ audience: 'restricted', keep: [] }),
      ]),
    );
    expect(sent(h.fake, 'brains.members.add')).toEqual([]);
    expect(
      await screen.findByRole('dialog', { name: 'Only people added can open Docs' }),
    ).toBeTruthy();
    await vi.waitFor(() => expect(peopleRows().some((row) => row.includes('Cy'))).toBe(false));
    expect(peopleRows().some((row) => row.includes('Alex'))).toBe(true);
    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Viewer'));
  });

  test('Make private distinguishes a Guest and a member with the same name when nobody loses access', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...ALEX, role: 'viewer' },
          { ...BEA, name: ALEX.name, role: 'editor', workspaceIds: [], guestOf: [WORKSPACE_ID] },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    expect(within(dialog).getByText('No one will lose access')).toBeVisible();
    const retained = within(dialog).getByRole('region', {
      name: 'People who will keep direct access',
    });
    expect(within(retained).getByText(ALEX.email)).toBeVisible();
    expect(within(retained).getByText(BEA.email)).toBeVisible();
    const section = page.getByRole('region', { name: 'People who will keep direct access' });
    await expect.element(section).toHaveFocus();
    await h.user.keyboard('{Tab}');
    await expect
      .element(page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }))
      .toHaveFocus();
    await h.user.keyboard('{Shift>}{Tab}{/Shift}');
    await expect.element(section).toHaveFocus();
  });

  test('keeping people says who still loses access and what an Owner may do, and sends each chosen role with the audience change in one request', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...CY, role: null },
          { ...DEE, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    const ownerNote = "Owners can manage the brain's Owners, change who can open it and delete it.";
    await within(dialog).findByText('2 people will lose access');
    expect(dialog.textContent).not.toContain(ownerNote);
    await keep(h, dialog, 'Cy', 'Owner');
    expect(await within(dialog).findByText('1 person will lose access')).toBeTruthy();
    expect(describedBy(dialog)).toContain('1 person will lose access');
    expect(dialog.textContent).toContain(ownerNote);
    await keep(h, dialog, 'Dee', 'Viewer');
    expect(await within(dialog).findByText('No one will lose access')).toBeTruthy();
    expect(dialog.textContent).toContain('Pick a role to keep someone.');
    expect(dialog.textContent).not.toContain("They aren't added to this brain.");

    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.audience.switch').map((request) => request.body)).toEqual([
        expect.objectContaining({
          audience: 'restricted',
          keep: expect.arrayContaining([
            { userId: CY.userId, role: 'owner' },
            { userId: DEE.userId, role: 'viewer' },
          ]),
        }),
      ]),
    );
    expect(sent(h.fake, 'brains.audience.switch')[0]?.body).toHaveProperty('keep.length', 2);
    expect(sent(h.fake, 'brains.members.add')).toEqual([]);
    expect(
      await screen.findByRole('dialog', { name: 'Only people added can open Docs' }),
    ).toBeTruthy();
    await vi.waitFor(async () => expect((await roleButton('Cy')).textContent).toContain('Owner'));
    expect((await roleButton('Dee')).textContent).toContain('Viewer');
  });

  test('keeping someone after the brain changed since the dialog opened changes nothing and says the list changed', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...ALEX, role: 'editor' },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('The Docs brain is not seeded.');
    state.people = state.people.map((person) =>
      person.userId === ALEX.userId ? { ...person, role: null } : person,
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Who has access changed. Check the list and try again.',
    );
    expect(sent(h.fake, 'brains.audience.switch')).toHaveLength(1);
    expect(sent(h.fake, 'brains.members.add')).toEqual([]);
    expect(state.people.find((person) => person.userId === CY.userId)?.role).toBeNull();
    expect(state.brain.audience).toBe('team');
    expect(
      await within(dialog).findByRole('table', { name: '1 person will lose access' }),
    ).toBeTruthy();
    expect(await losingRows(dialog)).toEqual([
      expect.stringContaining('Alex'),
      expect.stringContaining('Cy'),
    ]);
  });

  test('a brain that could not be made private keeps no one and says why, and stays as it is until the changed list is read', async () => {
    const h = mountPeople(docs({ people: [{ ...CY, role: null }] }));
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    const save = within(dialog).getByRole('button', { name: 'Make private' });
    for (const [failure, message] of [
      [{ status: 500 }, "Couldn't change who has access. Try again."],
      [{ status: 403 }, "You can't change who has access to this brain."],
      [
        { status: 412, data: { etag: '"audience-2"' } },
        'Who has access changed. Check the list and try again.',
      ],
    ] as const) {
      h.fake.failNext('brains.audience.switch', failure);
      await h.user.click(save);
      await expectDialogSays(dialog, message);
    }
    await keep(h, dialog, 'Cy', 'No access');
    expect(await keepRoleButton(dialog, 'Cy')).toHaveAccessibleName('No access, role for Cy');
    expect(within(dialog).getByText('1 person will lose access')).toBeTruthy();
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    expect(save).toBeDisabled();
    const state = h.fake.brains.get(BRAIN_ID);
    expect(state?.people.find((person) => person.userId === CY.userId)?.role).toBeNull();
    expect(state?.brain.audience).toBe('team');
  });

  test('a private change whose answer was lost but that landed counts as done, and kept only the people given a role', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...CY, role: null },
          { ...DEE, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    h.fake.failNext('brains.audience.switch', { answer: 'none', applied: true });
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    expect(
      await screen.findByRole('dialog', { name: 'Only people added can open Docs' }),
    ).toBeTruthy();
    expect(sent(h.fake, 'brains.audience.switch').map((request) => request.body)).toEqual([
      expect.objectContaining({ keep: [{ userId: CY.userId, role: 'editor' }] }),
    ]);
    await vi.waitFor(async () => expect((await roleButton('Cy')).textContent).toContain('Editor'));
  });

  test.each([
    {
      answer: 'is lost',
      lost: true,
      message: "It isn't clear whether the change was saved. Check the list before trying again.",
    },
    {
      answer: 'says that access changed',
      lost: false,
      message: 'Who has access changed. Check the list and try again.',
    },
  ])(
    'when another Owner made the brain private first and the answer $answer, the choices stay and cannot be sent again',
    async ({ lost, message }) => {
      const h = mountPeople(
        docs({
          people: [
            { ...CY, role: null },
            { ...DEE, role: null },
          ],
        }),
      );
      const dialog = await openMakePrivate(h);
      await keep(h, dialog, 'Cy', 'Editor');
      const state = h.fake.brains.get(BRAIN_ID);
      if (state === undefined) throw new Error('The Docs brain is not seeded.');
      state.brain = { ...state.brain, audience: 'restricted' };
      state.people = state.people.map((person) => ({ ...person, role: person.role ?? 'editor' }));
      if (lost) h.fake.failNext('brains.audience.switch', { answer: 'none', applied: false });
      const audienceReads = sent(h.fake, 'brains.audience.get').length;
      const save = within(dialog).getByRole('button', { name: 'Make private' });
      await h.user.click(save);
      expect((await within(dialog).findByRole('alert')).textContent).toBe(message);
      await vi.waitFor(() => {
        expect(sent(h.fake, 'brains.audience.get').length).toBeGreaterThan(audienceReads);
        expect(h.queries.isFetching()).toBe(0);
      });
      expect(await keepRoleButton(dialog, 'Cy')).toHaveAccessibleName('Editor, role for Cy');
      expect(within(dialog).getByText('1 person will lose access')).toBeVisible();
      await keep(h, dialog, 'Cy', 'Viewer');
      expect(within(dialog).getByRole('alert').textContent).toBe(message);
      expect(save).toBeDisabled();
      expect(sent(h.fake, 'brains.audience.switch')).toHaveLength(1);
    },
  );

  test('when a refresh shows that the brain is private already, the choices stay and cannot be sent', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...CY, role: null },
          { ...DEE, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    const save = within(dialog).getByRole('button', { name: 'Make private' });
    expect(save).toBeEnabled();
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('The Docs brain is not seeded.');
    state.brain = { ...state.brain, audience: 'restricted' };
    await h.queries.invalidateQueries();
    await vi.waitFor(() => expect(save).toBeDisabled());
    expect(await keepRoleButton(dialog, 'Cy')).toHaveAccessibleName('Editor, role for Cy');
  });

  test('keeping someone who has left the workspace names them and drops them from the list', async () => {
    const h = mountPeople(
      docs({
        people: [
          { ...CY, role: null },
          { ...DEE, role: null },
        ],
      }),
    );
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    await keep(h, dialog, 'Dee', 'Viewer');
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('The Docs brain is not seeded.');
    state.people = state.people.map((person) =>
      person.userId === CY.userId ? { ...person, workspaceIds: [] } : person,
    );
    h.fake.failNext('brains.audience.switch', {
      status: 409,
      data: { reason: 'members_ineligible', retryable: false, userIds: [CY.userId] },
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Make private' }));
    await expectDialogSays(dialog, 'Cy is no longer in Acme. Check the list and try again.');
    expect(sent(h.fake, 'brains.audience.switch')).toHaveLength(1);
    await expect.poll(async () => losingRows(dialog)).toEqual([expect.stringContaining('Dee')]);
    expect(within(dialog).getByRole('alert').textContent).toBe(
      'Cy is no longer in Acme. Check the list and try again.',
    );
  });

  test('retrying a failed preview refresh keeps the roles chosen in Make private', async () => {
    const h = mountPeople(docs({ people: [{ ...CY, role: null }] }));
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.people.push({ ...DEE, role: null });
    h.fake.failNext('brains.audience.get', { status: 500 });
    const save = within(dialog).getByRole('button', { name: 'Make private' });
    await h.user.click(save);
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    expect(save).toBeDisabled();
    await h.user.click(retry);
    await within(dialog).findByText('1 person will lose access');
    expect(await keepRoleButton(dialog, 'Cy')).toHaveAccessibleName('Editor, role for Cy');
    expect(sent(h.fake, 'brains.audience.switch')).toHaveLength(1);
    await h.user.click(save);
    await vi.waitFor(() => expect(state.brain.audience).toBe('restricted'));
    expect(state.people.find((person) => person.userId === CY.userId)?.role).toBe('editor');
  });

  test('when the people in the workspace cannot be read, Make private does not ask to pick a role, and Cancel keeps the brain open to everyone', async () => {
    const h = mountPeople(docs({ people: [{ ...CY, role: null }] }));
    h.fake.failEvery('workspaces.members.list', { status: 500 });
    const dialog = await openMakePrivate(h);
    expect(
      await within(dialog).findByText("Couldn't load the people in this workspace."),
    ).toBeTruthy();
    expect(dialog.textContent).toContain('1 person will lose access');
    expect(dialog.textContent).not.toContain('Pick a role to keep someone.');
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent(h.fake, 'brains.audience.switch')).toHaveLength(0);
    expect((await generalAccess()).textContent).toContain('Everyone in Acme');
  });

  test.each([0, 8])(
    'on a short window a long list keeps the title and buttons in view, with one scrolling area (%i direct members)',
    async (directCount) => {
      const { innerWidth, innerHeight } = window;
      onTestFinished(() => page.viewport(innerWidth, innerHeight));
      await page.viewport(1024, 480);
      const many = Array.from({ length: 12 + directCount }, (_, index) => ({
        userId: `user_many_${String(index).padStart(2, '0')}`.padEnd(34, '0'),
        name: `Person ${String(index + 1).padStart(2, '0')}`,
        email: `person${index + 1}@acme.test`,
        workspaceIds: [WORKSPACE_ID],
        role: index < directCount ? ('editor' as const) : null,
      }));
      const h = mountPeople(docs({ people: many }));
      const dialog = await openMakePrivate(h);
      const table = await within(dialog).findByRole('table');
      const popup = dialog.getBoundingClientRect();
      expect(popup.bottom).toBeLessThanOrEqual(window.innerHeight);
      for (const control of [
        within(dialog).getByRole('heading', { name: 'Make Docs private?' }),
        within(dialog).getByRole('button', { name: 'Cancel' }),
        within(dialog).getByRole('button', { name: 'Make private' }),
      ]) {
        const box = control.getBoundingClientRect();
        expect(box.top).toBeGreaterThanOrEqual(popup.top);
        expect(box.bottom).toBeLessThanOrEqual(popup.bottom);
      }
      const note = within(dialog).getByText(/stay shared\.$/);
      expect(note.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        within(dialog).getByRole('button', { name: 'Cancel' }).getBoundingClientRect().top,
      );
      const list = scrollingAncestor(table);
      expect(scrolls(list)).toBe(true);
      const [, firstPerson] = within(table).getAllByRole('row');
      expect(list.clientHeight).toBeGreaterThanOrEqual(firstPerson?.offsetHeight ?? 0);
      const scrollers = [...dialog.querySelectorAll('*')].filter(
        (element) => getComputedStyle(element).overflowY === 'auto' && scrolls(element),
      );
      expect(scrollers).toEqual([list]);
      await expect
        .element(page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }))
        .toHaveFocus();
      expect(list.scrollTop).toBe(0);
    },
  );

  test('on a desktop window Make private shows each long name and email in full beside its whole role picker', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(1280, 800);
    const h = mountPeople(docs({ people: LONG_PEOPLE }));
    const dialog = await openMakePrivate(h);
    await within(dialog).findByRole('table');
    for (const person of LONG_PEOPLE) {
      expect(await fitsWhole(within(dialog).getByText(person.name))).toBe(true);
      expect(await fitsWhole(within(dialog).getByText(person.email))).toBe(true);
      expect(await shownWhole(await keepRoleButton(dialog, person.name), dialog)).toBe(true);
    }
  });

  test('on a phone a long email wraps in full beside the role picker', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(360, 740);
    const wordy = {
      ...LONG_PEOPLE[0],
      email: 'reviewer-with-a-very-long-address-for-tests@long-mail.example',
    };
    const h = mountPeople(docs({ people: [wordy] }));
    const dialog = await openMakePrivate(h);
    await within(dialog).findByRole('table');
    expect(dialog.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
    const email = within(dialog).getByText(wordy.email);
    expect(await fitsWhole(email)).toBe(true);
    const { left, right, width, height } = email.getBoundingClientRect();
    expect(Math.min(width, height)).toBeGreaterThan(0);
    expect(left).toBeGreaterThanOrEqual(dialog.getBoundingClientRect().left);
    expect(right).toBeLessThanOrEqual(dialog.getBoundingClientRect().right);
    expect(await shownWhole(await keepRoleButton(dialog, wordy.name), dialog)).toBe(true);
  });

  test('a Viewer sees no role menus, Workspace access control or Add members, and keeps Leave brain on their own row', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        role: 'viewer',
        people: [
          { ...ALEX, role: 'owner' },
          { ...BEA, role: 'editor' },
        ],
      }),
    );
    expect(await screen.findByText('Alex')).toBeTruthy();
    expect(screen.getByRole('table', { name: 'People with access' })).toBeTruthy();
    expectWorkspaceAccessToRead('Only people added');
    expect(screen.queryByRole('button', { name: 'Add members' })).toBeNull();
    expect(screen.queryByRole('button', { name: roleName('Alex') })).toBeNull();
    expect(screen.queryByRole('button', { name: roleName('Bea') })).toBeNull();
    const menu = await openActionsMenu(h, SETTINGS_API_ACCOUNT.name);
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Leave brain']);
  });

  test('Invite people opens with the list showing, so people can be browsed', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...ALEX, role: 'editor' },
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    await openInvite(h);
    await vi.waitFor(() =>
      expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
        expect.stringContaining('Bea'),
        expect.stringContaining('Cy'),
        expect.stringContaining('Alex'),
      ]),
    );
    const alex = screen.getByRole('option', { name: /Alex/ });
    expect(alex.textContent).toContain('Editor');
    expect(alex.getAttribute('aria-disabled')).toBe('true');
    expect(
      screen.queryByRole('option', { name: new RegExp(SETTINGS_API_ACCOUNT.name) }),
    ).toBeNull();
  });

  test('searching narrows the list by name or email, and says when nobody matches', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    const field = within(dialog).getByRole('combobox', { name: PEOPLE_FIELD });
    for (const [typed, found] of [
      ['cy@acme', 'Cy'],
      ['BEA', 'Bea'],
    ] as const) {
      await h.user.fill(field, typed);
      await vi.waitFor(() =>
        expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
          expect.stringContaining(found),
        ]),
      );
    }
    await h.user.fill(field, 'zed');
    expect(
      await screen.findByText(
        (_, el) =>
          el?.getAttribute('role') === 'status' && el.textContent === 'No one in Acme matches.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('option')).toBeNull();
  });

  test('a failed background read leaves an unsent invitation and its chosen role intact', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: null }] }));
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await chooseRole(h, dialog, 'Bea', 'Editor');
    await failMembersRefresh(h);
    const invite = within(dialog).getByRole('button', { name: 'Invite 1 person' });
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    expect(invite).toBeDisabled();
    await h.user.click(retry);
    await vi.waitFor(() => expect(invite).toBeEnabled());
    expect(within(dialog).getByRole('combobox', { name: 'Role for Bea' })).toHaveTextContent(
      'Editor',
    );
    expect(sent(h.fake, 'brains.members.add')).toHaveLength(0);
  });

  test('Invite adds everyone chosen in one change, each with their role', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    expect(within(dialog).getByRole('button', { name: 'Invite', hidden: true })).toHaveProperty(
      'disabled',
      true,
    );
    await pick(h, dialog, 'Bea');
    await pick(h, dialog, 'Cy');
    await chooseRole(h, dialog, 'Bea', 'Editor');
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 2 people' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
        expect.objectContaining({
          members: [
            { userId: BEA.userId, role: 'editor' },
            { userId: CY.userId, role: 'viewer' },
          ],
        }),
      ]),
    );
    expect(await screen.findByText('Invited 2 people')).toBeTruthy();
    expect((await roleButton('Bea')).textContent).toContain('Editor');
    expect((await roleButton('Cy')).textContent).toContain('Viewer');
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Add members to Docs' })).toBeNull(),
    );
  });

  test('inviting one person names them in the toast, and Enter on an empty field sends', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: null }] }));
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await h.user.keyboard('{Enter}');
    expect(await screen.findByRole('dialog', { name: 'Invited Bea' })).toBeTruthy();
    expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
      expect.objectContaining({ members: [{ userId: BEA.userId, role: 'viewer' }] }),
    ]);
  });

  test('Escape closes an open people list and keeps the dialog and everyone chosen; with the list closed after a pick it closes the dialog', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    const field = within(dialog).getByRole('combobox', { name: PEOPLE_FIELD });
    const listClosed = async () => {
      await vi.waitFor(() => expect(field.getAttribute('aria-expanded')).toBe('false'));
      await vi.waitFor(() => expect(screen.queryByRole('listbox', { hidden: true })).toBeNull());
    };
    await screen.findByRole('option', { name: /Bea/ });
    await h.user.keyboard('{Escape}');
    await listClosed();
    expect(screen.getByRole('dialog', { name: 'Add members to Docs' })).toBe(dialog);

    await pick(h, dialog, 'Bea');
    await h.user.type(field, 'Cy');
    await screen.findByRole('option', { name: /Cy/ });
    await h.user.keyboard('{Escape}');
    await listClosed();
    expect(screen.getByRole('dialog', { name: 'Add members to Docs' })).toBe(dialog);
    expect(within(dialog).getByRole('button', { name: 'Remove Bea' })).toBeTruthy();

    await pick(h, dialog, 'Cy');
    await listClosed();
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Add members to Docs' })).toBeNull(),
    );
    expect(sent(h.fake, 'brains.members.add')).toHaveLength(0);
  });

  test('someone who has left the workspace is named, and everyone chosen stays chosen', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await pick(h, dialog, 'Cy');
    h.fake.failNext('brains.members.add', {
      status: 409,
      data: { reason: 'members_ineligible', retryable: false, userIds: [CY.userId] },
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 2 people' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Cy is no longer in Acme. Remove them and try again.',
    );
    expect(within(dialog).getByRole('button', { name: 'Remove Bea' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Remove Cy' })).toBeTruthy();
  });

  test('the Role menu, by keyboard or mouse, leaves the people list closed and the chips alone', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await h.user.tab();
    const roleChoice = within(dialog).getByRole('combobox', { name: 'Role for Bea' });
    expect(document.activeElement).toBe(roleChoice);
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());

    await h.user.keyboard('{Enter}');
    await screen.findByRole('option', { name: 'Owner' });
    expect(screen.queryByRole('option', { name: /Cy/ })).toBeNull();
    await h.user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());
    expect(screen.getByRole('dialog', { name: 'Add members to Docs' })).toBeTruthy();

    await h.user.keyboard('{Enter}');
    await screen.findByRole('option', { name: 'Editor' });
    const viewerOption = screen.getByRole('option', { name: 'Viewer' });
    await vi.waitFor(() => expect(document.activeElement).toBe(viewerOption));
    await h.user.keyboard('{ArrowDown}{Enter}');
    await vi.waitFor(() => expect(roleChoice.textContent).toContain('Editor'));
    expect(screen.queryByRole('option', { name: /Cy/ })).toBeNull();
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());

    await chooseRole(h, dialog, 'Bea', 'Viewer');
    await vi.waitFor(() => expect(roleChoice.textContent).toContain('Viewer'));
    expect(screen.queryByRole('option', { name: /Cy/ })).toBeNull();
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());
    expect(within(dialog).getByRole('button', { name: 'Remove Bea' })).toBeTruthy();
  });

  test('Enter with the list open never sends: it closes the list or adds the highlighted person', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    const field = within(dialog).getByRole('combobox', { name: PEOPLE_FIELD });
    await vi.waitFor(() => expect(document.activeElement).toBe(field));
    await h.user.keyboard('Bea');
    await vi.waitFor(() => expect(field.getAttribute('aria-activedescendant')).not.toBeNull());
    await h.user.keyboard('{Enter}');
    await within(dialog).findByRole('button', { name: 'Remove Bea' });

    await h.user.tab();
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());
    await h.user.tab({ shift: true });
    await screen.findByRole('option', { name: /Cy/ });
    expect(field.getAttribute('aria-activedescendant')).toBeNull();

    const requestFrame = window.requestAnimationFrame.bind(window);
    const cancelFrame = window.cancelAnimationFrame.bind(window);
    const heldFrames = new Map<number, FrameRequestCallback>();
    let deliveryFrame: number | undefined;
    const pauseFrames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      const handle = requestFrame(() => {});
      cancelFrame(handle);
      heldFrames.set(handle, callback);
      return handle;
    });
    const pauseCancellation = vi
      .spyOn(window, 'cancelAnimationFrame')
      .mockImplementation((handle) => {
        if (!heldFrames.delete(handle)) cancelFrame(handle);
      });
    const disposeHeldFrames = () => {
      heldFrames.clear();
      pauseCancellation.mockRestore();
    };
    onTestFinished(() => {
      pauseFrames.mockRestore();
      if (deliveryFrame !== undefined) cancelFrame(deliveryFrame);
      disposeHeldFrames();
    });
    await new Promise<void>((resolve) => {
      requestFrame(() => resolve());
    });

    await h.user.keyboard('{Enter}');
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());
    expect(heldFrames.size).toBeGreaterThan(0);

    await h.user.keyboard('{ArrowDown}');
    const cy = await screen.findByRole('option', { name: /Cy/ });
    expect(cy.id).not.toBe('');
    await vi.waitFor(() => expect(field.getAttribute('aria-activedescendant')).toBe(cy.id));
    pauseFrames.mockRestore();
    deliveryFrame = requestFrame((timestamp) => {
      deliveryFrame = undefined;
      try {
        for (const [handle, callback] of heldFrames) {
          heldFrames.delete(handle);
          callback(timestamp);
        }
      } finally {
        disposeHeldFrames();
      }
    });

    await h.user.keyboard('{Enter}');
    await within(dialog).findByRole('button', { name: 'Remove Cy' });
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());

    await h.user.keyboard('{Enter}');
    await screen.findByText('Invited 2 people');
    expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
      expect.objectContaining({
        members: [
          { userId: BEA.userId, role: 'viewer' },
          { userId: CY.userId, role: 'viewer' },
        ],
      }),
    ]);
  });

  test('a refreshed member list leaves focus where the person moved it and the list closed', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: null }] }));
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await h.user.tab();
    const roleChoice = within(dialog).getByRole('combobox', { name: 'Role for Bea' });
    expect(document.activeElement).toBe(roleChoice);
    await vi.waitFor(() => expect(screen.queryByRole('option')).toBeNull());

    const { queryKey } = workspaceActiveMembersReadOptions(async () => h.host, SCOPE);
    await act(async () => {
      h.queries.setQueryData(queryKey, (current) =>
        current === undefined
          ? current
          : {
              ...current,
              items: [
                ...current.items,
                {
                  user: {
                    id: CY.userId,
                    name: CY.name,
                    email: CY.email,
                    image: null,
                  },
                  role: 'member' as const,
                  status: 'active' as const,
                  removedAt: null,
                  createdAt: '2026-11-01T00:00:00.000Z',
                  updatedAt: '2026-11-01T00:00:00.000Z',
                  capabilities: {
                    changeRole: {
                      allowed: false,
                      reasons: ['insufficient_role'],
                      assignableRoles: [],
                    },
                    remove: { allowed: false, reasons: ['insufficient_role'] },
                  },
                },
              ],
            },
      );
      await new Promise<void>((resolve) => notifyManager.schedule(resolve));
    });

    expect(document.activeElement).toBe(roleChoice);
    expect(screen.queryByRole('option')).toBeNull();

    await h.user.click(within(dialog).getByRole('combobox', { name: PEOPLE_FIELD }));
    expect(await screen.findByRole('option', { name: /Cy/ })).toBeTruthy();
  });

  test('an Editor who invites to a private brain can give Viewer or Editor, not Owner', async () => {
    const h = mountPeople(
      docs({ audience: 'restricted', role: 'editor', people: [{ ...BEA, role: null }] }),
    );
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await openInviteRole(h, dialog, 'Bea');
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Viewer',
      'Editor',
    ]);
  });

  test('an Editor who invites to a brain open to everyone gives Editor, with no role to choose', async () => {
    const h = mountPeople(
      docs({ audience: 'team', role: 'editor', people: [{ ...BEA, role: null }] }),
    );
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    expect(await within(dialog).findByText('Editor')).toBeTruthy();
    expect(within(dialog).queryByRole('combobox', { name: 'Role for Bea' })).toBeNull();
  });

  test('an Owner who invites to a private brain can give any role, and making someone an Owner asks first: Cancel keeps them chosen', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: null }] }));
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    const role = await openInviteRole(h, dialog, 'Bea');
    expect(role).not.toHaveAccessibleDescription();
    const roles = screen.getAllByRole('option');
    expect(roles.map((option) => option.textContent)).toEqual(['Viewer', 'Editor', 'Owner']);
    expect(roles.some(menuItemDisabled)).toBe(false);
    await h.user.click(screen.getByRole('option', { name: 'Owner' }));
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
    const cancelled = await screen.findByRole('alertdialog', {
      name: 'Make Bea an Owner of Docs?',
    });
    await h.user.click(within(cancelled).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent(h.fake, 'brains.members.add')).toEqual([]);
    expect(within(dialog).getByRole('button', { name: 'Remove Bea' })).toBeTruthy();

    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
    const asked = await screen.findByRole('alertdialog', { name: 'Make Bea an Owner of Docs?' });
    expect(asked.textContent).toContain('Bea will also be able to open it.');
    await h.user.click(within(asked).getByRole('button', { name: 'Make Owner' }));

    expect(await screen.findByRole('dialog', { name: 'Bea is now an Owner of Docs' })).toBeTruthy();
    expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
      expect.objectContaining({ members: [{ userId: BEA.userId, role: 'owner' }] }),
    ]);
    await vi.waitFor(async () => expect((await roleButton('Bea')).textContent).toContain('Owner'));
  });

  test('in a brain open to everyone Invite greys out Viewer with the reason, and the Owner question does not say they gain access', async () => {
    const h = mountPeople(docs({ audience: 'team', people: [{ ...BEA, role: null }] }));
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    const role = await openInviteRole(h, dialog, 'Bea');
    expect(role).toHaveAccessibleDescription(
      'Everyone in Acme can edit this brain, so Viewer has no effect right now.',
    );
    expect(
      screen.getAllByRole('option').map((option) => [option.textContent, menuItemDisabled(option)]),
    ).toEqual([
      ['Viewer', true],
      ['Editor', false],
      ['Owner', false],
    ]);
    await h.user.click(screen.getByRole('option', { name: 'Owner' }));
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 1 person' }));
    const asked = await screen.findByRole('alertdialog', { name: 'Make Bea an Owner of Docs?' });
    expect(asked.textContent).not.toContain('will also be able to open it');
    expect(sent(h.fake, 'brains.members.add')).toEqual([]);
  });

  test('inviting several Owners names all of them in the confirmation', async () => {
    const h = mountPeople(
      docs({
        audience: 'restricted',
        people: [
          { ...BEA, role: null },
          { ...CY, role: null },
        ],
      }),
    );
    const dialog = await openInvite(h);
    await pick(h, dialog, 'Bea');
    await pick(h, dialog, 'Cy');
    await chooseRole(h, dialog, 'Bea', 'Owner');
    await chooseRole(h, dialog, 'Cy', 'Owner');
    await h.user.click(within(dialog).getByRole('button', { name: 'Invite 2 people' }));
    const asked = await screen.findByRole('alertdialog', {
      name: 'Make Bea and Cy Owners of Docs?',
    });
    expect(asked.textContent).toContain("They'll also be able to open it.");
    await h.user.click(within(asked).getByRole('button', { name: 'Make Owners' }));
    expect(
      await screen.findByRole('dialog', { name: 'Bea and Cy are now Owners of Docs' }),
    ).toBeTruthy();
    expect(sent(h.fake, 'brains.members.add').map((request) => request.body)).toEqual([
      expect.objectContaining({
        members: [
          { userId: BEA.userId, role: 'owner' },
          { userId: CY.userId, role: 'owner' },
        ],
      }),
    ]);
  });

  test('an Owner makes someone an Owner only once they confirm, and the row keeps the old role until the server answers', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'editor' }] }));
    const cancelled = await openRoleMenu(h, 'Alex');
    await h.user.click(within(cancelled).getByRole('menuitemradio', { name: 'Owner' }));
    const asked = await screen.findByRole('alertdialog', { name: 'Make Alex an Owner of Docs?' });
    await h.user.click(within(asked).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent(h.fake, 'brains.members.update')).toEqual([]);

    const answer = h.fake.hold('brains.members.update', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const menu = await openRoleMenu(h, 'Alex');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Owner' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Make Alex an Owner of Docs?' });
    expect(dialog.textContent).toContain('You stay an Owner.');
    expect(dialog.textContent).not.toContain('Alex will also be able to open it.');
    await h.user.click(within(dialog).getByRole('button', { name: 'Make Owner' }));
    await answer.reached;
    expect(await within(dialog).findByRole('button', { name: 'Making Owner' })).toBeTruthy();
    expect(roleLabelBehindDialog('Alex')).toBe('Editor, role for Alex');
    answer.release();

    expect(
      await screen.findByRole('dialog', { name: 'Alex is now an Owner of Docs' }),
    ).toBeTruthy();
    expect(
      sent(h.fake, 'brains.members.update').map(({ params, body }) => [params.userId, body]),
    ).toEqual([[ALEX.userId, { role: 'owner', ifMatch: '"role-1"' }]]);
    await vi.waitFor(async () => expect((await roleButton('Alex')).textContent).toContain('Owner'));
  });

  test('an Owner who is not the last one demotes themselves after confirming what they give up, and keeps Owner until the server answers', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'owner' }] }));
    const answer = h.fake.hold('brains.members.update', { phase: 'answer' });
    onTestFinished(() => answer.release());
    const steppingDown = await openRoleMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(within(steppingDown).getByRole('menuitemradio', { name: 'Editor' }));
    const asked = await screen.findByRole('alertdialog', { name: 'Change your role to Editor?' });
    expect(asked).toHaveAccessibleDescription('Only an Owner can make you an Owner of Docs again.');
    await h.user.click(within(asked).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    const menu = await openRoleMenu(h, SETTINGS_API_ACCOUNT.name);
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Viewer' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Change your role to Viewer?' });
    expect(dialog).toHaveAccessibleDescription(
      "You'll only be able to read Docs, and only an Owner can make you an Owner again.",
    );
    expect(sent(h.fake, 'brains.members.update')).toEqual([]);
    await h.user.click(within(dialog).getByRole('button', { name: 'Change role' }));
    await answer.reached;
    expect(await within(dialog).findByRole('button', { name: 'Changing role' })).toBeTruthy();
    expect(roleLabelBehindDialog(SETTINGS_API_ACCOUNT.name)).toBe(
      `Owner, role for ${SETTINGS_API_ACCOUNT.name}`,
    );
    answer.release();

    const ownRow = await screen.findByRole('row', { name: /Sam/ });
    expect(await within(ownRow).findByText('Viewer')).toBeTruthy();
    expect(
      sent(h.fake, 'brains.members.update').map(({ params, body }) => [params.userId, body]),
    ).toEqual([[SETTINGS_API_ACCOUNT.id, { role: 'viewer', ifMatch: '"role-1"' }]]);
    expect(
      within(ownRow).queryByRole('button', { name: roleName(SETTINGS_API_ACCOUNT.name) }),
    ).toBeNull();
  });

  test('a stale Owner change requires reopening the confirmation with the new member etag', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...ALEX, role: 'editor' }] }));
    const menu = await openRoleMenu(h, 'Alex');
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Owner' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Make Alex an Owner of Docs?' });
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.roleRevisions.set(ALEX.userId, 2);
    state.people = [{ ...ALEX, role: 'viewer' }];
    const confirm = within(dialog).getByRole('button', { name: 'Make Owner' });
    await expect
      .element(page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }))
      .toHaveFocus();
    await h.user.keyboard('{Tab}{Enter}');
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Who has access changed. Check the list and try again.',
    );
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveFocus();
    await h.user.keyboard('{Enter}');
    expect(sent(h.fake, 'brains.members.update').map(({ body }) => body)).toEqual([
      { role: 'owner', ifMatch: '"role-1"' },
    ]);
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await screen.findByRole('button', { name: 'Viewer, role for Alex' });
    const refreshed = await openRoleMenu(h, 'Alex');
    await h.user.click(within(refreshed).getByRole('menuitemradio', { name: 'Owner' }));
    const review = await screen.findByRole('alertdialog', { name: 'Make Alex an Owner of Docs?' });
    await h.user.click(within(review).getByRole('button', { name: 'Make Owner' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.update').map(({ body }) => body)).toEqual([
        { role: 'owner', ifMatch: '"role-1"' },
        { role: 'owner', ifMatch: '"role-2"' },
      ]),
    );
  });

  test('when the member refresh after a stale change fails, retry reads the list before another change', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'viewer' }] }));
    const menu = await openRoleMenu(h, 'Bea');
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.roleRevisions.set(BEA.userId, 2);
    h.fake.failNext('brains.members.list', { status: 500 });
    await h.user.click(within(menu).getByRole('menuitemradio', { name: 'Editor' }));
    const retry = await screen.findByRole('button', { name: 'Try again' });
    const stale = await openRoleMenu(h, 'Bea');
    expect(menuItemDisabled(within(stale).getByRole('menuitemradio', { name: 'Editor' }))).toBe(
      true,
    );
    await h.user.keyboard('{Escape}');
    await h.user.click(retry);
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'People with access' }),
      ),
    );
    const current = await openRoleMenu(h, 'Bea');
    await h.user.click(within(current).getByRole('menuitemradio', { name: 'Editor' }));
    await vi.waitFor(() =>
      expect(sent(h.fake, 'brains.members.update').map(({ body }) => body)).toEqual([
        { role: 'editor', ifMatch: '"role-1"' },
        { role: 'editor', ifMatch: '"role-2"' },
      ]),
    );
  });

  test('Open to everyone waits for a read that is out, is not offered again on an audience that has since changed, and Cancel keeps the brain private', async () => {
    const h = mountPeople(docs({ audience: 'restricted' }));
    expect(await generalAccess()).toHaveAccessibleDescription('Only people added can open');
    await h.user.click(await generalAccess());
    await h.user.click(await screen.findByRole('option', { name: /Everyone in Acme/ }));
    const dialog = await screen.findByRole('alertdialog');
    const open = within(dialog).getByRole('button', { name: 'Open to everyone' });
    expect(open).toBeEnabled();
    const brain = h.fake.hold('brains.get', { phase: 'request' });
    onTestFinished(() => brain.release());
    const refresh = h.queries.invalidateQueries({
      queryKey: settingsKeys(SCOPE.accountId).brain(BRAIN_ID),
      exact: true,
    });
    await brain.reached;
    await vi.waitFor(() => expect(open).toBeDisabled());
    brain.release();
    await refresh;

    h.fake.failNext('brains.audience.switch', {
      status: 412,
      data: { etag: '"audience-2"' },
    });
    await h.user.click(open);
    await expectDialogSays(dialog, 'Who has access changed. Check the list and try again.');
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
    expect(open).toBeDisabled();
    await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await vi.waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(sent(h.fake, 'brains.audience.switch')).toHaveLength(1);
    expect((await generalAccess()).textContent).toContain('Only people added');
  });

  test('Make private waits for every read on retry even with a valid preview, and keeps the role chosen', async () => {
    const h = mountPeople(docs({ people: [{ ...CY, role: null }] }));
    const dialog = await openMakePrivate(h);
    await keep(h, dialog, 'Cy', 'Editor');
    const save = within(dialog).getByRole('button', { name: 'Make private' });
    expect(save).toBeEnabled();

    await failMembersRefresh(h);
    await within(dialog).findByText("Couldn't load people.");
    expect(save).toBeDisabled();
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.people.push({ ...DEE, role: null });
    const retry = within(dialog).getByRole('button', { name: 'Try again' });
    const members = h.fake.hold('brains.members.list', { phase: 'request' });
    const directory = h.fake.hold('workspaces.members.list', { phase: 'request' });
    onTestFinished(() => {
      members.release();
      directory.release();
    });
    await h.user.click(retry);
    await members.reached;
    await vi.waitFor(() => expect(retry).toBeDisabled());
    members.release();
    await directory.reached;
    await vi.waitFor(() => expect(h.queries.isFetching()).toBe(1));
    expect(save).toBeDisabled();
    directory.release();
    await vi.waitFor(() => expect(save).toBeEnabled());
    expect(retry).not.toBeInTheDocument();
    await vi.waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(await keepRoleButton(dialog, 'Cy')).toHaveAccessibleName('Editor, role for Cy');
    expect(await keepRoleButton(dialog, 'Dee')).toBeEnabled();
    expect(sent(h.fake, 'brains.audience.switch')).toHaveLength(0);
  });

  test('Open to everyone retries a failed preview read without resubmitting the change', async () => {
    const h = mountPeople(docs({ audience: 'restricted' }));
    await h.user.click(await generalAccess());
    await h.user.click(await screen.findByRole('option', { name: /Everyone in Acme/ }));
    const dialog = await screen.findByRole('alertdialog');
    const state = h.fake.brains.get(BRAIN_ID);
    if (state === undefined) throw new Error('Expected the Docs brain');
    state.roleRevisions.set(SETTINGS_API_ACCOUNT.id, 2);
    h.fake.failNext('brains.audience.get', { status: 500 });
    const open = within(dialog).getByRole('button', { name: 'Open to everyone' });
    await h.user.click(open);
    const retry = await within(dialog).findByRole('button', { name: 'Try again' });
    expect(open).toBeDisabled();
    await h.user.click(retry);
    await vi.waitFor(() => expect(open).toBeEnabled());
    expect(sent(h.fake, 'brains.audience.switch')).toHaveLength(1);
    await h.user.click(open);
    await vi.waitFor(() => expect(state.brain.audience).toBe('team'));
  });

  test('the member list is read again from the start when it changed while it was paged', async () => {
    const h = mountPeople(docs({ audience: 'restricted', people: [{ ...BEA, role: 'editor' }] }));
    h.fake.failNext('brains.members.list', { status: 412, code: 'LISTING_CHANGED' });
    expect(await roleButton('Bea')).toBeTruthy();
    expect(sent(h.fake, 'brains.members.list').length).toBeGreaterThanOrEqual(2);
  });
});
