import {
  type PublicApiOutputs,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import type { SignInAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { switchBrainScope } from '@/lib/brain-scope';
import { hasAccountSessionEnded } from '@/lib/brain-session-ended';
import type { LocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import type { DesktopBridgeStandInAnswers } from '@/lib/desktop-bridge-stand-in.test-helper';
import { resetPageAccountForTests } from '@/lib/page-account';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { NORTHWIND_SHARED_FILE } from '../workspace-join.test-helper';
import { DESKTOP_CLOUD_SERVER, openDesktopWindow } from './desktop-window.test-helper';

const ADA = 'usr_ada';
const GRACE = 'usr_grace';
const MEMBER_ANSWER = workspaceCapabilities(
  workspaceCapabilityInputs({
    permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
  }),
).capabilities;
const WORKSPACE: PublicApiOutputs['workspaces']['get'] = {
  id: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  description: '',
  role: 'member',
  kind: 'team',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  plan: TEAMS_PRO_PLAN,
  trial: null,
  billing: null,
  basePlanId: null,
  capabilities: { ...MEMBER_ANSWER, leave: { allowed: true, reasons: [] } },
};

afterEach(() => {
  cleanup();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
  resetPageAccountForTests();
});

interface ThisComputer {
  signedIn: string | null;
  accountCreatedAt: string;
}

function answerThisComputer(endpoint: LocalEndpointStandIn, computer: ThisComputer): void {
  const whileSignedIn =
    <T,>(answer: (accountId: string) => T) =>
    () =>
      computer.signedIn === null ? endpoint.stateAnswer('signed_out') : answer(computer.signedIn);
  endpoint.answerLocal('account.get', () =>
    computer.signedIn === null
      ? { kind: 'signed_out', cloudOrigin: DESKTOP_CLOUD_SERVER }
      : {
          kind: 'signed_in',
          cloudOrigin: DESKTOP_CLOUD_SERVER,
          accountId: computer.signedIn,
          email: null,
          saved: true,
        },
  );
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud(
    'me.get',
    whileSignedIn((accountId) => ({
      id: accountId,
      email: `${accountId}@example.com`,
      name: accountId,
      image: null,
      imageSource: null,
      createdAt: computer.accountCreatedAt,
      companyDomain: null,
      deactivatedAt: null,
    })),
  );
  endpoint.answerCloud(
    'workspaces.list',
    whileSignedIn(() => ({ items: [WORKSPACE], nextCursor: null })),
  );
  endpoint.answerCloud(
    'workspaces.get',
    whileSignedIn(() => WORKSPACE),
  );
  endpoint.answerCloud(
    'workspaces.members.list',
    whileSignedIn(() => ({ items: [], nextCursor: null })),
  );
  endpoint.answerCloud(
    'workspaces.brains.list',
    whileSignedIn(() => ({ items: [], nextCursor: null })),
  );
  endpoint.answerCloud(
    'brains.list',
    whileSignedIn(() => ({ items: [], nextCursor: null })),
  );
  for (const operation of [
    'me.sharedDocuments.list',
    'me.invitations.list',
    'me.joinableWorkspaces.list',
    'me.notifications.list',
    'me.settings.themes.list',
    'plans.list',
    'trialOffers.list',
  ] as const)
    endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
}

async function signedOutElsewhere(
  place: string,
  answers: DesktopBridgeStandInAnswers = {},
): Promise<{ readonly computer: ThisComputer; readonly endpoint: LocalEndpointStandIn }> {
  const computer: ThisComputer = { signedIn: ADA, accountCreatedAt: '2026-01-01T00:00:00.000Z' };
  const opened = await openDesktopWindow({
    windowKind: 'main',
    startAddress: place,
    answers,
    prepare: (endpoint) => answerThisComputer(endpoint, computer),
  });
  await opened.shownAt(place);
  (await screen.findByRole('heading', { level: 1 })).focus();
  await act(async () => {
    computer.signedIn = null;
    opened.endpoint.sendEvent('account');
  });
  await expect.poll(hasAccountSessionEnded).toBe(true);
  return { computer, endpoint: opened.endpoint };
}

test.each(['/acme/', '/this-device/'])(
  'a window left signed out at %s loads again at its own address, with nothing clicked, when the same account signs in from elsewhere',
  async (place) => {
    const { computer, endpoint } = await signedOutElsewhere(place);
    const navigations = catchPageNavigations();

    computer.signedIn = ADA;
    endpoint.sendEvent('account');

    await expect
      .poll(() => navigations)
      .toEqual([{ navigationType: 'reload', url: new URL(place, window.location.origin).href }]);
  },
);

test.each(['/acme/', '/acme/~/settings/members'])(
  'a window whose session ends elsewhere at %s offers sign-in there, and signing in loads it again at its own address, even with no brains on this computer',
  async (place) => {
    await signedOutElsewhere(place, {
      signIn: async () => ({ kind: 'signed-in', replacedOtherTerminalAccount: false }),
    });
    const navigations = catchPageNavigations();

    expect(await screen.findByRole('heading', { name: "You're signed out" })).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await expect
      .poll(() => navigations)
      .toEqual([{ navigationType: 'reload', url: new URL(place, window.location.origin).href }]);
  },
);

test('when the session ends with focus on a workspace page, focus moves to the page that says so', async () => {
  await signedOutElsewhere('/acme/~/settings/members');

  const heading = await screen.findByRole('heading', { name: "You're signed out" });
  await expect.poll(() => document.activeElement).toBe(heading);
});

test("search and its shortcut still find this device's settings on This Mac's Home after the session ends", async () => {
  await signedOutElsewhere('/this-device/');
  const bar = page.getByRole('banner', { name: 'Application', exact: true });
  const search = page.getByRole('combobox', { name: 'Search' });

  await bar.getByRole('button', { name: 'Search', exact: true }).click();
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  await expect.element(search).not.toBeInTheDocument();
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  await expect.element(search).toHaveFocus();
  await userEvent.keyboard('spelling');

  await expect.element(page.getByRole('option', { name: 'Spelling This Mac' })).toBeVisible();
});

test("search on a workspace's page finds this device's settings but not the workspace's after the session ends", async () => {
  await signedOutElsewhere('/acme/');
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
  const search = page.getByRole('combobox', { name: 'Search' });

  await search.fill('spelling');
  await expect.element(page.getByRole('option', { name: 'Spelling This Mac' })).toBeVisible();
  await search.fill('storage');

  await expect.element(page.getByText('No matches.', { exact: true })).toBeVisible();
});

test('a window waiting for its own sign-in lands where its sign-in takes it, even when the account signal is read first', async () => {
  const answer = Promise.withResolvers<SignInAnswer>();
  const { computer, endpoint } = await signedOutElsewhere('/this-device/', {
    signIn: () => answer.promise,
  });
  const navigations = catchPageNavigations();
  await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));

  computer.signedIn = ADA;
  endpoint.sendEvent('account');
  await expect
    .poll(() => queryClient.getQueryState(SIGNED_IN_SESSION_KEY))
    .toMatchObject({
      status: 'success',
      fetchStatus: 'idle',
      data: { status: 'signed-in', account: { accountId: ADA } },
    });
  await act(async () => {});
  answer.resolve({ kind: 'signed-in', replacedOtherTerminalAccount: false });

  await expect
    .poll(() => navigations)
    .toEqual([{ navigationType: 'push', url: new URL('/', window.location.origin).href }]);
});

test('a brand-new account with no workspace lands on workspace setup, even when the account signal arrives while the workspace list is still loading', async () => {
  const answer = Promise.withResolvers<SignInAnswer>();
  const { computer, endpoint } = await signedOutElsewhere('/this-device/', {
    signIn: () => answer.promise,
  });
  const workspaces = Promise.withResolvers<{ items: []; nextCursor: null }>();
  endpoint.answerCloud('workspaces.list', () => workspaces.promise);
  endpoint.answerCloud('me.sharedDocuments.list', () => ({ items: [], nextCursor: null }));
  const navigations = catchPageNavigations();
  await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));

  computer.signedIn = ADA;
  computer.accountCreatedAt = new Date().toISOString();
  answer.resolve({ kind: 'signed-in', replacedOtherTerminalAccount: false });
  endpoint.sendEvent('account');
  await expect
    .poll(() => queryClient.getQueryState(SIGNED_IN_SESSION_KEY))
    .toMatchObject({
      status: 'success',
      fetchStatus: 'idle',
      data: { status: 'signed-in', account: { accountId: ADA } },
    });
  workspaces.resolve({ items: [], nextCursor: null });

  await expect
    .poll(() => navigations)
    .toEqual([{ navigationType: 'push', url: new URL('/setup', window.location.origin).href }]);
});

test.each(['membership', 'shared page'] as const)(
  'a brand-new account with a %s skips workspace setup',
  async (access) => {
    const { computer, endpoint } = await signedOutElsewhere('/this-device/', {
      signIn: async () => {
        computer.signedIn = ADA;
        computer.accountCreatedAt = new Date().toISOString();
        return { kind: 'signed-in', replacedOtherTerminalAccount: false };
      },
    });
    if (access === 'shared page') {
      endpoint.answerCloud('workspaces.list', () => ({ items: [], nextCursor: null }));
      endpoint.answerCloud('me.sharedDocuments.list', () => ({
        items: [NORTHWIND_SHARED_FILE],
        nextCursor: null,
      }));
    }
    const navigations = catchPageNavigations();

    await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));

    await expect
      .poll(() => navigations)
      .toEqual([{ navigationType: 'push', url: new URL('/', window.location.origin).href }]);
  },
);

test('a brand-new account lands where it would have anyway when its workspace list cannot be read', async () => {
  const { computer, endpoint } = await signedOutElsewhere('/this-device/', {
    signIn: async () => {
      computer.signedIn = ADA;
      computer.accountCreatedAt = new Date().toISOString();
      return { kind: 'signed-in', replacedOtherTerminalAccount: false };
    },
  });
  endpoint.answerCloud('workspaces.list', () => endpoint.stateAnswer('cloud_unreachable'));
  const navigations = catchPageNavigations();

  await userEvent.click(await screen.findByRole('button', { name: 'Sign in' }));

  await expect
    .poll(() => navigations)
    .toEqual([{ navigationType: 'push', url: new URL('/', window.location.origin).href }]);
});

test('a window left signed out asks to reload and check the account, and does not load again on its own, when another account signs in from elsewhere', async () => {
  const { computer, endpoint } = await signedOutElsewhere('/acme/');
  const navigations = catchPageNavigations();

  computer.signedIn = GRACE;
  endpoint.sendEvent('account');
  await screen.findByRole('dialog', { name: 'Reload to check your account' });
  endpoint.sendEvent('account');

  await expect
    .poll(() => queryClient.getQueryState(SIGNED_IN_SESSION_KEY))
    .toMatchObject({
      status: 'success',
      fetchStatus: 'idle',
      data: { status: 'signed-in', account: { accountId: GRACE } },
    });
  await act(async () => {});
  expect(navigations).toEqual([]);
  expect(screen.getByRole('dialog', { name: 'Reload to check your account' })).toBeVisible();
});
