import { createPublicApiClient, WORKSPACE_ACTIONS } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { openCloudPage } from '@/lib/cloud-page-requests.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  approveCompanyAccess,
  createSetupWorkspace,
  type InviteOutcome,
  inviteNeedsRetry,
  joinSetupWorkspace,
  loadSetupAccount,
  readSetupNotice,
  readSetupStart,
  recheckExistingWorkspaces,
  savePersonName,
  sendWorkspaceInvitations,
  subscribeBeforeLeavingSetup,
  suggestPersonName,
  suggestTeamName,
  workspaceAliasPreview,
} from './setup-workspace';

const RETRY_AT = '2026-12-01T18:30:00.000Z';

type Answer = (email: string) => Response;

function limit(kind: 'workspace' | 'email' | 'inviter'): Answer {
  return () =>
    publicApiError(409, 'INVITATION_LIMIT', 'INVITATION_LIMIT', {
      limit: kind,
      maximum: 10,
      retryAt: RETRY_AT,
    });
}

const ANSWERS = {
  futureKind: () => Response.json({ kind: 'group' }, { status: 201 }),
  futureOff: () => Response.json({ kind: 'group', emailDelivery: 'off' }, { status: 201 }),
  futureFailed: () =>
    Response.json(
      {
        kind: 'group',
        emailDelivery: 'failed',
        invitationUrl: 'https://cloud.example.test/invitations/i-1',
      },
      { status: 201 },
    ),
  sent: (email) =>
    Response.json(
      {
        kind: 'workspace',
        id: 'i-1',
        workspaceId: 'w-1',
        email,
        role: 'member',
        status: 'pending',
        createdAt: '2026-12-01T00:00:00.000Z',
        expiresAt: '2026-12-15T00:00:00.000Z',
        invitedBy: { id: 'user-inviter', name: 'Ada', email: 'ada@example.test', image: null },
        brains: [],
        invitationUrl: 'https://cloud.example.test/invitations/i-1',
        emailDelivery: 'sent',
      },
      { status: 201 },
    ),
  workspaceLimit: limit('workspace'),
  inviterLimit: limit('inviter'),
  emailLimit: limit('email'),
  alreadyInvited: () => publicApiError(409, 'ALREADY_INVITED', 'ALREADY_INVITED'),
  alreadyMember: () => publicApiError(409, 'RECIPIENT_IS_MEMBER', 'RECIPIENT_IS_MEMBER'),
  forbidden: () => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN'),
  gone: () => publicApiError(404, 'NOT_FOUND', 'Workspace not found', { resource: 'workspace' }),
  personalWorkspace: () =>
    publicApiError(409, 'TEAM_WORKSPACE_REQUIRED', 'TEAM_WORKSPACE_REQUIRED', {
      reasons: ['team_workspace_required'],
    }),
  companyDomainRequired: () =>
    publicApiError(409, 'COMPANY_DOMAIN_REQUIRED', 'COMPANY_DOMAIN_REQUIRED', {
      reasons: ['company_domain_required'],
    }),
  laterWorkspaceRule: () =>
    publicApiError(409, 'INVITATIONS_PAUSED', 'INVITATIONS_PAUSED', {
      reasons: ['invitations_paused'],
    }),
  laterConflict: () =>
    publicApiError(409, 'CONFLICT', 'CONFLICT', { reason: 'invitations_paused', retryable: false }),
  outsideDomains: () => publicApiError(403, 'OUTSIDE_COMPANY_DOMAINS', 'OUTSIDE_COMPANY_DOMAINS'),
  signedOut: () => publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED'),
  anotherAccount: () => publicApiError(409, 'PRINCIPAL_MISMATCH', 'PRINCIPAL_MISMATCH'),
  unavailable: () => publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
  laterOutage: () =>
    publicApiError(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'),
  dropped: () => {
    throw new TypeError('Failed to fetch');
  },
} satisfies Record<string, Answer>;

type AnswerName = keyof typeof ANSWERS;

async function requestEmail(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  const body: unknown =
    input instanceof Request ? await input.clone().json() : JSON.parse(String(init?.body));
  if (typeof body === 'object' && body !== null && 'email' in body) return String(body.email);
  throw new Error('the invitation request carries no email');
}

async function send(answers: readonly AnswerName[]) {
  const emails = answers.map((_, index) => `p${index}@example.com`);
  const asked: string[] = [];
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async (input, init) => {
      const email = await requestEmail(input, init);
      asked.push(email);
      return ANSWERS[answers[emails.indexOf(email)] ?? 'sent'](email);
    },
  });
  const batch = await sendWorkspaceInvitations(api, 'w-1', emails);
  return {
    asked,
    outcomes: batch.results.map(({ outcome }) => outcome),
    offline: batch.offline,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sending a batch of invitations', () => {
  test.each<[AnswerName, InviteOutcome]>([
    ['sent', { status: 'sent' }],
    ['futureKind', { status: 'email-unconfirmed', invitationUrl: null }],
    ['futureOff', { status: 'not-emailed', invitationUrl: null }],
    [
      'futureFailed',
      { status: 'not-emailed', invitationUrl: 'https://cloud.example.test/invitations/i-1' },
    ],
    ['emailLimit', { status: 'limit', limit: 'email', maximum: 10, retryAt: RETRY_AT }],
    ['alreadyInvited', { status: 'already-invited' }],
    ['alreadyMember', { status: 'already-member' }],
    ['outsideDomains', { status: 'refused', reason: 'outside_company_domains' }],
    ['unavailable', { status: 'failed', reason: 'unavailable' }],
    ['laterOutage', { status: 'unconfirmed' }],
    ['laterConflict', { status: 'busy' }],
  ])('keeps going after %s', async (answer, outcome) => {
    const { asked, outcomes } = await send([answer, 'sent']);
    expect(asked).toHaveLength(2);
    expect(outcomes).toEqual([outcome, { status: 'sent' }]);
  });

  test.each<[AnswerName, InviteOutcome]>([
    ['workspaceLimit', { status: 'limit', limit: 'workspace', maximum: 10, retryAt: RETRY_AT }],
    ['inviterLimit', { status: 'limit', limit: 'inviter', maximum: 10, retryAt: RETRY_AT }],
    ['forbidden', { status: 'forbidden' }],
    ['gone', { status: 'gone' }],
    ['personalWorkspace', { status: 'forbidden' }],
    ['companyDomainRequired', { status: 'forbidden' }],
    ['laterWorkspaceRule', { status: 'forbidden' }],
    ['signedOut', { status: 'failed', reason: 'signed-out' }],
    ['anotherAccount', { status: 'failed', reason: 'signed-out' }],
  ])(
    'stops after %s and gives the rest the same answer without asking',
    async (answer, outcome) => {
      const { asked, outcomes } = await send(['sent', answer, 'sent', 'sent']);
      expect(asked).toHaveLength(2);
      expect(outcomes).toEqual([{ status: 'sent' }, outcome, outcome, outcome]);
    },
  );

  test('a dropped connection while online is a failure that may have been sent', async () => {
    const { outcomes, offline } = await send(['dropped', 'sent']);
    expect(outcomes).toEqual([{ status: 'unconfirmed' }, { status: 'sent' }]);
    expect(offline).toEqual([]);
  });

  test('a dropped connection while offline keeps that address and every later one unsent', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    const { asked, outcomes, offline } = await send(['sent', 'dropped', 'sent']);
    expect(asked).toEqual(['p0@example.com', 'p1@example.com']);
    expect(outcomes).toEqual([{ status: 'sent' }]);
    expect(offline).toEqual(['p1@example.com', 'p2@example.com']);
  });
});

describe('which answers leave an address to send again', () => {
  test.each<[InviteOutcome, boolean]>([
    [{ status: 'sent' }, false],
    [{ status: 'already-invited' }, false],
    [{ status: 'already-member' }, false],
    [{ status: 'unconfirmed' }, false],
    [{ status: 'limit', limit: 'email', maximum: 10, retryAt: RETRY_AT }, true],
    [{ status: 'busy' }, true],
    [{ status: 'forbidden' }, true],
    [{ status: 'refused', reason: 'outside_company_domains' }, true],
    [{ status: 'failed', reason: 'unavailable' }, true],
  ])('%o: %s', (outcome, retry) => {
    expect(inviteNeedsRetry(outcome)).toBe(retry);
  });
});

describe('workspaceAliasPreview', () => {
  test.each([
    ['Acme Corp', 'acme-corp'],
    ['Health', 'health-2'],
    ['Support', 'support-2'],
    ['OK', 'ok-2'],
    ['V10', 'v10-2'],
    ['Token', 'token-2'],
    [`V${'1'.repeat(62)}`, `v${'1'.repeat(60)}-2`],
    ['日本', 'workspace'],
    ["Sarah's Team", 'sarahs-team'],
  ])('shows %s the address it will get', (teamName, alias) => {
    expect(workspaceAliasPreview(teamName)).toBe(alias);
  });
});

describe('the name suggested for a person', () => {
  test.each([
    ['Ada Park', 'ada@example.test', 'Ada Park'],
    ['', 'ada.park@example.test', 'Ada Park'],
    ['ada_park+work@example.test', 'ada_park+work@example.test', 'Ada Park Work'],
    ['  ', 'ada@example.test', 'Ada'],
  ])('%j at %s is suggested as %s', (name, email, suggested) => {
    expect(suggestPersonName({ name, email })).toBe(suggested);
  });
});

describe('the team name suggested for an account', () => {
  test.each([
    ['sarah@inkeep.test', 'Sarah Lee', { kind: 'company', name: 'inkeep' }],
    ['lee.s@gmail.com', 'Sarah Lee', { kind: 'personal', firstName: 'Sarah' }],
    ['sarah.k@outlook.com', '', { kind: 'personal', firstName: 'Sarah' }],
  ])('%s, named %j', (email, name, suggested) => {
    expect(suggestTeamName({ email, name })).toEqual(suggested);
  });
});

describe('what a link to setup may ask for', () => {
  test.each([
    ['?start=team', 'team'],
    ['?start=enterprise', 'personal'],
    ['', 'personal'],
  ])('%j starts on %s', (search, start) => {
    expect(readSetupStart(search)).toBe(start);
  });

  test.each([
    ['?notice=invitation-declined', 'invitation-declined'],
    ['?notice=invitation-ended', 'invitation-ended'],
    [`?notice=${encodeURIComponent('Your account was deleted')}`, null],
  ])('%s shows the notice %s and never the words in the link', (search, notice) => {
    expect(readSetupNotice(search)).toBe(notice);
  });
});

describe('creating a workspace answered 503 under a code this build does not know', () => {
  const laterOutage = () =>
    publicApiError(503, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW', 'A_CODE_THIS_BUILD_DOES_NOT_KNOW');

  function setupApi(answer: (path: string) => Response) {
    return createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'except-outputs',
      fetch: async (input) =>
        answer(new URL(input instanceof Request ? input.url : String(input)).pathname),
    });
  }

  test('says a repeat cannot confirm a creation whose key the server already spent', async () => {
    expect(
      await createSetupWorkspace(
        setupApi(() => publicApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'IDEMPOTENCY_KEY_REUSED')),
        { kind: 'personal', teamName: '', companyAccessDomain: null },
        crypto.randomUUID(),
      ),
    ).toEqual({ ok: false, reason: 'cannot-confirm' });
  });

  test('leaves the creation unconfirmed', async () => {
    expect(
      await createSetupWorkspace(
        setupApi(laterOutage),
        { kind: 'team', teamName: 'Acme', companyAccessDomain: null },
        crypto.randomUUID(),
      ),
    ).toEqual({ ok: false, reason: 'unconfirmed' });
  });

  test('leaves the company access approval unconfirmed', async () => {
    expect(
      await approveCompanyAccess(
        setupApi(laterOutage),
        { id: 'w-1', membershipApplied: true },
        'acme.test',
      ),
    ).toEqual({ kind: 'unconfirmed', domain: 'acme.test' });
  });
});

test('a newsletter sign-up that never answers holds setup for five seconds, then lets it go on', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', () => new Promise<Response>(() => {}));
  onTestFinished(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const left = vi.fn();
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'full',
  });
  void subscribeBeforeLeavingSetup(api, 'ada@example.test').then(left);

  await vi.advanceTimersByTimeAsync(4_999);
  expect(left).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(left).toHaveBeenCalledOnce();
});

test('a newsletter sign-up confirmed just in time is recorded before setup goes on', async () => {
  vi.useFakeTimers();
  const signUp = Promise.withResolvers<Response>();
  const record = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', (input: RequestInfo | URL) =>
    String(input instanceof Request ? input.url : input).includes('/v1/me/settings')
      ? record.promise
      : signUp.promise,
  );
  onTestFinished(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const left = vi.fn();
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'full',
  });
  void subscribeBeforeLeavingSetup(api, 'ada@example.test').then(left);

  await vi.advanceTimersByTimeAsync(4_999);
  signUp.resolve(Response.json({ ok: true }));
  await vi.advanceTimersByTimeAsync(1_000);
  expect(left).not.toHaveBeenCalled();

  record.resolve(Response.json({ settings: {}, savedThemesInUse: [] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(left).toHaveBeenCalledOnce();
});

function answeringApi(answer: (path: string, url: URL) => Response | Promise<Response>) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      return answer(url.pathname, url);
    },
  });
}

describe.each(['signedOut', 'anotherAccount'] as const)('an answer of %s', (answer) => {
  const api = answeringApi(() => ANSWERS[answer]());

  test('asks to sign in before your name is saved', async () => {
    expect(await savePersonName(api, 'Ada Park')).toBe('signed-out');
  });

  test.each(['personal', 'team'] as const)(
    'asks to sign in before a %s workspace is created',
    async (kind) => {
      const input = { kind, teamName: 'Acme', companyAccessDomain: null };
      expect(await createSetupWorkspace(api, input, crypto.randomUUID())).toEqual({
        ok: false,
        reason: 'signed-out',
      });
    },
  );

  test('asks to sign in before a workspace is joined', async () => {
    expect(await joinSetupWorkspace(api, 'w-1')).toEqual({ ok: false, reason: 'signed-out' });
  });
});

describe('approving company access for a new workspace', () => {
  const APPROVED = { kind: 'approved', domain: 'acme.test' };
  const NOT_READY = { kind: 'failed', domain: 'acme.test' };
  const domainRefusal = (reason: string) => () =>
    publicApiError(409, 'COMPANY_DOMAIN_REFUSED', 'COMPANY_DOMAIN_REFUSED', {
      domainRefusal: reason,
    });

  test.each([
    ['an unproven domain', domainRefusal('domain_not_proven'), 'domain_not_proven'],
    ['an unverified email', domainRefusal('email_unverified'), 'email_unverified'],
    ['a school domain', domainRefusal('school_domain'), 'school_domain'],
    ['a domain not your own', domainRefusal('not_your_email_domain'), 'not_your_email_domain'],
  ])('is refused for %s', async (_name, answer, reason) => {
    expect(
      await approveCompanyAccess(
        answeringApi(answer),
        { id: 'w-1', membershipApplied: true },
        'acme.test',
      ),
    ).toEqual({ kind: 'refused', domain: 'acme.test', reason });
  });

  test.each([
    ['another refusal', () => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN'), 'failed'],
    ['the session ended', () => publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED'), 'signed-out'],
    [
      'the owner grant not applied yet',
      () =>
        publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE', {
          reason: 'membership_pending',
        }),
      'failed',
    ],
    [
      'a gateway timeout, which may have applied',
      () => publicApiError(504, 'GATEWAY_TIMEOUT', 'GATEWAY_TIMEOUT'),
      'unconfirmed',
    ],
    [
      'no answer, which may have applied',
      () => {
        throw new TypeError('Failed to fetch');
      },
      'unconfirmed',
    ],
  ])('answered with %s', async (_name, answer, kind) => {
    expect(
      await approveCompanyAccess(
        answeringApi(answer),
        { id: 'w-1', membershipApplied: true },
        'acme.test',
      ),
    ).toEqual({ kind, domain: 'acme.test' });
  });

  function pendingWorkspace(readOwner: (read: number) => Response | Promise<Response>) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let reads = 0;
    let approvals = 0;
    const api = answeringApi((path) => {
      if (path.endsWith('/company-domains/acme.test')) {
        approvals += 1;
        return Response.json({ domain: 'acme.test' });
      }
      reads += 1;
      return readOwner(reads);
    });
    const answered = vi.fn();
    void approveCompanyAccess(api, { id: 'w-1', membershipApplied: false }, 'acme.test').then(
      answered,
    );
    return { answered, reads: () => reads, approvals: () => approvals };
  }

  function ownerRead(manageCompanyDomains: boolean): Response {
    const allowed = { allowed: true, reasons: [] };
    return Response.json({
      id: 'w-1',
      kind: 'team',
      capabilities: {
        ...Object.fromEntries(WORKSPACE_ACTIONS.map((action) => [action, allowed])),
        ...(manageCompanyDomains
          ? {}
          : { manageCompanyDomains: { allowed: false, reasons: ['membership_pending'] } }),
      },
    });
  }

  async function until(reached: () => boolean) {
    for (let turn = 0; turn < 200 && !reached(); turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
    expect(reached()).toBe(true);
  }

  test('reads the workspace every two seconds and approves only once its owner may', async () => {
    const pending = pendingWorkspace((read) =>
      read === 1 ? publicApiError(404, 'NOT_FOUND', 'NOT_FOUND') : ownerRead(read === 3),
    );
    await until(() => pending.reads() === 1 && vi.getTimerCount() === 2);
    await vi.advanceTimersByTimeAsync(2_000);
    await until(() => pending.reads() === 2 && vi.getTimerCount() === 2);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(pending.reads()).toBe(2);
    expect(pending.approvals()).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await until(() => pending.answered.mock.calls.length > 0);
    expect(pending.answered).toHaveBeenCalledWith(APPROVED);
    expect(pending.approvals()).toBe(1);
  });

  test('gives up 30 seconds after it started, with a later read still open, and never approves late', async () => {
    const late = Promise.withResolvers<Response>();
    const pending = pendingWorkspace((read) => (read === 1 ? ownerRead(false) : late.promise));
    await until(() => pending.reads() === 1 && vi.getTimerCount() === 2);
    await vi.advanceTimersByTimeAsync(2_000);
    await until(() => pending.reads() === 2);
    await vi.advanceTimersByTimeAsync(27_999);
    expect(pending.answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await until(() => pending.answered.mock.calls.length > 0);
    expect(pending.answered).toHaveBeenCalledWith(NOT_READY);
    late.resolve(ownerRead(true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pending.reads()).toBe(2);
    expect(pending.approvals()).toBe(0);
  });

  test('does not approve on a ready answer that arrives past the 30 seconds, before the timer fires', async () => {
    const first = Promise.withResolvers<Response>();
    const pending = pendingWorkspace(() => first.promise);
    await until(() => pending.reads() === 1);
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 30_001);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    first.resolve(ownerRead(true));
    await until(() => pending.answered.mock.calls.length > 0);
    expect(pending.answered).toHaveBeenCalledWith(NOT_READY);
    expect(pending.approvals()).toBe(0);
  });

  test('stops at once when the session ended', async () => {
    const pending = pendingWorkspace(() => publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED'));
    await until(() => pending.answered.mock.calls.length > 0);
    expect(pending.answered).toHaveBeenCalledWith({ kind: 'signed-out', domain: 'acme.test' });
    expect(pending.reads()).toBe(1);
    expect(pending.approvals()).toBe(0);
  });
});

describe('the account setup starts from', () => {
  const ME = {
    id: 'u',
    name: 'Ada Park',
    email: 'ada@acme.test',
    companyDomain: 'acme.test',
  };

  function accountApi(joinable: (cursor: string | null) => Response) {
    return answeringApi((path, url) => {
      if (path.endsWith('/me')) return Response.json(ME);
      if (path.endsWith('/joinable-workspaces')) return joinable(url.searchParams.get('cursor'));
      return Response.json({ items: [], nextCursor: null });
    });
  }

  const workspaces = (from: string, count: number) =>
    Array.from({ length: count }, (_, index) => ({ id: `${from}-${index}`, name: from }));

  async function joinableFrom(answer: (cursor: string | null) => Response) {
    vi.stubGlobal('window', { location: { origin: 'https://cloud.example.test' } });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      queryClient.clear();
      vi.restoreAllMocks();
    });
    const account = await loadSetupAccount(accountApi(answer), new AbortController().signal);
    if (account.status !== 'signed-in') throw new Error('The account did not load');
    return account.joinable;
  }

  test('follows the workspaces you can join across pages', async () => {
    const joinable = await joinableFrom((cursor) =>
      cursor === null
        ? Response.json({ items: workspaces('first', 1), nextCursor: 'more' })
        : Response.json({ items: workspaces(cursor, 1), nextCursor: null }),
    );
    expect(joinable).toMatchObject({
      status: 'loaded',
      items: [{ id: 'first-0' }, { id: 'more-0' }],
      truncated: false,
    });
  });

  test('stops after five full pages and says the list is cut short', async () => {
    let pages = 0;
    const joinable = await joinableFrom(() => {
      pages += 1;
      return Response.json({ items: workspaces(`p${pages}`, 100), nextCursor: `p${pages}` });
    });
    expect(pages).toBe(5);
    expect(joinable).toMatchObject({ status: 'loaded', truncated: true });
    expect(joinable.status === 'loaded' && joinable.items).toHaveLength(500);
  });

  test('names the account it loaded on what you do next', async () => {
    const { api, sent } = await openCloudPage('/setup', (request) =>
      request === 'GET /v1/me' ? ME : { items: [], nextCursor: null },
    );

    await loadSetupAccount(api, new AbortController().signal);
    await createSetupWorkspace(
      api,
      { kind: 'personal', teamName: '', companyAccessDomain: null },
      crypto.randomUUID(),
    );

    expect(sent).toContainEqual({ request: 'GET /v1/me', account: null });
    expect(sent).toContainEqual({ request: 'POST /v1/workspaces', account: ME.id });
  });
});

test.each([
  ['Cloud cannot be reached', 503, 'SERVICE_UNAVAILABLE'],
  ['the session ended', 401, 'UNAUTHORIZED'],
])(
  'checking your workspaces again when you come back changes nothing when %s',
  async (_name, status, code) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    expect(
      await recheckExistingWorkspaces(
        answeringApi(() => publicApiError(status, code, code)),
        new AbortController().signal,
      ),
    ).toBe('unknown');
  },
);
