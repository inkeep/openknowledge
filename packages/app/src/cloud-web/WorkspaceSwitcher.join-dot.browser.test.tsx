import { PAGE_LIMIT_MAX } from '@inkeep/openknowledge-core/public-api';
import type { QueryKey } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { retryReadsAtOnce } from '@/lib/data/retry-reads-at-once.test-helper';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOptions,
} from '@/lib/data/settings-api.test-helper';
import { browserHistoryAt, cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { shellQueries } from './shell-data';
import { INVITATION_TO_NORTHWIND } from './workspace-join.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const CORP = {
  id: 'ws_corp',
  name: 'Corp',
  alias: 'corp',
  domain: 'example.com',
};
const MORE_THAN_A_PAGE = Array.from({ length: PAGE_LIMIT_MAX + 1 }, (_, index) => ({
  ...CORP,
  id: `ws_corp_${index}`,
  alias: `corp-${index}`,
}));
const INVITATION_TO_ACME = {
  ...INVITATION_TO_NORTHWIND,
  id: 'inv-ws_acme',
  workspaceId: ACME.workspaceId,
  workspaceAlias: ACME.alias,
  workspaceName: ACME.name,
  member: true,
};

function dotOn(element: HTMLElement): HTMLElement | null {
  return element.querySelector<HTMLElement>('[data-slot="avatar-badge"]');
}

async function openAcme(options: SettingsApiOptions, prepare?: (fake: SettingsApiFake) => void) {
  const shell = renderCloudWebAt(
    '/acme',
    { workspaces: [ACME], brains: [], ...options },
    undefined,
    prepare,
    { history: browserHistoryAt('/acme') },
  );
  await shell.shownAt('/acme');
  return shell;
}

const observersNotified = () => act(() => new Promise<void>((done) => setTimeout(done, 0)));

async function openedJoinRow() {
  await userEvent.click(page.getByRole('button', { name: /^Workspace: Acme\. / }));
  const switcher = await screen.findByRole('menu', { name: 'Switch workspace' });
  return await within(switcher).findByRole('menuitem', {
    name: /^(Join or create|Create) workspace/,
  });
}

test.each([
  {
    how: 'by company domain or invitation, past the first page,',
    open: { companyWorkspaces: MORE_THAN_A_PAGE, invitationsForYou: [INVITATION_TO_NORTHWIND] },
    count: MORE_THAN_A_PAGE.length + 1,
  },
  {
    how: 'by invitation, beside one to your own workspace,',
    open: { invitationsForYou: [INVITATION_TO_NORTHWIND, INVITATION_TO_ACME] },
    count: 1,
  },
])(
  'every workspace open to join $how is counted on the Join row, which has a dot like the closed switcher, with nothing unread',
  async ({ open, count }) => {
    await openAcme(open);

    const trigger = await screen.findByRole('button', {
      name: 'Workspace: Acme. Workspaces are available to join. Switch workspace',
    });
    expect(dotOn(trigger)).not.toBeNull();

    const join = await openedJoinRow();
    await waitFor(() =>
      expect(join).toHaveAccessibleName(`Join or create workspace ${count} available`),
    );
    expect(dotOn(join)).not.toBeNull();
  },
);

test('with no invitation but one to your own workspace and nothing unread, neither the switcher nor its Create row shows a dot', async () => {
  await openAcme({ invitationsForYou: [INVITATION_TO_ACME] });

  const trigger = await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' });
  const create = await openedJoinRow();
  await waitFor(() => expect(create).toHaveAccessibleName('Create workspace'));

  expect(dotOn(create)).toBeNull();
  expect(trigger).toHaveAccessibleName('Workspace: Acme. Switch workspace');
  expect(dotOn(trigger)).toBeNull();
});

const asksForWorkspaceInvitations = (request: SettingsApiFake['requests'][number]) =>
  request.params.kind === 'workspace';

test('while the check for invitations is out, and after it fails, the row offers joining with no count of what the other check found', async () => {
  retryReadsAtOnce();
  let release = () => {};
  await openAcme({ companyWorkspaces: [CORP] }, (fake) => {
    release = fake.hold('me.invitations.list', { only: asksForWorkspaceInvitations }).release;
    fake.failEvery('me.invitations.list', { status: 503 }, asksForWorkspaceInvitations);
  });
  onTestFinished(() => release());
  const { companyWorkspaces, invitationsForYou } = shellQueries(SETTINGS_API_ACCOUNT.id);
  const statusOf = ({ queryKey }: { readonly queryKey: QueryKey }) =>
    queryClient.getQueryState(queryKey)?.status;
  const row = await openedJoinRow();

  await waitFor(() => expect(statusOf(companyWorkspaces())).toBe('success'));
  await observersNotified();
  expect(statusOf(invitationsForYou())).toBe('pending');
  expect(row).toHaveAccessibleName('Join or create workspace');

  release();
  await waitFor(() => expect(statusOf(invitationsForYou())).toBe('error'));
  await observersNotified();
  expect(row).toHaveAccessibleName('Join or create workspace');
  expect(screen.getByRole('button', { name: /^Workspace: Acme\. / })).toHaveAccessibleName(
    'Workspace: Acme. Switch workspace',
  );
});

const step = {
  join: page.getByRole('heading', { name: 'Workspaces you can join' }),
  create: page.getByRole('radiogroup', { name: 'Workspace type' }),
};

test('Join or create workspace opens setup, whose steps follow Back and keep what a link to setup asked for', async () => {
  const { router, shownAt } = await openAcme({
    workspaces: [{ ...ACME, kind: 'personal', role: 'owner' }],
    companyWorkspaces: [CORP],
  });
  const createNew = page.getByRole('button', { name: 'Create new workspace' });

  await userEvent.click(await openedJoinRow());
  await shownAt('/setup');
  await expect.element(step.join).toBeVisible();
  await expect
    .element(page.getByRole('menu', { name: 'Switch workspace' }))
    .not.toBeInTheDocument();
  await createNew.click();
  await expect.element(step.create).toBeVisible();
  expect(location.search).toBe('?step=create');
  router.history.back();
  await expect.element(step.join).toBeVisible();
  expect(location.search).toBe('');

  router.history.push('/acme/~/settings/members');
  await page.getByRole('link', { name: 'Create a Team workspace' }).click();
  await createNew.click();
  await expect.element(page.getByRole('radio', { name: /^Team/ })).toBeChecked();
  expect(location.search).toBe('?start=team&step=create');
  await page.getByRole('button', { name: 'Join an existing workspace instead' }).click();
  await expect.element(step.join).toBeVisible();
  expect(location.search).toBe('?start=team');

  router.history.push('/setup?notice=invitation-ended');
  await createNew.click();
  await expect.element(step.create).toBeVisible();
  expect(location.search).toBe('?notice=invitation-ended&step=create');
  await page.getByRole('button', { name: 'Join an existing workspace instead' }).click();
  await expect.element(step.join).toBeVisible();
  expect(location.search).toBe('?notice=invitation-ended');
});
