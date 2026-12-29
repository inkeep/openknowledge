import {
  broadcastAccountSignOut,
  broadcastAccountSignOutSettled,
} from '@inkeep/openknowledge-core/cloud-constants';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  createPublicApiClient,
  type PublicApiInputs,
  type PublicApiOutputs,
  WORKSPACE_ACTIONS,
} from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { DESKTOP_CLOUD_SERVER } from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { installShellClients } from '@/cloud-web/shell-data';
import {
  answerUnsentCommentsQuestion,
  unsentCommentsQuestion,
} from '@/cloud-web/sign-out-question.test-helper';
import { ShellSignOutQuestions } from '@/cloud-web/use-shell-sign-out';
import { BRAIN_INVITATION, NORTHWIND_SHARED_FILE } from '@/cloud-web/workspace-join.test-helper';
import {
  leaveUnfinishedComment,
  stopAnsweringStorage,
  unfinishedComments,
} from '@/comments/stored-comment-draft.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { noticeTitlesUntilNow } from '@/components/ui/base-toast.test-helper';
import { subscribeAccountSignOut } from '@/lib/account-sign-out';
import { switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import { notePageAccountChanged, resetPageAccountForTests } from '@/lib/page-account';
import { nextPageNavigation } from '@/lib/page-navigation.test-helper';
import type { OfferedPlan, TrialOffer } from '@/lib/plan-offers';
import {
  CREATOR_PLAN,
  MAX_PLAN,
  OFFERED_PLANS,
  OFFERED_PLANS_WITHOUT_BILLING,
  PLAN_IDS,
  SIGN_UP_TRIALS,
  TEAMS_PRO_PLAN,
} from '@/lib/plan-offers.test-helper';
import { readSetupFollowUps } from '@/lib/setup-follow-ups';
import { toast } from '@/lib/toast';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { pasteText } from '@/test-utils/chip-fields.test-helper';
import {
  type DocumentNavigations,
  recordDocumentNavigations,
  resolvedHref,
} from '@/test-utils/document-navigations.test-helper';
import { applyTheme, colorContrastOf } from '../../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { LauncherSetupWorkspaceApp, SetupWorkspaceApp } from './SetupWorkspaceApp';
import { parseSetupStep } from './setup-workspace';

const api = vi.hoisted(() => ({ fake: {} as Record<string, unknown> }));

vi.mock('@/lib/public-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/public-api-client')>()),
  connectPublicApi: async () =>
    Object.assign(() => {
      throw new Error('the client is a callable proxy and must never be invoked directly');
    }, api.fake),
}));

const submitSubscribe = vi.hoisted(() => vi.fn<typeof import('@/lib/subscribe').submitSubscribe>());

vi.mock('@/lib/subscribe', () => ({ submitSubscribe }));

const host = window.location.host;
let navigations: DocumentNavigations;
const TRIAL_END = '2027-01-01T00:00:00.000Z';

const LAUNCH_TRIAL_OVER = SIGN_UP_TRIALS.map((offer) => ({
  ...offer,
  endsAt: '2026-01-01T12:00:00.000Z',
}));

function backThroughSignIn() {
  const next = encodeURIComponent(`/setup${window.location.search}`);
  return resolvedHref(`/welcome?mode=login&next=${next}`);
}

function visit(search: string) {
  history.replaceState(history.state, '', `/setup${search}`);
}

type Call = (input: Record<string, unknown>) => Promise<unknown>;
type CreateCall = (input: PublicApiInputs['workspaces']['create']) => Promise<unknown>;

function ownerRead(workspaceId: string, mayManageCompanyDomains: boolean) {
  const allowed = { allowed: true, reasons: [] };
  return {
    id: workspaceId,
    kind: 'team',
    capabilities: {
      ...Object.fromEntries(WORKSPACE_ACTIONS.map((action) => [action, allowed])),
      manageCompanyDomains: mayManageCompanyDomains
        ? allowed
        : { allowed: false, reasons: ['membership_pending'] },
    },
  };
}

function createdWorkspace(kind: 'personal' | 'team', name: string) {
  return {
    workspace: {
      kind,
      id: kind === 'team' ? 'w-team' : 'w-personal',
      name,
      alias: 'alias',
      role: 'owner',
      plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
    },
    membershipState: 'applied',
  };
}

function signedIn({
  email = 'sarah@inkeep.test',
  name = 'Sarah Lee',
  companyDomain = 'inkeep.test',
  workspaces = [],
  create = async ({ body }) => createdWorkspace(body.kind, body.kind === 'team' ? body.name : name),
  getWorkspace = async (input) => ownerRead(String(input.workspaceId), true),
  invite = async () => invitation(),
  approveDomain = async (input) => ({
    domain: input.domain,
    approvedBy: { id: 'u', name, image: null, email },
    approvedAt: TRIAL_END,
  }),
  joinable = [],
  joinableList,
  join = async (input) => ({ workspaceId: input.workspaceId }),
  invitationsList = servedInvitations([]),
  fileInvitationsList = servedFileInvitations([]),
  brainInvitations = [],
  sharedPages = [],
  sharedBrains = [],
  accept = async () => ({ kind: 'workspace', workspaceId: 'w-accepted' }),
  decline = async () => ({ id: 'i', status: 'declined' }),
  plansList = servedPlans(OFFERED_PLANS),
  trialOffersList = servedTrialOffers(SIGN_UP_TRIALS),
  workspacesList,
  subscribed = false,
  settingsGet,
  updateMe = async () => ({}),
  updateSettings = async () => ({ settings: {} }),
}: {
  email?: string;
  name?: string;
  companyDomain?: string | null;
  workspaces?: readonly { id: string }[];
  create?: CreateCall;
  invite?: Call;
  approveDomain?: Call;
  getWorkspace?: Call;
  joinable?: readonly {
    id: string;
    name: string;
    alias: string;
    domain: string;
  }[];
  joinableList?: Call;
  join?: Call;
  invitationsList?: Call;
  fileInvitationsList?: Call;
  brainInvitations?: readonly (typeof BRAIN_INVITATION)[];
  sharedPages?: readonly (typeof NORTHWIND_SHARED_FILE)[];
  sharedBrains?: readonly { readonly workspaceStanding: 'guest' }[];
  accept?: Call;
  decline?: Call;
  plansList?: Call;
  trialOffersList?: Call;
  workspacesList?: Call;
  subscribed?: boolean;
  settingsGet?: Call;
  updateMe?: Call;
  updateSettings?: Call;
} = {}) {
  const accepted = new Set<string>();
  const calls = {
    updateMe: vi.fn(updateMe),
    updateSettings: vi.fn(updateSettings),
    create: vi.fn(create),
    invite: vi.fn(invite),
    approveDomain: vi.fn(approveDomain),
    getWorkspace: vi.fn(getWorkspace),
    join: vi.fn(join),
    invitationsList: vi.fn<Call>(async (input) =>
      withoutAccepted(await invitationsList(input), accepted),
    ),
    fileInvitationsList: vi.fn<Call>(fileInvitationsList),
    accept: vi.fn<Call>(async (input) => {
      const answer = await accept(input);
      accepted.add(String(input.invitationId));
      return answer;
    }),
    decline: vi.fn<Call>(decline),
    joinableList: vi.fn<Call>(
      joinableList ?? (async () => ({ items: joinable, nextCursor: null })),
    ),
  };
  api.fake = {
    me: {
      get: async () => ({
        id: 'u',
        name,
        email,
        image: null,
        imageSource: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        companyDomain,
        deactivatedAt: null,
      }),
      update: calls.updateMe,
      settings: {
        get:
          settingsGet ??
          (async () => ({
            settings: {
              'emails.subscribedToMarketing': {
                value: subscribed,
                source: subscribed ? 'chosen' : 'default',
                capabilities: { change: { allowed: true, reasons: [] } },
              },
            },
          })),
        update: calls.updateSettings,
      },
      sharedDocuments: { list: async () => ({ items: sharedPages, nextCursor: null }) },
      joinableWorkspaces: { list: calls.joinableList },
      invitations: {
        list: (input: Record<string, unknown>) =>
          input.kind === 'brain'
            ? Promise.resolve({ items: brainInvitations, nextCursor: null })
            : input.kind === 'document'
              ? calls.fileInvitationsList(input)
              : calls.invitationsList(input),
        accept: calls.accept,
        decline: calls.decline,
      },
    },
    brains: { list: async () => ({ items: sharedBrains, nextCursor: null }) },
    plans: { list: plansList },
    trialOffers: { list: trialOffersList },
    workspaces: {
      list:
        workspacesList ??
        (async () => ({
          items: workspaces.map((workspace) => ({
            ...workspace,
            kind: 'team',
            name: 'Acme',
            alias: 'acme',
            role: 'member',
            plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
            membershipState: 'applied',
          })),
          nextCursor: null,
        })),
      create: calls.create,
      get: calls.getWorkspace,
      join: calls.join,
      invitations: { create: calls.invite },
      companyDomains: { approve: calls.approveDomain },
    },
  };
  return calls;
}

function failingApi(code: string) {
  const fail = async () => {
    throw Object.assign(new Error(code), { code });
  };
  return { me: { get: fail }, workspaces: { list: fail } };
}

function invitation() {
  return {
    kind: 'workspace' as const,
    id: 'i',
    workspaceId: 'w-team',
    email: 'ana@acme.com',
    role: 'member',
    invitedBy: { id: 'usr_setup', name: 'Sarah Lee', email: 'sarah@example.com', image: null },
    status: 'pending',
    brains: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    emailDelivery: 'sent',
    invitationUrl: 'https://example.test/i',
    expiresAt: TRIAL_END,
  };
}

function servedPlans(items: readonly OfferedPlan[]): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () => Response.json({ items, nextCursor: null }),
    }).plans.list(input);
}

function servedTrialOffers(items: readonly TrialOffer[]): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () => Response.json({ items, nextCursor: null }),
    }).trialOffers.list(input);
}

type ReceivedInvitation = PublicApiOutputs['me']['invitations']['list']['items'][number];
type InvitationForYou = Extract<ReceivedInvitation, { kind: 'workspace' }>;
type FileInvitationForYou = Extract<ReceivedInvitation, { kind: 'document' }>;

const UNNAMED_INVITER = { id: 'user-unnamed', name: '', image: null, email: null };

function invitationForYou(
  workspaceId: string,
  fields: Partial<InvitationForYou> = {},
): InvitationForYou {
  return {
    kind: 'workspace',
    id: `i-${workspaceId}`,
    workspaceId,
    workspaceAlias: workspaceId,
    workspaceName: workspaceId,
    invitedBy: {
      id: 'user-inviter',
      name: 'Ada Park',
      image: null,
      email: 'inviter@example.test',
    },
    email: 'ana@example.test',
    role: 'member',
    status: 'pending',
    acceptedByYou: false,
    brains: [],
    member: false,
    createdAt: TRIAL_END,
    expiresAt: TRIAL_END,
    ...fields,
  };
}

function withoutAccepted(listed: unknown, accepted: ReadonlySet<string>): unknown {
  if (typeof listed !== 'object' || listed === null || !('items' in listed)) return listed;
  if (!Array.isArray(listed.items)) return listed;
  return {
    ...listed,
    items: listed.items.filter(
      (item: unknown) =>
        !(
          typeof item === 'object' &&
          item !== null &&
          'id' in item &&
          accepted.has(String(item.id))
        ),
    ),
  };
}

function servedInvitations(items: readonly InvitationForYou[]): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () => Response.json({ items, nextCursor: null }),
    }).me.invitations.list(input);
}

function servedFileInvitations(items: readonly FileInvitationForYou[]): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () => Response.json({ items, nextCursor: null }),
    }).me.invitations.list(input);
}

function servedFileAcceptance(path: string): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () =>
        Response.json({
          ...fileInvitationForYou(),
          id: String(input.invitationId),
          status: 'accepted',
          acceptedByYou: true,
          url: `https://cloud.example.test${path}`,
        }),
    }).me.invitations.accept({ invitationId: String(input.invitationId) });
}

function fileInvitationForYou(fields: Partial<FileInvitationForYou> = {}): FileInvitationForYou {
  return {
    kind: 'document',
    id: 'finv-roadmap',
    documentId: '3f6b8d21-9c4e-4a7b-b2d5-1e8f0c6a9d34',
    email: 'ana@example.test',
    role: 'viewer',
    status: 'pending',
    acceptedByYou: false,
    workspaceId: 'w-northwind',
    workspaceAlias: 'northwind',
    brainId: '7a1c0e44-2b9d-4f3e-8c51-6d2e9b0a4f17',
    brainAlias: 'handbook',
    workspaceName: 'Northwind',
    invitedBy: {
      id: 'user-inviter',
      name: 'Ada Park',
      image: null,
      email: 'inviter@example.test',
    },
    documentTitle: 'Q4 roadmap',
    path: storedDocumentPath('Q4 roadmap.md'),
    createdAt: '2026-12-01T12:00:00.000Z',
    expiresAt: '2027-01-01T12:00:00.000Z',
    ...fields,
  };
}

function servedAcceptance(workspaceId: string): Call {
  return (input) =>
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'full',
      fetch: async () =>
        Response.json({
          kind: 'workspace',
          id: String(input.invitationId),
          workspaceId,
          workspaceAlias: workspaceId,
          workspaceName: 'Beta',
          email: 'ana@example.test',
          role: 'member',
          status: 'accepted',
          invitedBy: {
            id: 'user-inviter',
            name: 'Ada Park',
            image: null,
            email: 'inviter@example.test',
          },
          createdAt: '2026-12-01T12:00:00.000Z',
          expiresAt: '2027-01-01T12:00:00.000Z',
          brains: [],
          member: true,
          acceptedByYou: true,
        }),
    }).me.invitations.accept({ invitationId: String(input.invitationId) });
}

function realClient(answer: () => Promise<Response>) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: answer,
  });
}

async function caught(call: Promise<unknown>): Promise<unknown> {
  return call.then(
    () => {
      throw new Error('expected the call to fail');
    },
    (error: unknown) => error,
  );
}

function approvalError(status: number, code: string, data?: unknown): Promise<unknown> {
  return caught(
    realClient(async () =>
      publicApiError(status, code, code, data),
    ).workspaces.companyDomains.approve({ workspaceId: 'w-team', domain: 'inkeep.test' }),
  );
}

const CREATION_KEY = expect.stringMatching(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
);

function createRefusal(status: number, code: string, data?: unknown): Call {
  return async () => {
    throw await caught(
      realClient(async () => publicApiError(status, code, code, data)).workspaces.create({
        body: {
          kind: 'personal',
        },
      }),
    );
  };
}

const refuseInvitations: Call = async () => {
  throw await caught(
    realClient(async () => publicApiError(403, 'FORBIDDEN', 'FORBIDDEN')).me.invitations.list({}),
  );
};

function inviteError(status: number, code: string, data?: unknown): Promise<unknown> {
  return caught(
    realClient(async () => publicApiError(status, code, code, data)).workspaces.invitations.create({
      workspaceId: 'w',
      kind: 'workspace',
      email: 'x@acme.com',
      role: 'member',
      brains: [],
    }),
  );
}

function droppedConnection(): Promise<unknown> {
  return caught(
    realClient(async () => {
      throw new TypeError('Failed to fetch');
    }).workspaces.create({ body: { kind: 'personal' } }),
  );
}

const UNCONFIRMED_MESSAGE =
  "OpenKnowledge did not confirm whether your workspace was created. Try again. You won't get a second one.";

const OFFLINE_MESSAGE = 'You appear to be offline. Check your connection and try again.';

const ACME_JOINABLE = {
  id: 'w-acme',
  name: 'Acme',
  alias: 'acme',
  domain: 'inkeep.test',
};

function goOffline() {
  const reading = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  onTestFinished(() => reading.mockRestore());
}

function renderSetup() {
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <LauncherSetupWorkspaceApp />
    </QueryClientProvider>,
  );
}

function renderDesktopWindowSetup() {
  return renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <ShellSignOutQuestions>
        <SetupWorkspaceApp
          desktopWindow
          stepNavigation={{
            step: parseSetupStep(null),
            go: () => {},
            replace: () => {},
            back: () => {},
          }}
        />
      </ShellSignOutQuestions>
    </QueryClientProvider>,
  );
}

async function chooseTeam() {
  await userEvent.click(await screen.findByRole('radio', { name: /^Team/ }));
  await continueToDetails();
  return screen.getByTestId<HTMLInputElement>('setup-team-name');
}

async function continueToDetails() {
  await userEvent.click(await screen.findByRole('button', { name: 'Continue' }));
  await screen.findByTestId('setup-details-form');
}

async function backToTypes() {
  await userEvent.click(screen.getByRole('button', { name: 'Back' }));
  await screen.findByRole('button', { name: 'Continue' });
}

async function create() {
  if (screen.queryByTestId('setup-details-form') === null) await continueToDetails();
  await userEvent.click(screen.getByTestId('setup-create'));
}

function createFormShown() {
  return screen.queryByRole('button', { name: 'Continue' }) !== null;
}

function detailsShown() {
  return screen.queryByRole('button', { name: 'Create workspace' }) !== null;
}

async function chooseWorkspace(name: string) {
  await userEvent.click(await screen.findByRole('button', { name: `Join ${name}` }));
  await screen.findByRole('heading', { level: 1, name: `Join ${name}` });
}

async function joinFromList(name: string) {
  await chooseWorkspace(name);
  await userEvent.click(screen.getByRole('button', { name: `Join ${name}` }));
}

function goToCreateStep() {
  return userEvent.click(screen.getByRole('button', { name: 'Create new workspace' }));
}

function pageHeading() {
  return screen.getByRole('heading', { level: 1 });
}

beforeAll(() => {
  installShellClients();
});

beforeEach(() => {
  const runnerUrl = location.href;
  onTestFinished(() => history.replaceState(history.state, '', runnerUrl));
  navigations = recordDocumentNavigations();
  submitSubscribe.mockReset();
  submitSubscribe.mockResolvedValue({ ok: true });
  sessionStorage.clear();
  visit('');
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
});

describe('SetupWorkspaceApp', () => {
  test('applies the stored language without a personal settings place', async () => {
    await import('@/locales/fr/messages.json');
    signedIn();
    const previousLanguage = document.documentElement.lang;
    const previousCache = localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY);
    onTestFinished(() => {
      cleanup();
      document.documentElement.lang = previousLanguage;
      if (previousCache === null) localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
      else localStorage.setItem(LANGUAGE_CACHE_STORAGE_KEY, previousCache);
      i18n.activate('en');
    });
    document.documentElement.lang = 'en';
    localStorage.setItem(
      LANGUAGE_CACHE_STORAGE_KEY,
      JSON.stringify({ pref: 'fr', locale: 'fr', dir: 'ltr' }),
    );

    renderSetup();

    await waitFor(() => expect(document.documentElement.lang).toBe('fr'));
  });

  test('still creates a workspace when the plans offered cannot be read and whether you subscribed is not answered', async () => {
    const calls = signedIn({
      plansList: async (input) => {
        throw await caught(
          realClient(async () =>
            publicApiError(500, 'INTERNAL_SERVER_ERROR', 'INTERNAL_SERVER_ERROR'),
          ).plans.list(input),
        );
      },
      settingsGet: () => new Promise(() => {}),
    });
    renderSetup();
    const personal = await screen.findByTestId('setup-start-personal');
    expect(personal.textContent).toContain('A private workspace for your notes and AI tools.');
    expect(within(personal).queryByTestId('plan-badge')).toBeNull();
    expect(personal.textContent).not.toContain('Free until');
    const team = screen.getByTestId('setup-start-team');
    expect(team.textContent).toContain('Invite teammates and collaborate in a shared workspace.');
    expect(within(team).queryByTestId('plan-badge')).toBeNull();
    expect(screen.queryByTestId('setup-plans-line')).toBeNull();
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/~/workspaces/w-personal?arrival=created'),
      ),
    );
    expect(calls.create).toHaveBeenCalledWith({
      body: { kind: 'personal', idempotencyKey: CREATION_KEY },
    });
  });

  test('goes through sign-in once a sign-out in another window has worked, also when the workspace being created is answered then', async () => {
    const answer = Promise.withResolvers<unknown>();
    const calls = signedIn({ create: () => answer.promise });
    renderSetup();
    await create();
    await waitFor(() => expect(calls.create).toHaveBeenCalledOnce());

    const heard = vi.fn();
    onTestFinished(
      subscribeAccountSignOut((waitUntilSettled) => void waitUntilSettled(60_000).then(heard)),
    );

    broadcastAccountSignOut();
    broadcastAccountSignOutSettled(false);
    await waitFor(() => expect(heard).toHaveBeenCalledExactlyOnceWith({ signedOut: false }));
    await act(async () => {});
    expect(screen.getByTestId('setup-account')).toHaveTextContent('sarah@inkeep.test');
    expect(navigations.all).toEqual([]);

    broadcastAccountSignOut();
    broadcastAccountSignOutSettled(true);
    await waitFor(() => expect(navigations.urls()).toEqual([backThroughSignIn()]));
    expect(screen.queryByTestId('setup-account')).toBeNull();

    answer.resolve(createdWorkspace('personal', 'Sarah Lee'));
    await waitFor(() =>
      expect(navigations.urls()).toEqual([backThroughSignIn(), backThroughSignIn()]),
    );
  });

  test.each([
    {
      place: 'the workspace it created',
      options: {
        create: async () => {
          notePageAccountChanged();
          return createdWorkspace('personal', 'Sarah Lee');
        },
      },
      choose: create,
    },
    {
      place: 'the file it opened',
      options: {
        fileInvitationsList: servedFileInvitations([fileInvitationForYou()]),
        accept: async (input: Record<string, unknown>) => {
          notePageAccountChanged();
          return servedFileAcceptance('/northwind/plans/~/Q4%20roadmap')(input);
        },
      },
      choose: async () =>
        userEvent.click(await screen.findByRole('button', { name: 'Open Q4 roadmap' })),
    },
  ])(
    'goes through sign-in instead of to $place when another account was found signed in meanwhile',
    async ({ options, choose }) => {
      signedIn(options);
      renderSetup();
      await choose();
      await waitFor(() => expect(navigations.urls()).toEqual([backThroughSignIn()]));
    },
  );

  test('creates a personal workspace without fields, subscribing nobody and leaving the name alone, and lands on Home with it shown', async () => {
    const calls = signedIn();
    renderSetup();
    await screen.findByTestId('setup-account');
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/~/workspaces/w-personal?arrival=created'),
      ),
    );
    expect(calls.create).toHaveBeenCalledWith({
      body: { kind: 'personal', idempotencyKey: CREATION_KEY },
    });
    expect(screen.queryByRole('heading', { name: 'Invite teammates' })).toBeNull();
    expect(calls.updateMe).not.toHaveBeenCalled();
    expect(submitSubscribe).not.toHaveBeenCalled();
    expect(calls.updateSettings).not.toHaveBeenCalled();
    expect(readSetupFollowUps('u')).toEqual([]);
  });

  describe('the details step', () => {
    const newsletter = () =>
      screen.queryByRole('checkbox', { name: 'Email me product updates and tips' });
    const landsOnHome = () =>
      waitFor(() =>
        expect(navigations.urls()).toContain(
          resolvedHref('/~/workspaces/w-personal?arrival=created'),
        ),
      );

    test('asks a Personal workspace for your name, suggested from the email address, and the newsletter, unchecked, and creates nothing without a name', async () => {
      const calls = signedIn({ email: 'priya.nair@example.test', name: 'priya.nair@example.test' });
      renderSetup();
      await continueToDetails();

      expect(pageHeading().textContent).toBe('Set up your workspace');
      await waitFor(() => expect(document.activeElement).toBe(pageHeading()));
      expect(screen.getAllByRole<HTMLInputElement>('textbox').map((field) => field.value)).toEqual([
        'Priya Nair',
      ]);
      expect(newsletter()?.getAttribute('aria-checked')).toBe('false');
      expect(screen.queryByTestId('setup-workspace-url')).toBeNull();
      expect(screen.queryByTestId('setup-company-access')).toBeNull();

      const name = screen.getByRole('textbox', { name: 'Your name' });
      await userEvent.clear(name);
      await create();
      expect((await screen.findByTestId('setup-person-name-error')).textContent).toBe(
        'Enter your name.',
      );
      expect(name).toBeInvalid();
      expect(document.activeElement).toBe(name);
      expect(calls.create).not.toHaveBeenCalled();
    });

    test('goes back to the choice it came from, by its own Back and by the browser’s', async () => {
      signedIn();
      renderSetup();
      await chooseTeam();
      expect(window.location.search).toBe('?step=details');

      await backToTypes();
      expect(window.location.search).toBe('');
      expect(screen.getByRole('radio', { name: /^Team/ }).getAttribute('aria-checked')).toBe(
        'true',
      );

      await continueToDetails();
      history.back();
      await waitFor(() => expect(createFormShown()).toBe(true));
      expect(detailsShown()).toBe(false);
    });

    test('opens on the choice of workspace when the page is loaded at this step', async () => {
      visit('?step=details');
      signedIn();
      renderSetup();
      await screen.findByRole('button', { name: 'Continue' });
      expect(detailsShown()).toBe(false);
      await waitFor(() => expect(window.location.search).toBe('?step=create'));

      await continueToDetails();
      history.back();
      await waitFor(() => expect(createFormShown()).toBe(true));
      expect(window.location.search).toBe('?step=create');
    });

    test('a checked newsletter box leaves the account’s sign-up for the new workspace page', async () => {
      const calls = signedIn();
      renderSetup();
      await continueToDetails();
      await userEvent.click(screen.getByText('Email me product updates and tips'));
      expect(newsletter()?.getAttribute('aria-checked')).toBe('true');
      await create();
      await landsOnHome();

      expect(readSetupFollowUps('u')).toEqual([
        {
          workspaceId: 'w-personal',
          membershipApplied: true,
          companyAccess: null,
          newsletter: { email: 'sarah@inkeep.test', state: 'pending' },
        },
      ]);
      expect(submitSubscribe).not.toHaveBeenCalled();
      expect(calls.updateSettings).not.toHaveBeenCalled();
    });

    test('signs nobody up from a box that went away because the account already subscribed', async () => {
      const settings = Promise.withResolvers<unknown>();
      signedIn({ settingsGet: () => settings.promise });
      renderSetup();
      await continueToDetails();
      await userEvent.click(screen.getByText('Email me product updates and tips'));
      settings.resolve({
        settings: {
          'emails.subscribedToMarketing': {
            value: true,
            source: 'chosen',
            capabilities: { change: { allowed: true, reasons: [] } },
          },
        },
      });
      await waitFor(() => expect(newsletter()).toBeNull());
      await create();
      await landsOnHome();

      expect(submitSubscribe).not.toHaveBeenCalled();
      expect(readSetupFollowUps('u')).toEqual([]);
    });

    test('saves a changed name before creating the workspace, and again when it changes back after a failed try', async () => {
      const refuse = createRefusal(503, 'SERVICE_UNAVAILABLE');
      let tries = 0;
      const calls = signedIn({
        create: async (input) => {
          tries += 1;
          if (tries === 1) return refuse(input);
          return {
            workspace: {
              kind: 'personal',
              id: 'w-personal',
              name: 'Sarah Lee',
              alias: 'alias',
              role: 'owner',
              plan: { id: 'max', name: 'Max', trialEndsAt: TRIAL_END },
            },
            membershipState: 'applied',
          };
        },
      });
      renderSetup();
      await continueToDetails();
      const name = screen.getByRole('textbox', { name: 'Your name' });
      await userEvent.fill(name, ' Sarah Park ');
      await create();
      await screen.findByTestId('setup-create-error');

      await userEvent.fill(name, 'Sarah Lee');
      await create();
      await landsOnHome();
      expect(calls.updateMe.mock.calls).toEqual([
        [{ name: 'Sarah Park' }],
        [{ name: 'Sarah Lee' }],
      ]);
      expect(calls.updateMe.mock.invocationCallOrder[0]).toBeLessThan(
        calls.create.mock.invocationCallOrder[0] ?? 0,
      );
    });

    describe('for an account that already has a workspace', () => {
      const existing = { workspaces: [{ id: 'w1' }] };

      test('creates a Personal workspace from the first screen, asking nothing, and says there why one was not created', async () => {
        const refuse = createRefusal(503, 'SERVICE_UNAVAILABLE');
        const calls = signedIn({
          ...existing,
          create: async (input) =>
            calls.create.mock.calls.length === 1
              ? refuse(input)
              : {
                  workspace: { id: 'w-personal', kind: 'personal', name: 'Sarah', alias: 'sarah' },
                  membershipState: 'applied',
                },
        });
        renderSetup();
        await userEvent.click(await screen.findByRole('button', { name: 'Create workspace' }));
        expect((await screen.findByTestId('setup-create-error')).textContent).toBe(
          'OpenKnowledge is temporarily unavailable. Try again in a few minutes.',
        );
        expect(screen.getByRole('radio', { name: /^Personal/ })).toBeVisible();
        expect(window.location.search).toBe('');

        await userEvent.click(screen.getByRole('button', { name: 'Create workspace' }));
        await landsOnHome();
        expect(calls.create).toHaveBeenLastCalledWith({
          body: { kind: 'personal', idempotencyKey: CREATION_KEY },
        });
        expect(calls.updateMe).not.toHaveBeenCalled();
        expect(submitSubscribe).not.toHaveBeenCalled();
      });

      test('asks a Team for its name alone, with no name or newsletter of your own', async () => {
        const calls = signedIn(existing);
        renderSetup();
        await chooseTeam();

        expect(screen.queryByRole('textbox', { name: 'Your name' })).toBeNull();
        expect(newsletter()).toBeNull();
        expect(screen.getByTestId('setup-workspace-url')).toBeVisible();
        expect(screen.getByTestId('setup-company-access')).toBeVisible();

        await create();
        await screen.findByRole('heading', { name: 'Invite teammates' });
        expect(calls.updateMe).not.toHaveBeenCalled();
        expect(submitSubscribe).not.toHaveBeenCalled();
      });

      test('shows no empty details step when the browser goes forward to it as Personal', async () => {
        signedIn(existing);
        renderSetup();
        await chooseTeam();
        history.back();
        await userEvent.click(await screen.findByRole('radio', { name: /^Personal/ }));
        history.forward();
        await waitFor(() => expect(window.location.search).toBe('?step=create'));

        expect(screen.getByRole('radio', { name: /^Personal/ })).toBeVisible();
        expect(screen.queryByTestId('setup-details-form')).toBeNull();
      });
    });

    test('keeps asking when a workspace turns up in another tab partway through', async () => {
      let items: readonly Record<string, unknown>[] = [];
      signedIn({ workspacesList: async () => ({ items, nextCursor: null }) });
      renderSetup();
      await continueToDetails();
      items = [{ id: 'w1', name: 'Acme', alias: 'acme', role: 'member', plan: CREATOR_PLAN }];
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      await userEvent.click(screen.getByText('Email me product updates and tips'));

      await backToTypes();
      await screen.findByTestId('setup-open-projects');
      await continueToDetails();
      expect(newsletter()?.getAttribute('aria-checked')).toBe('true');
    });

    test('still creates the workspace when the name cannot be saved', async () => {
      signedIn({
        updateMe: async () => {
          throw await caught(
            realClient(async () =>
              publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
            ).me.update({ name: 'Sarah Park' }),
          );
        },
      });
      renderSetup();
      await continueToDetails();
      await userEvent.fill(screen.getByRole('textbox', { name: 'Your name' }), 'Sarah Park');
      await create();
      await landsOnHome();
    });
  });

  describe('joining a workspace from the list', () => {
    const NEWSLETTER = 'Email me product updates and tips';
    const BETA = {
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
      accept: servedAcceptance('w-beta'),
    };
    const nameField = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Your name' });
    const clickJoin = (name: string) =>
      userEvent.click(screen.getByRole('button', { name: `Join ${name}` }));
    const landsIn = (path: string) =>
      waitFor(() => expect(navigations.urls()).toContain(resolvedHref(path)));

    test('opens the invitation, with the name filled in and the newsletter unchecked, and does not join without a name', async () => {
      const calls = signedIn(BETA);
      renderSetup();
      await chooseWorkspace('Beta');

      await waitFor(() => expect(document.activeElement).toBe(pageHeading()));
      const page = screen.getByTestId('setup-workspace');
      expect(page.textContent).toContain(
        'Ada Park (inviter@example.test) invited you to join as a member.',
      );
      expect(page.textContent).toMatch(/This invitation expires on .+\./);
      expect(nameField().value).toBe('Sarah Lee');
      expect(screen.getByRole('checkbox', { name: NEWSLETTER }).getAttribute('aria-checked')).toBe(
        'false',
      );
      expect(window.location.search).toBe('?step=join-details');

      await userEvent.fill(nameField(), ' ');
      await clickJoin('Beta');
      expect((await screen.findByTestId('setup-person-name-error')).textContent).toBe(
        'Enter your name.',
      );
      expect(nameField()).toBeInvalid();
      expect(document.activeElement).toBe(nameField());
      expect(calls.accept).not.toHaveBeenCalled();
    });

    test('joins a company workspace that nobody invited them to: saves the changed name, joins, then subscribes the account’s email', async () => {
      const calls = signedIn({ joinable: [ACME_JOINABLE] });
      submitSubscribe.mockImplementation(async () => {
        expect(calls.join).toHaveBeenCalled();
        return { ok: true };
      });
      renderSetup();
      await chooseWorkspace('Acme');
      expect(screen.getByTestId('setup-workspace').textContent).not.toContain('invited you');
      await userEvent.fill(nameField(), ' Sarah Park ');
      await userEvent.click(screen.getByText(NEWSLETTER));
      await clickJoin('Acme');
      await landsIn('/~/workspaces/w-acme?arrival=joined');
      expect(calls.updateMe.mock.calls).toEqual([[{ name: 'Sarah Park' }]]);
      expect(calls.updateMe.mock.invocationCallOrder[0]).toBeLessThan(
        calls.join.mock.invocationCallOrder[0] ?? 0,
      );
      expect(calls.join.mock.calls).toEqual([[{ workspaceId: 'w-acme' }]]);
      expect(calls.create).not.toHaveBeenCalled();
      expect(submitSubscribe.mock.calls).toEqual([['sarah@inkeep.test', 'onboarding']]);
      expect(calls.updateSettings.mock.calls).toEqual([
        [{ set: { 'emails.subscribedToMarketing': true } }],
      ]);
    });

    test('goes through sign-in instead of to the joined workspace when recording the newsletter finds another account signed in', async () => {
      signedIn({
        ...BETA,
        updateSettings: async () => {
          notePageAccountChanged();
          throw await caught(
            realClient(async () =>
              publicApiError(409, 'PRINCIPAL_MISMATCH', 'PRINCIPAL_MISMATCH'),
            ).me.settings.update({ set: { 'emails.subscribedToMarketing': true } }),
          );
        },
      });
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.click(screen.getByText(NEWSLETTER));
      await clickJoin('Beta');
      await waitFor(() => expect(navigations.urls()).toEqual([backThroughSignIn()]));
    });

    test('keeps the Join step on screen while the newsletter sign-up finishes after joining an invitation', async () => {
      const calls = signedIn(BETA);
      const subscribe = Promise.withResolvers<{ ok: true }>();
      submitSubscribe.mockImplementation(() => subscribe.promise);
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.click(screen.getByText(NEWSLETTER));
      await clickJoin('Beta');
      await waitFor(() => expect(submitSubscribe).toHaveBeenCalled());
      expect(calls.accept).toHaveBeenCalled();
      expect(pageHeading().textContent).toBe('Join Beta');
      expect(new URLSearchParams(window.location.search).get('step')).toBe('join-details');
      subscribe.resolve({ ok: true });
      await landsIn('/~/workspaces/w-beta?arrival=invited');
    });

    test('goes back to the list, saving nothing, and keeps the typed name for creating instead', async () => {
      const calls = signedIn(BETA);
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.fill(nameField(), 'Sarah Park');
      await userEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      expect(window.location.search).toBe('');
      expect(calls.updateMe).not.toHaveBeenCalled();
      expect(calls.accept).not.toHaveBeenCalled();

      await goToCreateStep();
      await continueToDetails();
      expect(nameField().value).toBe('Sarah Park');
    });

    test('a requested workspace opens its join form in place of the list, replacing the history entry and joining nothing yet', async () => {
      visit('?join=w-acme');
      const calls = signedIn({ ...BETA, joinable: [ACME_JOINABLE] });
      const entries = history.length;
      renderSetup();

      await screen.findByRole('heading', { level: 1, name: 'Join Acme' });
      expect(nameField().value).toBe('Sarah Lee');
      expect(screen.getByRole('checkbox', { name: NEWSLETTER })).toBeTruthy();
      expect(new URLSearchParams(window.location.search).get('step')).toBe('join-details');
      expect(history.length).toBe(entries);
      expect(calls.join).not.toHaveBeenCalled();
      expect(calls.accept).not.toHaveBeenCalled();
    });

    test('a requested workspace that is not open to them leaves the list as it was', async () => {
      visit('?join=w-gone');
      signedIn(BETA);
      renderSetup();

      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      expect(await screen.findByRole('button', { name: 'Join Beta' })).toBeTruthy();
      expect(new URLSearchParams(window.location.search).get('step')).toBeNull();
    });

    test('a requested workspace never joins on its own for someone who already has a workspace', async () => {
      visit('?join=w-acme');
      const calls = signedIn({ joinable: [ACME_JOINABLE], workspaces: [{ id: 'w-mine' }] });
      renderSetup();

      expect(await screen.findByRole('button', { name: 'Join Acme' })).toBeTruthy();
      expect(calls.join).not.toHaveBeenCalled();
      expect(new URLSearchParams(window.location.search).get('step')).toBeNull();
    });

    test('a requested invitation opens its join form once Try again reads the invitations that failed to load', async () => {
      visit('?join=w-beta');
      let reachable = false;
      signedIn({
        invitationsList: async (input) => {
          if (!reachable)
            throw await caught(
              realClient(async () =>
                publicApiError(429, 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS'),
              ).me.invitations.list({}),
            );
          return servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })])(input);
        },
      });
      renderSetup();
      const notice = await screen.findByTestId('invitations-for-you-unavailable');
      reachable = true;

      await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));

      await screen.findByRole('heading', { level: 1, name: 'Join Beta' });
      expect(new URLSearchParams(window.location.search).get('step')).toBe('join-details');
    });

    test('a requested invitation that arrives on Try again leaves the join form the person has since chosen', async () => {
      visit('?join=w-beta');
      let answer: Promise<void> | null = null;
      const retried = Promise.withResolvers<void>();
      signedIn({
        joinable: [ACME_JOINABLE],
        invitationsList: async (input) => {
          if (answer === null)
            throw await caught(
              realClient(async () =>
                publicApiError(429, 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS'),
              ).me.invitations.list({}),
            );
          await answer;
          return servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })])(input);
        },
      });
      renderSetup();
      const notice = await screen.findByTestId('invitations-for-you-unavailable');
      answer = retried.promise;

      await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
      await userEvent.click(await screen.findByRole('button', { name: 'Join Acme' }));
      await screen.findByRole('heading', { level: 1, name: 'Join Acme' });
      retried.resolve();

      await waitFor(() =>
        expect(
          screen
            .queryAllByTestId('join-workspace')
            .some((row) => row.textContent?.includes('Beta')),
        ).toBe(true),
      );
      await new Promise(requestAnimationFrame);
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Join Acme');
    });

    test('a requested invitation that arrives on Try again leaves the creation step the person has since continued to', async () => {
      visit('?join=w-beta');
      let answer: Promise<void> | null = null;
      const retried = Promise.withResolvers<void>();
      signedIn({
        joinable: [ACME_JOINABLE],
        invitationsList: async (input) => {
          if (answer === null)
            throw await caught(
              realClient(async () =>
                publicApiError(429, 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS'),
              ).me.invitations.list({}),
            );
          await answer;
          return servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })])(input);
        },
      });
      renderSetup();
      const notice = await screen.findByTestId('invitations-for-you-unavailable');
      answer = retried.promise;

      await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
      await chooseTeam();
      retried.resolve();

      await waitFor(() =>
        expect(
          screen
            .queryAllByTestId('join-workspace')
            .some((row) => row.textContent?.includes('Beta')),
        ).toBe(true),
      );
      await new Promise(requestAnimationFrame);
      expect(screen.queryByTestId('setup-details-form')).not.toBeNull();
      expect(screen.queryByRole('heading', { level: 1, name: 'Join Beta' })).toBeNull();
    });

    test('opens on the list when the page is loaded at this step', async () => {
      visit('?step=join-details');
      signedIn(BETA);
      renderSetup();
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      await waitFor(() => expect(window.location.search).toBe(''));
    });

    test('returns to the list with the message when the invitation can no longer be used', async () => {
      signedIn({
        ...BETA,
        accept: async (input) => {
          throw await caught(
            realClient(async () =>
              publicApiError(404, 'NOT_FOUND', 'NOT_FOUND'),
            ).me.invitations.accept({
              invitationId: String(input.invitationId),
            }),
          );
        },
      });
      renderSetup();
      await joinFromList('Beta');
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      expect((await screen.findByTestId('join-workspace-error')).textContent).toBe(
        'This invitation to Beta can no longer be used. Ask Ada Park (inviter@example.test) to send you a new one.',
      );
      expect(screen.queryByRole('button', { name: 'Join Beta' })).toBeNull();
    });

    test('a join that fails stays here, subscribes nobody, and does not follow them back to the list', async () => {
      signedIn({
        joinable: [ACME_JOINABLE],
        join: async () => {
          throw await droppedConnection();
        },
      });
      renderSetup();
      await chooseWorkspace('Acme');
      await userEvent.click(screen.getByText(NEWSLETTER));
      await clickJoin('Acme');
      expect((await screen.findByTestId('join-workspace-error')).textContent).toBe(
        'OpenKnowledge did not confirm whether you joined Acme. Joining again is safe.',
      );
      expect(pageHeading().textContent).toBe('Join Acme');
      expect(submitSubscribe).not.toHaveBeenCalled();
      expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('true');

      await userEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      expect(screen.queryByTestId('join-workspace-error')).toBeNull();
    });

    test('does not reopen for an invitation declined after going back', async () => {
      const calls = signedIn({
        invitationsList: servedInvitations([
          invitationForYou('w-beta', { workspaceName: 'Beta' }),
          invitationForYou('w-gamma', { workspaceName: 'Gamma' }),
        ]),
      });
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      await userEvent.click(screen.getByRole('button', { name: 'Decline the invitation to Beta' }));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Decline the invitation to Beta' })).toBeNull(),
      );

      const forward = new Promise((resolve) =>
        window.addEventListener('popstate', resolve, { once: true }),
      );
      history.forward();
      await forward;
      await waitFor(() => expect(window.location.search).toBe(''));
      expect(pageHeading().textContent).toBe('Workspaces you can join');
      expect(screen.getByRole('button', { name: 'Join Gamma' })).toBeTruthy();
      expect(calls.updateMe).not.toHaveBeenCalled();
      expect(calls.accept).not.toHaveBeenCalled();
    });

    test('asks them to sign in again, joining nothing, when the session ended before the name was saved', async () => {
      const calls = signedIn({
        ...BETA,
        updateMe: async () => {
          throw await caught(
            realClient(async () => publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED')).me.update({
              name: 'Sarah Park',
            }),
          );
        },
      });
      renderSetup();
      await chooseWorkspace('Beta');
      await userEvent.fill(nameField(), 'Sarah Park');
      await clickJoin('Beta');
      await waitFor(() =>
        expect(navigations.urls().map((url) => new URL(url).pathname)).toEqual(['/welcome']),
      );
      expect(new URL(navigations.urls()[0] ?? '').searchParams.get('mode')).toBe('login');
      expect(calls.accept).not.toHaveBeenCalled();
    });

    test('still joins when the name cannot be saved, without offering the newsletter to an account that already subscribed', async () => {
      signedIn({
        ...BETA,
        subscribed: true,
        updateMe: async () => {
          throw await caught(
            realClient(async () =>
              publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
            ).me.update({ name: 'Sarah Park' }),
          );
        },
      });
      renderSetup();
      await chooseWorkspace('Beta');
      await waitFor(() => expect(screen.queryByRole('checkbox', { name: NEWSLETTER })).toBeNull());
      await userEvent.fill(nameField(), 'Sarah Park');
      await clickJoin('Beta');
      await landsIn('/~/workspaces/w-beta?arrival=invited');
    });
  });

  describe('restored setup', () => {
    const account = {
      name: 'Setup Tester',
      email: 'setup@example.test',
      companyDomain: 'example.test',
    };
    const team = { kind: 'team', name: 'Paper Finch' } as const;
    const held = ':disabled, [aria-disabled="true"]';
    const companyAccess = () =>
      screen.getByRole('switch', { name: 'Let anyone at example.test join' });

    function pageTransition(type: 'pagehide' | 'pageshow') {
      return act(async () => {
        window.dispatchEvent(new PageTransitionEvent(type, { persisted: true }));
      });
    }

    function expectCreateControls(busy: boolean) {
      const submit = screen.getByTestId<HTMLButtonElement>('setup-create');
      expect(submit.matches(held)).toBe(busy);
      expect(submit.ariaBusy === 'true').toBe(busy);
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Your name' }).readOnly).toBe(
        busy,
      );
    }

    async function submitTeam(createWorkspace: Call) {
      const calls = signedIn({ ...account, create: createWorkspace });
      renderSetup();
      await userEvent.fill(await chooseTeam(), team.name);
      await userEvent.click(companyAccess());
      expect(companyAccess().getAttribute('aria-checked')).toBe('false');
      await create();
      await waitFor(() =>
        expect(calls.create).toHaveBeenCalledWith({
          body: { ...team, idempotencyKey: CREATION_KEY },
        }),
      );
      return calls;
    }

    test('releases a Personal create completed on its second try after return, for a Team too', async () => {
      const calls = signedIn({
        ...account,
        create: async () => {
          if (calls.create.mock.calls.length === 1) throw await droppedConnection();
          return {
            workspace: { id: 'w-personal', kind: 'personal', name: account.name, alias: 'setup' },
            membershipState: 'applied',
          };
        },
      });
      renderSetup();
      await create();
      await screen.findByTestId('setup-create-error');
      await create();
      await waitFor(() =>
        expect(navigations.urls()).toContain(
          resolvedHref('/~/workspaces/w-personal?arrival=created'),
        ),
      );
      expectCreateControls(true);
      await pageTransition('pagehide');
      expectCreateControls(true);
      await pageTransition('pageshow');
      expectCreateControls(false);

      await backToTypes();
      await chooseTeam();
      expectCreateControls(false);
      expect(screen.queryByTestId('setup-create-error')).toBeNull();
    });

    const twoInvitations = {
      invitationsList: servedInvitations([
        invitationForYou('w-beta', { workspaceName: 'Beta' }),
        invitationForYou('w-gamma', { workspaceName: 'Gamma' }),
      ]),
      accept: servedAcceptance('w-beta'),
    };
    const joinGamma = () => screen.getByRole('button', { name: 'Join Gamma' });
    const leftFor = (path: string) =>
      waitFor(() => expect(navigations.urls()).toContain(resolvedHref(path)));

    test('releases a join from the Join step after return, back on the list', async () => {
      signedIn({ ...account, ...twoInvitations });
      renderSetup();
      await userEvent.click(await screen.findByRole('button', { name: 'Join Beta' }));
      await screen.findByRole('heading', { level: 1, name: 'Join Beta' });
      await userEvent.click(screen.getByTestId('setup-join'));
      await leftFor('/~/workspaces/w-beta?arrival=invited');
      await pageTransition('pagehide');
      expect(pageHeading().textContent).toBe('Join Beta');
      await pageTransition('pageshow');
      await screen.findByRole('heading', { level: 1, name: 'Workspaces you can join' });
      expect(joinGamma().matches(held)).toBe(false);
      expect(screen.queryByRole('button', { name: 'Join Beta' })).toBeNull();
      await waitFor(() => expect(window.location.search).toBe(''));
    });

    test('releases an opened shared file after return', async () => {
      signedIn({
        ...account,
        workspaces: [{ id: 'w-mine' }],
        fileInvitationsList: servedFileInvitations([
          fileInvitationForYou(),
          fileInvitationForYou({
            id: 'finv-launch',
            documentTitle: 'Launch plan',
            path: storedDocumentPath('Launch plan.md'),
          }),
        ]),
        accept: servedFileAcceptance('/northwind/plans/~/Q4%20roadmap'),
      });
      renderSetup();
      await userEvent.click(await screen.findByRole('button', { name: 'Open Q4 roadmap' }));
      await leftFor('/northwind/plans/~/Q4%20roadmap');
      const openLaunchPlan = () => screen.getByRole('button', { name: 'Open Launch plan' });
      await pageTransition('pagehide');
      expect(openLaunchPlan().matches(held)).toBe(true);
      await pageTransition('pageshow');
      expect(openLaunchPlan().matches(held)).toBe(false);
    });

    test('keeps a pending Team create locked on return, with company access switched off', async () => {
      const creation = Promise.withResolvers<unknown>();
      try {
        await submitTeam(() => creation.promise);
        expect(screen.getByTestId('setup-create')).toHaveFocus();
        await pageTransition('pagehide');
        await pageTransition('pageshow');
        expectCreateControls(true);
        const name = screen.getByRole<HTMLInputElement>('textbox', { name: 'Team name' });
        expect(name.value).toBe(team.name);
        expect(name.readOnly).toBe(true);
        expect(companyAccess().getAttribute('aria-checked')).toBe('false');
        expect(companyAccess().matches(held)).toBe(true);
      } finally {
        await act(async () => {
          creation.resolve({
            workspace: {
              id: 'w-team',
              ...team,
              alias: 'paper-finch',
              role: 'owner',
              plan: { id: PLAN_IDS.teamsPro, trialEndsAt: TRIAL_END },
            },
            membershipState: 'applied',
          });
        });
      }
    });

    test('keeps the unconfirmed Team details on return, and offers only the same create again', async () => {
      toast.clearAll();
      renderWithI18n(<BaseToaster />);
      const gateway = realClient(async () => new Response('Bad Gateway', { status: 502 }));
      const calls = await submitTeam(() => gateway.workspaces.create({ body: team }));
      expect((await screen.findByTestId('setup-create-error')).textContent).toBe(
        UNCONFIRMED_MESSAGE,
      );
      await pageTransition('pagehide');
      await pageTransition('pageshow');
      expect(screen.getByTestId('setup-create-error').textContent).toBe(UNCONFIRMED_MESSAGE);
      const name = screen.getByRole<HTMLInputElement>('textbox', { name: 'Team name' });
      expect(name.value).toBe(team.name);
      expect(companyAccess().getAttribute('aria-checked')).toBe('false');
      expect(screen.getByTestId<HTMLButtonElement>('setup-create').disabled).toBe(false);

      await userEvent.fill(name, 'Paper Wren');
      expect(screen.getByTestId('setup-create-error').textContent).toBe(
        'OpenKnowledge did not confirm whether your workspace was created. Check your workspaces before you try again.',
      );
      expect(await noticeTitlesUntilNow()).toEqual([UNCONFIRMED_MESSAGE]);
      expect(screen.getByTestId('setup-create')).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(name);
      await userEvent.keyboard('{Enter}');
      expect(calls.create).toHaveBeenCalledTimes(1);
      await userEvent.click(screen.getByRole('button', { name: 'Check your workspaces' }));
      expect(navigations.urls()).toContain(resolvedHref('/'));
    });
  });

  test('opens on the join step: invitations to you first, then company workspaces, then Create new workspace, and Join lands in the invited workspace', async () => {
    const calls = signedIn({
      joinable: [
        {
          id: 'w-acme',
          name: 'Acme',
          alias: 'acme',
          domain: 'inkeep.test',
        },
        {
          id: 'w-docs',
          name: 'Docs Team',
          alias: 'docs-team',
          domain: 'inkeep.test',
        },
      ],
      invitationsList: servedInvitations([
        invitationForYou('w-beta', {
          workspaceName: 'Beta',
          role: 'admin',
        }),
        invitationForYou('w-acme', {
          workspaceName: 'Acme',
          invitedBy: {
            id: 'user-grace',
            name: 'Grace Hopper',
            image: null,
            email: 'grace@example.test',
          },
        }),
        invitationForYou('w-gamma', { workspaceName: 'Gamma', invitedBy: UNNAMED_INVITER }),
        invitationForYou('w-own', { workspaceName: 'Own', member: true }),
      ]),
      accept: servedAcceptance('w-gamma'),
    });
    renderSetup();
    const section = await screen.findByTestId('join-workspaces');
    expect(pageHeading().textContent).toBe('Workspaces you can join');
    expect(screen.getAllByRole('heading', { name: 'Workspaces you can join' })).toHaveLength(1);
    expect(createFormShown()).toBe(false);
    expect(screen.queryByRole('radio', { name: /^Personal/ })).toBeNull();
    expect(
      within(section)
        .getAllByTestId('join-workspace')
        .map((row) => row.textContent),
    ).toEqual([
      'BBetaInvited by Ada Park (inviter@example.test) · as an adminDeclineJoin',
      'AAcmeInvited by Grace Hopper (grace@example.test)DeclineJoin',
      'GGammaInvited by SomeoneDeclineJoin',
      'DDocs Teamdocs-team · Anyone at inkeep.testJoin',
    ]);
    expect(screen.queryByTestId('join-workspaces-truncated')).toBeNull();
    expect(
      section.compareDocumentPosition(
        screen.getByRole('button', { name: 'Create new workspace' }),
      ) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(calls.invitationsList.mock.calls.map(([input]) => input)).toEqual([
      { kind: 'workspace', limit: 100, includeTotalCount: true },
    ]);
    await joinFromList('Gamma');
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-gamma?arrival=invited')),
    );
    expect(calls.accept).toHaveBeenCalledWith({ invitationId: 'i-w-gamma' });
    expect(calls.join).not.toHaveBeenCalled();
    expect(submitSubscribe).not.toHaveBeenCalled();
  });

  test('links a pending brain to its review under Shared with you', async () => {
    signedIn({ brainInvitations: [BRAIN_INVITATION] });
    renderSetup();
    const shared = await screen.findByRole('region', { name: 'Shared with you' });
    expect(shared.textContent).toContain('Handbook');
    expect(shared.textContent).toContain('Ada Park (inviter@example.test) · Northwind');
    expect(within(shared).getByRole('link', { name: 'Review' })).toHaveAttribute(
      'href',
      `${location.origin}/invitations/inv-handbook`,
    );
    expect(screen.queryByTestId('setup-open-projects')).toBeNull();
  });

  test.each([
    ['page', { sharedPages: [NORTHWIND_SHARED_FILE] }],
    ['brain', { sharedBrains: [{ workspaceStanding: 'guest' }] }],
  ] as const)('a Guest with only a shared %s can go back to the app', async (_share, shares) => {
    signedIn(shares);
    renderSetup();
    await userEvent.click(await screen.findByRole('button', { name: 'Back to app' }));
    expect(navigations.urls()).toContain(resolvedHref('/'));
  });

  test('lists files shared with you above the workspaces you can join, and Open accepts one and opens the file', async () => {
    const calls = signedIn({
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
      fileInvitationsList: servedFileInvitations([
        fileInvitationForYou({ invitedBy: UNNAMED_INVITER }),
      ]),
      accept: servedFileAcceptance('/northwind/plans/~/Q4%20roadmap'),
    });
    renderSetup();
    const shared = await screen.findByTestId('file-invitations-for-you');
    expect(within(shared).getByRole('heading', { name: 'Shared with you' })).toBeTruthy();
    expect(pageHeading().textContent).toBe('Set up your workspace');
    expect(screen.getByRole('heading', { level: 2, name: 'Workspaces you can join' })).toBeTruthy();
    expect(
      within(shared)
        .getAllByTestId('file-invitation-for-you')
        .map((row) => row.textContent),
    ).toEqual(['Q4 roadmapShared by Someone · NorthwindGuestOpen']);
    expect(
      shared.compareDocumentPosition(await screen.findByTestId('join-workspaces')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    await userEvent.click(within(shared).getByRole('button', { name: 'Open Q4 roadmap' }));

    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/northwind/plans/~/Q4%20roadmap')),
    );
    expect(calls.accept).toHaveBeenCalledWith({ invitationId: 'finv-roadmap' });
  });

  test('a shared file the server refuses says what to do and stays on setup', async () => {
    signedIn({
      fileInvitationsList: servedFileInvitations([fileInvitationForYou()]),
      accept: async (input) => {
        throw await caught(
          realClient(async () =>
            publicApiError(409, 'MEMBER_LIMIT', 'Refused'),
          ).me.invitations.accept({ invitationId: String(input.invitationId) }),
        );
      },
    });
    renderSetup();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Q4 roadmap' }));
    const error = await screen.findByTestId('file-invitation-for-you-error');
    expect(error.textContent).toBe('Ask a workspace Owner to free up a spot for you.');
    await waitFor(() => expect(document.activeElement).toBe(error));
    expect(screen.getByRole('button', { name: 'Open Q4 roadmap' })).toBeTruthy();
    expect(navigations.urls()).toEqual([]);
  });

  test('says that there may be more workspaces to join than it lists', async () => {
    signedIn({
      joinable: Array.from({ length: 501 }, (_, index) => ({
        ...ACME_JOINABLE,
        id: `w-${index}`,
        alias: `acme-${index}`,
      })),
    });

    renderSetup();

    expect(await screen.findByTestId('join-workspaces-truncated')).toBeVisible();
  });

  test('moves between the steps, keeps what was typed, and browser Back returns to the previous step', async () => {
    signedIn({ joinable: [ACME_JOINABLE] });
    renderSetup();
    await screen.findByTestId('join-workspaces');

    await goToCreateStep();

    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByRole('button', { name: 'Join Acme' })).toBeNull();
    expect(window.location.search).toBe('?step=create');
    expect(pageHeading().textContent).toBe('Create a workspace');
    await waitFor(() => expect(document.activeElement).toBe(pageHeading()));
    const teamName = await chooseTeam();
    await userEvent.clear(teamName);
    await userEvent.type(teamName, 'Kept team');
    await backToTypes();

    await userEvent.click(
      screen.getByRole('button', { name: 'Join an existing workspace instead' }),
    );

    expect(await screen.findByRole('button', { name: 'Join Acme' })).toBeTruthy();
    expect(createFormShown()).toBe(false);
    expect(window.location.search).toBe('');
    expect(pageHeading().textContent).toBe('Workspaces you can join');
    await waitFor(() => expect(document.activeElement).toBe(pageHeading()));

    history.back();

    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.getByRole('radio', { name: /^Team/ }).getAttribute('aria-checked')).toBe('true');
    await continueToDetails();
    expect(screen.getByTestId<HTMLInputElement>('setup-team-name').value).toBe('Kept team');
    expect(screen.queryByRole('button', { name: 'Join Acme' })).toBeNull();
  });

  test('opens on the create step with the way back when the URL names that step', async () => {
    visit('?step=create&notice=invitation-ended');
    signedIn({ joinable: [ACME_JOINABLE] });
    renderSetup();

    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByRole('button', { name: 'Join Acme' })).toBeNull();
    expect(screen.getByTestId('setup-notice').textContent).toBe(
      'That invitation is no longer available.',
    );
    expect(screen.getByRole('button', { name: 'Join an existing workspace instead' })).toBeTruthy();
  });

  test('shows neither step until it knows whether there is something to join', async () => {
    const invitations = Promise.withResolvers<unknown>();
    const calls = signedIn({ invitationsList: () => invitations.promise });
    renderSetup();

    await waitFor(() => expect(calls.invitationsList).toHaveBeenCalled());
    expect(screen.getByTestId('setup-loading')).toBeTruthy();
    expect(createFormShown()).toBe(false);
    expect(screen.queryByTestId('join-workspaces')).toBeNull();

    invitations.resolve({
      items: [invitationForYou('w-beta', { workspaceName: 'Beta' })],
      nextCursor: null,
    });

    expect(await screen.findByRole('button', { name: 'Join Beta' })).toBeTruthy();
    expect(createFormShown()).toBe(false);
    expect(screen.queryByTestId('setup-loading')).toBeNull();
  });

  test('keeps a refusal that empties the join step on screen, and offers no way back once past it', async () => {
    signedIn({
      joinable: [ACME_JOINABLE],
      join: async () => {
        throw await caught(
          realClient(async () => publicApiError(404, 'NOT_FOUND', 'NOT_FOUND')).workspaces.join({
            workspaceId: 'w-acme',
          }),
        );
      },
    });
    renderSetup();
    await joinFromList('Acme');

    expect((await screen.findByTestId('join-workspace-error')).textContent).toBe(
      'You can no longer join Acme. Ask one of its admins for an invitation.',
    );
    expect(createFormShown()).toBe(false);

    await goToCreateStep();

    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByRole('button', { name: 'Join an existing workspace instead' })).toBeNull();
  });

  test('keeps Create available when the invitations cannot be read, and opens the join step once Try again reads them', async () => {
    let reachable = false;
    const calls = signedIn({
      invitationsList: async (input) => {
        if (!reachable)
          throw await caught(
            realClient(async () =>
              publicApiError(429, 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS'),
            ).me.invitations.list({}),
          );
        return servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })])(input);
      },
    });
    renderSetup();
    const notice = await screen.findByTestId('invitations-for-you-unavailable');
    expect(screen.queryAllByTestId('join-workspace')).toEqual([]);
    expect(createFormShown()).toBe(true);
    expect(screen.queryByRole('button', { name: 'Create new workspace' })).toBeNull();
    reachable = true;
    await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
    expect((await screen.findAllByTestId('join-workspace')).map((row) => row.textContent)).toEqual([
      'BBetaInvited by Ada Park (inviter@example.test)DeclineJoin',
    ]);
    expect(screen.queryByTestId('invitations-for-you-unavailable')).toBeNull();
    expect(createFormShown()).toBe(false);
    expect(calls.invitationsList.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  test('stays on the failed check, with focus on Try again, while Try again reads the invitations and when it fails again', async () => {
    let answer: Call = refuseInvitations;
    const calls = signedIn({
      joinable: [ACME_JOINABLE],
      invitationsList: (input) => answer(input),
    });
    renderSetup();
    const notice = await screen.findByTestId('invitations-for-you-unavailable');
    const tryAgain = within(notice).getByRole('button', { name: 'Try again' });
    const held = Promise.withResolvers<void>();
    answer = async (input) => {
      await held.promise;
      return refuseInvitations(input);
    };
    const readsBefore = calls.invitationsList.mock.calls.length;

    await userEvent.click(tryAgain);
    await waitFor(() =>
      expect(calls.invitationsList.mock.calls.length).toBeGreaterThan(readsBefore),
    );

    expect(notice.isConnected).toBe(true);
    expect(createFormShown()).toBe(true);
    expect(screen.getAllByTestId('join-workspace').map((row) => row.textContent)).toEqual([
      'AAcmeacme · Anyone at inkeep.testJoin',
    ]);
    expect(document.activeElement).toBe(tryAgain);

    answer = refuseInvitations;
    held.resolve();
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));

    expect(notice.isConnected).toBe(true);
    expect(createFormShown()).toBe(true);
    expect(document.activeElement).toBe(tryAgain);
  });

  test('leaves the create form and its focus alone when a later read of the invitations fails', async () => {
    let answer: Call = servedInvitations([]);
    let files: Call = servedFileInvitations([]);
    signedIn({
      invitationsList: (input) => answer(input),
      fileInvitationsList: (input) => files(input),
    });
    renderSetup();
    const team = await screen.findByRole('radio', { name: /^Team/ });
    await userEvent.click(team);
    expect(document.activeElement).toBe(team);
    answer = refuseInvitations;
    files = servedFileInvitations([fileInvitationForYou()]);

    await queryClient.refetchQueries();
    await screen.findByTestId('file-invitations-for-you');

    expect(screen.queryByTestId('invitations-for-you-unavailable')).toBeNull();
    expect(createFormShown()).toBe(true);
    expect(document.activeElement).toBe(team);
  });

  test('keeps the create form open when an invitation arrives, and offers the join step for it', async () => {
    let answer: Call = servedInvitations([]);
    signedIn({ invitationsList: (input) => answer(input) });
    renderSetup();
    const team = await screen.findByRole('radio', { name: /^Team/ });
    await userEvent.click(team);
    answer = servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]);

    await queryClient.refetchQueries();
    const wayToJoin = await screen.findByRole('button', {
      name: 'Join an existing workspace instead',
    });

    expect(createFormShown()).toBe(true);
    expect(pageHeading().textContent).toBe('Create a workspace');
    expect(document.activeElement).toBe(team);

    await userEvent.click(wayToJoin);

    expect((await screen.findAllByTestId('join-workspace')).map((row) => row.textContent)).toEqual([
      'BBetaInvited by Ada Park (inviter@example.test)DeclineJoin',
    ]);
    expect(createFormShown()).toBe(false);
  });

  test('returns to the join step with the message when a join fails after moving to the create step', async () => {
    const held = Promise.withResolvers<void>();
    signedIn({
      joinable: [ACME_JOINABLE],
      join: async () => {
        await held.promise;
        throw await caught(
          realClient(async () => publicApiError(404, 'NOT_FOUND', 'NOT_FOUND')).workspaces.join({
            workspaceId: 'w-acme',
          }),
        );
      },
    });
    renderSetup();
    await joinFromList('Acme');
    await waitFor(() =>
      expect(screen.getByTestId('setup-join').getAttribute('aria-busy')).toBe('true'),
    );
    history.back();
    await screen.findByRole('button', { name: 'Joining Acme' });
    await goToCreateStep();
    await waitFor(() => expect(createFormShown()).toBe(true));

    held.resolve();

    await waitFor(() => expect(createFormShown()).toBe(false));
    const message = screen.getByTestId('join-workspace-error');
    expect(message.textContent).toBe(
      'You can no longer join Acme. Ask one of its admins for an invitation.',
    );
    expect(message.checkVisibility()).toBe(true);
    expect(window.location.search).toBe('');
  });

  test('returns to the details step with the message when creating fails after moving to the join step', async () => {
    const held = Promise.withResolvers<void>();
    const refuse = createRefusal(503, 'SERVICE_UNAVAILABLE');
    signedIn({
      joinable: [ACME_JOINABLE],
      create: async (input) => {
        await held.promise;
        return refuse(input);
      },
    });
    renderSetup();
    await screen.findByRole('button', { name: 'Join Acme' });
    await goToCreateStep();
    await create();
    history.back();
    await userEvent.click(
      await screen.findByRole('button', { name: 'Join an existing workspace instead' }),
    );
    await waitFor(() => expect(createFormShown()).toBe(false));

    held.resolve();

    await waitFor(() => expect(detailsShown()).toBe(true));
    expect(screen.getByTestId('setup-create-error').checkVisibility()).toBe(true);
    expect(window.location.search).toBe('?step=details');

    await backToTypes();
    expect(screen.getByRole('radio', { name: /^Personal/ })).toBeVisible();
  });

  test('says when files shared with you cannot be read, and lists them once Try again reads them', async () => {
    let reachable = false;
    signedIn({
      fileInvitationsList: async (input) => {
        if (!reachable)
          throw await caught(
            realClient(async () =>
              publicApiError(429, 'TOO_MANY_REQUESTS', 'TOO_MANY_REQUESTS'),
            ).me.invitations.list({ kind: 'document' }),
          );
        return servedFileInvitations([fileInvitationForYou()])(input);
      },
    });
    renderSetup();
    const notice = await screen.findByTestId('file-invitations-for-you-unavailable');
    expect(notice.textContent).toContain("We could not check what's shared with you.");
    expect(screen.queryAllByTestId('file-invitation-for-you')).toEqual([]);
    expect(screen.getByTestId('setup-continue')).toBeTruthy();
    reachable = true;
    await userEvent.click(within(notice).getByRole('button', { name: 'Try again' }));
    expect(
      (await screen.findAllByTestId('file-invitation-for-you')).map((row) => row.textContent),
    ).toEqual(['Q4 roadmapShared by Ada Park (inviter@example.test) · NorthwindGuestOpen']);
    expect(screen.queryByTestId('file-invitations-for-you-unavailable')).toBeNull();
  });

  test.each(['Decline', 'Join'] as const)(
    '%s keeps progress and focus on the selected invitation until refusal',
    async (action) => {
      const reply = Promise.withResolvers<unknown>();
      const calls = signedIn({
        workspaces: [{ id: 'w-mine' }],
        invitationsList: servedInvitations([
          invitationForYou('w-beta', { workspaceName: 'Beta' }),
          invitationForYou('w-gamma', { workspaceName: 'Gamma' }),
        ]),
        decline: () => reply.promise,
        accept: () => reply.promise,
      });
      renderSetup();
      const list = within(await screen.findByTestId('join-workspaces'));
      const declining = action === 'Decline';
      const label = declining ? 'Decline the invitation to Gamma' : 'Join Gamma';
      const progress = declining ? 'Declining the invitation to Gamma' : 'Joining Gamma';
      const selected = await list.findByRole('button', { name: label });
      selected.focus();
      await userEvent.keyboard('{Enter}');
      await waitFor(() =>
        expect(declining ? calls.decline : calls.accept).toHaveBeenCalledWith({
          invitationId: 'i-w-gamma',
        }),
      );
      expect(selected).toHaveFocus();
      expect(selected).toHaveAccessibleName(progress);
      expect(selected).toHaveTextContent(declining ? 'Declining' : 'Joining');
      expect(list.getByRole('status')).toHaveTextContent(`${progress}…`);
      const buttons = list.getAllByRole('button');
      expect(buttons).toHaveLength(4);
      expect(buttons.filter((button) => button.ariaBusy === 'true')).toEqual([selected]);
      await userEvent.keyboard('{Enter}');
      for (const button of buttons) {
        expect(button).toHaveAttribute('aria-disabled', 'true');
        button.click();
      }
      reply.reject(new Error('Request failed'));
      const error = await list.findByTestId('join-workspace-error');
      await waitFor(() => expect(error).toHaveFocus());
      expect(list.getByRole('status')).toBeEmptyDOMElement();
      expect(list.getByRole('button', { name: label })).toHaveAttribute('aria-disabled', 'false');
      expect(calls.decline).toHaveBeenCalledTimes(declining ? 1 : 0);
      expect(calls.accept).toHaveBeenCalledTimes(declining ? 0 : 1);
      expect(navigations.urls()).toEqual([]);
    },
  );

  test('a resent invitation stays locked but does not inherit the old decline', async () => {
    const reply = Promise.withResolvers<unknown>();
    let invitation = invitationForYou('w-beta', { workspaceName: 'Be\u200bta' });
    const calls = signedIn({
      workspaces: [{ id: 'w-mine' }],
      invitationsList: (input) => servedInvitations([invitation])(input),
      decline: () => reply.promise,
    });
    renderSetup();
    await userEvent.click(
      await screen.findByRole('button', { name: 'Decline the invitation to Be\\u200bta' }),
    );
    const list = within(screen.getByTestId('join-workspaces'));
    expect(
      await list.findByRole('button', { name: 'Declining the invitation to Be\\u200bta' }),
    ).toHaveAttribute('aria-busy', 'true');
    expect(list.getByRole('status')).toHaveTextContent('Declining the invitation to Be\\u200bta…');
    invitation = invitationForYou('w-beta', { id: 'i-resent', workspaceName: 'Be\u200bta' });
    await queryClient.refetchQueries();
    const replacement = await list.findByRole('button', {
      name: 'Decline the invitation to Be\\u200bta',
    });
    expect(replacement).toHaveAttribute('aria-disabled', 'true');
    expect(replacement).not.toHaveAttribute('aria-busy');
    expect(list.getByRole('status')).toBeEmptyDOMElement();
    reply.reject(new Error('Request failed'));
    await list.findByTestId('join-workspace-error');
    expect(calls.decline).toHaveBeenCalledWith({ invitationId: 'i-w-beta' });
  });

  test('declining an invitation removes its row and reads the invitations again', async () => {
    const calls = signedIn({
      invitationsList: servedInvitations([
        invitationForYou('w-beta', { workspaceName: 'Beta' }),
        invitationForYou('w-gamma', { workspaceName: 'Gamma' }),
      ]),
    });
    renderSetup();
    await screen.findAllByTestId('join-workspace');
    const reads = calls.invitationsList.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Decline the invitation to Beta' }));
    await waitFor(() =>
      expect(screen.getAllByTestId('join-workspace').map((row) => row.textContent)).toEqual([
        'GGammaInvited by Ada Park (inviter@example.test)DeclineJoin',
      ]),
    );
    expect(calls.decline).toHaveBeenCalledWith({ invitationId: 'i-w-beta' });
    await waitFor(() => expect(calls.invitationsList.mock.calls.length).toBeGreaterThan(reads));
    expect(navigations.urls()).toEqual([]);
  });

  test('declining the last invitation moves to the create step with focus on the page heading', async () => {
    signedIn({
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
    });
    renderSetup();
    await screen.findAllByTestId('join-workspace');
    await userEvent.click(screen.getByRole('button', { name: 'Decline the invitation to Beta' }));
    await waitFor(() => expect(document.activeElement).toBe(pageHeading()));
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByTestId('join-workspaces')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Join an existing workspace instead' })).toBeNull();
  });

  test('keeps a file shared with you on the create step when there is nothing to join', async () => {
    signedIn({ fileInvitationsList: servedFileInvitations([fileInvitationForYou()]) });
    renderSetup();

    const shared = await screen.findByTestId('file-invitations-for-you');
    expect(within(shared).getByRole('button', { name: 'Open Q4 roadmap' })).toBeTruthy();
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(pageHeading().textContent).toBe('Set up your workspace');
    expect(screen.queryByTestId('join-workspaces')).toBeNull();
    expect(
      shared.compareDocumentPosition(screen.getByTestId('setup-create-form')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test('offers the new invitation when the one on screen was resent', async () => {
    const accepted: unknown[] = [];
    let listed = [invitationForYou('w-beta', { workspaceName: 'Beta' })];
    signedIn({
      workspaces: [{ id: 'w-mine' }],
      invitationsList: (input) => servedInvitations(listed)(input),
      accept: async (input) => {
        accepted.push(input.invitationId);
        if (input.invitationId === 'i-resent') return { kind: 'workspace', workspaceId: 'w-beta' };
        listed = [invitationForYou('w-beta', { id: 'i-resent', workspaceName: 'Beta' })];
        throw await caught(
          realClient(async () =>
            publicApiError(409, 'INVITATION_UNUSABLE', 'CONFLICT'),
          ).me.invitations.accept({ invitationId: String(input.invitationId) }),
        );
      },
    });
    renderSetup();
    await userEvent.click(await screen.findByRole('button', { name: 'Join Beta' }));
    await screen.findByTestId('join-workspace-error');
    await userEvent.click(await screen.findByRole('button', { name: 'Join Beta' }));
    await waitFor(() => expect(accepted).toEqual(['i-w-beta', 'i-resent']));
  });

  test('keeps an invitation whose Join is refused in the list, with focus on the reason', async () => {
    signedIn({
      workspaces: [{ id: 'w-mine' }],
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
      accept: async (input) => {
        throw await caught(
          realClient(async () =>
            publicApiError(409, 'CONCURRENT_OPERATION', 'CONFLICT', {}),
          ).me.invitations.accept({ invitationId: String(input.invitationId) }),
        );
      },
    });
    renderSetup();
    await userEvent.click(await screen.findByRole('button', { name: 'Join Beta' }));
    const error = await screen.findByTestId('join-workspace-error');
    expect(error.textContent).toBe(
      "Another change to Beta was still being applied, so you haven't joined yet. Your invitation still works. Try again in a moment.",
    );
    await waitFor(() => expect(document.activeElement).toBe(error));
    expect(pageHeading().textContent).toBe('Workspaces you can join');
    expect(screen.getByRole('button', { name: 'Join Beta' })).toBeTruthy();
    expect(navigations.urls()).toEqual([]);
  });

  test('sends a signed-out visitor straight to log-in and back to setup with its notice and the choice the link asked for', async () => {
    api.fake = failingApi('UNAUTHORIZED');
    visit('?notice=invitation-declined&start=team');
    renderSetup();
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    const target = new URL(navigations.urls()[0] ?? '');
    expect(target.pathname).toBe('/welcome');
    expect(target.searchParams.get('mode')).toBe('login');
    expect(target.searchParams.get('next')).toBe('/setup?notice=invitation-declined&start=team');
  });

  test('loads again when the browser brings back the page that left for log-in', async () => {
    api.fake = failingApi('UNAUTHORIZED');
    renderSetup();
    await waitFor(() => expect(navigations.urls()).toEqual([backThroughSignIn()]));

    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));

    await waitFor(() =>
      expect(navigations.all.at(-1)).toEqual({ type: 'reload', url: window.location.href }),
    );
  });

  test('names the plans from the API, with the trial end, no card needed and the plan details under the button', async () => {
    signedIn({
      plansList: servedPlans([CREATOR_PLAN, MAX_PLAN, { ...TEAMS_PRO_PLAN, name: 'Teams Plus' }]),
    });
    renderSetup();
    expect((await screen.findByTestId('setup-account')).textContent).toBe('sarah@inkeep.test');
    const personal = await screen.findByTestId('setup-start-personal');
    expect(within(personal).getByTestId('plan-badge').textContent).toBe('Max');
    expect(personal.textContent).toContain('A private workspace for your notes and AI tools.');
    const team = screen.getByTestId('setup-start-team');
    expect(within(team).getByTestId('plan-badge').textContent).toBe('Teams Plus');
    const line = screen.getByTestId('setup-plans-line');
    const terms = 'Free until Jan 1, 2099. No card required. See details';
    expect(line.textContent).toBe(terms);
    const link = within(line).getByRole('link', { name: 'See details about plans' });
    expect(link.getAttribute('href')).toBe('https://openknowledge.com/pricing');
    expect(link).toHaveAccessibleDescription('Opens in a new tab');
    expect(screen.getByRole('radio', { name: /^Personal/ }).getAttribute('aria-checked')).toBe(
      'true',
    );

    await userEvent.click(screen.getByRole('radio', { name: /^Team/ }));
    expect(line.textContent).toBe(terms);
    expect(team.textContent).not.toContain('Read-only');
  });

  test('keeps the plan badges readable in light theme, chosen or not', async () => {
    const previousTheme = document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    onTestFinished(() => applyTheme(previousTheme));
    applyTheme('light');
    signedIn();
    visit('?step=create&start=team');
    renderSetup();
    expect(matchMedia('(hover: hover)').matches).toBe(true);

    const unreadable = async (choice: string, plan: string, checked: boolean) => {
      const card = page.getByTestId(`setup-start-${choice}`);
      await expect.element(card.getByRole('radio', { checked })).toBeVisible();
      await card.hover();
      expect(card.element().matches(':hover')).toBe(true);
      const badge = card.getByText(plan, { exact: true });
      await expect.element(badge).toBeVisible();
      await settleAnimations();
      const contrast = await colorContrastOf(badge.element());
      expect(contrast.checked.length, 'the visible plan text was measured').toBeGreaterThan(0);
      expect(contrast.undetermined).toEqual([]);
      return contrast.failing.map(({ ratio }) => ({ plan, checked, ratio }));
    };

    const teamChosen = [
      ...(await unreadable('personal', 'Max', false)),
      ...(await unreadable('team', 'Teams Pro', true)),
    ];
    await userEvent.click(page.getByRole('radio', { name: /^Personal/ }));
    expect([
      ...teamChosen,
      ...(await unreadable('team', 'Teams Pro', false)),
      ...(await unreadable('personal', 'Max', true)),
    ]).toEqual([]);
  });

  test('does not mention cards or plans on a deployment without billing', async () => {
    signedIn({
      plansList: servedPlans(OFFERED_PLANS_WITHOUT_BILLING),
      trialOffersList: servedTrialOffers([]),
    });
    renderSetup();
    await screen.findByTestId('setup-start-personal');
    expect(screen.queryByTestId('setup-plans-line')).toBeNull();
  });

  test('keeps the choice a link asked for when the join step comes first', async () => {
    signedIn({ joinable: [ACME_JOINABLE] });
    visit('?start=team&notice=invitation-ended');
    renderSetup();
    await userEvent.click(await screen.findByRole('button', { name: 'Create new workspace' }));
    expect((await screen.findByRole('radio', { name: /^Team/ })).getAttribute('aria-checked')).toBe(
      'true',
    );
    const search = new URLSearchParams(window.location.search);
    expect(search.get('step')).toBe('create');
    expect(search.get('start')).toBe('team');
    expect(search.get('notice')).toBe('invitation-ended');
  });

  test('once the launch trial is over, names the plan each workspace starts on, and says a new team is read-only until an owner subscribes', async () => {
    signedIn({
      trialOffersList: servedTrialOffers(LAUNCH_TRIAL_OVER),
    });
    renderSetup();
    const team = await screen.findByTestId('setup-start-team');
    expect(within(team).getByTestId('plan-badge').textContent).toBe('Teams Pro');
    expect(team.textContent).toContain('Read-only until an owner subscribes in Billing.');
    const personal = screen.getByTestId('setup-start-personal');
    expect(within(personal).getByTestId('plan-badge').textContent).toBe('Creator');
    expect(personal.textContent).not.toContain('Read-only');
    expect(screen.getByTestId('setup-plans-line').textContent).toBe(
      'No card required. See details',
    );

    await userEvent.click(screen.getByRole('radio', { name: /^Team/ }));

    const line = screen.getByTestId('setup-plans-line');
    expect(line.textContent).not.toContain('No card required');
    expect(within(line).getByRole('link', { name: 'See details about plans' })).toBeTruthy();
  });

  test('fills in a company team from the email domain: its name, its URL, and company access on by default', async () => {
    signedIn();
    renderSetup();
    await screen.findByTestId('setup-account');
    expect(screen.queryByTestId('setup-company-access')).toBeNull();
    const name = await chooseTeam();
    expect(name.value).toBe('inkeep');
    expect(screen.getByTestId('setup-workspace-url').textContent).toBe(`${host}/inkeep`);
    await userEvent.fill(name, 'Acme Research');
    expect(screen.getByTestId('setup-workspace-url').textContent).toBe(`${host}/acme-research`);
    expect(screen.queryByRole('textbox', { name: /Workspace URL/ })).toBeNull();
    expect(screen.getByTestId('setup-company-access').textContent).toBe(
      'Let anyone at inkeep.test joinAnyone with a Google Workspace account at inkeep.test can join as a member, without an invitation. Each person who joins adds a seat. You can remove this later in Settings › Members.',
    );
    const toggle = screen.getByRole('switch', { name: 'Let anyone at inkeep.test join' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  test('uses the configured Cloud server host for a desktop workspace URL preview', async () => {
    const endpoint = createLocalEndpointStandIn();
    const desktop = createDesktopClients({
      cloudServer: DESKTOP_CLOUD_SERVER,
      ...endpoint.inputs,
    });
    installClients(desktop);
    onTestFinished(() => installShellClients());
    expect(location.origin).not.toBe(DESKTOP_CLOUD_SERVER);

    signedIn({ email: 'sarah@inkeep.test' });
    renderSetup();
    await chooseTeam();

    expect(screen.getByTestId('setup-workspace-url').textContent).toBe(
      `${new URL(DESKTOP_CLOUD_SERVER).host}/inkeep`,
    );
  });

  test('sends Create again with the same idempotency key, and a new key once the name changes', async () => {
    const refuse = createRefusal(503, 'SERVICE_UNAVAILABLE');
    const calls = signedIn({
      create: async (input) => {
        if (calls.create.mock.calls.length < 3) return refuse(input);
        return {
          workspace: { id: 'w-team', kind: 'team', name: 'Acme Labs', alias: 'acme-labs' },
          membershipState: 'applied',
        };
      },
    });
    renderSetup();
    const name = await chooseTeam();
    await userEvent.fill(name, 'Acme Research');
    await create();
    await screen.findByTestId('setup-create-error');
    await create();
    await waitFor(() => expect(calls.create).toHaveBeenCalledTimes(2));
    await screen.findByTestId('setup-create-error');
    await userEvent.fill(name, 'Acme Labs');
    await create();
    expect(await screen.findByRole('heading', { name: 'Invite teammates' })).toBeTruthy();

    const keys = calls.create.mock.calls.map(([input]) => input.body.idempotencyKey);
    expect(keys).toEqual([CREATION_KEY, CREATION_KEY, CREATION_KEY]);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  test('sends a create whose answer was lost again with the same key and goes on with that workspace', async () => {
    const calls = signedIn({
      create: async () => {
        if (calls.create.mock.calls.length === 1) throw await droppedConnection();
        return {
          workspace: { id: 'w-team', kind: 'team', name: 'Acme Research', alias: 'acme-research' },
          membershipState: 'applied',
        };
      },
    });
    renderSetup();
    await userEvent.fill(await chooseTeam(), 'Acme Research');
    await create();
    expect((await screen.findByTestId('setup-create-error')).textContent).toBe(UNCONFIRMED_MESSAGE);
    expect(screen.queryByTestId('setup-check-workspaces')).toBeNull();

    await create();
    expect(await screen.findByRole('heading', { name: 'Invite teammates' })).toBeTruthy();
    const [first, second] = calls.create.mock.calls;
    expect(second).toEqual(first);
    await waitFor(() =>
      expect(calls.approveDomain).toHaveBeenCalledWith({
        workspaceId: 'w-team',
        domain: 'inkeep.test',
      }),
    );
  });

  test('creates a team workspace with the typed name, subscribes who asked for it, then asks for teammates', async () => {
    const calls = signedIn();
    renderSetup();
    const name = await chooseTeam();
    await userEvent.fill(name, '  Acme Research ');
    await userEvent.click(screen.getByText('Email me product updates and tips'));
    await create();
    expect(await screen.findByRole('heading', { name: 'Invite teammates' })).toBeTruthy();
    expect(calls.create).toHaveBeenCalledWith({
      body: { kind: 'team', name: 'Acme Research', idempotencyKey: CREATION_KEY },
    });
    await waitFor(() =>
      expect(screen.getByTestId('setup-invite-form').textContent).toContain(
        'Invite people to Acme Research. Everyone you invite joins as a member. People at inkeep.test can also join on their own.',
      ),
    );
    expect(calls.approveDomain).toHaveBeenCalledWith({
      workspaceId: 'w-team',
      domain: 'inkeep.test',
    });
    expect(submitSubscribe.mock.calls).toEqual([['sarah@inkeep.test', 'onboarding']]);
    expect(navigations.urls()).toEqual([]);
  });

  test('creates a team workspace without company access when the toggle is off', async () => {
    const calls = signedIn({ email: 'sarah@inkeep.test' });
    renderSetup();
    await chooseTeam();
    await userEvent.click(screen.getByRole('switch', { name: 'Let anyone at inkeep.test join' }));
    await create();
    await screen.findByRole('heading', { name: 'Invite teammates' });
    expect(calls.create).toHaveBeenCalledWith({
      body: { kind: 'team', name: 'inkeep', idempotencyKey: CREATION_KEY },
    });
    expect(calls.approveDomain).not.toHaveBeenCalled();
    const step = screen.getByTestId('setup-invite-form').textContent;
    expect(step).toContain('Invite people to');
    expect(step).not.toContain('can also join on their own');
    expect(screen.queryByTestId('setup-company-access-not-on')).toBeNull();
  });

  const NOT_YET =
    "Your workspace was created, but people at inkeep.test can't join on their own yet.";

  test.each([
    [
      'refuses an unproven domain',
      () => approvalError(409, 'COMPANY_DOMAIN_REFUSED', { domainRefusal: 'domain_not_proven' }),
      `${NOT_YET} Sign in with Google using your Google Workspace account at inkeep.test, then turn it on in Settings › Members.`,
    ],
    [
      'refuses an unverified email',
      () => approvalError(409, 'COMPANY_DOMAIN_REFUSED', { domainRefusal: 'email_unverified' }),
      `${NOT_YET} Verify your email address, then turn it on in Settings › Members.`,
    ],
    [
      'refuses a school domain',
      () => approvalError(409, 'COMPANY_DOMAIN_REFUSED', { domainRefusal: 'school_domain' }),
      `${NOT_YET} School domains can't be used for company access.`,
    ],
    [
      "refuses a domain that is not the owner's own",
      () =>
        approvalError(409, 'COMPANY_DOMAIN_REFUSED', { domainRefusal: 'not_your_email_domain' }),
      `${NOT_YET} Only the domain of your own email can be approved.`,
    ],
    [
      'is refused for another reason',
      () => approvalError(403, 'FORBIDDEN'),
      `${NOT_YET} Once your workspace is ready, you can turn that on in Settings › Members.`,
    ],
    [
      'finds the session expired',
      () => approvalError(401, 'UNAUTHORIZED'),
      `${NOT_YET} Sign in again, then turn that on in Settings › Members.`,
    ],
    [
      'times out at the gateway, so it may have applied',
      () => approvalError(504, 'GATEWAY_TIMEOUT'),
      'Your workspace was created, but OpenKnowledge did not confirm whether people at inkeep.test can join on their own. Check Company access in Settings › Members.',
    ],
  ] as const)(
    'keeps the created workspace and says what to do when the company access approval %s',
    async (_, failing, notice) => {
      const failure = await failing();
      const calls = signedIn({
        approveDomain: async () => {
          throw failure;
        },
      });
      renderSetup();
      await chooseTeam();
      await create();
      expect(await screen.findByRole('heading', { name: 'Invite teammates' })).toBeTruthy();
      expect(calls.create).toHaveBeenCalledTimes(1);
      expect(calls.approveDomain).toHaveBeenCalledTimes(1);
      const shown = await screen.findByTestId('setup-company-access-not-on');
      expect(shown.textContent).toBe(notice);
      expect(shown.checkVisibility()).toBe(true);
      expect(screen.getByTestId('setup-invite-form').textContent).not.toContain(
        'can also join on their own',
      );
      expect(navigations.urls()).toEqual([]);
    },
  );

  const PENDING_TEAM = {
    workspace: {
      kind: 'team',
      id: 'w-team',
      name: 'inkeep',
      alias: 'alias',
      role: 'owner',
      plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
    },
    membershipState: 'pending',
  };

  test('asks for teammates while the owner grant is still being applied, then shows company access once it is on', async () => {
    const grant = Promise.withResolvers<unknown>();
    const calls = signedIn({ create: async () => PENDING_TEAM, getWorkspace: () => grant.promise });
    renderSetup();
    await chooseTeam();
    await create();

    expect(await screen.findByRole('heading', { name: 'Invite teammates' })).toBeTruthy();
    expect(screen.getByTestId('setup-company-access-pending').textContent).toBe(
      'Company access for inkeep.test is being turned on.',
    );
    expect(calls.approveDomain).not.toHaveBeenCalled();

    grant.resolve(ownerRead('w-team', true));
    await waitFor(() =>
      expect(screen.getByTestId('setup-invite-form').textContent).toContain(
        'People at inkeep.test can also join on their own.',
      ),
    );
    expect(screen.queryByTestId('setup-company-access-pending')).toBeNull();
    expect(calls.approveDomain).toHaveBeenCalledTimes(1);
  });

  test('holds every choice until the create is answered, then asks for teammates while the approval is answered', async () => {
    const creation = Promise.withResolvers<unknown>();
    const approval = Promise.withResolvers<unknown>();
    const calls = signedIn({
      create: () => creation.promise,
      approveDomain: () => approval.promise,
    });
    renderSetup();
    await chooseTeam();
    await create();
    const held = ':disabled, [aria-disabled="true"]';
    const shownToggle = () =>
      screen.getByRole('switch', { name: 'Let anyone at inkeep.test join' });
    const choiceIsHeld = () => {
      const toggle = shownToggle();
      expect(toggle.matches(held)).toBe(true);
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(screen.getByRole('button', { name: 'Back' }).matches(held)).toBe(true);
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Your name' }).readOnly).toBe(
        true,
      );
      expect(
        screen.getByRole('checkbox', { name: 'Email me product updates and tips' }).matches(held),
      ).toBe(true);
      expect(screen.getByTestId<HTMLInputElement>('setup-team-name').readOnly).toBe(true);
    };
    await waitFor(() => expect(shownToggle().matches(held)).toBe(true));
    choiceIsHeld();
    history.back();
    for (const radio of await screen.findAllByRole('radio')) expect(radio.matches(held)).toBe(true);
    await continueToDetails();

    await act(async () => {
      creation.resolve({
        workspace: {
          kind: 'team',
          id: 'w-team',
          name: 'inkeep',
          alias: 'alias',
          role: 'owner',
          plan: { id: PLAN_IDS.max, name: 'Max', trial: { status: 'active', endsAt: TRIAL_END } },
        },
        membershipState: 'applied',
      });
    });
    expect(await screen.findByRole('heading', { name: 'Invite teammates' })).toBeTruthy();
    await waitFor(() =>
      expect(calls.approveDomain).toHaveBeenCalledWith({
        workspaceId: 'w-team',
        domain: 'inkeep.test',
      }),
    );
    expect(screen.getByTestId('setup-company-access-pending')).toBeTruthy();
    approval.resolve({
      domain: 'inkeep.test',
      approvedBy: { id: 'u', name: 'Sarah Lee', image: null, email: 'sarah@inkeep.test' },
      approvedAt: TRIAL_END,
    });

    await waitFor(() => expect(screen.queryByTestId('setup-company-access-pending')).toBeNull());
  });

  test.each([
    ['a company email without a Google Workspace sign-in', 'sarah@inkeep.test', 'inkeep'],
    ['a personal Google account', 'sarah@gmail.com', "Sarah's Team"],
  ])('offers no company access for %s', async (_, email, name) => {
    const calls = signedIn({ email, companyDomain: null });
    renderSetup();
    await chooseTeam();
    expect(screen.queryByTestId('setup-company-access')).toBeNull();
    await create();
    await screen.findByRole('heading', { name: 'Invite teammates' });
    expect(calls.create).toHaveBeenCalledWith({
      body: { kind: 'team', name, idempotencyKey: CREATION_KEY },
    });
    expect(calls.approveDomain).not.toHaveBeenCalled();
  });

  test('shows invitations with its warning and the create form when the company check failed', async () => {
    signedIn({
      invitationsList: servedInvitations([invitationForYou('w-beta', { workspaceName: 'Beta' })]),
      joinableList: async () => {
        throw await caught(
          realClient(async () =>
            publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
          ).me.joinableWorkspaces.list({}),
        );
      },
    });
    renderSetup();

    expect((await screen.findByTestId('join-workspaces-unavailable')).textContent).toBe(
      'We could not check for workspaces you can join. Reload this page to check again before you create a new one.',
    );
    expect(await screen.findByRole('button', { name: 'Join Beta' })).toBeTruthy();
    expect(pageHeading().textContent).toBe('Set up your workspace');
    expect(screen.getByRole('heading', { level: 2, name: 'Workspaces you can join' })).toBeTruthy();
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByRole('button', { name: 'Create new workspace' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Join an existing workspace instead' })).toBeNull();
  });

  test('opens on the create step with its notice, and no join list or way back, when nothing can be joined', async () => {
    signedIn();
    visit('?notice=invitation-declined');
    renderSetup();
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.getByTestId('setup-notice').textContent).toBe('You declined the invitation.');
    expect(pageHeading().textContent).toBe('Create a workspace');
    expect(screen.queryByTestId('join-workspaces')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Join an existing workspace instead' })).toBeNull();
    expect(screen.queryByTestId('setup-open-projects')).toBeNull();
  });

  test('someone who already has a workspace joins from the list itself, which says so until they land in it', async () => {
    let release = () => {};
    const calls = signedIn({
      workspaces: [{ id: 'w-mine' }],
      joinable: [ACME_JOINABLE],
      join: (input) =>
        new Promise((resolve) => {
          release = () => resolve({ workspaceId: input.workspaceId });
        }),
    });
    renderSetup();
    const join = await screen.findByRole('button', { name: 'Join Acme' });
    const status = screen.getByTestId('join-workspace-status');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toBe('');
    await userEvent.click(join);
    const joining = await screen.findByRole('button', { name: 'Joining Acme' });
    expect(joining).toBe(join);
    expect(joining.textContent).toBe('Joining');
    expect(joining.getAttribute('aria-busy')).toBe('true');
    expect(status.textContent).toBe('Joining Acme…');
    expect(document.activeElement).toBe(joining);
    expect(navigations.urls()).toEqual([]);
    release();
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-acme?arrival=joined')),
    );
    expect(screen.getByRole('button', { name: 'Joining Acme' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    expect(screen.getByTestId('join-workspace-status')).toHaveTextContent('Joining Acme…');
    expect(calls.updateMe).not.toHaveBeenCalled();
  });

  test('explains a refused seat, with focus on the reason, and joins when tried again', async () => {
    const calls = signedIn({
      joinable: [ACME_JOINABLE],
      join: async (input) => {
        if (calls.join.mock.calls.length > 1) return { workspaceId: input.workspaceId };
        throw await caught(
          realClient(async () =>
            publicApiError(409, 'SEAT_BILLING_REFUSED', 'CONFLICT', {
              seatRefusal: 'payment_failed',
            }),
          ).workspaces.join({ workspaceId: 'w-acme' }),
        );
      },
    });
    renderSetup();
    await joinFromList('Acme');
    const error = await screen.findByTestId('join-workspace-error');
    expect(error.textContent).toBe(
      "The payment for your seat in Acme didn't go through. We've let the owners know. Try again later.",
    );
    await waitFor(() => expect(document.activeElement).toBe(error));
    expect(navigations.urls()).toEqual([]);

    await userEvent.click(screen.getByRole('button', { name: 'Join Acme' }));
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-acme?arrival=joined')),
    );
    expect(calls.join).toHaveBeenCalledTimes(2);
  });

  test('says next to the field why a team name cannot be used, before and after asking the server', async () => {
    const calls = signedIn({ create: createRefusal(400, 'BAD_REQUEST') });
    renderSetup();
    const name = await chooseTeam();
    for (const [value, message] of [
      ['   ', 'Enter a team name.'],
      ['x'.repeat(121), 'Use 120 characters or fewer.'],
      ['Acme', 'This team name could not be used. Enter a name of 1 to 120 characters.'],
    ]) {
      await userEvent.fill(name, value);
      expect(calls.create).not.toHaveBeenCalled();
      await create();
      await waitFor(() =>
        expect(screen.getByTestId('setup-team-name-error').textContent).toBe(message),
      );
      expect(name.getAttribute('aria-invalid')).toBe('true');
      expect(name.getAttribute('aria-describedby')).toContain(
        screen.getByTestId('setup-team-name-error').id,
      );
      expect(name.value).toBe(value);
    }
    expect(calls.create).toHaveBeenCalledTimes(1);
  });

  test('keeps what was typed when a team cannot be created, subscribes nobody, and may be sent again', async () => {
    signedIn({ create: createRefusal(503, 'SERVICE_UNAVAILABLE') });
    renderSetup();
    const name = await chooseTeam();
    await userEvent.fill(name, 'Acme Research');
    await userEvent.click(screen.getByText('Email me product updates and tips'));
    await create();
    expect((await screen.findByTestId('setup-create-error')).textContent).toBe(
      'OpenKnowledge is temporarily unavailable. Try again in a few minutes.',
    );
    expect(screen.getByTestId<HTMLInputElement>('setup-team-name').value).toBe('Acme Research');
    expect(screen.getByRole('checkbox').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId<HTMLButtonElement>('setup-create').disabled).toBe(false);
    expect(screen.getByTestId('setup-create')).toHaveFocus();
    expect(submitSubscribe).not.toHaveBeenCalled();
    expect(navigations.urls()).toEqual([]);
  });

  test('lets an account that already has a workspace create another or go back', async () => {
    signedIn({ workspaces: [{ id: 'w1' }] });
    renderSetup();
    expect(await screen.findByTestId('setup-create')).toBeTruthy();
    await userEvent.click(screen.getByTestId('setup-open-projects'));
    expect(navigations.urls()).toContain(resolvedHref('/'));
  });

  test('lets an account without a workspace go back to the desktop app, where a workspace is optional', async () => {
    signedIn();
    renderDesktopWindowSetup();
    await screen.findByTestId('setup-continue');
    await userEvent.click(screen.getByTestId('setup-open-projects'));
    expect(navigations.urls()).toContain(resolvedHref('/'));
  });

  test('switches account by signing out to the welcome page, and goes nowhere else for its own sign-out', async () => {
    signedIn();
    const fetchMock = vi.fn<typeof fetch>(async () => {
      api.fake = failingApi('UNAUTHORIZED');
      return Response.json({ success: true });
    });
    const heard = vi.fn();
    onTestFinished(
      subscribeAccountSignOut((waitUntilSettled) => void waitUntilSettled(60_000).then(heard)),
    );
    vi.stubGlobal('fetch', fetchMock);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    renderSetup();
    await userEvent.click(await screen.findByTestId('setup-account'));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Switch account' }));
    await waitFor(() => expect(heard).toHaveBeenCalledExactlyOnceWith({ signedOut: true }));
    await act(async () => {});
    await waitFor(() =>
      expect(navigations.urls()).toEqual([resolvedHref('/welcome?mode=login&switchAccount=true')]),
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/auth/sign-out');
  });

  test('switching account says that unfinished comments go, then removes them', async () => {
    signedIn();
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ success: true }));
    vi.stubGlobal('fetch', fetchMock);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    await leaveUnfinishedComment('u');
    renderSetup();
    const accountMenu = await screen.findByTestId('setup-account');
    const mendStorage = await stopAnsweringStorage();
    onTestFinished(mendStorage);
    await userEvent.click(accountMenu);
    const busyWhenFocused: (string | null)[] = [];
    accountMenu.addEventListener('focus', () => {
      busyWhenFocused.push(accountMenu.getAttribute('aria-busy'));
    });
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Switch account' }));
    await expect.element(unsentCommentsQuestion()).toBeVisible();
    expect(busyWhenFocused).toEqual(['true']);
    await answerUnsentCommentsQuestion('Stay signed in');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(accountMenu));
    mendStorage();
    await userEvent.click(accountMenu);
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Switch account' }));

    await expect.element(unsentCommentsQuestion()).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
    const leaving = nextPageNavigation();
    await answerUnsentCommentsQuestion('Sign out');

    await leaving;
    expect(await unfinishedComments('u')).toEqual([]);
  });

  test('a switch account that cannot sign out stays on setup and says so', async () => {
    signedIn();
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    toast.clearAll();
    renderWithI18n(<BaseToaster />);
    renderSetup();
    await userEvent.click(await screen.findByTestId('setup-account'));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Switch account' }));

    expect((await screen.findByTestId('setup-sign-out-failed')).textContent).toBe(
      'You could not be signed out. Check your connection and try again.',
    );
    expect(await noticeTitlesUntilNow()).toEqual([]);
    expect(navigations.urls()).toEqual([]);
    expect(screen.getByTestId('setup-account')).toHaveAttribute('aria-disabled', 'false');
  });

  test('lets the desktop app go back to this computer when setup cannot reach OpenKnowledge Cloud', async () => {
    api.fake = failingApi('SERVICE_UNAVAILABLE');
    renderDesktopWindowSetup();
    await screen.findByTestId('setup-unavailable');
    await userEvent.click(screen.getByRole('button', { name: 'Back to app' }));
    expect(navigations.urls()).toContain(resolvedHref('/this-device/'));
  });

  test('says an outage is one, without signing out, and loads setup when Try again reaches OpenKnowledge Cloud', async () => {
    api.fake = failingApi('SERVICE_UNAVAILABLE');
    renderSetup();
    expect((await screen.findByTestId('setup-unavailable')).textContent).toBe(
      'OpenKnowledge could not be reached. Check your connection and try again.',
    );
    expect(screen.getByRole('button', { name: 'Report a bug' })).toBeVisible();
    expect(navigations.urls()).toEqual([]);
    const calls = signedIn();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByTestId('setup-unavailable')).toBeNull();
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/~/workspaces/w-personal?arrival=created'),
      ),
    );
    expect(calls.create).toHaveBeenCalledWith({
      body: { kind: 'personal', idempotencyKey: CREATION_KEY },
    });
  });

  test('sets up a workspace, with no way back, when the list of your workspaces cannot be read', async () => {
    const calls = signedIn({
      workspacesList: async () => {
        throw await caught(
          realClient(async () =>
            publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
          ).workspaces.list({}),
        );
      },
    });
    renderSetup();
    await waitFor(() => expect(createFormShown()).toBe(true));
    expect(screen.queryByTestId('setup-unavailable')).toBeNull();
    expect(screen.queryByTestId('setup-open-projects')).toBeNull();
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/~/workspaces/w-personal?arrival=created'),
      ),
    );
    expect(calls.create).toHaveBeenCalledWith({
      body: { kind: 'personal', idempotencyKey: CREATION_KEY },
    });
  });

  test('sends a visitor to log-in when the list of their workspaces says the session ended', async () => {
    signedIn({
      workspacesList: async () => {
        throw await caught(
          realClient(async () =>
            publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED'),
          ).workspaces.list({}),
        );
      },
    });
    visit('?start=team');
    renderSetup();
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    const target = new URL(navigations.urls()[0] ?? '');
    expect(target.pathname).toBe('/welcome');
    expect(target.searchParams.get('next')).toBe('/setup?start=team');
  });

  test('keeps the choice a link asked for when the session ends while creating', async () => {
    signedIn({ create: createRefusal(401, 'UNAUTHORIZED') });
    visit('?start=team');
    renderSetup();
    await continueToDetails();
    await create();
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    const target = new URL(navigations.urls()[0] ?? '');
    expect(target.pathname).toBe('/welcome');
    expect(target.searchParams.get('mode')).toBe('login');
    expect(target.searchParams.get('next')).toBe('/setup?start=team&step=details');
  });

  test('keeps the choice a link asked for when the session ends while joining', async () => {
    signedIn({
      joinable: [ACME_JOINABLE],
      join: async () => {
        throw await caught(
          realClient(async () =>
            publicApiError(401, 'UNAUTHORIZED', 'UNAUTHORIZED'),
          ).workspaces.join({ workspaceId: 'w-acme' }),
        );
      },
    });
    visit('?start=team');
    renderSetup();
    await joinFromList('Acme');
    await waitFor(() => expect(navigations.urls()).toHaveLength(1));
    expect(new URL(navigations.urls()[0] ?? '').searchParams.get('next')).toBe(
      '/setup?start=team&step=join-details',
    );
  });

  test('does not create a workspace while a join is in flight, and creates once the join is answered', async () => {
    const held = Promise.withResolvers<void>();
    const calls = signedIn({
      joinable: [ACME_JOINABLE],
      invitationsList: refuseInvitations,
      join: async () => {
        await held.promise;
        throw await caught(
          realClient(async () =>
            publicApiError(503, 'SERVICE_UNAVAILABLE', 'SERVICE_UNAVAILABLE'),
          ).workspaces.join({ workspaceId: 'w-acme' }),
        );
      },
    });
    renderSetup();
    await screen.findByTestId('invitations-for-you-unavailable');
    await joinFromList('Acme');
    await waitFor(() =>
      expect(screen.getByTestId('setup-join').getAttribute('aria-busy')).toBe('true'),
    );
    history.back();
    await screen.findByRole('button', { name: 'Joining Acme' });

    await continueToDetails();
    expect(screen.getByTestId<HTMLButtonElement>('setup-create').disabled).toBe(true);
    fireEvent.submit(screen.getByTestId('setup-details-form'));
    expect(calls.create).not.toHaveBeenCalled();

    held.resolve();
    await screen.findByTestId('join-workspace-error');
    await create();
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/~/workspaces/w-personal?arrival=created'),
      ),
    );
    expect(calls.create).toHaveBeenCalledTimes(1);
  });

  test('does not join a workspace while a shared file is opening, and joins once the file is answered', async () => {
    const held = Promise.withResolvers<void>();
    const calls = signedIn({
      joinable: [ACME_JOINABLE],
      fileInvitationsList: servedFileInvitations([fileInvitationForYou()]),
      accept: async (input) => {
        await held.promise;
        throw await caught(
          realClient(async () =>
            publicApiError(409, 'INVITATION_UNUSABLE', 'Document invitation cannot be accepted'),
          ).me.invitations.accept({ invitationId: String(input.invitationId) }),
        );
      },
    });
    renderSetup();
    await userEvent.click(await screen.findByRole('button', { name: 'Open Q4 roadmap' }));
    await screen.findByRole('button', { name: 'Opening Q4 roadmap' });

    const join = screen.getByRole('button', { name: 'Join Acme' });
    expect(join.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(join);
    expect(calls.join).not.toHaveBeenCalled();

    held.resolve();
    await screen.findByTestId('file-invitation-for-you-error');
    await waitFor(() => expect(join.getAttribute('aria-disabled')).toBe('false'));
    await joinFromList('Acme');
    await waitFor(() =>
      expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-acme?arrival=joined')),
    );
    expect(calls.join).toHaveBeenCalledTimes(1);
  });
});

describe('invite teammates step', () => {
  async function reachInvites(options: Parameters<typeof signedIn>[0] = {}) {
    const calls = signedIn(options);
    renderSetup();
    await chooseTeam();
    await create();
    await screen.findByRole('heading', { name: 'Invite teammates' });
    return calls;
  }

  function invitationsField() {
    return screen.getByRole<HTMLInputElement>('textbox', { name: 'Invitations' });
  }

  async function enter(text: string) {
    await userEvent.fill(invitationsField(), text);
    await userEvent.click(screen.getByTestId('setup-invite-send'));
  }

  function chips() {
    return screen
      .queryAllByRole('button', { name: /^Remove / })
      .map((remove) => remove.ariaLabel?.replace('Remove ', ''));
  }

  function results() {
    return screen
      .getAllByTestId('setup-invite-result')
      .map((row) => [row.getAttribute('data-status'), row.textContent]);
  }

  test('starts with focus on its heading, and skipping lands on Home with the new workspace shown', async () => {
    const calls = await reachInvites();
    const heading = screen.getByRole('heading', { name: 'Invite teammates' });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    await userEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
    expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-team?arrival=created'));
    expect(calls.invite).not.toHaveBeenCalled();
  });

  test('invites each address as a member, takes no changes while they are sent and reports each as sent', async () => {
    const emails = ['ana@acme.com', 'bo@acme.com', 'cy@acme.com'];
    const answered = Promise.withResolvers<void>();
    const calls = await reachInvites({
      invite: async () => {
        await answered.promise;
        return invitation();
      },
    });
    expect(
      invitationsField(),
      'a report’s screenshot leaves out an address still being typed',
    ).toHaveAttribute('data-bug-report-draft');
    await enter('ana@acme.com, bo@acme.com, cy@acme.com');
    await waitFor(() => expect(calls.invite).toHaveBeenCalled());
    await userEvent.type(invitationsField(), 'dee@acme.com,');
    expect(screen.getByTestId('setup-invite-send')).toHaveAttribute('aria-busy', 'true');
    await userEvent.dblClick(screen.getByText('ana@acme.com'), { force: true });
    expect(invitationsField().value).toBe('');
    expect(chips()).toEqual(emails);
    for (const email of emails)
      expect(
        screen.getByText(email).closest('[data-bug-report-draft]'),
        'a report’s screenshot leaves out an address the page took when focus left the field',
      ).not.toBeNull();
    answered.resolve();
    const proceed = await screen.findByTestId('setup-invite-continue');
    expect(calls.invite.mock.calls.map(([input]) => input)).toEqual(
      emails.map((email) => ({
        workspaceId: 'w-team',
        kind: 'workspace',
        email,
        role: 'member',
        brains: [],
      })),
    );
    expect(results()).toEqual(emails.map((email) => ['sent', `${email}Invitation created.`]));
    await waitFor(() => expect(document.activeElement).toBe(proceed));
    await userEvent.click(proceed);
    expect(navigations.urls()).toContain(resolvedHref('/~/workspaces/w-team?arrival=created'));
  });

  test('says when an invitation exists but its email did not send, and copies its link to share', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    onTestFinished(() => written.mockRestore());
    await reachInvites({
      invite: async () => ({
        ...invitation(),
        invitationUrl: 'https://example.test/invitations/ana',
        emailDelivery: 'failed',
      }),
    });
    await enter('ana@acme.com');
    await screen.findByTestId('setup-invite-continue');
    const row = screen.getByTestId('setup-invite-result');
    expect(row.getAttribute('data-status')).toBe('not-emailed');
    expect(
      within(row).getByText(
        "Invitation created, but the email didn't send. Copy the link to share it.",
      ),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Copy link for ana@acme.com' }));
    await waitFor(() =>
      expect(written).toHaveBeenCalledWith('https://example.test/invitations/ana'),
    );
  });

  test('asks for an address when sending with none, then sends one added after it with Enter', async () => {
    const calls = await reachInvites();
    await enter(' ,\n ');
    expect((await screen.findByTestId('setup-invite-problems')).textContent).toBe(
      'Enter at least one email address, or skip for now.',
    );
    expect(calls.invite).not.toHaveBeenCalled();

    await waitFor(() => expect(document.activeElement).toBe(invitationsField()));
    await userEvent.keyboard('ana@acme.com,');
    expect(chips()).toEqual(['ana@acme.com']);
    expect(screen.queryByTestId('setup-invite-problems')).toBeNull();
    await userEvent.keyboard('{Enter}');
    expect(calls.invite.mock.calls.map(([input]) => input.email)).toEqual(['ana@acme.com']);
    await screen.findByTestId('setup-invite-continue');
  });

  test('a pasted list is added and Escape keeps it, and a pasted piece of an address is not added', async () => {
    await reachInvites();
    const field = invitationsField();
    await userEvent.click(field);
    act(() => {
      pasteText(field, 'ana@');
    });
    expect(chips()).toEqual([]);

    act(() => {
      pasteText(field, 'ana@acme.com, bo@acme.com');
    });
    expect(chips()).toEqual(['ana@acme.com', 'bo@acme.com']);

    await userEvent.keyboard('{Escape}');

    expect(chips()).toEqual(['ana@acme.com', 'bo@acme.com']);
  });

  test('an address goes on in the field after a look at another window', async () => {
    await reachInvites();
    const field = invitationsField();
    await userEvent.click(field);
    await userEvent.keyboard('ana@acme.co');
    fireEvent.blur(field);
    expect(document.activeElement).toBe(field);

    await userEvent.keyboard('m{Enter}');

    expect(chips()).toEqual(['ana@acme.com']);
  });

  test('double-clicking an added address, or Enter on it, puts it back in the field to fix', async () => {
    await reachInvites();
    const field = invitationsField();
    await userEvent.click(field);
    await userEvent.keyboard('ana@acme.co,bo@acme.co');

    await userEvent.dblClick(screen.getByText('ana@acme.co'));
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(field.value).toBe('ana@acme.co');
    await userEvent.keyboard('ana@acme.com{Enter}');
    expect(chips()).toEqual(['bo@acme.co', 'ana@acme.com']);

    await userEvent.keyboard('{ArrowLeft}{ArrowLeft}{Enter}');
    expect(field.value).toBe('bo@acme.co');
    await userEvent.keyboard('{Tab}');
    expect(chips()).toEqual(['ana@acme.com', 'bo@acme.co']);
  });

  test('an address that cannot be invited says why on its chip before anything is sent', async () => {
    await reachInvites();
    await userEvent.click(invitationsField());

    await userEvent.keyboard('ana@acme.com,not-an-email,');

    const added = screen.getByRole('toolbar');
    expect(added).toMatchTextContent('not-an-email is not a valid email address.');
    expect(added).not.toMatchTextContent('ana@acme.com is not');
    expect(screen.queryByTestId('setup-invite-problems')).toBeNull();
  });

  test('names invalid and own addresses, keeps one chip per address and sends nothing until they are fixed', async () => {
    const calls = await reachInvites();
    await enter('ana@acme.com, not-an-email, Sarah@Inkeep.test, ANA@acme.com, ana@acme.com');
    const problems = await screen.findByTestId('setup-invite-problems');
    expect(
      within(problems)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual([
      'not-an-email is not a valid email address.',
      'Sarah@Inkeep.test is your own email address.',
    ]);
    for (const line of within(problems).getAllByRole('listitem'))
      expect(
        line,
        'a report’s screenshot leaves out a line that repeats an address',
      ).toHaveAttribute('data-bug-report-draft');
    expect(chips()).toEqual(['ana@acme.com', 'not-an-email', 'Sarah@Inkeep.test']);
    expect(invitationsField()).toBeInvalid();
    expect(invitationsField()).toHaveAccessibleDescription(/not-an-email is not a valid/);
    expect(calls.invite).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Remove not-an-email' }));
    expect(
      within(screen.getByTestId('setup-invite-problems'))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Sarah@Inkeep.test is your own email address.']);
    await userEvent.click(screen.getByRole('button', { name: 'Remove Sarah@Inkeep.test' }));
    expect(screen.queryByTestId('setup-invite-problems')).toBeNull();
    expect(invitationsField()).not.toBeInvalid();

    await userEvent.click(screen.getByTestId('setup-invite-send'));
    await screen.findByTestId('setup-invite-continue');
    expect(calls.invite.mock.calls.map(([input]) => input.email)).toEqual(['ana@acme.com']);
  });

  test('sending with Enter keeps focus in the field, also when addresses are left to send again', async () => {
    const limited = await inviteError(409, 'INVITATION_LIMIT', {
      limit: 'email',
      maximum: 10,
      retryAt: '2026-10-13T18:30:00.000Z',
    });
    const answered = Promise.withResolvers<void>();
    await reachInvites({
      invite: async () => {
        await answered.promise;
        throw limited;
      },
    });
    const field = invitationsField();
    await userEvent.click(field);

    await userEvent.keyboard('ana@acme.com{Enter}{Enter}');

    const send = screen.getByTestId('setup-invite-send');
    await waitFor(() => expect(send).toHaveAttribute('aria-busy', 'true'));
    expect(field).toHaveFocus();
    await userEvent.keyboard('{Backspace}');
    expect(chips()).toEqual(['ana@acme.com']);
    answered.resolve();
    await waitFor(() => expect(results()).toHaveLength(1));
    expect(chips()).toEqual(['ana@acme.com']);
    await waitFor(() => expect(document.activeElement).toBe(field));
  });

  test('stops and signs in again when the session ends partway through', async () => {
    const ended = await inviteError(401, 'UNAUTHORIZED');
    const calls = await reachInvites({
      invite: async (input) => {
        if (input.email === 'bo@acme.com') throw ended;
        return invitation();
      },
    });
    await enter('ana@acme.com, bo@acme.com, cy@acme.com');
    await waitFor(() =>
      expect(navigations.urls()).toContain(
        resolvedHref('/welcome?mode=login&next=%2Fsetup%3Fstep%3Ddetails'),
      ),
    );
    expect(calls.invite.mock.calls.map(([input]) => input.email)).toEqual([
      'ana@acme.com',
      'bo@acme.com',
    ]);
  });

  test('keeps the unsent addresses when invitations stop reaching OpenKnowledge Cloud partway through, past a typo, and sends them later', async () => {
    let dropped = true;
    const calls = await reachInvites({
      invite: async (input) => {
        if (dropped && input.email !== 'ana@acme.com') throw await droppedConnection();
        return invitation();
      },
    });
    goOffline();
    await enter('ana@acme.com, bo@acme.com, cy@acme.com');
    expect((await screen.findByTestId('setup-invite-offline')).textContent).toBe(OFFLINE_MESSAGE);
    expect(results()).toEqual([['sent', 'ana@acme.comInvitation created.']]);
    expect(calls.invite.mock.calls.map(([input]) => input.email)).toEqual([
      'ana@acme.com',
      'bo@acme.com',
    ]);
    expect(chips()).toEqual(['bo@acme.com', 'cy@acme.com']);
    expect(screen.getByTestId('setup-invite-send')).toHaveFocus();
    expect(screen.getByTestId('setup-invite-skip').textContent).toBe('Continue');

    await enter('not-an-email');
    expect((await screen.findByTestId('setup-invite-problems')).textContent).toBe(
      'not-an-email is not a valid email address.',
    );
    expect(screen.queryByTestId('setup-invite-offline')).toBeNull();
    expect(chips()).toEqual(['bo@acme.com', 'cy@acme.com', 'not-an-email']);
    expect(screen.queryByTestId('setup-invite-continue')).toBeNull();

    dropped = false;
    await userEvent.click(screen.getByRole('button', { name: 'Remove not-an-email' }));
    await userEvent.click(screen.getByTestId('setup-invite-send'));
    await screen.findByTestId('setup-invite-continue');
    expect(results().map(([status]) => status)).toEqual(['sent', 'sent', 'sent']);
  });
});
