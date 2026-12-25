import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import {
  hideCompanyAccessOnScreen,
  leaveSetupPage,
  readSetupFollowUps,
  type SetupFollowUps,
  showCompanyAccessOnScreen,
  writeSetupFollowUps,
} from '@/lib/setup-follow-ups';
import { toast } from '@/lib/toast';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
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
  companyDomains: () => Response | Promise<Response>,
  settings: () => Response = () => Response.json({ settings: {}, savedThemesInUse: [] }),
) {
  return createPublicApiClient({
    connection: { connectionType: 'browser' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path.includes('/company-domains')) return companyDomains();
      settingsWrites.push(await request.json());
      return settings();
    },
  });
}

const signedOut = () => publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED');
const SUBSCRIBED = { set: { 'emails.subscribedToMarketing': true } };

beforeEach(() => {
  sessionStorage.clear();
  settingsWrites.length = 0;
  submitSubscribe.mockReset();
});

afterEach(() => {
  toast.clearAll();
  cleanup();
});

test('a resumed setup whose steps both fail shows one notice naming each, then forgets them', async () => {
  submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
  renderWithI18n(<BaseToaster />);

  await runSetupFollowUps(
    apiAnswering(() => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN')),
    ACCOUNT,
    BOTH_PENDING,
  ).settled;

  const notices = await screen.findAllByTestId('setup-follow-ups-notice');
  expect(notices).toHaveLength(1);
  expect(notices[0]?.textContent).toContain(
    'Your workspace was created, but not every setup step finished',
  );
  expect(notices[0]?.textContent).toContain(
    "OpenKnowledge couldn't confirm that people at \u2066acme.test\u2069 can join your workspace on their own.",
  );
  expect(notices[0]?.textContent).toContain(
    "You aren't subscribed to product updates yet. To sign up, open Resources › Subscribe in your workspace.",
  );
  expect(readSetupFollowUps(ACCOUNT)).toEqual([]);
});

test('leaves out a company access failure the invite step shows, and still names a failed sign-up', async () => {
  submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
  renderWithI18n(<BaseToaster />);
  showCompanyAccessOnScreen('w-team');
  onTestFinished(() => hideCompanyAccessOnScreen('w-team'));

  const run = runSetupFollowUps(
    apiAnswering(() => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN')),
    ACCOUNT,
    BOTH_PENDING,
  );

  expect(await run.companyAccess).toEqual({ kind: 'failed', domain: 'acme.test' });
  await run.settled;
  const notices = await screen.findAllByTestId('setup-follow-ups-notice');
  expect(notices).toHaveLength(1);
  expect(notices[0]?.textContent).toContain("You aren't subscribed to product updates yet.");
  expect(notices[0]?.textContent).not.toContain('Company access');
  expect(readSetupFollowUps(ACCOUNT)).toEqual([]);
});

test('names a company access failure whose invite step left while the approval was still open', async () => {
  submitSubscribe.mockResolvedValue({ ok: true });
  renderWithI18n(<BaseToaster />);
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

  expect((await screen.findByTestId('setup-follow-ups-notice')).textContent).toContain(
    'Check Company access in Settings › Members.',
  );
});

test('leaves steps that settle after the setup page is left to the next page, with no notice', async () => {
  submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
  renderWithI18n(<BaseToaster />);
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

  expect(screen.queryByTestId('setup-follow-ups-notice')).toBeNull();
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

test('after a sign-up whose setting write met an ended session, the next page writes only the setting', async () => {
  submitSubscribe.mockResolvedValue({ ok: true });
  const newsletterOnly = { ...BOTH_PENDING, companyAccess: null };

  await runSetupFollowUps(apiAnswering(signedOut, signedOut), ACCOUNT, newsletterOnly).settled;
  const [left] = readSetupFollowUps(ACCOUNT);
  expect(left?.newsletter).toEqual({ email: 'ada@acme.test', state: 'signed-up' });
  submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
  renderWithI18n(<BaseToaster />);
  assert(left !== undefined);
  await runSetupFollowUps(apiAnswering(signedOut), ACCOUNT, left).settled;

  expect(submitSubscribe).toHaveBeenCalledTimes(1);
  expect(settingsWrites).toEqual([SUBSCRIBED, SUBSCRIBED]);
  expect(screen.queryByTestId('setup-follow-ups-notice')).toBeNull();
  expect(readSetupFollowUps(ACCOUNT)).toEqual([]);
});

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

test('keeps a step the session ended during for the next signed-in page, with no notice yet', async () => {
  submitSubscribe.mockResolvedValue({ ok: false, reason: 'error' });
  renderWithI18n(<BaseToaster />);

  await runSetupFollowUps(
    apiAnswering(() => publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED')),
    ACCOUNT,
    BOTH_PENDING,
  ).settled;

  expect(screen.queryByTestId('setup-follow-ups-notice')).toBeNull();
  expect(readSetupFollowUps(ACCOUNT)).toEqual([
    { ...BOTH_PENDING, newsletter: { email: 'ada@acme.test', state: 'failed' } },
  ]);
});
