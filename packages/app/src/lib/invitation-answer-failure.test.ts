import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { acceptInvitation, pageFailure } from '@/components/invitation/invitation-data';
import { joinSetupWorkspace } from '@/components/setup/setup-workspace';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { joinInvitedWorkspace } from '@/lib/invitations-for-you-actions';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';

const { endAccountSession } = vi.hoisted(() => ({ endAccountSession: vi.fn() }));

vi.mock('@/lib/data/end-account-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/end-account-session')>()),
  endAccountSession,
}));

beforeAll(() => {
  installClients(
    createWebClients({
      cloudServer: 'https://cloud.example.test' as CloudServer,
      onSignedIn: () => {},
    }),
  );
});

beforeEach(() => {
  vi.stubGlobal('window', { location: { origin: 'https://cloud.example.test' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const refusal = (status: number, code: string, data?: Record<string, unknown>) => () =>
  publicApiError(status, code, code, data);

const ANSWERS = {
  'signed out': refusal(401, 'UNAUTHORIZED'),
  'made for another account': refusal(409, 'PRINCIPAL_MISMATCH'),
  'forbidden without a reason': refusal(403, 'FORBIDDEN'),
  'refused while read-only': refusal(409, 'WORKSPACE_READ_ONLY', {
    reasons: ['workspace_read_only'],
  }),
  'refused for the role while also read-only': refusal(403, 'INSUFFICIENT_ROLE', {
    reasons: ['insufficient_role', 'workspace_read_only'],
  }),
  'forbidden as unusable': refusal(403, 'FORBIDDEN', {
    reason: 'invitation_unusable',
    retryable: false,
  }),
  'not found': refusal(404, 'NOT_FOUND'),
  'conflict without a reason': refusal(409, 'CONFLICT'),
  'conflict with a later cause': refusal(409, 'A_LATER_CAUSE'),
  'conflict as unusable': refusal(409, 'INVITATION_UNUSABLE'),
  'conflict as answered': refusal(409, 'INVITATION_ANSWERED'),
  'conflict while busy': refusal(409, 'CONCURRENT_OPERATION'),
  'conflict needing an administrator': refusal(409, 'ADMINISTRATOR_REQUIRED'),
  'conflict on a blocked brain': refusal(409, 'BRAIN_ACCESS_BLOCKED', {}),
  'conflict on a brain setting up': refusal(409, 'BRAIN_SETTING_UP'),
  'conflict at the membership limit': refusal(409, 'WORKSPACE_MEMBERSHIP_LIMIT'),
  'conflict on a failed seat payment': refusal(409, 'SEAT_BILLING_REFUSED', {
    seatRefusal: 'payment_failed',
  }),
  'conflict on blocked seat billing': refusal(409, 'SEAT_BILLING_REFUSED', {
    seatRefusal: 'billing_blocked',
  }),
  'seat billing unavailable': refusal(503, 'BILLING_UNAVAILABLE', { seat: true }),
  unavailable: refusal(503, 'SERVICE_UNAVAILABLE'),
  'a 503 under a code this build does not know': refusal(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'),
  'rate limited': refusal(429, 'TOO_MANY_REQUESTS'),
  'server error': refusal(500, 'INTERNAL_SERVER_ERROR'),
  'invalid request': refusal(400, 'BAD_REQUEST'),
  'a dropped connection': () => {
    throw new TypeError('Failed to fetch');
  },
} satisfies Record<string, () => Response>;

type Answer = keyof typeof ANSWERS;

function api(answer: Answer) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => ANSWERS[answer](),
  });
}

const CALLERS = {
  'invitation page accept': async (answer: Answer) => {
    const result = await acceptInvitation(api(answer), 'inv-1');
    return result.ok ? 'ok' : result.reason;
  },
  'inbox join': async (answer: Answer) => {
    const result = await joinInvitedWorkspace(api(answer), 'u1', {
      id: 'inv-1',
      workspaceId: 'w1',
      workspaceName: 'Acme',
    });
    return result.ok ? 'ok' : result.reason;
  },
  'setup company join': async (answer: Answer) => {
    const result = await joinSetupWorkspace(api(answer), 'w1');
    return result.ok ? 'ok' : result.reason;
  },
} as const;

type Caller = keyof typeof CALLERS;

const SURFACES = Object.keys(CALLERS) as Caller[];

const EXPECTED: Record<Answer, readonly [page: string, inbox: string, setup: string]> = {
  'signed out': ['signed-out', 'signed-out', 'signed-out'],
  'made for another account': ['signed-out', 'signed-out', 'signed-out'],
  'forbidden without a reason': ['refused', 'unusable', 'invitation-blocked'],
  'refused while read-only': ['workspace-read-only', 'workspace-read-only', 'failed'],
  'refused for the role while also read-only': ['refused', 'unusable', 'invitation-blocked'],
  'forbidden as unusable': ['refused', 'unusable', 'invitation-blocked'],
  'not found': ['refused', 'unusable', 'not-eligible'],
  'conflict without a reason': ['refused', 'failed', 'failed'],
  'conflict with a later cause': ['refused', 'failed', 'failed'],
  'conflict as unusable': ['refused', 'unusable', 'failed'],
  'conflict as answered': ['refused', 'failed', 'failed'],
  'conflict while busy': ['busy', 'busy', 'failed'],
  'conflict needing an administrator': [
    'administrator-required',
    'administrator-required',
    'administrator-required',
  ],
  'conflict on a blocked brain': [
    'brain-access-blocked',
    'brain-access-blocked',
    'brain-access-blocked',
  ],
  'conflict on a brain setting up': ['brain-setting-up', 'brain-setting-up', 'brain-setting-up'],
  'conflict at the membership limit': ['membership-limit', 'membership-limit', 'membership-limit'],
  'conflict on a failed seat payment': [
    'seat-payment-failed',
    'seat-payment-failed',
    'seat-payment-failed',
  ],
  'conflict on blocked seat billing': [
    'seat-billing-blocked',
    'seat-billing-blocked',
    'seat-billing-blocked',
  ],
  'seat billing unavailable': [
    'seat-billing-unavailable',
    'seat-billing-unavailable',
    'seat-billing-unavailable',
  ],
  unavailable: ['unavailable', 'unavailable', 'unavailable'],
  'a 503 under a code this build does not know': ['unknown', 'unconfirmed', 'unconfirmed'],
  'rate limited': ['unavailable', 'unavailable', 'unavailable'],
  'server error': ['unknown', 'unconfirmed', 'unconfirmed'],
  'invalid request': ['unavailable', 'failed', 'failed'],
  'a dropped connection': ['unknown', 'unconfirmed', 'unconfirmed'],
};

const CASES = (Object.keys(EXPECTED) as Answer[]).flatMap((answer) =>
  SURFACES.map((caller, surface) => [answer, caller, EXPECTED[answer][surface]] as const),
);

describe('each surface that answers an invitation reads a refusal its own way', () => {
  test.each(CASES)('%s, through the %s: %s', async (answer, caller, expected) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await CALLERS[caller](answer)).toBe(expected);
  });

  test.each([
    ['inbox join', 'offline'],
    ['setup company join', 'offline'],
    ['invitation page accept', 'unknown'],
  ] as const)(
    'a connection dropped while the browser reports offline, through the %s',
    async (caller, expected) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubGlobal('navigator', { onLine: false });
      expect(await CALLERS[caller]('a dropped connection')).toBe(expected);
    },
  );
});

describe('the invitation page after a refusal', () => {
  test.each([
    ['forbidden without a reason', 'new-invitation'],
    ['not found', 'new-invitation'],
    ['conflict as unusable', 'new-invitation'],
    ['conflict with a later cause', 'new-invitation'],
    ['conflict without a reason', 'contact-support'],
  ] as const)('advises on %s: %s', async (answer, advice) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await acceptInvitation(api(answer), 'inv-1')).toEqual({
      ok: false,
      reason: 'refused',
      advice,
    });
  });
});

describe('the shell join carries what the invitation page advises from', () => {
  test.each([
    'forbidden without a reason',
    'conflict without a reason',
    'invalid request',
  ] as const)('on %s', async (answer) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = await acceptInvitation(api(answer), 'inv-1');
    const shell = await joinInvitedWorkspace(api(answer), 'u1', {
      id: 'inv-1',
      workspaceId: 'w1',
      workspaceName: 'Acme',
    });
    if (shell.ok || shell.classified === undefined)
      throw new Error('Expected a classified failure');
    expect({ ok: false, ...pageFailure(shell.classified) }).toEqual(page);
  });
});

describe('a refusal that says the session ended', () => {
  test.each([
    ['signed out', 1],
    ['forbidden without a reason', 0],
    ['unavailable', 0],
  ] as const)(
    'ends the account session on %s through the invitation page: %i call',
    async (answer, calls) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      endAccountSession.mockClear();
      await acceptInvitation(api(answer), 'inv-1');
      expect(endAccountSession).toHaveBeenCalledTimes(calls);
    },
  );
});
