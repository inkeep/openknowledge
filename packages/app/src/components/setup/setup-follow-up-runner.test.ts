import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  hideCompanyAccessOnScreen,
  leaveSetupPage,
  readSetupFollowUps,
  type SetupFollowUps,
  showCompanyAccessOnScreen,
  writeSetupFollowUps,
} from '@/lib/setup-follow-ups';
import { type Notice, toast, toastId } from '@/lib/toast';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderedNotice } from '@/test-utils/rendered-message.test-helper';
import { runSetupFollowUps } from './setup-follow-up-runner';

const submitSubscribe = vi.hoisted(() => vi.fn<typeof import('@/lib/subscribe').submitSubscribe>());
vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

const ACCOUNT = 'usr_follow_ups';

const BOTH_PENDING: SetupFollowUps = {
  workspaceId: 'w-team',
  membershipApplied: true,
  companyAccess: { domain: 'acme.test', state: 'pending' },
  newsletter: { email: 'ada@acme.test', state: 'pending' },
};

const settingsWrites: unknown[] = [];

function apiAnswering(
  companyAccess: () => Response | Promise<Response>,
  settings: () => Response = () => Response.json({ settings: {}, savedThemesInUse: [] }),
) {
  return createPublicApiClient({
    connection: { connectionType: 'browser' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.includes('/workspaces/')) return companyAccess();
      settingsWrites.push(await request.json());
      return settings();
    },
  });
}

const signedOut = () => publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED');
const madeForAnotherAccount = () =>
  publicApiError(409, 'PRINCIPAL_MISMATCH', 'This request was made for a different account.');
const SUBSCRIBED = { set: { 'emails.subscribedToMarketing': true } };

const shown: Notice[] = [];

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
  };
}

beforeEach(() => {
  const sessionStorage = memoryStorage();
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('window', { sessionStorage, location: { origin: 'https://cloud.example.test' } });
  shown.length = 0;
  vi.spyOn(toast, 'show').mockImplementation((notice) => {
    shown.push(renderedNotice(notice));
    return notice.id ?? toastId('notice');
  });
  settingsWrites.length = 0;
  submitSubscribe.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('a resumed setup whose steps both fail shows one notice naming each, then forgets them', async () => {
  submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });

  await runSetupFollowUps(
    apiAnswering(() => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN')),
    ACCOUNT,
    BOTH_PENDING,
  ).settled;

  expect(shown).toHaveLength(1);
  expect(shown[0]?.title).toBe('Your workspace was created, but not every setup step finished');
  expect(shown[0]?.description).toContain(
    "OpenKnowledge couldn't confirm that people at \u2066acme.test\u2069 can join your workspace on their own.",
  );
  expect(shown[0]?.description).toContain(
    "You aren't subscribed to product updates yet. To sign up, open Resources › Subscribe in your workspace.",
  );
  expect(readSetupFollowUps(ACCOUNT)).toEqual([]);
});

test('leaves out a company access failure the invite step shows, and still names a failed sign-up', async () => {
  submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
  showCompanyAccessOnScreen('w-team');
  onTestFinished(() => hideCompanyAccessOnScreen('w-team'));

  const run = runSetupFollowUps(
    apiAnswering(() => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN')),
    ACCOUNT,
    BOTH_PENDING,
  );

  expect(await run.companyAccess).toEqual({ kind: 'failed', domain: 'acme.test' });
  await run.settled;
  expect(shown).toHaveLength(1);
  expect(shown[0]?.description).toContain("You aren't subscribed to product updates yet.");
  expect(shown[0]?.description).not.toContain('Company access');
  expect(readSetupFollowUps(ACCOUNT)).toEqual([]);
});

test('names a company access failure whose invite step left while the approval was still open', async () => {
  submitSubscribe.mockResolvedValue({ ok: true });
  const approval = Promise.withResolvers<Response>();
  showCompanyAccessOnScreen('w-team');

  const run = runSetupFollowUps(
    apiAnswering(() => approval.promise),
    ACCOUNT,
    BOTH_PENDING,
  );
  hideCompanyAccessOnScreen('w-team');
  approval.resolve(publicApiError(403, 'FORBIDDEN', 'FORBIDDEN'));
  await run.settled;

  expect(shown[0]?.description).toContain('Check Company access in Settings › Members.');
});

test('leaves steps that settle after the setup page is left to the next page, with no notice', async () => {
  submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
  const approval = Promise.withResolvers<Response>();
  const leaving: SetupFollowUps = { ...BOTH_PENDING, workspaceId: 'w-left' };
  showCompanyAccessOnScreen('w-left');
  writeSetupFollowUps(ACCOUNT, leaving);

  const run = runSetupFollowUps(
    apiAnswering(() => approval.promise),
    ACCOUNT,
    leaving,
  );
  leaveSetupPage('w-left');
  approval.resolve(publicApiError(403, 'FORBIDDEN', 'FORBIDDEN'));
  await run.settled;

  expect(shown).toEqual([]);
  expect(readSetupFollowUps(ACCOUNT)).toEqual([leaving]);
});

test('records the subscription on the account once the sign-up succeeds', async () => {
  submitSubscribe.mockResolvedValue({ ok: true });

  await runSetupFollowUps(apiAnswering(signedOut), ACCOUNT, {
    ...BOTH_PENDING,
    companyAccess: null,
  }).settled;

  expect(submitSubscribe.mock.calls).toEqual([['ada@acme.test', 'onboarding']]);
  expect(settingsWrites).toEqual([SUBSCRIBED]);
  expect(readSetupFollowUps(ACCOUNT)).toEqual([]);
});

test.each([
  ['an ended session', signedOut],
  ['another signed-in account', madeForAnotherAccount],
])(
  'after a sign-up whose setting write met %s, the next page writes only the setting',
  async (_met, refusal) => {
    submitSubscribe.mockResolvedValue({ ok: true });
    const newsletterOnly = { ...BOTH_PENDING, companyAccess: null };

    await runSetupFollowUps(apiAnswering(refusal, refusal), ACCOUNT, newsletterOnly).settled;
    const [left] = readSetupFollowUps(ACCOUNT);
    expect(left?.newsletter).toEqual({ email: 'ada@acme.test', state: 'signed-up' });
    submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
    assert(left !== undefined);
    await runSetupFollowUps(apiAnswering(signedOut), ACCOUNT, left).settled;

    expect(submitSubscribe).toHaveBeenCalledTimes(1);
    expect(settingsWrites).toEqual([SUBSCRIBED, SUBSCRIBED]);
    expect(shown).toEqual([]);
    expect(readSetupFollowUps(ACCOUNT)).toEqual([]);
  },
);

test('settling one workspace’s steps keeps another workspace’s', async () => {
  submitSubscribe.mockImplementation(() => new Promise(() => {}));
  const team: SetupFollowUps = { ...BOTH_PENDING, newsletter: null };
  const other: SetupFollowUps = { ...BOTH_PENDING, workspaceId: 'w-other', companyAccess: null };
  writeSetupFollowUps(ACCOUNT, team);
  writeSetupFollowUps(ACCOUNT, other);

  runSetupFollowUps(
    apiAnswering(() => new Response(null, { status: 503 })),
    ACCOUNT,
    other,
  );
  await runSetupFollowUps(
    apiAnswering(() => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN')),
    ACCOUNT,
    team,
  ).settled;

  expect(readSetupFollowUps(ACCOUNT)).toEqual([other]);
});

test.each([
  ['the approval meets an ended session', true, signedOut],
  ['the approval meets another signed-in account', true, madeForAnotherAccount],
  ['the wait for the owner grant meets an ended session', false, signedOut],
  ['the wait for the owner grant meets another signed-in account', false, madeForAnotherAccount],
])(
  'keeps the company access step for the next signed-in page, with no notice yet, when %s',
  async (_met, membershipApplied, refusal) => {
    submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
    const followUps = { ...BOTH_PENDING, membershipApplied };

    await runSetupFollowUps(apiAnswering(refusal), ACCOUNT, followUps).settled;

    expect(shown).toEqual([]);
    expect(readSetupFollowUps(ACCOUNT)).toEqual([
      { ...followUps, newsletter: { email: 'ada@acme.test', state: 'failed' } },
    ]);
  },
);
