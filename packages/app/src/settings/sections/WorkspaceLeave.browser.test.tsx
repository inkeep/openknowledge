import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { createShellRouter } from '@/cloud-web/router';
import { readShellQuery, shellQueries } from '@/cloud-web/shell-data';
import { NORTHWIND_SHARED_FILE } from '@/cloud-web/workspace-join.test-helper';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
  type SettingsApiOptions,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { settingsKeys } from '@/lib/data/settings-keys';
import {
  ListedWorkspace,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { rememberLastWorkspace } from '@/lib/last-open-brain';
import { toast } from '@/lib/toast';
import { installNotificationsApi } from '@/notifications/notifications-api.test-helper';
import { exactTextContent } from '@/test-utils/exact-text.test-helper';
import { framesPassed } from '../../../tests/foundation/controlled-time.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { expectDialogSays } from '../kit/dialog-answer.test-helper';
import { AccountWorkspacesSection } from './AccountWorkspacesSection';
import { WorkspaceMembersSection } from './WorkspaceMembersSection';

reduceMotionInThisFile();

const YOU = SETTINGS_API_ACCOUNT.name;

type MemberSeed = NonNullable<SettingsApiWorkspaceSeed['members']>[number];

function person(userId: string, name: string, role: string): MemberSeed {
  return {
    userId,
    name,
    email: `${userId}@acme.test`,
    role,
    status: 'active',
    removedAt: null,
  };
}

const ME_AS = (role: string) => ({
  ...person(SETTINGS_API_ACCOUNT.id, YOU, role),
  email: SETTINGS_API_ACCOUNT.email,
});

const ACME: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'admin',
  members: [ME_AS('admin'), person('user_olu', 'Olu Bello', 'owner')],
};

const ONLY_OWNER: SettingsApiWorkspaceSeed = {
  ...ACME,
  role: 'owner',
  members: [ME_AS('owner'), person('user_priya', 'Priya Rao', 'member')],
};

const CO_OWNER: SettingsApiWorkspaceSeed = {
  ...ACME,
  role: 'owner',
  members: [ME_AS('admin,owner'), person('user_olu', 'Olu Bello', 'owner')],
};

const HANDBOOK: SettingsApiBrainSeed = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  role: 'owner',
  createdAt: '2026-10-01T00:00:00.000Z',
};

const DOCS: SettingsApiWorkspaceSeed = { workspaceId: 'ws_docs', name: 'Docs', alias: 'docs' };

let installed: SettingsApiFake | undefined;

function installShellApis(options: SettingsApiOptions): SettingsApiFake {
  installNotificationsApi();
  return installSettingsApi(options);
}

afterEach(() => {
  toast.clearAll();
  const fake = installed;
  installed = undefined;
  if (fake === undefined) return;
  cleanup();
  queryClient.clear();
  localStorage.clear();
  sessionStorage.clear();
  fake.uninstall();
});

function leaveRequests(fake: SettingsApiFake) {
  return fake.requests.filter((request) => request.operation === 'workspaces.leave');
}

function mountMembers(
  workspace: SettingsApiWorkspaceSeed,
  brains: readonly SettingsApiBrainSeed[] = [],
) {
  const harness = mountSettingsSection(
    ({ host }) => (
      <ListedWorkspace
        host={host}
        accountId={SETTINGS_API_ACCOUNT.id}
        workspaceId={workspace.workspaceId}
      >
        {(entry) =>
          entry.kind === 'unknown' ? null : (
            <WorkspaceMembersSection
              host={host}
              scope={{
                layer: 'workspace',
                accountId: SETTINGS_API_ACCOUNT.id,
                workspaceId: workspace.workspaceId,
              }}
              entry={entry}
              location={workspace.name}
              companyDomain={null}
              open={() => undefined}
              left={() => undefined}
              unavailable={() => <div role="alert">unavailable</div>}
            />
          )
        }
      </ListedWorkspace>
    ),
    { workspaces: [workspace], brains },
  );
  return harness;
}

function mountAccount(
  workspace: SettingsApiWorkspaceSeed,
  brains: readonly SettingsApiBrainSeed[] = [],
) {
  const left = vi.fn();
  const harness = mountSettingsSection(
    ({ host }) => (
      <AccountWorkspacesSection
        host={host}
        scope={{ layer: 'account', accountId: SETTINGS_API_ACCOUNT.id }}
        left={left}
      />
    ),
    { workspaces: [workspace], brains },
  );
  return { ...harness, left };
}

function openAddress(address: string) {
  const router = createShellRouter({
    clients: clients(),
    history: createMemoryHistory({ initialEntries: [address] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

async function chooseLeave(user: Pick<typeof userEvent, 'click'>) {
  await user.click(page.getByRole('button', { name: `More actions for ${YOU}`, exact: true }));
  await user.click(page.getByRole('menuitem', { name: 'Leave workspace', exact: true }));
}

describe('leaving from your own Members row', () => {
  test.each([
    { remaining: 'a shared page', landing: '/northwind' },
    { remaining: 'no workspace', landing: '/setup' },
  ])('leaving focuses the destination heading when $remaining remains', async ({ landing }) => {
    installed = installShellApis({
      workspaces: [ACME],
      sharedFilePages: landing === '/northwind' ? [[NORTHWIND_SHARED_FILE]] : [],
    });
    const router = openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    const setupRead = landing === '/setup' ? installed.hold('me.joinableWorkspaces.list') : null;
    if (setupRead !== null) onTestFinished(setupRead.release);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(router.state.location.pathname).toBe(landing));
    expect(leaveRequests(installed)).toHaveLength(1);
    if (setupRead !== null) {
      await setupRead.reached;
      await screen.findByTestId('setup-loading');
      setupRead.release();
      await screen.findByRole('heading', { level: 1, name: 'Create a workspace' });
    }
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
  });

  test('leaving lands on the workspace that remains, with focus on its heading, and logs how long it took in all and for the leave call itself', async () => {
    installed = installShellApis({ workspaces: [ACME, DOCS] });
    const timings = recordedLeaveTimings();
    const router = openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    const leave = installed.hold('workspaces.leave');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await leave.reached;
    const heldAt = performance.now();
    await within(dialog).findByRole('button', { name: 'Leaving' });
    const heldFor = Math.floor(performance.now() - heldAt);
    leave.release();

    await waitFor(() => expect(router.state.location.pathname).toBe('/docs'));
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
    expect(leaveRequests(installed)).toHaveLength(1);
    const [timing, ...more] = timings();
    expect(more).toEqual([]);
    expect(timing).toEqual({
      event: 'workspace-leave-timing',
      outcome: 'left',
      totalMs: expect.any(Number),
      handoverMs: [],
      leaveMs: expect.any(Number),
      listUpdateMs: expect.any(Number),
    });
    expect(timing?.leaveMs).toBeGreaterThanOrEqual(heldFor);
    expect(timing?.totalMs).toBeGreaterThanOrEqual(Number(timing?.leaveMs));
  });
});

function recordedLeaveTimings() {
  const info = vi.spyOn(console, 'info');
  onTestFinished(() => info.mockRestore());
  return () =>
    info.mock.calls.flatMap(([line]) => {
      if (typeof line !== 'string' || !line.startsWith('{')) return [];
      const parsed: unknown = JSON.parse(line);
      return typeof parsed === 'object' &&
        parsed !== null &&
        'event' in parsed &&
        parsed.event === 'workspace-leave-timing'
        ? [Object.fromEntries(Object.entries(parsed))]
        : [];
    });
}

function everShown(text: string, router: ReturnType<typeof openAddress>, departed: string) {
  let shown = false;
  const observer = new MutationObserver(() => {
    const onDeparted = router.state.resolvedLocation?.pathname.startsWith(departed) ?? true;
    if (onDeparted && document.body.textContent?.includes(text)) shown = true;
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return () => shown;
}

const HANDING_OVER: SettingsApiWorkspaceSeed = {
  ...CO_OWNER,
  members: [...(CO_OWNER.members ?? []), person('user_priya', 'Priya Rao', 'member')],
};

const ROADMAP: SettingsApiBrainSeed = {
  brainId: 'b000001f-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
  role: 'owner',
};

const HANDBOOK_WITH_PRIYA: SettingsApiBrainSeed = {
  ...HANDBOOK,
  people: [
    {
      userId: 'user_priya',
      name: 'Priya Rao',
      email: 'user_priya@acme.test',
      role: 'editor',
      workspaceIds: [ACME.workspaceId],
    },
  ],
};

function writesOf(fake: SettingsApiFake) {
  return fake.requests.flatMap((request) =>
    request.operation === 'brains.members.add' ||
    request.operation === 'brains.members.update' ||
    request.operation === 'workspaces.leave'
      ? [{ operation: request.operation, url: new URL(request.url).pathname, body: request.body }]
      : [],
  );
}

async function pick(
  h: ReturnType<typeof mountMembers>,
  dialog: HTMLElement,
  brain: string,
  query: string,
  name: string,
) {
  await h.user.fill(
    within(dialog).getByRole('combobox', { name: `Choose an Owner for ${brain}` }),
    query,
  );
  await h.user.click(await screen.findByRole('option', { name: new RegExp(`^${name}`) }));
}

async function dialogStillUnderNotice(dialog: HTMLElement, signal: AbortSignal) {
  await waitFor(() => expect(shownNoticeCards()).toHaveLength(1));
  await framesPassed(signal);
  await waitFor(() => expect(dialog.getAnimations()).toHaveLength(0));
}

async function openNewOwners(h: ReturnType<typeof mountMembers>) {
  await chooseLeave(h.user);
  const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
  await expect.element(page.getByRole('combobox').first()).toBeEnabled();
  return dialog;
}

async function youLeftAcme() {
  await expect.element(page.getByText('You left Acme', { exact: true })).toBeVisible();
}

async function leaveAnswered() {
  await expect.element(page.getByRole('button', { name: 'Leave Acme', exact: true })).toBeVisible();
}

function leaveButton(dialog: HTMLElement) {
  return within(dialog).getByRole('button', { name: 'Leave Acme' });
}

function seededBrain(fake: SettingsApiFake, { brainId }: SettingsApiBrainSeed) {
  const brain = fake.brains.get(brainId);
  if (brain === undefined) throw new Error('The seeded brain must exist');
  return brain;
}

function makePriyaAnOwner(fake: SettingsApiFake, seed: SettingsApiBrainSeed) {
  const brain = seededBrain(fake, seed);
  brain.people = [
    ...brain.people,
    {
      userId: 'user_priya',
      name: 'Priya Rao',
      email: 'user_priya@acme.test',
      role: 'owner',
      workspaceIds: [ACME.workspaceId],
    },
  ];
}

describe('choosing new Owners while leaving', () => {
  const brainListKey = settingsKeys(SETTINGS_API_ACCOUNT.id).brains(ACME.workspaceId);

  async function brainListCached(h: ReturnType<typeof mountMembers>) {
    await waitFor(() => expect(h.queries.getQueryData(brainListKey)).toBeDefined());
    await waitFor(() => expect(h.queries.isFetching({ queryKey: brainListKey })).toBe(0));
  }

  test('Leave stays off until the brain list has really been read, not for a change in the cache, a cancelled read or a failed one, and Try again reads it', async () => {
    retryReadsAtOnce();
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    await brainListCached(h);
    const opening = h.fake.hold('brains.list', { phase: 'request' });
    onTestFinished(opening.release);
    const dialog = await openNewOwners(h);
    await opening.reached;
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    expect(await within(dialog).findByText('Loading brains')).toBeVisible();

    h.queries.setQueryData(
      brainListKey,
      (listed: { items: { name: string }[] } | undefined) =>
        listed && {
          ...listed,
          items: listed.items.map((brain) => ({ ...brain, name: 'Playbook' })),
        },
    );
    expect(await within(dialog).findByText('Playbook')).toBeVisible();
    expect(within(dialog).getByText('Loading brains')).toBeVisible();
    expect(leaveButton(dialog)).toBeDisabled();

    await h.queries.cancelQueries({ queryKey: brainListKey, exact: true });
    expect(await within(dialog).findByText("Brains couldn't be loaded.")).toBeVisible();
    expect(leaveButton(dialog)).toBeDisabled();

    const restore = h.fake.failEvery('brains.list', { status: 503 });
    onTestFinished(restore);
    const failing = h.fake.hold('brains.list', { phase: 'request' });
    onTestFinished(failing.release);
    await h.user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    await failing.reached;
    expect(await within(dialog).findByText('Loading brains')).toBeVisible();
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
    failing.release();
    expect(await within(dialog).findByText("Brains couldn't be loaded.")).toBeVisible();
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(leaveButton(dialog)).toBeDisabled();
    expect(leaveRequests(h.fake)).toHaveLength(0);

    restore();
    await h.user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByText('Brains loaded')).toBeVisible();
    expect(within(dialog).queryByText("Brains couldn't be loaded.")).toBeNull();
    await h.user.click(leaveButton(dialog));
    await youLeftAcme();
  });

  test('the leave refusal supplies a brain the list does not show', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    h.fake.replaceEveryAnswer('brains.list', { items: [], nextCursor: null });
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: 'Leave Acme?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    const refused = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(
      await within(refused).findByRole('combobox', { name: 'Choose an Owner for Handbook' }),
    ).toBeVisible();
    expect(leaveRequests(h.fake)).toHaveLength(1);
  });

  test('each brain you own alone gets a new Owner before you leave: people already in it are promoted, also while the role of someone else changes, and others are added', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK_WITH_PRIYA, ROADMAP]);
    const dialog = await openNewOwners(h);
    expect(await within(dialog).findByText('Brains loaded')).toBeVisible();
    expect(dialog).toHaveAccessibleDescription(
      'First, choose a new Owner for each brain you own alone.',
    );
    const leave = within(dialog).getByRole('button', { name: 'Leave Acme' });
    expect(leave).toBeDisabled();

    await pick(h, dialog, 'Handbook', 'Pri', 'Priya Rao');
    expect(leave).toBeDisabled();
    await pick(h, dialog, 'Roadmap', 'Olu', 'Olu Bello');
    expect(leave).toBeEnabled();
    expect(writesOf(h.fake)).toEqual([]);

    const promoting = h.fake.hold('brains.members.update', { phase: 'request' });
    onTestFinished(promoting.release);
    await h.user.click(leave);
    await promoting.reached;
    seededBrain(h.fake, HANDBOOK).roleRevisions.set('user_other', 42);
    promoting.release();

    await youLeftAcme();
    expect(writesOf(h.fake)).toEqual([
      {
        operation: 'brains.members.update',
        url: '/v1/brains/b0000019-0000-4000-8000-000000000000/members/user_priya',
        body: expect.objectContaining({ role: 'owner' }),
      },
      {
        operation: 'brains.members.add',
        url: '/v1/brains/b000001f-0000-4000-8000-000000000000/members',
        body: expect.objectContaining({ members: [{ userId: 'user_olu', role: 'owner' }] }),
      },
      {
        operation: 'workspaces.leave',
        url: '/v1/workspaces/ws_acme/leave',
        body: undefined,
      },
    ]);
  });

  test('a new Owner is picked among the other members with the arrow keys, from the closed list or with the pointer, never by Enter after erasing a search, and Undo takes a pick back', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    const dialog = await openNewOwners(h);
    expect(await within(dialog).findByText('Brains loaded')).toBeVisible();
    const picker = () =>
      within(dialog).getByRole('combobox', { name: 'Choose an Owner for Handbook' });
    const undo = (name: string) =>
      within(dialog).findByRole('button', { name: `Undo ${name} as the new Owner of Handbook` });
    await h.user.click(picker());
    const offered = (await screen.findAllByRole('option')).map((option) => option.textContent);
    expect(offered).toEqual([
      expect.stringContaining('Olu Bello'),
      expect.stringContaining('Priya Rao'),
    ]);

    await h.user.keyboard('o{Backspace}{Enter}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    expect(leaveButton(dialog)).toBeDisabled();
    expect(picker()).toHaveValue('');

    await h.user.keyboard('o{Backspace}');
    await screen.findByRole('option', { name: /^Priya Rao/ });
    await h.user.keyboard('{ArrowDown}{Enter}');
    expect(await undo('Priya Rao')).toHaveFocus();
    expect(leaveButton(dialog)).toBeEnabled();
    await h.user.keyboard('{Enter}');
    await waitFor(() => expect(picker()).toHaveFocus());
    expect(leaveButton(dialog)).toBeDisabled();

    expect(screen.queryByRole('listbox')).toBeNull();
    await h.user.keyboard('{ArrowDown}');
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /^Olu Bello/ })).toHaveAttribute(
        'data-highlighted',
      ),
    );
    await h.user.keyboard('{Enter}');
    await h.user.click(await undo('Olu Bello'));
    await waitFor(() => expect(picker()).toHaveFocus());

    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    expect(await undo('Olu Bello')).toHaveFocus();
    expect(leaveButton(dialog)).toBeEnabled();
    expect(writesOf(h.fake)).toEqual([]);
  });

  test('a new Owner that could not be made says for which brain and what to do, and nobody leaves: refused, not made, unclear, or the brain gone', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    const dialog = await openNewOwners(h);
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const whileMakingOlu = async (meanwhile: () => void) => {
      const writing = h.fake.hold('brains.members.add', { phase: 'request' });
      onTestFinished(writing.release);
      await h.user.click(leaveButton(dialog));
      await writing.reached;
      meanwhile();
      writing.release();
      await leaveAnswered();
    };

    h.fake.failNext('brains.members.add', { status: 403 });
    await h.user.click(leaveButton(dialog));
    await leaveAnswered();
    await expectDialogSays(
      dialog,
      "Couldn't change the Owner of Handbook. Your access has changed.",
    );

    h.fake.failNext('brains.members.add', { answer: 'none', applied: false });
    await h.user.click(leaveButton(dialog));
    await leaveAnswered();
    await expectDialogSays(
      dialog,
      "Couldn't make Olu Bello an Owner of Handbook. You haven't left. Try again.",
    );

    let restore = () => {};
    onTestFinished(() => restore());
    h.fake.failNext('brains.members.add', { answer: 'none', applied: false });
    await whileMakingOlu(() => {
      restore = h.fake.failEvery('brains.members.list', { status: 503 });
    });
    await expectDialogSays(
      dialog,
      "It isn't clear whether Olu Bello became an Owner of Handbook. You haven't left. Reload the page to check.",
    );
    restore();

    await whileMakingOlu(() => h.fake.brains.delete(HANDBOOK.brainId));
    await expectDialogSays(
      dialog,
      "Couldn't change the Owner of Handbook. Your access has changed.",
    );

    expect(leaveRequests(h.fake)).toHaveLength(0);
    expect(dialog).toBeVisible();
  });
});

describe('recovering an ownership handover', () => {
  test('long workspace names keep the title and both footer actions inside the dialog, and Cancel changes nothing, even with every brain picked', async () => {
    const name = `LongWorkspace${'abcdefghijklmno'.repeat(4)}`;
    const h = mountMembers({ ...HANDING_OVER, name }, [HANDBOOK]);
    await chooseLeave(h.user);
    const dialog = await screen.findByRole('dialog', { name: `You can't leave ${name} yet` });
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const title = within(dialog).getByRole('heading');
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    const leave = within(dialog).getByRole('button', { name: `Leave ${name}` });
    await waitFor(() => {
      const bounds = dialog.getBoundingClientRect();
      expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
      expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
      for (const action of [cancel, leave]) {
        const box = action.getBoundingClientRect();
        expect(box.left).toBeGreaterThanOrEqual(bounds.left);
        expect(box.right).toBeLessThanOrEqual(bounds.right);
        expect(box.top).toBeGreaterThanOrEqual(bounds.top);
        expect(box.bottom).toBeLessThanOrEqual(bounds.bottom);
      }
    });
    await h.user.click(cancel);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writesOf(h.fake)).toEqual([]);
  });

  test('loading people is distinct from an empty directory', async () => {
    const h = mountAccount(HANDING_OVER, [HANDBOOK]);
    const leaveButton = await screen.findByRole('button', { name: 'Leave Acme' });
    const loading = h.fake.hold('workspaces.members.list');
    onTestFinished(loading.release);
    await h.user.click(leaveButton);
    await loading.reached;
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(within(dialog).getByText('Loading people')).toBeVisible();
    expect(
      within(dialog)
        .getAllByRole('status')
        .map((status) => status.textContent),
    ).toContain('Loading people');
    expect(within(dialog).getByRole('button', { name: 'Leave Acme' })).toBeDisabled();
    loading.release();
    await waitFor(() => expect(within(dialog).getByRole('combobox')).toBeEnabled());
  });

  test('from the account page, a failed directory can be retried without losing the Leave dialog, and the picked Owner takes over before you leave', async () => {
    const h = mountAccount(HANDING_OVER, [HANDBOOK]);
    const leaveButton = await screen.findByRole('button', { name: 'Leave Acme' });
    const restore = h.fake.failEvery('workspaces.members.list', { status: 403 });
    onTestFinished(restore);
    await h.user.click(leaveButton);
    const dialog = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      "Couldn't load people.",
    );
    restore();
    await h.user.click(within(dialog).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(within(dialog).getByRole('combobox')).toBeEnabled());
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    expect(writesOf(h.fake)).toEqual([]);
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await youLeftAcme();
    expect(writesOf(h.fake).map(({ operation }) => operation)).toEqual([
      'brains.members.add',
      'workspaces.leave',
    ]);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(h.left).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: ACME.workspaceId }),
      [],
    );
  });

  test('a lost handover answer is settled by the roster and the leave continues, also when a later roster read fails', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    const dialog = await openNewOwners(h);
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const writing = h.fake.hold('brains.members.add', { phase: 'request' });
    onTestFinished(writing.release);
    h.fake.failNext('brains.members.add', { answer: 'none', applied: true });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await writing.reached;
    const settling = h.fake.hold('brains.members.list');
    onTestFinished(settling.release);
    writing.release();
    await settling.reached;
    onTestFinished(h.fake.failEvery('brains.members.list', { status: 503 }));
    settling.release();
    await youLeftAcme();
    expect(leaveRequests(h.fake)).toHaveLength(1);
  });

  test('a handover whose answer was lost is named as saved when the leave is then refused, also when the roster cannot be read again, and the refusal is logged without a reread', async () => {
    const timings = recordedLeaveTimings();
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    const dialog = await openNewOwners(h);
    const disclosure = within(dialog).getByRole('status');
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const writing = h.fake.hold('brains.members.add', { phase: 'request' });
    onTestFinished(writing.release);
    h.fake.failNext('brains.members.add', { answer: 'none', applied: true });
    h.fake.failNext('workspaces.leave', {
      status: 409,
      data: { reason: 'busy', retryable: true },
    });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await writing.reached;
    const settling = h.fake.hold('brains.members.list');
    onTestFinished(settling.release);
    writing.release();
    await settling.reached;
    onTestFinished(h.fake.failEvery('brains.members.list', { status: 503 }));
    settling.release();
    await leaveAnswered();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't leave Acme. Try again.",
    );
    expect(disclosure).toHaveTextContent(
      "New Owners were saved for Handbook. Closing this won't undo those changes.",
    );
    expect(leaveRequests(h.fake)).toHaveLength(1);
    expect(timings()).toEqual([
      {
        event: 'workspace-leave-timing',
        outcome: 'failed',
        failure: 'busy',
        totalMs: expect.any(Number),
        handoverMs: [expect.any(Number)],
        leaveMs: expect.any(Number),
      },
    ]);
  });

  test('an unanswered handover that finds someone else made Owner counts that Owner as the successor, without reporting the chosen Owner as saved', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    const dialog = await openNewOwners(h);
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    const writing = h.fake.hold('brains.members.add', { phase: 'request' });
    onTestFinished(writing.release);
    h.fake.failNext('brains.members.add', { answer: 'none', applied: false });
    h.fake.failNext('workspaces.leave', { status: 503 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await writing.reached;
    makePriyaAnOwner(h.fake, HANDBOOK);
    writing.release();
    await leaveAnswered();
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't leave Acme. Try again.",
    );
    expect(leaveRequests(h.fake)).toHaveLength(1);
    expect(within(dialog).queryByText(/New Owners were saved/)).toBeNull();
    await waitFor(() =>
      expect(
        within(dialog).queryByRole('combobox', { name: 'Choose an Owner for Handbook' }),
      ).toBeNull(),
    );
  });

  test('a brain that gained another Owner since the dialog read it gets no new Owner and counts as handed over, also after another handover fails', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK, ROADMAP]);
    const dialog = await openNewOwners(h);
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    await pick(h, dialog, 'Roadmap', 'Olu', 'Olu Bello');
    makePriyaAnOwner(h.fake, HANDBOOK);
    onTestFinished(h.fake.failEvery('brains.list', { status: 503 }));
    h.fake.failNext('brains.members.add', { status: 503 });

    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await leaveAnswered();

    expect(await within(dialog).findByRole('alert')).toHaveTextContent(
      "Couldn't make Olu Bello an Owner of Roadmap. You haven't left. Try again.",
    );
    expect(
      within(dialog).queryByRole('combobox', { name: 'Choose an Owner for Handbook' }),
    ).toBeNull();
    expect(within(dialog).queryByText('Handbook')).toBeNull();
    expect(within(dialog).queryByText(/New Owners were saved/)).toBeNull();

    await h.user.click(leaveButton(dialog));
    await youLeftAcme();
    expect(writesOf(h.fake).map(({ operation, url }) => `${operation} ${url}`)).toEqual([
      `brains.members.add /v1/brains/${ROADMAP.brainId}/members`,
      `brains.members.add /v1/brains/${ROADMAP.brainId}/members`,
      'workspaces.leave /v1/workspaces/ws_acme/leave',
    ]);
  });

  test('partial handovers are disclosed and a retry only needs what remains: first the other brain, then only the leave', async ({
    signal,
  }) => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK_WITH_PRIYA, ROADMAP]);
    const dialog = await openNewOwners(h);
    await pick(h, dialog, 'Handbook', 'Pri', 'Priya Rao');
    await pick(h, dialog, 'Roadmap', 'Olu', 'Olu Bello');
    const disclosure = within(dialog).getByRole('status');
    expect(disclosure).toBeEmptyDOMElement();
    expect(
      within(
        within(dialog).getByRole('list', { name: "Brains you're the only Owner of" }),
      ).getByText('Handbook'),
    ).toBeVisible();
    h.fake.failNext('brains.members.add', { status: 503 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await leaveAnswered();
    await waitFor(() =>
      expect(disclosure).toHaveTextContent(
        "New Owners were saved for Handbook. Closing this won't undo those changes.",
      ),
    );
    expect(within(dialog).getAllByRole('status')).toContain(disclosure);
    await waitFor(() =>
      expect(
        within(
          within(dialog).getByRole('list', { name: "Brains you're the only Owner of" }),
        ).queryByText('Handbook'),
      ).toBeNull(),
    );
    await dialogStillUnderNotice(dialog, signal);
    h.fake.failNext('workspaces.leave', { status: 503 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await leaveAnswered();
    await waitFor(() =>
      expect(disclosure).toHaveTextContent(
        "New Owners were saved for Handbook and Roadmap. Closing this won't undo those changes.",
      ),
    );
    await dialogStillUnderNotice(dialog, signal);
    await waitFor(() => expect(dialog).toHaveAccessibleName('Leave Acme?'));
    expect(
      within(dialog).queryByRole('list', { name: "Brains you're the only Owner of" }),
    ).toBeNull();
    await dialogStillUnderNotice(dialog, signal);
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await youLeftAcme();
    expect(writesOf(h.fake).map(({ operation }) => operation)).toEqual([
      'brains.members.update',
      'brains.members.add',
      'brains.members.add',
      'workspaces.leave',
      'workspaces.leave',
    ]);
  });

  test('an ineligible person is cleared and must be chosen again', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    const dialog = await openNewOwners(h);
    await pick(h, dialog, 'Handbook', 'Pri', 'Priya Rao');
    h.fake.members.set(
      ACME.workspaceId,
      (h.fake.members.get(ACME.workspaceId) ?? []).filter(
        (member) => member.userId !== 'user_priya',
      ),
    );
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await leaveAnswered();
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Choose someone else.',
    );
    expect(
      within(dialog).getByRole('combobox', { name: 'Choose an Owner for Handbook' }),
    ).toHaveValue('');
    expect(within(dialog).getByRole('button', { name: 'Leave Acme' })).toBeDisabled();
  });
});

describe('where leaving lands', () => {
  test('with the workspace you used last gone, leaving lands at once by the brains you opened most recently, while brain lists are still loading', async () => {
    const ZETA: SettingsApiWorkspaceSeed = { workspaceId: 'ws_zeta', name: 'Zeta', alias: 'zeta' };
    const NOTES: SettingsApiBrainSeed = {
      brainId: 'b000001c-0000-4000-8000-000000000000',
      workspaceId: ZETA.workspaceId,
      name: 'Notes',
      alias: 'notes',
      lastOpenedAt: '2026-11-01T10:00:00.000Z',
    };
    installed = installShellApis({ workspaces: [ACME, DOCS, ZETA], brains: [NOTES] });
    const router = openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    await readShellQuery(shellQueries(SETTINGS_API_ACCOUNT.id).brains(ZETA.workspaceId));
    rememberLastWorkspace(SETTINGS_API_ACCOUNT.id, ACME.workspaceId);
    for (const read of [installed.hold('brains.list'), installed.hold('brains.list')])
      onTestFinished(read.release);
    const lostAccess = everShown('You no longer have access to this workspace', router, '/acme');
    const loading = everShown('Loading', router, '/acme');

    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/zeta'));
    await waitFor(() => expect(router.state.resolvedLocation?.pathname).toBe('/zeta'));
    expect(lostAccess()).toBe(false);
    expect(loading()).toBe(false);
  });
});

describe('the leave dialog follows the workspace while it is open', () => {
  function setRole(fake: SettingsApiFake, workspaceId: string, userId: string, role: string) {
    const members = fake.members.get(workspaceId) ?? [];
    const at = members.findIndex((member) => member.userId === userId);
    members.splice(at, 1, { ...members[at], role } as (typeof members)[number]);
  }

  const refetchWorkspaces = (h: ReturnType<typeof mountMembers>) =>
    h.queries.invalidateQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).workspaces(),
    });

  test('as the only Owner you are told why you cannot leave; once another Owner appears, the refusal says you can leave now and leaves focus where it was until you continue', async () => {
    const h = mountMembers(ONLY_OWNER);
    await chooseLeave(h.user);
    const refusal = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(refusal).toHaveAccessibleDescription(
      "You're the only Owner of Acme. Make someone else an Owner first, then leave.",
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(refusal.contains(document.activeElement)).toBe(true));
    const focused = document.activeElement;
    expect(within(refusal).queryByRole('button', { name: 'Continue to leave' })).toBeNull();

    setRole(h.fake, ONLY_OWNER.workspaceId, 'user_priya', 'owner');
    await refetchWorkspaces(h);

    expect(await within(refusal).findByText('You can leave now.')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: "You can't leave Acme yet" })).toBe(refusal);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Leave' })).toBeNull();
    expect(document.activeElement).toBe(focused);

    await h.user.click(within(refusal).getByRole('button', { name: 'Continue to leave' }));
    const confirmation = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(confirmation).getByRole('button', { name: 'Cancel' }),
      ),
    );
    expect(leaveRequests(h.fake)).toHaveLength(0);
    await h.user.click(within(confirmation).getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(leaveRequests(h.fake)).toHaveLength(1));
  });

  test('while a brain you created is being set up you are told to wait, and once it is ready it asks for a new Owner', async () => {
    const h = mountMembers(HANDING_OVER, [{ ...HANDBOOK, status: 'pending' }]);
    await chooseLeave(h.user);
    const refusal = await screen.findByRole('dialog', {
      name: "You can't leave Acme yet",
      description: "A brain you created is still being set up. Try again once it's ready.",
    });
    expect(within(refusal).queryByRole('combobox')).toBeNull();

    seededBrain(h.fake, HANDBOOK).brain.status = 'ready';
    await h.queries.invalidateQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).brains(ACME.workspaceId),
    });
    await expect
      .element(page.getByRole('combobox', { name: 'Choose an Owner for Handbook' }))
      .toBeVisible();
    expect(leaveRequests(h.fake)).toHaveLength(0);
  });

  test('a leave refused for a brain you started elsewhere says that it is still being set up', async () => {
    const h = mountMembers(HANDING_OVER, [{ ...HANDBOOK, role: 'viewer' }]);
    await chooseLeave(h.user);
    const confirmation = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    const brain = seededBrain(h.fake, HANDBOOK);
    brain.brain.status = 'pending';
    brain.role = 'owner';

    await h.user.click(within(confirmation).getByRole('button', { name: 'Leave' }));

    expect(
      await screen.findByRole('dialog', {
        name: "You can't leave Acme yet",
        description: "A brain you created is still being set up. Try again once it's ready.",
      }),
    ).toBeVisible();
    expect(leaveRequests(h.fake)).toHaveLength(1);
  });

  test('once the other Owner is gone, the confirmation turns into the refusal at once, with no Leave left', async () => {
    const h = mountMembers(CO_OWNER);
    await chooseLeave(h.user);
    const confirmation = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    expect(within(confirmation).getByRole('button', { name: 'Leave' })).toBeTruthy();

    setRole(h.fake, CO_OWNER.workspaceId, 'user_olu', 'admin');
    await refetchWorkspaces(h);

    const refusal = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Leave' })).toBeNull();
    await waitFor(() => expect(refusal.contains(document.activeElement)).toBe(true));
    expect(leaveRequests(h.fake)).toHaveLength(0);
  });

  test('a leave refused because you became the only Owner turns the confirmation into the refusal, and does not offer to leave now from an older row', async () => {
    const h = mountMembers(CO_OWNER);
    await chooseLeave(h.user);
    const confirmation = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    setRole(h.fake, CO_OWNER.workspaceId, 'user_olu', 'admin');
    const restore = h.fake.failEvery('workspaces.list', { status: 503 });
    onTestFinished(restore);

    await h.user.click(within(confirmation).getByRole('button', { name: 'Leave' }));

    const refusal = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(refusal).toHaveAccessibleDescription(
      "You're the only Owner of Acme. Make someone else an Owner first, then leave.",
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(leaveRequests(h.fake)).toHaveLength(1);
    expect(within(refusal).queryByText('You can leave now.')).toBeNull();
    expect(within(refusal).queryByRole('button', { name: 'Continue to leave' })).toBeNull();

    restore();
    const reread = h.fake.requests.length;
    await refetchWorkspaces(h);
    await waitFor(() =>
      expect(
        h.fake.requests.slice(reread).some((request) => request.operation === 'workspaces.list'),
      ).toBe(true),
    );
    expect(refusal).toHaveAccessibleDescription(
      "You're the only Owner of Acme. Make someone else an Owner first, then leave.",
    );
    expect(within(refusal).queryByText('You can leave now.')).toBeNull();
  });

  test('a leave refused while you were briefly the only Owner offers to leave once the workspace is read again, though it reads as it did before', async () => {
    const h = mountMembers(CO_OWNER);
    await chooseLeave(h.user);
    const confirmation = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    setRole(h.fake, CO_OWNER.workspaceId, 'user_olu', 'admin');
    const reread = h.fake.hold('workspaces.list', { phase: 'request' });
    onTestFinished(reread.release);
    await h.user.click(within(confirmation).getByRole('button', { name: 'Leave' }));
    await reread.reached;
    setRole(h.fake, CO_OWNER.workspaceId, 'user_olu', 'owner');
    reread.release();

    const refusal = await screen.findByRole('dialog', { name: "You can't leave Acme yet" });
    expect(await within(refusal).findByText('You can leave now.')).toBeTruthy();
    await h.user.click(within(refusal).getByRole('button', { name: 'Continue to leave' }));
    await h.user.click(
      within(await screen.findByRole('alertdialog', { name: 'Leave Acme?' })).getByRole('button', {
        name: 'Leave',
      }),
    );
    await youLeftAcme();
  });

  test('a workspace-owner refusal after a handover keeps the refusal and says which new Owners were saved', async () => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK]);
    const dialog = await openNewOwners(h);
    await pick(h, dialog, 'Handbook', 'Olu', 'Olu Bello');
    setRole(h.fake, HANDING_OVER.workspaceId, 'user_olu', 'admin');
    const restore = h.fake.failEvery('workspaces.list', { status: 503 });
    onTestFinished(restore);

    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await expect.element(page.getByRole('button', { name: 'Got it' })).toBeVisible();

    const refusal = await screen.findByRole('dialog', {
      name: "You can't leave Acme yet",
      description:
        "You're the only Owner of Acme. Make someone else an Owner first, then leave. New Owners were saved for Handbook. Closing this won't undo those changes.",
    });
    expect(
      within(refusal).getByText(
        exactTextContent(
          "New Owners were saved for Handbook. Closing this won't undo those changes.",
        ),
      ),
    ).toBeVisible();
    expect(within(refusal).queryByRole('combobox')).toBeNull();
    expect(within(refusal).queryByText('You can leave now.')).toBeNull();
    expect(leaveRequests(h.fake)).toHaveLength(1);

    setRole(h.fake, HANDING_OVER.workspaceId, 'user_olu', 'owner');
    restore();
    await refetchWorkspaces(h);
    await h.user.click(await within(refusal).findByRole('button', { name: 'Continue to leave' }));

    expect(
      await screen.findByRole('alertdialog', {
        name: 'Leave Acme?',
        description:
          "You'll lose access to everything in this workspace. New Owners were saved for Handbook. Closing this won't undo those changes.",
      }),
    ).toBeVisible();
  });

  test('a brain a later refusal names again gets its picker back, and leaves once another Owner is listed', async ({
    signal,
  }) => {
    const h = mountMembers(HANDING_OVER, [HANDBOOK_WITH_PRIYA, ROADMAP]);
    const dialog = await openNewOwners(h);
    const disclosure = within(dialog).getByRole('status');
    await pick(h, dialog, 'Handbook', 'Pri', 'Priya Rao');
    await pick(h, dialog, 'Roadmap', 'Olu', 'Olu Bello');
    h.fake.failNext('brains.members.add', { status: 503 });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await leaveAnswered();
    await waitFor(() =>
      expect(disclosure).toHaveTextContent(
        "New Owners were saved for Handbook. Closing this won't undo those changes.",
      ),
    );
    await waitFor(() =>
      expect(
        within(dialog).queryByRole('combobox', { name: 'Choose an Owner for Handbook' }),
      ).toBeNull(),
    );
    await dialogStillUnderNotice(dialog, signal);
    const handbook = seededBrain(h.fake, HANDBOOK);
    const setPriya = (role: 'editor' | 'owner') => {
      handbook.people = handbook.people.map((person) =>
        person.userId === 'user_priya' ? { ...person, role } : person,
      );
    };
    setPriya('editor');
    const listUnread = h.fake.failEvery('brains.list', { status: 503 });
    onTestFinished(listUnread);
    const listReads = () =>
      h.fake.requests.filter((request) => request.operation === 'brains.list').length;
    const before = listReads();

    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await leaveAnswered();

    expect(
      await within(dialog).findByRole('combobox', { name: 'Choose an Owner for Handbook' }),
    ).toBeVisible();
    expect(leaveRequests(h.fake)).toHaveLength(1);
    await waitFor(() => expect(listReads()).toBeGreaterThan(before));

    listUnread();
    setPriya('owner');
    await h.queries.invalidateQueries({
      queryKey: settingsKeys(SETTINGS_API_ACCOUNT.id).brains(ACME.workspaceId),
    });
    await refetchWorkspaces(h);

    await waitFor(() => expect(dialog).toHaveAccessibleName('Leave Acme?'));
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave Acme' }));
    await youLeftAcme();
  });
});

describe('an unanswered leave from the Members page', () => {
  test('cannot confirm departure when an unfamiliar workspace still has the same ID, and logs that it failed with the time spent checking', async () => {
    installed = installShellApis({ workspaces: [ACME, DOCS] });
    const timings = recordedLeaveTimings();
    openAddress('/acme/~/settings/members');
    await chooseLeave(userEvent);
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    installed.failNext('workspaces.leave', { answer: 'none', applied: false });
    installed.replaceEveryAnswer('workspaces.list', {
      items: [{ id: ACME.workspaceId, kind: 'enterprise', name: 'Acme', alias: 'acme' }],
      nextCursor: null,
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await within(dialog).findByText(
      "It isn't clear whether you left this workspace. Reload the page to check.",
    );
    expect(leaveRequests(installed)).toHaveLength(1);
    expect(timings()).toEqual([
      {
        event: 'workspace-leave-timing',
        outcome: 'failed',
        failure: 'unanswered',
        totalMs: expect.any(Number),
        handoverMs: [],
        leaveMs: expect.any(Number),
        rereadMs: expect.any(Number),
      },
    ]);
  });

  test.each([
    { workspaces: [ACME, DOCS], landing: '/docs' },
    { workspaces: [ACME], landing: '/~/account/workspaces' },
  ])(
    'that applied takes you to $landing beside an unfamiliar workspace',
    async ({ workspaces, landing }) => {
      installed = installShellApis({ workspaces });
      const router = openAddress('/acme/~/settings/members');
      await chooseLeave(userEvent);
      const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
      installed.failNext('workspaces.leave', { answer: 'none', applied: true });
      installed.replaceEveryAnswer('workspaces.list', {
        items: [
          ...installed.workspaces.filter(({ id }) => id !== ACME.workspaceId),
          { id: 'ws_lab', kind: 'enterprise', name: 'Design lab', alias: 'lab' },
        ],
        nextCursor: null,
      });

      await userEvent.click(within(dialog).getByRole('button', { name: 'Leave' }));

      await waitFor(() => expect(router.state.location.pathname).toBe(landing));
      await waitFor(() => expect(screen.getByRole('heading', { level: 1 })).toHaveFocus());
      expect(screen.queryByText(/You no longer have access/)).toBeNull();
      expect(leaveRequests(installed)).toHaveLength(1);
    },
  );
});

describe('focus once the row you acted on is gone', () => {
  test('removing a member moves focus to the Members search box', async () => {
    const h = mountMembers({
      ...CO_OWNER,
      members: [ME_AS('owner'), person('user_priya', 'Priya Rao', 'member')],
    });
    const trigger = await screen.findByRole('button', { name: 'More actions for Priya Rao' });
    await h.user.click(trigger);
    await h.user.click(await screen.findByRole('menuitem', { name: 'Remove from workspace' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Remove Priya Rao from Acme?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    await waitFor(() =>
      expect(
        within(screen.getByRole('table', { name: 'Members' }))
          .getByText('Priya Rao')
          .closest('tr')?.textContent,
      ).toContain('Deactivated'),
    );
    expect(trigger).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('searchbox', { name: 'Find a member' })).toHaveFocus(),
    );
  });

  test('leaving from the account page moves focus into the named workspace list, onto its first row', async () => {
    const h = mountSettingsSection(
      ({ host }) => (
        <AccountWorkspacesSection
          host={host}
          scope={{ layer: 'account', accountId: SETTINGS_API_ACCOUNT.id }}
          left={() => undefined}
        />
      ),
      { workspaces: [ACME, DOCS] },
    );
    await h.user.click(await screen.findByRole('button', { name: 'Leave Acme' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Leave Acme?' });
    await h.user.click(within(dialog).getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Acme' })).toBeNull());
    await waitFor(() =>
      expect(
        within(screen.getByRole('group', { name: 'Your workspaces' })).getByRole('button', {
          name: 'Leave Docs',
        }),
      ).toHaveFocus(),
    );
  });
});
