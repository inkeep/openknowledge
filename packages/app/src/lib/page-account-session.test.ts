import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  endShellAccountSession,
  installShellClients,
  readSignedInAccount,
  recheckShellAccountSession,
  shellAccountApi,
} from '@/cloud-web/shell-data';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { brainPrincipalFor } from './brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from './brain-scope';
import {
  beginBrainSessionSignOut,
  brainAccountChangePending,
  brainSessionCollaborationAllowed,
  brainSessionSigningOut,
  cancelBrainSessionSignOut,
  hasAccountSessionEnded,
  keepPageWhenAccountSessionEnds,
  noteAccountSessionEnded,
  registerBrainSessionRestore,
  reportAccountSignOutMessage,
  reportBrainSessionRestored,
  reportPageAccountChanged,
  subscribeAccountSession,
  subscribeBrainSession,
} from './brain-session-ended';
import { bindPageAccount, pageAccountChangeNoted, pageAccountId } from './page-account';
import { startPageSessionAfresh } from './page-session.test-helper';

type Account = PublicApiOutputs['me']['get'];

function account(id: string, name: string): Account {
  return {
    id,
    name,
    email: `${name.toLowerCase()}@example.com`,
    image: null,
    imageSource: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    companyDomain: null,
    deactivatedAt: null,
  };
}

const SAM = account('user_sam', 'Sam');
const KIM = account('user_kim', 'Kim');

const BRAIN_ID = '6a180af0-2b4b-4a53-8c3e-ef94e501a212';
const CLOUD_BRAIN = {
  host: 'cloud',
  account: {
    server: parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
    accountId: SAM.id,
  },
  workspaceId: 'ws_acme',
  brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable('the brain id parses'),
} as const;
const DEVICE_BRAIN = {
  host: 'device',
  brainId: parseDeviceBrainId(BRAIN_ID) ?? expect.unreachable('the brain id parses'),
} as const;

let signedIn: Account | null;

beforeEach(() => {
  signedIn = SAM;
  vi.stubGlobal('window', { location: new URL('https://cloud.example/') });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input);
    if (pathname !== '/v1/me') throw new Error(`Unexpected request: ${pathname}`);
    return signedIn === null
      ? Response.json({ code: 'UNAUTHORIZED', message: 'Sign in to continue.' }, { status: 401 })
      : Response.json(signedIn);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  startPageSessionAfresh();
  installShellClients();
});

afterEach(() => {
  startPageSessionAfresh();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function collaborationTold(): readonly boolean[] {
  const told: boolean[] = [];
  onTestFinished(subscribeBrainSession(() => told.push(brainSessionCollaborationAllowed())));
  return told;
}

test('once the account session ends, the page stays read-only and bound to its account, whether that account answers again or is refused again', async () => {
  const told = collaborationTold();
  const endedTold: boolean[] = [];
  onTestFinished(subscribeAccountSession(() => endedTold.push(hasAccountSessionEnded())));
  await readSignedInAccount();
  expect(pageAccountId()).toBe(SAM.id);
  expect(brainSessionCollaborationAllowed()).toBe(true);

  signedIn = null;
  await expect(shellAccountApi(SAM.id).me.get()).rejects.toThrow();
  expect(hasAccountSessionEnded()).toBe(true);
  expect(endedTold.at(-1)).toBe(true);
  expect(told).toEqual([false]);

  await expect(shellAccountApi(SAM.id).me.get()).rejects.toThrow();
  signedIn = SAM;
  expect(await recheckShellAccountSession()).toBe('alive');
  await readSignedInAccount();
  endShellAccountSession();
  noteAccountSessionEnded();

  expect(hasAccountSessionEnded()).toBe(true);
  expect(brainSessionCollaborationAllowed()).toBe(false);
  expect(told).toEqual([false]);
  expect(pageAccountChangeNoted()).toBe(false);
  expect(pageAccountId()).toBe(SAM.id);
  expect(bindPageAccount(KIM.id)).toBe(false);
});

test('a cancelled sign-out restores the brain, unless the account session has ended', async () => {
  const restored = vi.fn();
  onTestFinished(registerBrainSessionRestore(restored));
  await readSignedInAccount();

  expect(beginBrainSessionSignOut()).toBe(true);
  expect(brainSessionSigningOut()).toBe(true);
  expect(beginBrainSessionSignOut()).toBe(false);
  expect(brainSessionCollaborationAllowed()).toBe(false);
  cancelBrainSessionSignOut();

  expect(brainSessionSigningOut()).toBe(false);
  expect(brainSessionCollaborationAllowed()).toBe(true);
  expect(restored).toHaveBeenCalledOnce();

  expect(beginBrainSessionSignOut()).toBe(true);
  noteAccountSessionEnded();
  cancelBrainSessionSignOut();
  reportBrainSessionRestored();

  expect(brainSessionSigningOut()).toBe(false);
  expect(hasAccountSessionEnded()).toBe(true);
  expect(brainSessionCollaborationAllowed()).toBe(false);
  expect(restored).toHaveBeenCalledOnce();
});

test.each([
  { signedOut: true, outcome: 'ends' },
  { signedOut: false, outcome: 'keeps' },
])(
  'while nobody can say who is signed in, a sign-out in another window $outcome the session here when it worked: $signedOut',
  async ({ signedOut }) => {
    keepPageWhenAccountSessionEnds(async () => 'unknown');
    onTestFinished(() => keepPageWhenAccountSessionEnds(recheckShellAccountSession));
    await readSignedInAccount();
    expect(beginBrainSessionSignOut()).toBe(true);

    reportAccountSignOutMessage('/acme/docs', async () => ({ signedOut }));

    await expect
      .poll(() => ({ ended: hasAccountSessionEnded(), signingOut: brainSessionSigningOut() }))
      .toEqual({ ended: signedOut, signingOut: signedOut });
    expect(brainSessionCollaborationAllowed()).toBe(!signedOut);
  },
);

test('the account session ending clears an account change noted before it, but keeps one noted after it, through a brain switch too', async () => {
  await readSignedInAccount();
  signedIn = KIM;

  expect(await recheckShellAccountSession()).toBe('unknown');
  expect(pageAccountChangeNoted()).toBe(true);
  expect(brainAccountChangePending()).toBe(true);
  expect(pageAccountId()).toBe(SAM.id);

  noteAccountSessionEnded();
  expect(pageAccountChangeNoted()).toBe(false);
  expect(hasAccountSessionEnded()).toBe(true);

  expect(await recheckShellAccountSession()).toBe('unknown');
  noteAccountSessionEnded();
  expect(pageAccountChangeNoted()).toBe(true);
  expect(pageAccountId()).toBe(SAM.id);

  switchBrainScope({ brainPath: '/acme/docs' });
  expect(brainAccountChangePending()).toBe(true);
  expect(brainSessionCollaborationAllowed()).toBe(false);
});

test.each([
  { where: 'a Cloud brain', reader: SAM.id, owner: SAM.id },
  { where: 'a brain on this computer', reader: 'person-on-this-computer', owner: null },
])(
  'a page on $where that has not read its account when an account request is refused belongs to $owner',
  ({ where, reader, owner }) => {
    if (where === 'a Cloud brain') enterBrain({ brain: CLOUD_BRAIN, name: 'Plans' });
    else enterBrain({ brain: DEVICE_BRAIN, server: 'http://127.0.0.1:5173' });
    setBrowserBrainId(CLOUD_BRAIN.brainId);
    bindBrowserBrainPrincipal(brainPrincipalFor('editor', reader));

    reportPageAccountChanged('account-request');

    expect(pageAccountId()).toBe(owner);
    expect(bindPageAccount(KIM.id)).toBe(owner === null);
  },
);

test('an account change noted before any account binds lets the first account that answers bind the page', async () => {
  reportPageAccountChanged('account-request');
  expect(pageAccountChangeNoted()).toBe(true);
  expect(pageAccountId()).toBeNull();

  await readSignedInAccount();

  expect(pageAccountId()).toBe(SAM.id);
  expect(pageAccountChangeNoted()).toBe(true);
  expect(bindPageAccount(KIM.id)).toBe(false);
  expect(bindPageAccount(SAM.id)).toBe(true);
});
