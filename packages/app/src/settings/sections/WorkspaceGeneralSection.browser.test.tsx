import { useQuery } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { shellQueries } from '@/cloud-web/shell-data';
import { Button } from '@/components/ui/base-button';
import { shownNoticeCards, shownNotices } from '@/components/ui/base-toast.test-helper';
import { pageCloudServer } from '@/lib/data/clients/web-clients';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import type { SettingsLayerScope } from '@/lib/data/settings-keys';
import {
  mountSettingsSection,
  type SettingsSectionHarness,
} from '@/lib/data/settings-section-harness.test-helper';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import {
  colorContrastOf,
  parkPointerInCorner,
  THEMES,
} from '../../../tests/foundation/color-contrast.test-helper';
import { reduceMotionInThisFile } from '../../../tests/foundation/preferred-motion.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { WorkspaceGeneralSection } from './WorkspaceGeneralSection';

reduceMotionInThisFile();

const ACME: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
};
const GLOBEX: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_globex',
  name: 'Globex',
  alias: 'globex',
  role: 'member',
};
const INITECH: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_initech',
  name: 'Initech',
  alias: 'initech',
  role: 'owner',
};

const SCOPE: SettingsLayerScope<'workspace'> = {
  layer: 'workspace',
  accountId: SETTINGS_API_ACCOUNT.id,
  workspaceId: ACME.workspaceId,
};

const ORIGIN = pageCloudServer();
const TRIAL_END = '2027-01-01T12:00:00.000Z';
const DURING_TRIAL = Date.parse('2026-11-02T09:30:00.000Z');

function ShellWorkspaceNames() {
  const workspaces = useQuery(shellQueries(SETTINGS_API_ACCOUNT.id).workspaces());
  return (
    <ul aria-label="Shell workspaces">
      {workspaces.data?.items.map((workspace) => (
        <li key={workspace.id}>{workspace.name}</li>
      ))}
    </ul>
  );
}

function mountWorkspaceGeneral({
  acme = ACME,
  shellList = false,
  billing,
}: {
  readonly acme?: SettingsApiWorkspaceSeed;
  readonly shellList?: boolean;
  readonly billing?: { readonly configured: boolean | undefined };
} = {}) {
  return mountSettingsSection(
    ({ host }) => (
      <>
        <WorkspaceGeneralSection
          host={host}
          scope={SCOPE}
          location="Acme"
          open={() => undefined}
          deleted={() => undefined}
          unavailable={({ retry }) => (
            <div role="alert">
              unavailable
              <Button onClick={retry}>Retry</Button>
            </div>
          )}
          billing={
            billing === undefined
              ? undefined
              : {
                  configured: billing.configured,
                  link: <a href="/acme/~/settings/billing">Billing</a>,
                }
          }
        />
        {shellList ? <ShellWorkspaceNames /> : null}
      </>
    ),
    { workspaces: [acme, GLOBEX] },
  );
}

interface ShownWorkspace {
  current(): SettingsApiWorkspaceSeed | null;
  show(workspace: SettingsApiWorkspaceSeed | null): void;
  subscribe(listener: () => void): () => void;
}

function shownWorkspace(initial: SettingsApiWorkspaceSeed): ShownWorkspace {
  let shown: SettingsApiWorkspaceSeed | null = initial;
  const listeners = new Set<() => void>();
  return {
    current: () => shown,
    show: (workspace) => {
      act(() => {
        shown = workspace;
        for (const listener of listeners) listener();
      });
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

function ShownWorkspaceGeneral({
  host,
  shown,
}: {
  readonly host: SettingsSectionHarness['host'];
  readonly shown: ShownWorkspace;
}) {
  const workspace = useSyncExternalStore(shown.subscribe, shown.current);
  if (workspace === null) return null;
  return (
    <WorkspaceGeneralSection
      host={host}
      scope={{
        layer: 'workspace',
        accountId: SETTINGS_API_ACCOUNT.id,
        workspaceId: workspace.workspaceId,
      }}
      location={workspace.name}
      open={() => undefined}
      deleted={() => undefined}
      unavailable={() => <div role="alert">unavailable</div>}
    />
  );
}

function mountShownWorkspaceGeneral(shown: ShownWorkspace) {
  return mountSettingsSection(({ host }) => <ShownWorkspaceGeneral host={host} shown={shown} />, {
    workspaces: [ACME, INITECH],
  });
}

function renamesTo(fake: SettingsApiFake) {
  return fake.requests
    .filter((request) => request.operation === 'workspaces.update')
    .map((request) => ({ workspaceId: request.params.workspaceId, body: request.body }));
}

function renames(fake: SettingsApiFake) {
  return renamesTo(fake).map((rename) => rename.body);
}

function details(): HTMLElement {
  return screen.getByRole('region', { name: 'Workspace details' });
}

function editButton(): Promise<HTMLElement> {
  return screen.findByRole('button', { name: 'Edit name' });
}

function editor(): HTMLElement {
  return screen.getByRole('dialog', { name: 'Edit name' });
}

async function openEditor(h: SettingsSectionHarness): Promise<HTMLInputElement> {
  await h.user.click(await editButton());
  const field = await screen.findByRole('textbox', { name: 'Name' });
  if (!(field instanceof HTMLInputElement)) throw new Error('the Name field is not an input');
  return field;
}

async function editorClosed() {
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit name' })).toBeNull());
}

async function save(h: SettingsSectionHarness) {
  await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
  await h.settled();
}

async function rename(h: SettingsSectionHarness, to: string) {
  const field = await openEditor(h);
  await h.user.fill(field, to);
  await save(h);
  return field;
}

function notices(): { readonly title: string; readonly description: string | null }[] {
  return shownNotices().map(({ title, description }) => ({ title: title ?? '', description }));
}

describe('Workspace details', () => {
  test("an owner's rename in the dialog sends only the name, shows it in the row, confirms it, and the shell's list catches up", async () => {
    const h = mountWorkspaceGeneral({ shellList: true });
    await editButton();
    expect(within(details()).getByText('Acme')).toBeVisible();
    expect(within(details()).queryByRole('textbox')).toBeNull();
    expect(within(details()).queryByRole('button', { name: 'Save' })).toBeNull();

    const field = await openEditor(h);
    expect(field.value).toBe('Acme');
    await h.user.fill(field, '  Acme Labs ');
    await h.user.keyboard('{Enter}');
    await h.settled();
    await editorClosed();

    expect(renames(h.fake)).toEqual([{ name: 'Acme Labs' }]);
    expect(within(details()).getByText('Acme Labs')).toBeVisible();
    expect(await screen.findByText('Name set to Acme Labs')).toBeVisible();
    await vi.waitFor(() =>
      expect(screen.getByRole('list', { name: 'Shell workspaces' }).textContent).toContain(
        'Acme Labs',
      ),
    );
    expect(h.fake.workspaces.find((entry) => entry.id === ACME.workspaceId)?.name).toBe(
      'Acme Labs',
    );
  });

  test("an owner's description shows under its label and is sent trimmed without the name, and a save that applied but went unanswered is confirmed by its re-read", async () => {
    const h = mountWorkspaceGeneral();
    h.fake.failNext('workspaces.update', { answer: 'none', applied: true });
    const edit = await screen.findByRole('button', { name: 'Edit description' });
    expect(edit).toHaveAccessibleDescription('No description');

    await h.user.click(edit);
    const field = await within(
      await screen.findByRole('dialog', { name: 'Edit description' }),
    ).findByRole('textbox', { name: /^Description/ });
    if (!(field instanceof HTMLTextAreaElement))
      throw new Error('the Description field is not a text area');
    expect(field.value).toBe('');
    await h.user.fill(field, '  Product, design and engineering notes ');
    await h.user.click(
      within(screen.getByRole('dialog', { name: 'Edit description' })).getByRole('button', {
        name: 'Save',
      }),
    );
    await h.settled();
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Edit description' })).toBeNull(),
    );

    expect(renames(h.fake)).toEqual([{ description: 'Product, design and engineering notes' }]);
    expect(screen.getByRole('button', { name: 'Edit description' })).toHaveAccessibleDescription(
      'Product, design and engineering notes',
    );
    expect(within(details()).getByText('Acme')).toBeVisible();
    expect(await screen.findByText('Description saved')).toBeVisible();
    expect(h.fake.workspaces.find((entry) => entry.id === ACME.workspaceId)?.description).toBe(
      'Product, design and engineering notes',
    );
  });

  test('a blank name shows the name rule on the field and sends nothing', async () => {
    const h = mountWorkspaceGeneral();
    const field = await openEditor(h);
    expect(field).toHaveAttribute('aria-required', 'true');
    await h.user.clear(field);
    await save(h);
    expect(within(editor()).getByText('Enter a workspace name.')).toBeVisible();
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(renames(h.fake)).toEqual([]);
  });

  test('a refused rename closes at once, then shows the name the workspace had and says in one notice that the caller may not change the details', async () => {
    const h = mountWorkspaceGeneral();
    h.fake.failNext('workspaces.update', { status: 403 });
    await rename(h, 'Acme Labs');
    await editorClosed();
    await vi.waitFor(() =>
      expect(notices()).toEqual([
        {
          title: 'Not saved',
          description: "Name: You don't have permission to change this workspace's details.",
        },
      ]),
    );
    expect(within(details()).getByText('Acme')).toBeVisible();
    expect(renames(h.fake)).toEqual([{ name: 'Acme Labs' }]);
  });

  test('an unanswered rename closes at once and shows the name the workspace had while a read is out, then the read that shows it applied confirms it in the notice that asked to check', async () => {
    const h = mountWorkspaceGeneral();
    await editButton();
    h.fake.failNext('workspaces.update', { answer: 'none', applied: true });
    const confirming = h.fake.hold('workspaces.list', { phase: 'request' });
    const laterRead = h.fake.hold('workspaces.list', { phase: 'request' });
    h.fake.failNext('workspaces.list', { answer: 'none', applied: false });
    await h.user.fill(await openEditor(h), 'Acme Labs');
    await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
    await editorClosed();
    await confirming.reached;
    confirming.release();
    await laterRead.reached;
    await vi.waitFor(() =>
      expect(notices()).toEqual([
        {
          title: 'There was a problem',
          description: "Name: Couldn't confirm the change. Check the name before trying again.",
        },
      ]),
    );
    expect(within(details()).getByText('Acme')).toBeVisible();
    const original = shownNoticeCards();

    laterRead.release();
    await vi.waitFor(() => expect(within(details()).getByText('Acme Labs')).toBeVisible());
    await h.settled();
    expect(await screen.findByText('Name set to Acme Labs')).toBeVisible();
    expect(shownNoticeCards()).toEqual(original);
    expect(renames(h.fake)).toEqual([{ name: 'Acme Labs' }]);
  });

  test('the URL row shows the workspace address with the support line, and copies it', async () => {
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const h = mountWorkspaceGeneral();
    await editButton();
    expect(within(details()).getByText(`${new URL(ORIGIN).host}/`)).toBeVisible();
    expect(within(details()).getByText('acme')).toBeVisible();
    expect(within(details()).getByText(/To change it, contact/).textContent).toBe(
      'To change it, contact support@openknowledge.com',
    );
    const email = new URL(
      within(details())
        .getByRole('link', { name: 'support@openknowledge.com' })
        .getAttribute('href') ?? '',
    );
    expect(email.protocol).toBe('mailto:');
    expect(email.pathname).toBe('support@openknowledge.com');
    expect(email.searchParams.get('subject')).toBe('Change the URL of the workspace Acme');
    expect(email.searchParams.get('body')).toBe(
      `Please change the URL of the workspace Acme from ${ORIGIN}/acme to: `,
    );
    expect(screen.queryByRole('region', { name: 'Addresses' })).toBeNull();
    await h.user.click(within(details()).getByRole('button', { name: 'Copy workspace URL' }));
    await vi.waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith(`${ORIGIN}/acme`));
  });

  test('an open edit in one workspace closes when the section moves to another, which shows its own name, and nothing is sent', async () => {
    const shown = shownWorkspace(ACME);
    const h = mountShownWorkspaceGeneral(shown);
    await h.user.fill(await openEditor(h), 'Acme Labs');

    shown.show(INITECH);
    await editorClosed();
    expect(within(details()).getByText('Initech')).toBeVisible();
    expect((await openEditor(h)).value).toBe('Initech');

    shown.show(null);
    await h.settled();
    expect(renamesTo(h.fake)).toEqual([]);
  });

  test('a rename shows in the row while it is sent, and one that fails after the section moved to another workspace shows the app-wide notice naming the first, and the other workspace keeps its own name', async () => {
    const shown = shownWorkspace(ACME);
    const h = mountShownWorkspaceGeneral(shown);
    h.fake.failNext('workspaces.update', { status: 503 });
    const answer = h.fake.hold('workspaces.update');
    const field = await openEditor(h);
    await h.user.fill(field, 'Acme Labs');
    await h.user.click(within(editor()).getByRole('button', { name: 'Save' }));
    await answer.reached;
    await editorClosed();
    expect(within(details()).getByText('Acme Labs')).toBeVisible();

    shown.show(INITECH);
    answer.release();
    await h.settled();
    expect(await screen.findByText('Name in Acme')).toBeTruthy();
    expect(within(details()).getByText('Initech')).toBeVisible();
    expect(renamesTo(h.fake)).toEqual([
      { workspaceId: ACME.workspaceId, body: { name: 'Acme Labs' } },
    ]);
  });
});

describe('Plan', () => {
  test('the row names the plan, says where it stands under the name, and links to Billing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: DURING_TRIAL });
    mountWorkspaceGeneral({
      acme: {
        ...ACME,
        plan: {
          id: PLAN_IDS.teamsPro,
          name: 'Teams Pro',
          trial: { status: 'active', endsAt: TRIAL_END },
        },
      },
      billing: { configured: true },
    });
    const plan = await screen.findByRole('region', { name: 'Plan' });
    expect(await within(plan).findByText('Free trial until January 1, 2027')).toBeVisible();
    expect(within(plan).getByText('Teams Pro')).toBeVisible();
    expect(within(plan).getByRole('link', { name: 'Billing' })).toHaveAttribute(
      'href',
      '/acme/~/settings/billing',
    );
    expect(details().textContent).not.toContain('Teams Pro');
  });

  test('without billing the row hides a live trial and shows only the plan name', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['Date'], now: DURING_TRIAL });
    mountWorkspaceGeneral({
      acme: {
        ...ACME,
        plan: {
          id: PLAN_IDS.teamsPro,
          name: 'Teams Pro',
          trial: { status: 'active', endsAt: TRIAL_END },
        },
      },
      billing: { configured: false },
    });
    const plan = await screen.findByRole('region', { name: 'Plan' });
    expect(within(plan).getByText('Teams Pro')).toBeVisible();
    expect(within(plan).queryByRole('link')).toBeNull();
    expect(plan.textContent).not.toContain('trial');
  });
});

describe('Workspace General in the default themes', () => {
  test.each(THEMES)(
    'every word of the details and the plan reads at AA contrast in the %s theme',
    async (theme) => {
      localStorage.setItem('ok-theme-v1', theme);
      const h = mountWorkspaceGeneral();
      await editButton();
      await vi.waitFor(() => expect(document.documentElement.classList.contains(theme)).toBe(true));
      expect(document.documentElement.classList.contains('dark')).toBe(theme === 'dark');
      const page = details().parentElement;
      if (page === null) throw new Error('the sections have no container');
      await parkPointerInCorner(h.user);
      expect(page.querySelector(':hover')).toBeNull();
      await settleAnimations();

      const report = await colorContrastOf(page);

      const evidence = JSON.stringify(report);
      expect(report.checked, evidence).toEqual(
        expect.arrayContaining([
          expect.stringContaining('>Workspace details<'),
          expect.stringContaining('>Acme<'),
          expect.stringContaining('>URL<'),
          expect.stringMatching(/^<a\b.*href="mailto:support@/),
          expect.stringContaining('>Teams Pro<'),
        ]),
      );
      expect(report.failing, evidence).toEqual([]);
      expect(report.undetermined, evidence).toEqual([]);
    },
  );
});

test.each([
  ['owner', true],
  ['admin', false],
  ['member', false],
] as const)('a team %s is offered Delete workspace: %s', async (role, offered) => {
  const h = mountWorkspaceGeneral({ acme: { ...ACME, role, kind: 'team' } });
  await screen.findByRole('region', { name: 'Plan' });
  await vi.waitFor(() => expect(h.queries.isFetching()).toBe(0));
  expect(screen.queryByRole('button', { name: 'Delete workspace' }) !== null).toBe(offered);
});
