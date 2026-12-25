import {
  createPublicApiClient,
  PUBLIC_API_CLIENT_TIMEOUT_MS,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { routeTree } from '@/routeTree.gen';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { translateTextLikeChrome } from '@/test-utils/browser-translation.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { InvitationApp } from './InvitationApp';

const { signOutBrowser, endAccountSession, submitSubscribe } = vi.hoisted(() => ({
  signOutBrowser: vi.fn<() => Promise<string | null>>(),
  endAccountSession: vi.fn(),
  submitSubscribe: vi.fn<typeof import('@/lib/subscribe').submitSubscribe>(),
}));

vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

vi.mock('@/components/launcher/web-launcher-data', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/launcher/web-launcher-data')>()),
  signOutBrowser,
}));

vi.mock('@/lib/data/end-account-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/end-account-session')>()),
  endAccountSession,
}));

const ID = 'inv-1';
const LONG_WORKSPACE = 'Acme Research and Development Workspace for International Collaborators';
const FUTURE = new Date(Date.now() + 7 * 86_400_000).toISOString();
const PAST = new Date(Date.now() - 86_400_000).toISOString();

const STATUS: Record<string, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  SERVICE_UNAVAILABLE: 503,
};

async function refusal(code: string): Promise<never> {
  const failing = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(STATUS[code] ?? 500, code, code),
  });
  throw await failing.me.invitations.get({ invitationId: ID }).then(
    () => new Error('expected the call to fail'),
    (error: unknown) => error,
  );
}

function preview(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'workspace',
    id: ID,
    email: 'ana@example.test',
    role: 'member',
    status: 'pending',
    expiresAt: FUTURE,
    workspaceName: 'Acme',
    inviterName: 'Grace',
    ...overrides,
  };
}

function detail(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'workspace',
    id: ID,
    workspaceId: 'w1',
    workspaceName: 'Acme',
    invitedBy: {
      id: 'user-inviter',
      name: 'Grace',
      image: null,
      email: 'inviter@example.test',
    },
    role: 'member',
    status: 'pending',
    expiresAt: FUTURE,
    projects: [{ projectId: 'p1', name: 'Handbook', role: 'viewer' }],
    member: false,
    acceptedByYou: false,
    ...overrides,
  };
}

interface FakeApi {
  preview: () => Promise<unknown>;
  me: () => Promise<unknown>;
  get: () => Promise<unknown>;
  accept: () => Promise<unknown>;
  decline: () => Promise<unknown>;
  workspaces: () => Promise<unknown>;
  sharedDocuments: () => Promise<unknown>;
  brains: () => Promise<unknown>;
  brainGet: (input: unknown) => Promise<unknown>;
  updateMe: (input: unknown) => Promise<unknown>;
  settings: () => Promise<unknown>;
  updateSettings: (input: unknown) => Promise<unknown>;
}

let api: FakeApi;
const calls: (keyof FakeApi)[] = [];
const assign = vi.fn<(href: string) => void>();

function client(): PublicApiClient {
  const record = (name: keyof FakeApi) => (input: unknown) => {
    calls.push(name);
    return api[name](input);
  };
  return {
    invitations: { get: record('preview') },
    me: {
      invitations: {
        get: record('get'),
        accept: record('accept'),
        decline: record('decline'),
      },
      sharedDocuments: { list: record('sharedDocuments') },
      get: record('me'),
      update: record('updateMe'),
      settings: { get: record('settings'), update: record('updateSettings') },
    },
    workspaces: { list: record('workspaces') },
    brains: { get: record('brainGet'), list: record('brains') },
  } as unknown as PublicApiClient;
}

const SEAT_ANSWERS: Record<string, readonly [number, string, Record<string, unknown>]> = {
  seat_payment_failed: [409, 'SEAT_BILLING_REFUSED', { seatRefusal: 'payment_failed' }],
  seat_billing_blocked: [409, 'SEAT_BILLING_REFUSED', { seatRefusal: 'billing_blocked' }],
  seat_billing_unavailable: [503, 'BILLING_UNAVAILABLE', { seat: true }],
};

function seatRefusal(reason: string): Promise<unknown> {
  const answer = SEAT_ANSWERS[reason];
  if (answer === undefined) throw new Error(`no seat answer for ${reason}`);
  const [status, code, data] = answer;
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(status, code, code, data),
  }).me.invitations.accept({ invitationId: ID });
}

function acceptRefusal(status: number, code: string, data: Record<string, unknown>) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(status, code, code, data),
  }).me.invitations.accept({ invitationId: ID });
}

function renderInvitation() {
  return renderWithI18n(
    <InvitationApp invitationId={ID} connect={async () => client()} navigation={{ assign }} />,
  );
}

function quietWarnings() {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  return warn;
}

beforeEach(() => {
  calls.length = 0;
  api = {
    preview: async () => preview(),
    me: async () => ({ id: 'u1', name: 'Ada', email: 'ada@example.test', deactivatedAt: null }),
    get: async () => detail(),
    accept: async () => detail({ status: 'accepted', member: true, acceptedByYou: true }),
    decline: async () => detail({ status: 'declined' }),
    workspaces: async () => ({ items: [{ id: 'w1' }], nextCursor: null }),
    sharedDocuments: async () => ({ items: [], nextCursor: null }),
    brains: async () => ({ items: [], nextCursor: null }),
    brainGet: async () => ({
      kind: 'cloud',
      id: '11111111-2222-4333-8444-555555555555',
      workspaceAlias: 'acme',
      alias: 'launch',
      name: 'Spring launch',
    }),
    updateMe: async () => ({}),
    settings: async () => ({ settings: {} }),
    updateSettings: async () => ({ settings: {} }),
  };
  submitSubscribe.mockReset();
  submitSubscribe.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  assign.mockReset();
  signOutBrowser.mockReset();
  endAccountSession.mockReset();
});

test('joining a workspace summarizes existing guest brains only in that workspace', async () => {
  api.me = async () => ({ id: 'u2', name: 'Sam', email: 'sam@example.test', deactivatedAt: null });
  api.brains = async () => ({
    items: [
      { workspaceId: 'w1', workspaceStanding: 'guest', name: 'Engineering' },
      { workspaceId: 'w2', workspaceStanding: 'guest', name: 'Unrelated' },
    ],
    nextCursor: null,
  });
  renderInvitation();
  await screen.findByRole('button', { name: 'Join Acme' });
  expect((await screen.findByText('Engineering')).textContent).toBe('Engineering');
  expect(screen.queryByText('Unrelated')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Join Acme' }));
  await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
});

describe('brain invitations', () => {
  withAppStylesheet();
  const offer = {
    kind: 'brain',
    workspaceId: 'ws_acme',
    workspaceAlias: 'acme',
    workspaceName: 'Acme',
    brainId: '11111111-2222-4333-8444-555555555555',
    brainAlias: 'launch',
    brainName: 'Spring launch',
    role: 'editor',
    etag: '"offer-1"',
    viewer: 'recipient',
    email: 'ada@example.test',
  };
  test.each([
    [
      409,
      'ACCOUNT_LIMIT',
      { limit: 'guest_editor_brains', maximum: 25 },
      /leave another brain you edit as a guest/,
    ],
    [409, 'GUEST_WORKSPACE_LIMIT', undefined, /Leave another guest workspace/],
    [409, 'MEMBER_LIMIT', undefined, /no room for more guests/],
    [403, 'COMPANY_DOMAIN_GUEST_BLOCKED', undefined, /Ask for a workspace invitation/],
  ] as const)(
    'keeps the invitation open after %s %s and lets the recipient decline',
    async (status, code, data, copy) => {
      api.preview = async () => preview(offer);
      api.get = async () => detail(offer);
      api.accept = () => acceptRefusal(status, code, data ?? {});
      api.decline = async () => detail({ ...offer, status: 'declined' });
      renderInvitation();
      await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
      await screen.findByText(copy);
      expect(assign).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
      expect(calls.filter((name) => name === 'accept' || name === 'decline')).toEqual([
        'accept',
        'decline',
      ]);
    },
  );
  function inviteAccount(name: string) {
    api.me = async () => ({ id: 'u1', name, email: offer.email, deactivatedAt: null });
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.accept = async () =>
      detail({
        ...offer,
        status: 'accepted',
        acceptedByYou: true,
        brainAlias: null,
        brainName: null,
      });
    renderInvitation();
  }

  test.each(['', 'old@elsewhere.test'])(
    'asks %j for a name before accepting with Enter',
    async (name) => {
      const update = vi.fn(async (_input: unknown) => ({}));
      api.updateMe = update;
      inviteAccount(name);
      const field = await screen.findByRole('textbox', { name: 'Your name' });
      expect(field).toHaveValue('Ada');
      await userEvent.fill(field, ' Ada Lovelace ');
      await userEvent.keyboard('{Enter}');
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/acme/launch/'));
      expect(update).toHaveBeenCalledWith({ name: 'Ada Lovelace' });
      expect(calls.filter((call) => call === 'updateMe' || call === 'accept')).toEqual([
        'updateMe',
        'accept',
      ]);
    },
  );

  test('an invalid name focuses the field and sends nothing', async () => {
    inviteAccount('');
    const field = await screen.findByRole('textbox', { name: 'Your name' });
    await userEvent.fill(field, '  ');
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    expect(await screen.findByText('Enter your name.')).toBeVisible();
    expect(field).toHaveFocus();
    expect(calls).not.toContain('updateMe');
    expect(calls).not.toContain('accept');
    await userEvent.click(screen.getByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    expect(calls).not.toContain('updateMe');
  });

  test('a real name needs no field or profile write', async () => {
    api.workspaces = async () => ({ items: [], nextCursor: null });
    inviteAccount('Ada Lovelace');
    const accept = await screen.findByRole('button', { name: 'Accept' });
    expect(screen.queryByRole('textbox')).toBeNull();
    await userEvent.click(accept);
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/acme/launch/'));
    expect(calls).not.toContain('updateMe');
  });

  test('an unavailable name save still accepts the brain', async () => {
    quietWarnings();
    api.updateMe = () => refusal('SERVICE_UNAVAILABLE');
    inviteAccount('');
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/acme/launch/'));
    expect(calls).toContain('updateMe');
  });

  test('a signed-out name save stops before accepting', async () => {
    api.updateMe = () => {
      api.preview = async () => preview({ ...offer, viewer: 'signed_out' });
      api.me = () => refusal('UNAUTHORIZED');
      api.get = () => refusal('UNAUTHORIZED');
      return refusal('UNAUTHORIZED');
    };
    inviteAccount('');
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByRole('link', { name: 'Sign in to continue' });
    expect(calls).not.toContain('accept');
  });

  test('declining a brain without any shares confirms the decline on setup without saving a name', async () => {
    api.me = async () => ({ id: 'u1', name: '', email: offer.email, deactivatedAt: null });
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.workspaces = async () => ({ items: [], nextCursor: null });
    api.decline = async () => detail({ ...offer, status: 'declined' });
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/setup?notice=invitation-declined'));
    expect(calls).not.toContain('updateMe');
  });

  test('acceptance reviews a changed offer before sending the new etag and opens the live brain alias', async () => {
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    const accept = vi.fn(async (_input: unknown) =>
      detail({
        ...offer,
        brainAlias: null,
        brainName: null,
        status: 'accepted',
        acceptedByYou: true,
      }),
    );
    api.accept = accept;
    accept.mockImplementationOnce(async () => {
      api.get = async () => detail({ ...offer, role: 'viewer', etag: '"offer-2"' });
      return acceptRefusal(412, 'PRECONDITION_FAILED', { etag: '"offer-2"' });
    });
    renderInvitation();
    const card = await screen.findByTestId('brain-invitation');
    expect(card.textContent).toContain(
      'Grace (inviter@example.test) invited you to Spring launch as an editor.',
    );
    expect((await axe.run(screen.getByTestId('brain-invitation'))).violations).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() =>
      expect(screen.getByTestId('brain-invitation').textContent).toContain(
        'invited you to Spring launch as a viewer.',
      ),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('brain-invitation-changed')),
    );
    expect(accept.mock.calls).toEqual([[{ invitationId: ID, ifMatch: '"offer-1"' }]]);
    expect(assign).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/acme/launch/'));
    expect(accept.mock.calls[1]).toEqual([{ invitationId: ID, ifMatch: '"offer-2"' }]);
  });
  test('the signed-out link passes its private token and names the brain and role before sign-in', async () => {
    const token = 'q'.repeat(43);
    const inspect = vi.fn(async () => preview({ ...offer, viewer: 'signed_out' }));
    api.preview = inspect;
    api.me = () => refusal('UNAUTHORIZED');
    api.get = () => refusal('UNAUTHORIZED');
    renderWithI18n(
      <InvitationApp
        invitationId={ID}
        token={token}
        connect={async () => client()}
        navigation={{ assign }}
      />,
    );
    await screen.findByRole('heading', { name: 'Spring launch' });
    expect(inspect).toHaveBeenCalledWith({ invitationId: ID, token });
    expect(screen.getByRole('main').textContent).toContain(
      'invited you to Spring launch as an editor.',
    );
    const signIn = await screen.findByRole<HTMLAnchorElement>('link', { name: /Sign in/ });
    expect(new URL(signIn.href).searchParams.get('next')).toBe(`/invitations/${ID}?token=${token}`);
    expect(endAccountSession).toHaveBeenCalledTimes(1);
    expect(calls).not.toContain('accept');
  });

  test('an unusable pending brain offer reloads with refusal advice and moves focus', async () => {
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.accept = () => acceptRefusal(409, 'INVITATION_UNUSABLE', {});
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByTestId('brain-invitation-refused');
    expect(screen.getByTestId('brain-invitation-refused').textContent).toMatch(
      /Ask.*for a new invitation/,
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByTestId('brain-invitation-refused')),
    );
  });

  test('an unusable pending brain offer still shows refusal advice when the inviter name is hidden', async () => {
    const hiddenInviter = {
      ...offer,
      invitedBy: { id: 'u-inv', name: '', image: null, email: null },
    };
    api.preview = async () => preview({ ...offer, inviterName: null });
    api.get = async () => detail(hiddenInviter);
    api.accept = () => acceptRefusal(409, 'INVITATION_UNUSABLE', {});
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByTestId('brain-invitation-refused');
    expect(screen.getByTestId('brain-invitation-refused').textContent).toMatch(
      /Ask the person who sent this invitation for a new one/,
    );
  });

  test('a lost Accept answer keeps buttons disabled during read-back and opens the live brain alias when applied', async () => {
    const readBack = Promise.withResolvers<unknown>();
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.brainGet = async () => ({
      kind: 'cloud',
      id: offer.brainId,
      workspaceAlias: 'acme',
      alias: 'spring-renamed',
      name: 'Spring renamed',
    });
    api.accept = async () => {
      api.get = () => readBack.promise;
      throw new TypeError('Failed to fetch');
    };
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() =>
      expect(screen.getByRole<HTMLButtonElement>('button', { name: /Accept/ }).disabled).toBe(true),
    );
    expect(screen.queryByTestId('brain-invitation-unconfirmed')).toBeNull();
    readBack.resolve(
      detail({
        ...offer,
        brainAlias: null,
        brainName: null,
        status: 'accepted',
        acceptedByYou: true,
      }),
    );
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/acme/spring-renamed/'));
  });

  test('a lost Accept answer that cannot be confirmed shows the unconfirmed message', async () => {
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.accept = async () => {
      api.get = async () => {
        throw new TypeError('Failed to fetch');
      };
      throw new TypeError('Failed to fetch');
    };
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByTestId('brain-invitation-unconfirmed');
    expect(screen.getByTestId('brain-invitation-unconfirmed').textContent).toMatch(
      /We could not confirm your answer/,
    );
  });

  test('a lost Accept answer whose read-back gets UNAUTHORIZED ends the session and shows signed-out preview', async () => {
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.accept = async () => {
      api.preview = async () => preview({ ...offer, viewer: 'signed_out' });
      api.me = () => refusal('UNAUTHORIZED');
      api.get = () => refusal('UNAUTHORIZED');
      throw new TypeError('Failed to fetch');
    };
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByTestId('brain-invitation-preview');
    expect(endAccountSession).toHaveBeenCalled();
  });

  test('accept resolves the renamed brain via brains.get because accepted receipts return brainAlias null', async () => {
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.accept = async () =>
      detail({
        ...offer,
        brainAlias: null,
        brainName: null,
        status: 'accepted',
        acceptedByYou: true,
      });
    api.brainGet = async () => ({
      kind: 'cloud',
      id: offer.brainId,
      workspaceAlias: 'acme-renamed',
      alias: 'launch-v2',
      name: 'Spring launch',
    });
    renderInvitation();
    expect(await screen.findByText('ada@example.test')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/acme-renamed/launch-v2/'));
  });

  test('accept falls back to Home when brains.get fails after acceptance rather than opening a stale alias', async () => {
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.accept = async () =>
      detail({
        ...offer,
        brainAlias: null,
        brainName: null,
        status: 'accepted',
        acceptedByYou: true,
      });
    api.brainGet = () => refusal('NOT_FOUND');
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
  });

  test('a pending brain offer trusts the server status even if the device clock is past expiresAt', async () => {
    api.preview = async () => preview({ ...offer, expiresAt: '2000-01-01T00:00:00.000Z' });
    api.get = async () => detail({ ...offer, expiresAt: '2000-01-01T00:00:00.000Z' });
    renderInvitation();
    expect(await screen.findByRole('button', { name: 'Accept' })).toBeTruthy();
  });

  test('a resent offer with the same role reloads with updated-invitation copy instead of new-role copy', async () => {
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.accept = vi.fn(async () => {
      api.get = async () => detail({ ...offer, etag: '"offer-2"' });
      return acceptRefusal(412, 'PRECONDITION_FAILED', { etag: '"offer-2"' });
    });
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByText('The invitation changed. Review it and try again.');
    expect(screen.queryByText('The invitation changed. Review the new role.')).toBeNull();
  });

  test('other-account brain preview shows signed-in email, preserves token on switch, and alerts on sign-out failure', async () => {
    const token = 'r'.repeat(43);
    api.preview = async () => preview({ ...offer, viewer: 'other_account' });
    api.me = async () => ({
      id: 'u-other',
      name: 'Other',
      email: 'other@example.test',
      deactivatedAt: null,
    });
    api.get = () => refusal('NOT_FOUND');
    signOutBrowser.mockResolvedValueOnce(null).mockResolvedValueOnce('/');
    renderWithI18n(
      <InvitationApp
        invitationId={ID}
        token={token}
        connect={async () => client()}
        navigation={{ assign }}
      />,
    );
    await screen.findByTestId('brain-invitation-preview');
    expect(screen.getByText('other@example.test')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Switch account' }));
    await screen.findByText("Couldn't sign out. Try again.");
    expect(assign).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Switch account' }));
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    const dest = new URL(assign.mock.calls[0]?.[0] ?? '', location.href);
    expect(dest.searchParams.get('next')).toBe(`/invitations/${ID}?token=${token}`);
  });

  test('an ended signed-out brain link shows the real ending instead of not found', async () => {
    api.preview = async () => preview({ ...offer, status: 'expired', viewer: 'signed_out' });
    api.me = () => refusal('UNAUTHORIZED');
    api.get = () => refusal('UNAUTHORIZED');
    renderInvitation();
    await screen.findByTestId('invitation-ended-expired');
    expect(screen.getByRole('heading', { name: 'This invite has expired' })).toBeTruthy();
    expect(endAccountSession).toHaveBeenCalledTimes(1);
  });

  test.each([
    {
      where: 'signed out',
      viewer: 'signed_out',
      me: () => refusal('UNAUTHORIZED'),
      get: () => refusal('UNAUTHORIZED'),
      action: { role: 'link', name: 'Sign in to continue' },
    },
    {
      where: 'on another account',
      viewer: 'other_account',
      me: async () => ({
        id: 'u2',
        name: 'Other',
        email: 'other@example.test',
        deactivatedAt: null,
      }),
      get: () => refusal('NOT_FOUND'),
      action: { role: 'button', name: 'Switch account' },
    },
  ])(
    'an accepted brain link opened $where leads to the account that accepted it',
    async ({ viewer, me, get, action }) => {
      api.preview = async () =>
        preview({ ...offer, status: 'accepted', brainName: null, workspaceName: null, viewer });
      api.me = me;
      api.get = get;
      renderInvitation();
      const card = await screen.findByTestId('brain-invitation-preview');
      expect(
        within(card).getByRole('heading', { name: 'This invitation was already accepted' }),
      ).toBeVisible();
      expect(card.textContent).toContain('Sign in with ada@example.test to open the brain.');
      expect(card.textContent).not.toContain('to accept.');
      expect(card.textContent).not.toContain('invited you to');
      expect(screen.getByRole(action.role, { name: action.name })).toBeTruthy();
    },
  );

  test('reopening a brain link you already accepted opens the brain instead of telling you to ask for a new invite', async () => {
    api.preview = async () => preview({ ...offer, status: 'accepted', brainName: null });
    api.get = async () =>
      detail({
        ...offer,
        brainAlias: null,
        brainName: null,
        status: 'accepted',
        acceptedByYou: true,
      });
    api.brainGet = async () => ({
      kind: 'cloud',
      id: offer.brainId,
      workspaceAlias: 'acme',
      alias: 'launch-now',
      name: 'Spring launch',
    });
    renderInvitation();
    await screen.findByTestId('invitation-already-joined');
    expect(screen.getByRole('heading', { name: "You're already in Spring launch" })).toBeTruthy();
    const openLink = screen.getByRole<HTMLAnchorElement>('link', { name: 'Open Spring launch' });
    expect(new URL(openLink.href).pathname).toBe('/acme/launch-now/');
  });

  test('reopening an accepted brain link after losing access shows the removed-access ending', async () => {
    api.preview = async () => preview({ ...offer, status: 'accepted', brainName: null });
    api.get = async () =>
      detail({
        ...offer,
        brainAlias: null,
        brainName: null,
        status: 'accepted',
        acceptedByYou: true,
      });
    api.brainGet = () => refusal('NOT_FOUND');
    renderInvitation();
    expect(await screen.findByTestId('invitation-ended-removed')).toBeTruthy();
  });

  test('NOT_FOUND on Accept refreshes to the current account state', async () => {
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.accept = async () => {
      api.preview = async () => preview({ ...offer, viewer: 'other_account' });
      api.get = () => refusal('NOT_FOUND');
      return refusal('NOT_FOUND');
    };
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByTestId('brain-invitation-preview');
    expect(screen.getByRole('button', { name: 'Switch account' })).toBeTruthy();
  });

  test('UNAUTHORIZED on Accept ends the account session and refreshes to signed-out preview', async () => {
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.accept = async () => {
      api.preview = async () => preview({ ...offer, viewer: 'signed_out' });
      api.me = () => refusal('UNAUTHORIZED');
      api.get = () => refusal('UNAUTHORIZED');
      return refusal('UNAUTHORIZED');
    };
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await screen.findByTestId('brain-invitation-preview');
    expect(endAccountSession).toHaveBeenCalled();
  });

  test('restoring from bfcache via pageshow after Accept shows already-joined instead of dead buttons', async () => {
    api.preview = async () => preview(offer);
    api.get = async () => detail(offer);
    api.accept = async () => {
      api.get = async () =>
        detail({
          ...offer,
          brainAlias: null,
          brainName: null,
          status: 'accepted',
          acceptedByYou: true,
        });
      return detail({
        ...offer,
        brainAlias: null,
        brainName: null,
        status: 'accepted',
        acceptedByYou: true,
      });
    };
    renderInvitation();
    await userEvent.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/acme/launch/'));
    await act(async () => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await screen.findByTestId('invitation-already-joined');
  });
});

describe('a pending invitation for someone with no workspace', () => {
  const NEWSLETTER = 'Email me product updates and tips';
  const nameField = () => screen.findByRole<HTMLInputElement>('textbox', { name: 'Your name' });
  const join = () => userEvent.click(screen.getByRole('button', { name: 'Join Acme' }));
  const landsInWorkspace = () =>
    waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
  const subscribedSettings = (value: boolean) => ({
    settings: {
      'emails.subscribedToMarketing': {
        value,
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });

  beforeEach(() => {
    api.workspaces = async () => ({ items: [], nextCursor: null });
  });

  test('asks for their name, filled in, and offers the newsletter, unchecked', async () => {
    renderInvitation();
    expect((await nameField()).value).toBe('Ada');
    expect(screen.getByRole('checkbox', { name: NEWSLETTER }).getAttribute('aria-checked')).toBe(
      'false',
    );
  });

  test('asks someone who already has a workspace for neither', async () => {
    api.workspaces = async () => ({ items: [{ id: 'w1' }], nextCursor: null });
    renderInvitation();
    await screen.findByRole('button', { name: 'Join Acme' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  test('saves a changed name before joining, so the team sees it', async () => {
    const updates = vi.fn<(input: unknown) => Promise<unknown>>(async () => ({}));
    api.updateMe = updates;
    renderInvitation();
    await userEvent.fill(await nameField(), ' Ada Lovelace ');
    await join();
    await landsInWorkspace();
    expect(updates.mock.calls).toEqual([[{ name: 'Ada Lovelace' }]]);
    expect(calls.indexOf('updateMe')).toBeLessThan(calls.indexOf('accept'));
  });

  test('joins without saving an unchanged name or subscribing from an unchecked box', async () => {
    renderInvitation();
    await nameField();
    await join();
    await landsInWorkspace();
    expect(calls).not.toContain('updateMe');
    expect(calls).not.toContain('updateSettings');
    expect(submitSubscribe).not.toHaveBeenCalled();
  });

  test('a checked box subscribes the account’s email and records it once they have joined', async () => {
    submitSubscribe.mockImplementation(async () => {
      expect(calls).toContain('accept');
      return { ok: true };
    });
    const updates = vi.fn<(input: unknown) => Promise<unknown>>(async () => ({}));
    api.updateSettings = updates;
    renderInvitation();
    await nameField();
    await userEvent.click(screen.getByText(NEWSLETTER));
    await join();
    await landsInWorkspace();
    expect(submitSubscribe.mock.calls).toEqual([['ada@example.test', 'onboarding']]);
    expect(updates.mock.calls).toEqual([[{ set: { 'emails.subscribedToMarketing': true } }]]);
  });

  test('a join that fails subscribes nobody and keeps what they entered', async () => {
    quietWarnings();
    api.accept = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    const name = await nameField();
    await userEvent.fill(name, 'Ada Lovelace');
    await userEvent.click(screen.getByText(NEWSLETTER));
    await join();
    await screen.findByTestId('invitation-action-unavailable');
    expect(submitSubscribe).not.toHaveBeenCalled();
    expect(name.value).toBe('Ada Lovelace');
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('true');
  });

  test('asks for a missing name next to the field and does not join', async () => {
    renderInvitation();
    const name = await nameField();
    await userEvent.fill(name, '  ');
    await join();
    expect(await screen.findByText('Enter your name.')).toBeTruthy();
    expect(document.activeElement).toBe(name);
    expect(calls).not.toContain('accept');
  });

  test('still joins when the name cannot be saved', async () => {
    quietWarnings();
    api.updateMe = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    await userEvent.fill(await nameField(), 'Ada Lovelace');
    await join();
    await landsInWorkspace();
  });

  test('asks them to sign in again when the session ended before the name was saved', async () => {
    renderInvitation();
    await userEvent.fill(await nameField(), 'Ada Lovelace');
    api.updateMe = async () => refusal('UNAUTHORIZED');
    api.me = async () => refusal('UNAUTHORIZED');
    await join();
    await screen.findByTestId('invitation-signed-out');
    expect(calls).not.toContain('accept');
  });

  test('joins when Enter is pressed in the name field', async () => {
    renderInvitation();
    await userEvent.click(await nameField());
    await userEvent.keyboard('{Enter}');
    await landsInWorkspace();
  });

  test('does not offer the newsletter to an account that already subscribed', async () => {
    api.settings = async () => subscribedSettings(true);
    renderInvitation();
    await nameField();
    await waitFor(() => expect(screen.queryByRole('checkbox')).toBeNull());
  });

  test('declining saves no name and subscribes nobody', async () => {
    renderInvitation();
    await userEvent.fill(await nameField(), 'Ada Lovelace');
    await userEvent.click(screen.getByText(NEWSLETTER));
    await userEvent.click(screen.getByTestId('invitation-decline'));
    await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/setup?notice=invitation-declined'));
    expect(calls).not.toContain('updateMe');
    expect(submitSubscribe).not.toHaveBeenCalled();
  });
});

describe('a pending invitation for the signed-in recipient', () => {
  test('names the workspace, inviter, role, account and expiry, does not list stored brains, and joins on Accept', async () => {
    api.get = async () => detail({ workspaceName: LONG_WORKSPACE });
    let release = () => {};
    const accepts = vi.fn<() => Promise<unknown>>(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ kind: 'workspace', workspaceId: 'w1' });
        }),
    );
    api.accept = accepts;
    renderInvitation();
    const card = await screen.findByTestId('invitation-pending');
    expect(card.textContent).toContain(`Join ${LONG_WORKSPACE}`);
    expect(card.textContent).toContain(
      'Grace (inviter@example.test) invited you to join as a member.',
    );
    expect(card.textContent).toContain('ada@example.test');
    expect(card.textContent).not.toContain('Handbook');
    expect(card.textContent).toMatch(/This invitation expires on .+\./);
    expect(screen.queryByTestId('invitation-already-member')).toBeNull();

    const accept = screen.getByRole('button', { name: `Join ${LONG_WORKSPACE}` });
    expect(accept.scrollWidth).toBeLessThanOrEqual(accept.clientWidth);
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toBe('');
    expect(accept.contains(status)).toBe(false);
    await userEvent.click(accept);
    await waitFor(() => expect(accept.getAttribute('aria-busy')).toBe('true'));
    expect(accept.textContent).toBe('Joining');
    expect(status.textContent).toBe(`Joining ${LONG_WORKSPACE}…`);
    expect(accept.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(accept);
    expect(screen.getByTestId('invitation-decline').hasAttribute('disabled')).toBe(true);
    accept.click();
    expect(accepts).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
    release();
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
  });

  test.each([
    [
      'seat_payment_failed',
      'invitation-seat-payment-failed',
      false,
      "This workspace's payment didn't go through. We've let the owners know. Try again later.",
    ],
    [
      'seat_billing_blocked',
      'invitation-seat-billing-blocked',
      false,
      "This workspace's billing needs attention, so you can't join yet. Ask a workspace owner to contact support at support@openknowledge.com; trying again won't help.",
    ],
    [
      'seat_billing_unavailable',
      'invitation-seat-billing-unavailable',
      true,
      'We could not add you to Acme right now. Try again in a moment.',
    ],
  ])(
    'explains a seat refused with %s, keeps the invitation open, and joins when accepted again',
    async (reason, testId, _retryable, message) => {
      const accepts = vi
        .fn<() => Promise<unknown>>()
        .mockImplementationOnce(() => seatRefusal(reason))
        .mockResolvedValue({ kind: 'workspace', workspaceId: 'w1' });
      api.accept = accepts;
      renderInvitation();
      await userEvent.click(await screen.findByTestId('invitation-accept'));
      const failure = await screen.findByTestId(testId);
      expect(failure.textContent).toBe(message);
      await waitFor(() => expect(document.activeElement).toBe(failure));
      expect(screen.queryByTestId('invitation-refused')).toBeNull();
      const accept = screen.getByTestId('invitation-accept');
      expect(accept.textContent).toBe('Join Acme');
      expect(assign).not.toHaveBeenCalled();

      await userEvent.click(accept);
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
      expect(accepts).toHaveBeenCalledTimes(2);
    },
  );
  test('tells an existing member they already belong, without promising project access', async () => {
    api.get = async () => detail({ member: true, role: 'admin' });
    renderInvitation();
    const card = await screen.findByTestId('invitation-pending');
    expect(card.textContent).toContain('as an admin');
    expect(screen.getByTestId('invitation-already-member').textContent).toBe(
      'You are already a member of Acme.',
    );
  });

  test.each(['', 'other@example.test', 'Ada (other＠example.test)', 'other﹫example.test'])(
    'shows only the sender address for the name "%s"',
    async (name) => {
      api.get = async () =>
        detail({
          invitedBy: { id: 'user-inviter', name, email: 'inviter@example.test', image: null },
        });
      renderInvitation();
      const card = await screen.findByTestId('invitation-pending');
      expect(card.textContent).toContain('inviter@example.test invited you to join as a member.');
      expect(card.textContent).not.toContain('other');
    },
  );

  test('names no role when the invitation carries a workspace role this version does not know', async () => {
    api.get = async () => detail({ role: 'billing' });
    renderInvitation();
    const card = await screen.findByTestId('invitation-pending');
    expect(card.textContent).toContain('Join Acme');
    expect(card.textContent).toContain('Grace (inviter@example.test) invited you to join.');
  });

  test('declines only after confirmation, then returns to the projects of a person with a workspace', async () => {
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-decline'));
    expect(calls).not.toContain('decline');
    const confirm = await screen.findByTestId('invitation-confirm-decline');
    expect(screen.getByRole('alertdialog').textContent).toContain(
      'This link will stop working. To join later, you need a new invitation from Grace (inviter@example.test), unless Acme lets people from your company join.',
    );
    await userEvent.click(confirm);
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    expect(calls).toContain('decline');
  });

  test.each([
    ['after nothing else', false],
    ['not to an earlier Accept failure', true],
  ])(
    'returns focus to Decline, %s, when the confirmation is cancelled',
    async (_case, acceptFailedFirst) => {
      if (acceptFailedFirst) {
        quietWarnings();
        api.accept = async () => refusal('SERVICE_UNAVAILABLE');
      }
      renderInvitation();
      if (acceptFailedFirst) {
        await userEvent.click(await screen.findByTestId('invitation-accept'));
        await screen.findByTestId('invitation-action-unavailable');
      }
      const decline = await screen.findByTestId('invitation-decline');
      await userEvent.click(decline);
      await userEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(decline));
      expect(calls).not.toContain('decline');
    },
  );

  test('moves focus to the failure message, not Decline, when declining cannot reach the service', async () => {
    quietWarnings();
    api.decline = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-decline'));
    await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
    const message = await screen.findByTestId('invitation-action-unavailable');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(message));
  });

  test('keeps the confirmation open and the decline running when Escape is pressed while declining', async () => {
    let release = () => {};
    const declines = vi.fn<() => Promise<unknown>>(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ id: ID, status: 'declined' });
        }),
    );
    api.decline = declines;
    renderInvitation();
    const decline = await screen.findByTestId('invitation-decline');
    await userEvent.click(decline);
    await screen.findByRole('alertdialog');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    await userEvent.click(decline);
    const dialog = await screen.findByRole('alertdialog');
    const confirm = screen.getByTestId('invitation-confirm-decline');
    await userEvent.click(confirm);
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(true));
    expect(declines).toHaveBeenCalledTimes(1);
    await userEvent.keyboard('{Escape}');
    expect(dialog.hasAttribute('data-open')).toBe(true);
    expect(screen.getByRole('alertdialog')).toBe(dialog);

    release();
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    expect(declines).toHaveBeenCalledTimes(1);
  });

  test('returns focus to Decline when a later confirmation is cancelled after declining failed', async () => {
    quietWarnings();
    api.decline = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    const decline = await screen.findByTestId('invitation-decline');
    await userEvent.click(decline);
    await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
    const message = await screen.findByTestId('invitation-action-unavailable');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(message));

    await userEvent.click(decline);
    await screen.findByRole('alertdialog');
    expect(screen.getByTestId('invitation-action-unavailable')).toBe(message);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(decline));
    expect(screen.getByTestId('invitation-action-unavailable')).toBe(message);
  });

  test.each([
    ['brains', { items: [{ workspaceStanding: 'guest' }], nextCursor: null }],
    ['sharedDocuments', { items: [{ workspaceStanding: 'guest' }], nextCursor: null }],
    ['sharedDocuments', { items: [], nextCursor: 'older' }],
  ] as const)(
    'returns to shared content after declining a workspace with access through %s: %j',
    async (list, page) => {
      api.workspaces = async () => ({ items: [], nextCursor: null });
      api[list] = async () => page;
      renderInvitation();
      await userEvent.click(await screen.findByTestId('invitation-decline'));
      await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    },
  );

  test('sends a person with no workspace to workspace setup after declining', async () => {
    api.workspaces = async () => ({ items: [], nextCursor: null });
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-decline'));
    await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/setup?notice=invitation-declined'));
  });

  test('re-checks the invitation when Accept is refused and shows that it ended meanwhile', async () => {
    api.accept = async () => refusal('CONFLICT');
    renderInvitation();
    const accept = await screen.findByTestId('invitation-accept');
    api.preview = async () => preview({ status: 'canceled' });
    await userEvent.click(accept);
    const card = await screen.findByTestId('invitation-ended-canceled');
    await waitFor(() => expect(document.activeElement).toBe(card.querySelector('h1')));
    expect(assign).not.toHaveBeenCalled();
  });

  test('moves focus to the re-read view when a refused Accept lands on another account', async () => {
    api.accept = async () => refusal('NOT_FOUND');
    renderInvitation();
    const accept = await screen.findByTestId('invitation-accept');
    api.get = async () => refusal('NOT_FOUND');
    await userEvent.click(accept);
    const card = await screen.findByTestId('invitation-wrong-account');
    expect(card.textContent).not.toContain('inviter@example.test');
    await waitFor(() => expect(document.activeElement).toBe(card.querySelector('h1')));
  });

  test('explains a refusal when the invitation still reads as pending', async () => {
    api.accept = async () => refusal('FORBIDDEN');
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    expect((await screen.findByTestId('invitation-refused')).textContent).toContain(
      'This invitation cannot be accepted right now. Ask Grace (inviter@example.test) for a new invitation.',
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId('invitation-pending').querySelector('h1'),
      ),
    );
    expect(assign).not.toHaveBeenCalled();
  });

  test('points to support, not a new invitation, when Accept is refused without a reason and the invitation still reads as pending', async () => {
    api.accept = async () => refusal('CONFLICT');
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    const refused = await screen.findByTestId('invitation-refused');
    expect(refused.textContent).toBe(
      'This invitation cannot be accepted right now. If this keeps happening, contact support at support@openknowledge.com.',
    );
    expect(refused.textContent).not.toContain('for a new invitation');
    expect(assign).not.toHaveBeenCalled();
  });

  test('re-reads without blaming the invitation when Accept says signed out but the invitation still reads as pending', async () => {
    api.accept = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    await waitFor(() => expect(calls.filter((name) => name === 'preview')).toHaveLength(2));
    const card = await screen.findByTestId('invitation-pending');
    await waitFor(() => expect(document.activeElement).toBe(card.querySelector('h1')));
    expect(screen.queryByTestId('invitation-refused')).toBeNull();
  });

  test('shows the signed-out view when the session ended before Accept', async () => {
    api.accept = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    const accept = await screen.findByTestId('invitation-accept');
    api.me = async () => refusal('UNAUTHORIZED');
    api.get = async () => refusal('UNAUTHORIZED');
    await userEvent.click(accept);
    const card = await screen.findByTestId('invitation-signed-out');
    await waitFor(() => expect(document.activeElement).toBe(card.querySelector('h1')));
    expect(screen.queryByTestId('invitation-unconfirmed')).toBeNull();
    expect(assign).not.toHaveBeenCalled();
  });

  test.each([
    [
      'busy',
      409,
      'CONCURRENT_OPERATION',
      {},
      'invitation-busy',
      "Another change to Acme was still being applied, so you haven't joined yet. Your invitation still works. Try again in a moment.",
    ],
    [
      'administrator_required',
      409,
      'ADMINISTRATOR_REQUIRED',
      {},
      'invitation-administrator-required',
      "You can't join Acme yet. Ask one of its admins to check its members and sharing, or to contact support@openknowledge.com. Your invitation still works.",
    ],
    [
      'workspace_read_only',
      409,
      'WORKSPACE_READ_ONLY',
      { reasons: ['workspace_read_only'] },
      'invitation-workspace-read-only',
      'Acme is read-only until a workspace owner subscribes. Your invitation still works once they do.',
    ],
    [
      'brain_access_blocked',
      409,
      'BRAIN_ACCESS_BLOCKED',
      { brainId: 'brain-1' },
      'invitation-brain-access-blocked',
      "A brain in this invitation to Acme can't be shared until we fix a problem with it. Your invitation still works once it's fixed.",
    ],
    [
      'brain_setting_up',
      409,
      'BRAIN_SETTING_UP',
      {},
      'invitation-brain-setting-up',
      "A brain in your invitation to Acme is still being set up, so you haven't joined yet. Your invitation still works. Try again in a moment.",
    ],
    [
      'workspace_membership_limit',
      409,
      'WORKSPACE_MEMBERSHIP_LIMIT',
      {},
      'invitation-membership-limit',
      "You're a member of the maximum number of workspaces. Leave one of them, then try again.",
    ],
  ] as const)(
    'says what an Accept refused with %s means, without asking for a new invitation, and joins when accepted again',
    async (_reason, status, code, data, testId, message) => {
      quietWarnings();
      const accepts = vi
        .fn<() => Promise<unknown>>()
        .mockImplementationOnce(() => acceptRefusal(status, code, data))
        .mockResolvedValue({ kind: 'workspace', workspaceId: 'w1' });
      api.accept = accepts;
      renderInvitation();
      await userEvent.click(await screen.findByTestId('invitation-accept'));
      const failure = await screen.findByTestId(testId);
      expect(failure.textContent).toBe(message);
      await waitFor(() => expect(document.activeElement).toBe(failure));
      expect(screen.queryByTestId('invitation-refused')).toBeNull();
      expect(screen.getByTestId('invitation-pending').textContent).not.toContain(
        'for a new invitation',
      );
      expect(calls.filter((call) => call === 'get')).toHaveLength(1);
      const accept = screen.getByTestId('invitation-accept');
      expect(accept.textContent).toBe('Join Acme');
      expect(assign).not.toHaveBeenCalled();

      await userEvent.click(accept);
      await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
      expect(accepts).toHaveBeenCalledTimes(2);
    },
  );

  test.each([
    ['invitation_unusable', 'INVITATION_UNUSABLE'],
    ['a reason this page does not know', 'A_LATER_CAUSE'],
  ])(
    'still asks for a new invitation when Accept is refused with %s and the invitation reads as pending',
    async (_reason, code) => {
      quietWarnings();
      api.accept = () => acceptRefusal(409, code, {});
      renderInvitation();
      await userEvent.click(await screen.findByTestId('invitation-accept'));
      expect((await screen.findByTestId('invitation-refused')).textContent).toContain(
        'This invitation cannot be accepted right now. Ask Grace (inviter@example.test) for a new invitation.',
      );
    },
  );

  test('asks to try again, with focus on the message, when Accept cannot reach the service', async () => {
    quietWarnings();
    api.accept = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    const message = await screen.findByTestId('invitation-action-unavailable');
    expect(message.textContent).toContain('Your answer was not saved. Try again in a moment.');
    await waitFor(() => expect(document.activeElement).toBe(message));
    expect(screen.queryByTestId('invitation-unconfirmed')).toBeNull();
    expect(screen.getByTestId('invitation-accept').getAttribute('aria-disabled')).toBe('false');
  });

  test('does not claim success or failure when the outcome of Accept is unknown', async () => {
    quietWarnings();
    api.accept = async () => {
      throw new Error('Output validation failed');
    };
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    expect((await screen.findByTestId('invitation-unconfirmed')).textContent).toContain(
      'It may have been saved.',
    );
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('an invitation page restored after going back', () => {
  function pageTransition(type: 'pagehide' | 'pageshow') {
    return act(async () => {
      window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }));
    });
  }

  async function goBackToThePage() {
    await pageTransition('pagehide');
    await pageTransition('pageshow');
  }

  test('shows the invitation as joined once it was accepted', async () => {
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
    api.preview = async () => preview({ status: 'accepted' });
    api.get = async () => detail({ status: 'accepted', acceptedByYou: true, member: true });
    await goBackToThePage();
    expect(await screen.findByTestId('invitation-already-joined')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open Acme' })).toBeTruthy();
  });

  test('shows the invitation as declined once it was declined', async () => {
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-decline'));
    await userEvent.click(await screen.findByTestId('invitation-confirm-decline'));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    api.preview = async () => preview({ status: 'declined' });
    await goBackToThePage();
    expect(await screen.findByTestId('invitation-ended-declined')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  test('keeps an Accept that is still being answered, without reading the invitation again', async () => {
    const answer = Promise.withResolvers<unknown>();
    api.accept = () => answer.promise;
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-accept'));
    await waitFor(() => expect(calls).toContain('accept'));
    const reads = calls.filter((call) => call === 'get').length;
    await goBackToThePage();
    expect(screen.getByTestId('invitation-pending')).toBeTruthy();
    expect(calls.filter((call) => call === 'get')).toHaveLength(reads);
    await act(async () => answer.resolve({ kind: 'workspace', workspaceId: 'w1' }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/~/workspaces/w1?arrival=invited'));
  });
});

describe('an invitation that has ended', () => {
  test('lets the account that accepted it open the workspace when they are still a member', async () => {
    api.preview = async () => preview({ status: 'accepted' });
    api.get = async () =>
      detail({
        status: 'accepted',
        acceptedByYou: true,
        member: true,
        workspaceName: LONG_WORKSPACE,
      });
    renderInvitation();
    const card = await screen.findByTestId('invitation-already-joined');
    expect(
      screen.getByRole('heading', { name: `You're already in ${LONG_WORKSPACE}` }),
    ).toBeTruthy();
    expect(card.textContent).toContain('This invite was used.');
    expect(assign).not.toHaveBeenCalled();
    const open = screen.getByRole('link', { name: `Open ${LONG_WORKSPACE}` });
    expect(open.getAttribute('href')).toBe('/~/workspaces/w1?arrival=invited');
    expect(open.scrollWidth).toBeLessThanOrEqual(open.clientWidth);
  });

  test('Open waits for workspace access that is still being applied, instead of saying the page is not available', async () => {
    api.preview = async () => preview({ status: 'accepted' });
    api.get = async () =>
      detail({ status: 'accepted', acceptedByYou: true, member: true, workspaceId: 'ws_acme' });
    renderInvitation();
    const href = (await screen.findByRole('link', { name: 'Open Acme' })).getAttribute('href');
    cleanup();
    const fake = installSettingsApi({ workspaces: [] });
    onTestFinished(() => {
      queryClient.clear();
      fake.uninstall();
    });
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: [href ?? ''] }),
      trailingSlash: 'preserve',
      scrollRestoration: false,
      defaultHashScrollIntoView: false,
      disableGlobalCatchBoundary: true,
    });
    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await screen.findByRole('heading', { name: 'Your workspace access is being applied' });
    expect(screen.queryByRole('heading', { name: "This page isn't available" })).toBeNull();
  });

  test.each([
    [
      'expired',
      { expiresAt: PAST },
      'This invite has expired',
      'Ask Grace to invite you to Acme again.',
    ],
    [
      'canceled',
      { status: 'canceled' },
      'This invitation was canceled',
      "Check your email for a newer invitation. If you don't have one, ask the person who invited you.",
    ],
    [
      'declined',
      { status: 'declined' },
      'You declined this invitation',
      'You declined this invitation to Acme.',
    ],
  ])('explains a %s invitation to the invited account', async (ending, state, title, text) => {
    api.preview = async () => preview(state);
    renderInvitation();
    const card = await screen.findByTestId(`invitation-ended-${ending}`);
    expect(screen.getByRole('heading').textContent).toBe(title);
    expect(card.textContent).toContain(text);
    if (ending === 'declined')
      expect(card.textContent).toContain('Ask Grace for a new invitation.');
    if (ending === 'canceled') expect(card.textContent).not.toContain('Ask Grace');
    const home = screen.getByTestId('invitation-go-home');
    expect(home.tagName).toBe('A');
    expect(home.getAttribute('href')).toBe('/');
  });

  test.each([
    ['the account', 'me', '[invitation] account failed'],
    ['the invitation', 'get', '[invitation] invitation failed'],
  ] as const)(
    'still explains an ended link when %s cannot be read, and logs why',
    async (_case, read, log) => {
      const warn = quietWarnings();
      api.preview = async () => preview({ status: 'declined' });
      api[read] = async () => refusal('SERVICE_UNAVAILABLE');
      renderInvitation();
      const card = await screen.findByTestId('invitation-ended-declined');
      expect(card.textContent).toContain(
        read === 'me'
          ? 'You declined this invitation to Acme.'
          : 'This invitation to Acme was declined.',
      );
      expect(screen.queryByTestId('invitation-unavailable')).toBeNull();
      expect(warn).toHaveBeenCalledWith(
        log,
        expect.objectContaining({ code: 'SERVICE_UNAVAILABLE' }),
      );
    },
  );

  test('explains an ended link to a signed-out visitor without claiming they declined it', async () => {
    api.preview = async () => preview({ status: 'declined' });
    api.me = async () => refusal('UNAUTHORIZED');
    api.get = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    const card = await screen.findByTestId('invitation-ended-declined');
    expect(screen.getByRole('heading').textContent).toBe('This invitation was declined');
    expect(card.textContent).toContain('This invitation to Acme was declined.');
    expect(card.textContent).not.toContain('You declined');
    expect(screen.getByTestId('invitation-go-home').getAttribute('href')).toBe('/');
    expect(endAccountSession).toHaveBeenCalled();
  });

  test.each([
    ['canceled', { status: 'canceled' }],
    ['expired', { status: 'expired' }],
    ['unknown', { status: 'archived' }],
  ])('offers a signed-out visitor Home on a %s invitation', async (ending, state) => {
    api.preview = async () => preview(state);
    api.me = async () => refusal('UNAUTHORIZED');
    api.get = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    await screen.findByTestId(`invitation-ended-${ending}`);
    const home = screen.getByTestId('invitation-go-home');
    expect(home.tagName).toBe('A');
    expect(home.getAttribute('href')).toBe('/');
  });

  test('explains an ended link to another signed-in account without claiming they declined it', async () => {
    api.preview = async () => preview({ status: 'declined' });
    api.me = async () => ({
      id: 'u2',
      name: 'Bo',
      email: 'bo@example.test',
      deactivatedAt: null,
    });
    api.get = async () => refusal('NOT_FOUND');
    renderInvitation();
    const card = await screen.findByTestId('invitation-ended-declined');
    expect(card.textContent).toContain('This invitation to Acme was declined.');
    expect(screen.getByTestId('invitation-go-home')).toBeTruthy();
  });

  test('ends an invitation in a state it does not know without naming a reason', async () => {
    api.preview = async () => preview({ status: 'archived' });
    renderInvitation();
    const card = await screen.findByTestId('invitation-ended-unknown');
    expect(screen.getByRole('heading').textContent).toBe('This invitation is no longer valid');
    expect(card.textContent).toContain('Ask Grace for a new invitation.');
    expect(card.textContent).not.toContain('canceled');
  });

  test('names a generic inviter when the inviter is no longer known', async () => {
    api.preview = async () => preview({ status: 'declined', inviterName: null });
    renderInvitation();
    expect((await screen.findByTestId('invitation-ended-declined')).textContent).toContain(
      'Ask the person who sent this invitation for a new one.',
    );
  });

  test('asks for a new invitation when the person who accepted it was removed since', async () => {
    api.preview = async () => preview({ status: 'accepted' });
    api.get = async () => detail({ status: 'accepted', acceptedByYou: true, member: false });
    renderInvitation();
    expect((await screen.findByTestId('invitation-ended-removed')).textContent).toContain(
      'This invitation to Acme was already used, and you are no longer a member.',
    );
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('the invitation link opened by someone else', () => {
  test('shows a signed-out visitor the invited email and does not fill it in at sign-in', async () => {
    api.me = async () => refusal('UNAUTHORIZED');
    api.get = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    const card = await screen.findByTestId('invitation-signed-out');
    expect(screen.getByRole('heading', { name: 'Sign in or create an account' })).toBeTruthy();
    expect(card.textContent).toContain('Use ana@example.test to accept.');
    expect(card.textContent).toContain('Grace invited you to join Acme');
    const signIn = screen.getByTestId('invitation-sign-in');
    expect(signIn.tagName).toBe('A');
    expect(signIn.getAttribute('href')).toBe(`/welcome?invitation=${ID}`);
  });

  test("uses the email's generic phrases when the preview withholds unsafe names", async () => {
    api.preview = async () => preview({ workspaceName: null, inviterName: null });
    api.me = async () => refusal('UNAUTHORIZED');
    api.get = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    const card = await screen.findByTestId('invitation-signed-out');
    expect(screen.getByRole('heading', { name: 'Sign in or create an account' })).toBeTruthy();
    expect(card.textContent).toContain('Use ana@example.test to accept.');
    expect(card.textContent).toContain('You were invited to join an OpenKnowledge workspace');
    expect(card.textContent).not.toContain('null');
  });

  test('asks a signed-out visitor to sign in to open an accepted invitation', async () => {
    api.preview = async () => preview({ status: 'accepted' });
    api.me = async () => refusal('UNAUTHORIZED');
    renderInvitation();
    expect((await screen.findByTestId('invitation-signed-out')).textContent).toContain(
      'This invitation to ana@example.test was already accepted. Sign in with that email address to open Acme.',
    );
    expect(screen.getByTestId('invitation-sign-in').getAttribute('href')).toBe(
      `/welcome?invitation=${ID}&mode=login`,
    );
  });

  test.each([
    [
      'a pending',
      'pending',
      'Grace invited ana@example.test to join Acme. Switch to that account to accept it.',
      `/welcome?invitation=${ID}`,
    ],
    [
      'an accepted',
      'accepted',
      'This invitation to ana@example.test was already accepted. Switch to that account to open Acme.',
      `/welcome?invitation=${ID}&mode=login`,
    ],
  ])(
    'names the account and the invited email on %s link for the wrong account, and switches account',
    async (_case, status, ask, destination) => {
      api.preview = async () => preview({ status });
      api.me = async () => ({
        id: 'u2',
        name: 'Bo',
        email: 'bo@example.test',
        deactivatedAt: null,
      });
      api.get = async () => refusal('NOT_FOUND');
      signOutBrowser.mockResolvedValue('/');
      renderInvitation();
      const card = await screen.findByTestId('invitation-wrong-account');
      expect(card.textContent).toContain(ask);
      expect(screen.getByRole('heading').textContent).toBe('This invite is for ana@example.test');
      await userEvent.click(screen.getByTestId('invitation-switch-account'));
      await waitFor(() => expect(assign).toHaveBeenCalledWith(destination));
      expect(signOutBrowser).toHaveBeenCalledTimes(1);
    },
  );

  test('stays put and says so when signing out fails', async () => {
    api.me = async () => ({
      id: 'u2',
      name: 'Bo',
      email: 'bo@example.test',
      deactivatedAt: null,
    });
    api.get = async () => refusal('NOT_FOUND');
    signOutBrowser.mockResolvedValue(null);
    renderInvitation();
    await userEvent.click(await screen.findByTestId('invitation-switch-account'));
    expect(await screen.findByText('Sign-out did not finish. Try again.')).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
  });

  test('reports an unknown link and an unreachable service differently, and retries the latter', async () => {
    quietWarnings();
    api.preview = async () => refusal('NOT_FOUND');
    renderInvitation();
    expect(await screen.findByTestId('invitation-not-found')).toBeTruthy();
    cleanup();

    api.preview = async () => refusal('SERVICE_UNAVAILABLE');
    renderInvitation();
    const retry = await screen.findByTestId('invitation-retry');
    api.preview = async () => preview();
    await userEvent.click(retry);
    expect(await screen.findByTestId('invitation-pending')).toBeTruthy();
  });
});

describe('the signed-in account on an invitation for another account', () => {
  test('is named in the line under the heading', async () => {
    api.get = async () => refusal('NOT_FOUND');
    api.me = async () => ({
      id: 'u1',
      name: 'Ada',
      email: 'ada@example.test',
      image: null,
      deactivatedAt: null,
    });
    renderInvitation();
    const card = await screen.findByTestId('invitation-wrong-account');
    expect(card.textContent).toContain('Signed in as');
    expect(card.textContent).toContain('ada@example.test');
  });
});

describe('an invitation the service never answers', () => {
  test('stops waiting at the client deadline and offers to try again', async () => {
    quietWarnings();
    const sent = Promise.withResolvers<void>();
    let requests = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        requests += 1;
        if (requests === 4) sent.resolve();
        return new Promise<Response>(() => {});
      }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });
    renderWithI18n(<InvitationApp invitationId={ID} navigation={{ assign }} />);
    await sent.promise;

    await act(() => vi.advanceTimersByTimeAsync(PUBLIC_API_CLIENT_TIMEOUT_MS - 1));
    expect(screen.getByTestId('invitation-loading')).toBeTruthy();
    expect(screen.queryByTestId('invitation-unavailable')).toBeNull();

    await act(() => vi.advanceTimersByTimeAsync(1));
    await vi.waitFor(() => expect(screen.getByTestId('invitation-unavailable')).toBeTruthy());
    expect(screen.getByTestId('invitation-retry')).toBeTruthy();
    expect(requests).toBe(4);
  });
});

const DELETED_ADA = {
  id: 'user_ada_lovelace_000000000000000000',
  name: 'Ada',
  email: 'ada@example.test',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: new Date(2026, 10, 13, 12).toISOString(),
} as const;

describe('an invitation opened by a deleted account', () => {
  test('shows the deleted-account screen instead of the invitation, and the invitation once the account is reactivated', async () => {
    const fake = installSettingsApi({
      account: DELETED_ADA,
      workspaces: [{ workspaceId: 'ws_other', name: 'Other', alias: 'other' }],
    });
    onTestFinished(() => {
      queryClient.clear();
      fake.uninstall();
    });
    api.me = async () => DELETED_ADA;
    renderWithI18n(
      <QueryClientProvider client={queryClient}>
        <InvitationApp invitationId={ID} connect={async () => client()} navigation={{ assign }} />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole('heading', {
        level: 1,
        name: 'This account was deleted on November 13, 2026',
      }),
    ).toBeTruthy();
    expect(screen.queryByTestId('invitation-pending')).toBeNull();
    expect(calls).not.toContain('accept');

    api.me = async () => ({ ...DELETED_ADA, deactivatedAt: null });
    await userEvent.click(screen.getByRole('button', { name: 'Reactivate account' }));

    expect(await screen.findByTestId('invitation-pending')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /This account was deleted/ })).toBeNull();
  });
});

describe('a pending invitation after the browser translates the page', () => {
  test('Accept shows Joining, then offers Join again when it cannot reach the service', async () => {
    quietWarnings();
    api.get = async () => detail({ workspaceName: 'Acme' });
    const answer = Promise.withResolvers<void>();
    api.accept = () => answer.promise.then(() => refusal('SERVICE_UNAVAILABLE'));
    renderInvitation();
    const accept = await screen.findByTestId('invitation-accept');
    translateTextLikeChrome(document.body);

    await userEvent.click(accept);
    await waitFor(() => expect(accept.getAttribute('aria-busy')).toBe('true'));
    expect(accept.textContent).toBe('Joining');
    translateTextLikeChrome(document.body);
    answer.resolve();

    await screen.findByTestId('invitation-action-unavailable');
    expect(accept.isConnected).toBe(true);
    expect(accept.getAttribute('aria-busy')).toBe('false');
    expect(accept.textContent).toBe('Join Acme');
  });
});
