import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import {
  INITIAL_SETUP_PAGE,
  type SetupPageEvent,
  type SetupPageState,
  type SignedInSetupAccount,
  transitionSetupPage,
} from './setup-page-state';
import type { CreatedWorkspace } from './setup-workspace';

const api = createPublicApiClient({
  connection: { connectionType: 'cli' },
  origin: 'https://cloud.example.test',
  validation: 'except-outputs',
  fetch: async () => Response.json({}),
});

const ACCOUNT: SignedInSetupAccount = {
  status: 'signed-in',
  userId: 'u-1',
  email: 'ada@acme.test',
  name: 'Ada Lovelace',
  companyDomain: null,
  workspaces: 'unknown',
  joinable: { status: 'loaded', items: [], truncated: false },
  offers: null,
};

const WORKSPACE: CreatedWorkspace = {
  id: 'w-team',
  name: 'Acme',
  alias: 'acme',
  plan: TEAMS_PRO_PLAN,
  membershipApplied: true,
  companyAccessDomain: null,
};

function run(state: SetupPageState, ...events: readonly SetupPageEvent[]): SetupPageState {
  return events.reduce(transitionSetupPage, state);
}

const signedIn: SetupPageEvent = { kind: 'account-answered', api, account: ACCOUNT };
const signedOut: SetupPageEvent = {
  kind: 'account-answered',
  api,
  account: { status: 'signed-out' },
};
const outage: SetupPageEvent = {
  kind: 'account-answered',
  api,
  account: { status: 'unavailable' },
};
const choosing = run(INITIAL_SETUP_PAGE, signedIn);
const unreachable = run(INITIAL_SETUP_PAGE, outage);
const APPROVAL = Promise.resolve({ kind: 'approved', domain: 'acme.test' } as const);
const inviting = run(choosing, {
  kind: 'team-created',
  workspace: WORKSPACE,
  companyAccess: APPROVAL,
});

describe('the setup page', () => {
  test('starts loading its first attempt', () => {
    expect(INITIAL_SETUP_PAGE).toEqual({ kind: 'loading', attempt: 0 });
  });

  test('offers the choices once a signed-in account is read', () => {
    expect(choosing).toEqual({ kind: 'choosing', api, account: ACCOUNT });
  });

  test.each([
    ['choosing', choosing, 0],
    ['inviting', inviting, 0],
    ['unreachable', unreachable, 1],
    ['loading', INITIAL_SETUP_PAGE, 1],
  ] as const)(
    'reads the account again from %s after a sign-out in another window',
    (_from, state, attempt) => {
      expect(run(state, { kind: 'signed-out-elsewhere' })).toEqual({ kind: 'loading', attempt });
    },
  );

  test('goes on to sign-in when another window signs out on the way there', () => {
    const signingIn = run(INITIAL_SETUP_PAGE, signedOut);
    expect(run(signingIn, { kind: 'signed-out-elsewhere' })).toBe(signingIn);
  });

  test('waits for sign-in when the account read says the session ended', () => {
    expect(run(INITIAL_SETUP_PAGE, signedOut)).toEqual({ kind: 'signing-in' });
  });

  test('says Cloud could not be reached when the account read fails or there is no client', () => {
    expect(unreachable).toEqual({ kind: 'unreachable', attempt: 0 });
    expect(run(INITIAL_SETUP_PAGE, { kind: 'client-missing' })).toEqual(unreachable);
  });

  test('loads a new attempt when Try again is chosen, and only from the outage', () => {
    const retried = run(unreachable, { kind: 'retry-chosen' });
    expect(retried).toEqual({ kind: 'loading', attempt: 1 });
    expect(run(retried, outage, { kind: 'retry-chosen' })).toEqual({
      kind: 'loading',
      attempt: 2,
    });
    expect(run(retried, signedIn)).toEqual(choosing);
    for (const state of [INITIAL_SETUP_PAGE, choosing, inviting, { kind: 'signing-in' } as const])
      expect(run(state, { kind: 'retry-chosen' })).toBe(state);
  });

  test('moves to inviting teammates once a team workspace is created', () => {
    expect(inviting).toEqual({
      kind: 'inviting',
      api,
      account: ACCOUNT,
      workspace: WORKSPACE,
      companyAccess: APPROVAL,
    });
    expect(inviting.kind === 'inviting' && inviting.companyAccess).toBe(APPROVAL);
    for (const state of [INITIAL_SETUP_PAGE, unreachable, inviting])
      expect(
        run(state, { kind: 'team-created', workspace: WORKSPACE, companyAccess: APPROVAL }),
      ).toBe(state);
  });

  test('takes the workspaces found when the person comes back, and keeps the last answer when the check fails', () => {
    const none = run(INITIAL_SETUP_PAGE, {
      kind: 'account-answered',
      api,
      account: { ...ACCOUNT, workspaces: 'none' },
    });
    const some = run(none, { kind: 'workspaces-rechecked', workspaces: 'some' });
    expect(some).toEqual({ kind: 'choosing', api, account: { ...ACCOUNT, workspaces: 'some' } });
    expect(run(some, { kind: 'workspaces-rechecked', workspaces: 'unknown' })).toBe(some);
    expect(run(some, { kind: 'workspaces-rechecked', workspaces: 'some' })).toBe(some);
    expect(run(some, { kind: 'workspaces-rechecked', workspaces: 'none' })).toEqual(none);
    expect(run(choosing, { kind: 'workspaces-rechecked', workspaces: 'some' })).toEqual(some);
  });

  test('ignores a workspaces check outside the choices', () => {
    for (const state of [
      INITIAL_SETUP_PAGE,
      unreachable,
      inviting,
      { kind: 'signing-in' } as const,
    ])
      expect(run(state, { kind: 'workspaces-rechecked', workspaces: 'some' })).toBe(state);
  });

  test('ignores an account answer once the page is no longer loading', () => {
    for (const state of [choosing, unreachable, inviting, { kind: 'signing-in' } as const]) {
      expect(run(state, signedIn)).toBe(state);
      expect(run(state, signedOut)).toBe(state);
      expect(run(state, { kind: 'client-missing' })).toBe(state);
    }
  });
});
