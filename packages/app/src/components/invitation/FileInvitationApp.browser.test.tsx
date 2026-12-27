import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import {
  answerUnsentCommentsQuestion,
  unsentCommentsQuestion,
} from '@/cloud-web/sign-out-question.test-helper';
import {
  leaveUnfinishedComment,
  unfinishedComments,
} from '@/comments/stored-comment-draft.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { FileInvitationApp } from './FileInvitationApp';

const { signOutBrowser, endAccountSession } = vi.hoisted(() => ({
  signOutBrowser: vi.fn<() => Promise<string | null>>(),
  endAccountSession: vi.fn(),
}));

vi.mock('@/components/launcher/web-launcher-data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/launcher/web-launcher-data')>()),
  signOutBrowser,
}));

vi.mock('@/lib/data/end-account-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/end-account-session')>()),
  endAccountSession,
}));

const OTHER_ACCOUNT_ID = 'usr_jamie_lee';
const LINK = { invitationId: 'finv_1', token: 't'.repeat(43) };
const RECIPIENT_LINK = { invitationId: 'finv_01mav2m0g0e008000000000001', token: 'A'.repeat(43) };
const FUTURE = new Date(Date.now() + 7 * 86_400_000).toISOString();

const STATUS: Record<string, number> = {
  BAD_REQUEST: 400,
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  INVITATION_UNUSABLE: 409,
  SERVICE_UNAVAILABLE: 503,
};

async function refusal(code: string): Promise<never> {
  const failing = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(STATUS[code] ?? 500, code, code),
  });
  throw await failing.me.invitations.get({ invitationId: LINK.invitationId }).then(
    () => new Error('expected the call to fail'),
    (error: unknown) => error,
  );
}

function preview(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'document',
    id: LINK.invitationId,
    email: 'jamie@acme.test',
    status: 'pending',
    expiresAt: FUTURE,
    documentTitle: 'Q4 roadmap',
    inviterName: 'Priya Shah',
    viewer: 'signed_out',
    ...overrides,
  };
}

function invitationForYou(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'document',
    id: LINK.invitationId,
    workspaceId: 'ws_acme',
    workspaceAlias: 'acme',
    workspaceName: 'Acme',
    brainId: '12345678-1234-4312-8111-123456789abc',
    brainAlias: 'roadmaps',
    documentId: '12345678-1234-4312-8111-123456789abd',
    email: 'jamie@acme.test',
    role: 'viewer',
    status: 'pending',
    invitedBy: { id: 'user_priya', name: 'Priya Shah', email: 'priya@acme.test', image: null },
    createdAt: '2026-11-01T00:00:00.000Z',
    expiresAt: FUTURE,
    documentTitle: 'Q4 roadmap',
    path: 'Q4 roadmap.md',
    acceptedByYou: false,
    ...overrides,
  };
}

type Viewer = 'signed_out' | 'recipient' | 'other_account';

function readAs(viewer: Viewer): (input: unknown) => Promise<unknown> {
  if (viewer === 'recipient') return vi.fn(async () => invitationForYou());
  return vi.fn(() => refusal(viewer === 'signed_out' ? 'UNAUTHORIZED' : 'NOT_FOUND'));
}

interface FakeApi {
  preview: (input: unknown) => Promise<unknown>;
  mine: (input: unknown) => Promise<unknown>;
  me: () => Promise<unknown>;
  accept: (input: unknown) => Promise<unknown>;
}

let api: FakeApi;
const assign = vi.fn<(href: string) => void>();
const replace = vi.fn<(href: string) => void>();

function client(): PublicApiClient {
  return {
    invitations: { get: (input: unknown) => api.preview(input) },
    me: {
      get: () => api.me(),
      invitations: {
        get: (input: unknown) => api.mine(input),
        accept: (input: unknown) => api.accept(input),
      },
    },
  } as unknown as PublicApiClient;
}

function renderPage(link = LINK, apiClient = client()) {
  return renderWithI18n(
    <FileInvitationApp
      link={link}
      connect={async () => apiClient}
      navigation={{ assign, replace }}
    />,
  );
}

function renderRecipientInvitation(accept: () => Response) {
  const { invitationId } = RECIPIENT_LINK;
  const apiClient = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === `/v1/invitations/${invitationId}`) {
        expect(url.searchParams.get('token')).toBe(RECIPIENT_LINK.token);
        return Response.json(preview({ id: invitationId, viewer: 'recipient' }));
      }
      expect(url.searchParams.has('token')).toBe(false);
      expect(await request.text()).not.toContain(RECIPIENT_LINK.token);
      if (request.method === 'GET' && url.pathname === `/v1/me/invitations/${invitationId}`)
        return Response.json(invitationForYou({ id: invitationId }));
      if (request.method === 'POST' && url.pathname === `/v1/me/invitations/${invitationId}/accept`)
        return accept();
      throw new Error(`Unexpected invitation request: ${request.method} ${url.pathname}`);
    },
  });
  return renderPage(RECIPIENT_LINK, apiClient);
}

function readOnlyRefusal(): Response {
  return publicApiError(
    409,
    'WORKSPACE_READ_ONLY',
    "This file's workspace is read-only until a workspace owner subscribes in Billing.",
    { reasons: ['workspace_read_only'] },
  );
}

function linkQuery(href: string) {
  return new URL(href, 'https://cloud.example.test').searchParams;
}

beforeEach(() => {
  api = {
    preview: vi.fn(async () => preview()),
    mine: readAs('signed_out'),
    me: vi.fn(async () => ({
      id: OTHER_ACCOUNT_ID,
      email: 'jamie.lee@gmail.test',
      deactivatedAt: null,
    })),
    accept: vi.fn(async () =>
      invitationForYou({
        status: 'accepted',
        acceptedByYou: true,
        url: 'https://cloud.example.test/acme/roadmaps/~/Q4%20roadmap.md',
      }),
    ),
  };
});

afterEach(() => {
  cleanup();
  assign.mockReset();
  replace.mockReset();
  signOutBrowser.mockReset();
  endAccountSession.mockReset();
});

describe('FileInvitationApp', () => {
  test('an unfamiliar signed-in invitation cannot be accepted automatically', async () => {
    api.mine = vi.fn(async () => ({ kind: 'unknown', raw: { kind: 'collection' } }));
    renderPage();
    expect(await screen.findByTestId('file-invitation-unsupported')).toBeVisible();
    expect(api.accept).not.toHaveBeenCalled();
  });

  test('an unsupported invitation cannot be accepted automatically', async () => {
    api.preview = vi.fn(async () => ({
      kind: 'unknown',
      raw: { kind: 'collection' },
    }));
    renderPage();
    expect(await screen.findByTestId('file-invitation-unsupported')).toBeVisible();
    expect(api.accept).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  test('a signed-out visitor sees who shared which file with which address and can sign in', async () => {
    renderPage();
    const card = await screen.findByTestId('file-invitation-signed-out');
    expect(card.textContent).toContain('Priya Shah shared Q4 roadmap with you');
    expect(card.textContent).toContain('Use jamie@acme.test to open it.');
    const query = linkQuery(
      screen.getByTestId('file-invitation-sign-in').getAttribute('href') ?? '',
    );
    expect(query.get('email')).toBe('jamie@acme.test');
    expect(query.get('next')).toBe(`/file-invitations/finv_1?token=${LINK.token}`);
    expect(api.preview).toHaveBeenCalledWith(LINK);
    expect(api.accept).not.toHaveBeenCalled();
  });

  test('a signed-out visitor to an accepted invitation is sent to log in', async () => {
    api.preview = vi.fn(async () => preview({ status: 'accepted' }));
    renderPage();
    await screen.findByTestId('file-invitation-signed-out');
    const href = screen.getByTestId('file-invitation-sign-in').getAttribute('href') ?? '';
    expect(linkQuery(href).get('mode')).toBe('login');
  });

  test('names a file it cannot show as a file', async () => {
    api.preview = vi.fn(async () => preview({ documentTitle: null, inviterName: null }));
    renderPage();
    expect((await screen.findByTestId('file-invitation-signed-out')).textContent).toContain(
      'Someone shared a file with you',
    );
  });

  test('the invited account accepts and lands on the file', async () => {
    api.mine = readAs('recipient');
    renderPage();
    await waitFor(() =>
      expect(api.accept).toHaveBeenCalledWith({ invitationId: LINK.invitationId }),
    );
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/acme/roadmaps/~/Q4%20roadmap.md'));
    expect(assign).not.toHaveBeenCalled();
    expect(api.mine).toHaveBeenCalledWith({ invitationId: LINK.invitationId });
  });

  test('another account is told whose invitation it is, and switching returns to the link with the invited address prefilled', async () => {
    api.mine = readAs('other_account');
    signOutBrowser.mockResolvedValue('/');
    renderPage();
    const wrongAccount = page.getByTestId('file-invitation-wrong-account');
    await expect.element(wrongAccount).toBeVisible();
    const card = wrongAccount.element();
    expect(card.textContent).toContain(
      'Priya Shah shared Q4 roadmap with jamie@acme.test. Switch to that account to open it.',
    );
    expect(card.textContent).toContain('jamie.lee@gmail.test');
    expect(api.accept).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId('file-invitation-switch-account'));
    await waitFor(() => expect(assign).toHaveBeenCalledOnce());
    const query = linkQuery(assign.mock.calls[0]?.[0] ?? '');
    expect(query.get('email')).toBe('jamie@acme.test');
    expect(query.get('next')).toBe(`/file-invitations/finv_1?token=${LINK.token}`);
  });

  test('switching account says that unfinished comments go, then removes them', async () => {
    api.mine = readAs('other_account');
    signOutBrowser.mockResolvedValue('/');
    await leaveUnfinishedComment(OTHER_ACCOUNT_ID);
    renderPage();
    const switchAccount = await screen.findByTestId('file-invitation-switch-account');
    await userEvent.click(switchAccount);
    await answerUnsentCommentsQuestion('Stay signed in');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(switchAccount));
    await userEvent.click(switchAccount);

    await expect.element(unsentCommentsQuestion()).toBeVisible();
    expect(signOutBrowser).not.toHaveBeenCalled();
    const left = Promise.withResolvers<string>();
    assign.mockImplementation(left.resolve);
    await answerUnsentCommentsQuestion('Sign out');

    await left.promise;
    expect(await unfinishedComments(OTHER_ACCOUNT_ID)).toEqual([]);
  });

  test('a failed sign-out keeps the visitor on the page with an alert', async () => {
    api.mine = readAs('other_account');
    signOutBrowser.mockResolvedValue(null);
    renderPage();
    await page.getByTestId('file-invitation-switch-account').click();
    const alert = await screen.findByTestId('file-invitation-sign-out-failed');
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(assign).not.toHaveBeenCalled();
  });

  test('an ended session while checking the account ends the account session', async () => {
    api.mine = readAs('other_account');
    api.me = vi.fn(() => refusal('UNAUTHORIZED'));
    renderPage();
    await expect.element(page.getByTestId('file-invitation-signed-out')).toBeVisible();
    expect(endAccountSession).toHaveBeenCalled();
  });

  test('an expired invitation asks the sharer for a new one', async () => {
    api.preview = vi.fn(async () => preview({ status: 'expired' }));
    renderPage();
    const card = await screen.findByTestId('file-invitation-ended-expired');
    expect(card.textContent).toContain('This invitation has expired');
    expect(card.textContent).toContain('Ask Priya Shah for a new invitation.');
    expect(within(card).getByRole('button', { name: 'Report a bug' })).toBeVisible();
    expect(api.accept).not.toHaveBeenCalled();
  });

  test('a canceled invitation points to a newer email before asking for a new one', async () => {
    api.preview = vi.fn(async () => preview({ status: 'canceled', documentTitle: null }));
    const rendered = renderPage();
    const heading = await screen.findByRole('heading', {
      name: 'This invitation is no longer valid',
    });
    expect(heading).toBeTruthy();
    expect(rendered.container.textContent).toContain(
      "Check your email for a newer invitation. If you don't have one, ask the person who invited you.",
    );
    expect(api.accept).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  test('each reason an invitation is held says what to do without asking for a new one, and Try again opens the file once nothing holds it', async () => {
    const destination = '/acme/roadmaps/~/Q4%20roadmap.md';
    const readOnly = {
      answer: readOnlyRefusal,
      says: 'This workspace is read-only until a workspace owner subscribes.',
    };
    const refusedWith = (code: string, says: string, data?: { brainId: string }) => ({
      answer: () => publicApiError(409, code, code, data),
      says,
    });
    const laterHolds = [
      readOnly,
      refusedWith('MEMBER_LIMIT', 'Ask a workspace Owner to free up a spot for you.'),
      refusedWith(
        'GUEST_WORKSPACE_LIMIT',
        "Leave a workspace where you're a Guest, then try again.",
      ),
      refusedWith(
        'CONCURRENT_OPERATION',
        'A permission change is still being applied. Try again in a moment.',
      ),
      refusedWith(
        'ADMINISTRATOR_REQUIRED',
        'This invitation cannot be accepted right now. If this keeps happening, contact support at support@openknowledge.com.',
      ),
      refusedWith(
        'BRAIN_ACCESS_BLOCKED',
        "The file in this invitation can't be shared until we fix a problem with its brain.",
        { brainId: '12345678-1234-4312-8111-123456789abc' },
      ),
    ];
    let answer = readOnly.answer;
    const accept = vi.fn(() => answer());
    const rendered = renderRecipientInvitation(accept);
    const heldWith = async (says: string) => {
      await expect.element(page.getByText(says, { exact: true })).toBeVisible();
      const heading = screen.getByRole('heading', {
        level: 1,
        name: 'This invitation is still pending',
      });
      expect(heading).toBeVisible();
      expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
      expect(rendered.container.textContent).not.toContain('Your invitation still works');
      expect(rendered.container.textContent).not.toMatch(/new (?:one|invitation)/i);
      expect(rendered.container.textContent).not.toMatch(/acme|roadmap/i);
      expect(replace).not.toHaveBeenCalled();
      return heading;
    };
    const tryAgain = () => userEvent.click(screen.getByRole('button', { name: 'Try again' }));

    await heldWith(readOnly.says);
    expect(document.activeElement).toBe(document.body);
    for (const [index, hold] of laterHolds.entries()) {
      answer = hold.answer;
      await tryAgain();
      await waitFor(() => expect(accept).toHaveBeenCalledTimes(index + 2));
      const heading = await heldWith(hold.says);
      await waitFor(() => expect(document.activeElement, hold.says).toBe(heading));
    }

    answer = () =>
      Response.json({
        ...invitationForYou({
          id: RECIPIENT_LINK.invitationId,
          status: 'accepted',
          acceptedByYou: true,
        }),
        url: `https://cloud.example.test${destination}`,
      });
    await tryAgain();
    await waitFor(() => expect(accept).toHaveBeenCalledTimes(laterHolds.length + 2));
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(destination));
    expect(accept).toHaveBeenCalledTimes(laterHolds.length + 2);
    expect(assign).not.toHaveBeenCalled();
  });

  test('a refused acceptance shows the invitation is no longer valid', async () => {
    api.mine = readAs('recipient');
    api.accept = vi.fn(() => refusal('INVITATION_UNUSABLE'));
    renderPage();
    await expect.element(page.getByTestId('file-invitation-ended-invalid')).toBeVisible();
    expect(assign).not.toHaveBeenCalled();
  });

  test.each(['NOT_FOUND', 'BAD_REQUEST'])(
    'a link the server refuses with %s is not found, not an outage',
    async (code) => {
      api.mine = readAs('recipient');
      api.preview = vi.fn(() => refusal(code));
      renderPage();
      expect(await screen.findByTestId('file-invitation-not-found')).toBeTruthy();
      expect(api.mine).not.toHaveBeenCalled();
      expect(api.accept).not.toHaveBeenCalled();
    },
  );

  test.each([
    ['no token', ''],
    ['a cut-off token', 'short'],
  ])('a link with %s is not found without asking the server', async (_case, token) => {
    renderPage({ invitationId: LINK.invitationId, token });
    expect(await screen.findByTestId('file-invitation-not-found')).toBeTruthy();
    expect(api.preview).not.toHaveBeenCalled();
  });

  test('an outage while reading the invitation for the signed-in account can be retried', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    api.mine = vi.fn(() => refusal('SERVICE_UNAVAILABLE'));
    renderPage();
    const retry = await screen.findByTestId('file-invitation-retry');
    expect(api.accept).not.toHaveBeenCalled();
    api.mine = readAs('recipient');
    await userEvent.click(retry);
    await waitFor(() => expect(api.accept).toHaveBeenCalled());
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/acme/roadmaps/~/Q4%20roadmap.md'));
  });

  test('an outage can be retried', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    api.preview = vi.fn(() => refusal('SERVICE_UNAVAILABLE'));
    renderPage();
    const retry = await screen.findByTestId('file-invitation-retry');
    const outage = within(screen.getByTestId('file-invitation-unavailable'));
    expect(outage.getByRole('button', { name: 'Report a bug' })).toBeVisible();
    expect(document.activeElement).toBe(document.body);
    api.preview = vi.fn(async () => preview());
    await userEvent.click(retry);
    const invitation = within(await screen.findByTestId('file-invitation-signed-out'));
    expect(invitation.queryByRole('button', { name: 'Report a bug' })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Priya Shah shared Q4 roadmap with you' }),
      ),
    );
  });
});

const DELETED_JAMIE = {
  id: 'user_jamie_lee_00000000000000000000',
  name: 'Jamie Lee',
  email: 'jamie@acme.test',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: new Date(2026, 10, 13, 12).toISOString(),
} as const;

function renderPageInShell() {
  const fake = installSettingsApi({
    account: DELETED_JAMIE,
    workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }],
  });
  onTestFinished(() => {
    queryClient.clear();
    fake.uninstall();
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <FileInvitationApp
        link={LINK}
        connect={async () => client()}
        navigation={{ assign, replace }}
      />
    </QueryClientProvider>,
  );
}

function deletedAccountRefusal(): Promise<never> {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () =>
      publicApiError(403, 'FORBIDDEN', 'This account was deleted.', {
        reason: 'account_deactivated',
      }),
  }).me.invitations.accept({ invitationId: LINK.invitationId }) as Promise<never>;
}

describe('a file invitation opened by a deleted account', () => {
  test('the invited account sees the deleted-account screen instead of a refused invitation', async () => {
    api.mine = readAs('recipient');
    api.accept = vi.fn(deletedAccountRefusal);
    api.me = vi.fn(async () => DELETED_JAMIE);
    renderPageInShell();

    await expect
      .element(
        page.getByRole('heading', {
          level: 1,
          name: 'This account was deleted on November 13, 2026',
        }),
      )
      .toBeVisible();
    expect(replace).not.toHaveBeenCalled();
    expect(screen.queryByText(/no longer valid/)).toBeNull();
  });

  test('an accept refused as deleted for an account that reads as active is unavailable and logs the refusal', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    api.mine = readAs('recipient');
    api.accept = vi.fn(deletedAccountRefusal);
    api.me = vi.fn(async () => ({ email: 'jamie@acme.test', deactivatedAt: null }));
    renderPage();

    await expect.element(page.getByTestId('file-invitation-unavailable')).toBeVisible();
    expect(warn).toHaveBeenCalledWith(
      '[file-invitation] accept failed',
      expect.objectContaining({ data: { reason: 'account_deactivated' } }),
    );
  });

  test('another deleted account sees the deleted-account screen instead of being told whose invitation it is', async () => {
    api.mine = readAs('other_account');
    api.me = vi.fn(async () => DELETED_JAMIE);
    renderPageInShell();

    await expect
      .element(
        page.getByRole('heading', {
          level: 1,
          name: 'This account was deleted on November 13, 2026',
        }),
      )
      .toBeVisible();
    expect(api.accept).not.toHaveBeenCalled();
  });

  test('a deleted account whose invitation read is refused as deleted sees the deleted-account screen', async () => {
    api.mine = vi.fn(deletedAccountRefusal);
    api.me = vi.fn(async () => DELETED_JAMIE);
    renderPageInShell();

    await expect
      .element(
        page.getByRole('heading', {
          level: 1,
          name: 'This account was deleted on November 13, 2026',
        }),
      )
      .toBeVisible();
    expect(api.accept).not.toHaveBeenCalled();
  });
});
