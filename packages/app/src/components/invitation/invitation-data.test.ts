import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  createPublicApiClient,
  type PublicApiClient,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { savePersonName } from '@/components/setup/setup-workspace';
import { openCloudPage } from '@/lib/cloud-page-requests.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { declineInvitation, type InvitationView, loadInvitation } from './invitation-data';

const { endAccountSession } = vi.hoisted(() => ({ endAccountSession: vi.fn() }));

vi.mock('@/lib/data/end-account-session', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/end-account-session')>()),
  endAccountSession,
}));

afterEach(() => {
  endAccountSession.mockReset();
  vi.restoreAllMocks();
});

const NOW = Date.parse('2026-11-16T12:00:00.000Z');
const FUTURE = '2026-12-01T12:00:00.000Z';
const PAST = '2026-11-01T12:00:00.000Z';
const ID = 'inv-1';

const STATUS = {
  UNAUTHORIZED: 401,
  NOT_FOUND: 404,
  SERVICE_UNAVAILABLE: 503,
  MEMBERSHIP_PENDING: 503,
} as const;

type Code = keyof typeof STATUS;

const isCode = (read: unknown): read is Code => typeof read === 'string' && read in STATUS;

async function refused(code: Code): Promise<never> {
  const failing = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(STATUS[code], code, code),
  });
  throw await failing.me.invitations.get({ invitationId: ID }).then(
    () => new Error('expected the call to fail'),
    (error: unknown) => error,
  );
}

type PreviewAnswer = PublicApiOutputs['invitations']['get'];
type DetailAnswer = PublicApiOutputs['me']['invitations']['get'];
type AccountAnswer = PublicApiOutputs['me']['get'];
type WorkspacePreview = Extract<PreviewAnswer, { kind: 'workspace' }>;
type BrainPreview = Extract<PreviewAnswer, { kind: 'brain' }>;
type WorkspaceDetail = Extract<DetailAnswer, { kind: 'workspace' }>;
type Read<T> = T | Code;

const INVITER = {
  id: 'user-inviter',
  name: 'Grace',
  image: null,
  email: 'inviter@example.test',
};

function preview(overrides: Partial<WorkspacePreview> = {}): WorkspacePreview {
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

function detail(overrides: Partial<WorkspaceDetail> = {}): WorkspaceDetail {
  return {
    kind: 'workspace',
    id: ID,
    workspaceId: 'w1',
    workspaceAlias: 'acme',
    workspaceName: 'Acme',
    email: 'ana@example.test',
    invitedBy: INVITER,
    role: 'member',
    status: 'pending',
    createdAt: PAST,
    expiresAt: FUTURE,
    brains: [],
    member: false,
    acceptedByYou: false,
    ...overrides,
  };
}

function acceptedBrainPreview(viewer: BrainPreview['viewer']): BrainPreview {
  return {
    kind: 'brain',
    id: ID,
    brainId: 'b1',
    etag: '"offer-1"',
    email: 'ana@example.test',
    role: 'editor',
    status: 'accepted',
    expiresAt: FUTURE,
    brainName: null,
    workspaceName: null,
    inviterName: 'Grace',
    viewer,
  };
}

const FILE_PREVIEW: Extract<PreviewAnswer, { kind: 'document' }> = {
  kind: 'document',
  id: ID,
  email: 'ana@example.test',
  viewer: 'recipient',
  status: 'pending',
  expiresAt: FUTURE,
  documentTitle: 'Plan',
  inviterName: 'Grace',
};

const FILE_DETAIL: Extract<DetailAnswer, { kind: 'document' }> = {
  kind: 'document',
  id: ID,
  workspaceId: 'w1',
  workspaceAlias: 'acme',
  workspaceName: 'Acme',
  brainId: 'b1',
  brainAlias: 'plans',
  documentId: 'd1',
  email: 'ana@example.test',
  role: 'viewer',
  status: 'pending',
  invitedBy: INVITER,
  createdAt: PAST,
  expiresAt: FUTURE,
  documentTitle: 'Plan',
  path: storedDocumentPath('Plan.md'),
  acceptedByYou: false,
};

const ME: AccountAnswer = {
  id: 'u1',
  name: 'Ana',
  email: 'ana@example.test',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
};

function client(reads: {
  preview: Read<PreviewAnswer>;
  me: Read<AccountAnswer>;
  get: Read<DetailAnswer>;
  workspaces?: Read<{ items: readonly { id: string }[] }>;
  brain?: Code;
}): PublicApiClient {
  const answer =
    <T>(read: Read<T>) =>
    async (): Promise<T> =>
      isCode(read) ? refused(read) : read;
  return {
    invitations: { get: answer(reads.preview) },
    me: { get: answer(reads.me), invitations: { get: answer(reads.get) } },
    workspaces: { list: answer(reads.workspaces ?? { items: [] }) },
    brains: { get: answer(reads.brain) },
  } as unknown as PublicApiClient;
}

function shape(view: InvitationView) {
  switch (view.kind) {
    case 'ended':
      return { kind: view.kind, ending: view.ending, viewer: view.viewer };
    case 'already-joined':
      return { kind: view.kind, workspaceId: view.workspaceId };
    default:
      return { kind: view.kind };
  }
}

describe('loadInvitation', () => {
  test.each([
    [
      'an unfamiliar preview',
      { kind: 'unknown', raw: { kind: 'collection' } },
      ME,
      detail(),
      { kind: 'unsupported' },
    ],
    [
      'an unfamiliar detail',
      preview(),
      ME,
      { kind: 'unknown', raw: { kind: 'collection' } },
      { kind: 'unsupported' },
    ],
    ['a pending invitation for its recipient', preview(), ME, detail(), { kind: 'pending' }],
    [
      'an invitation past its expiry',
      preview({ expiresAt: PAST }),
      ME,
      detail({ expiresAt: PAST }),
      { kind: 'ended', ending: 'expired', viewer: 'invitee' },
    ],
    [
      'an invitation the server reads as expired',
      preview({ status: 'expired' }),
      ME,
      detail({ status: 'expired' }),
      { kind: 'ended', ending: 'expired', viewer: 'invitee' },
    ],
    [
      'an expired invitation a signed-out visitor opens',
      preview({ status: 'expired' }),
      'UNAUTHORIZED',
      'UNAUTHORIZED',
      { kind: 'ended', ending: 'expired', viewer: 'signed-out' },
    ],
    [
      'an invitation whose detail alone reads as expired',
      preview(),
      ME,
      detail({ status: 'expired' }),
      { kind: 'ended', ending: 'expired', viewer: 'invitee' },
    ],
    [
      'an invitation whose detail alone is past its expiry',
      preview(),
      ME,
      detail({ expiresAt: PAST }),
      { kind: 'ended', ending: 'expired', viewer: 'invitee' },
    ],
    [
      'a canceled invitation a signed-out visitor opens',
      preview({ status: 'canceled' }),
      'UNAUTHORIZED',
      'UNAUTHORIZED',
      { kind: 'ended', ending: 'canceled', viewer: 'signed-out' },
    ],
    [
      'a declined invitation another account opens',
      preview({ status: 'declined' }),
      ME,
      'NOT_FOUND',
      { kind: 'ended', ending: 'declined', viewer: 'other-account' },
    ],
    [
      'a declined invitation whose account cannot be read',
      preview({ status: 'declined' }),
      'SERVICE_UNAVAILABLE',
      detail({ status: 'declined' }),
      { kind: 'ended', ending: 'declined', viewer: 'invitee' },
    ],
    [
      'a declined invitation whose detail cannot be read',
      preview({ status: 'declined' }),
      ME,
      'SERVICE_UNAVAILABLE',
      { kind: 'ended', ending: 'declined', viewer: 'other-account' },
    ],
    [
      'an invitation in a state the page does not know',
      preview({ status: 'archived' }),
      ME,
      detail({ status: 'archived' }),
      { kind: 'ended', ending: 'unknown', viewer: 'invitee' },
    ],
    [
      'an invitation whose detail alone is declined',
      preview(),
      ME,
      detail({ status: 'declined' }),
      { kind: 'ended', ending: 'declined', viewer: 'invitee' },
    ],
    [
      'an accepted invitation a signed-out visitor opens',
      preview({ status: 'accepted' }),
      'UNAUTHORIZED',
      'UNAUTHORIZED',
      { kind: 'signed-out' },
    ],
    [
      'an invitation its recipient accepted and is still a member through',
      preview({ status: 'accepted' }),
      ME,
      detail({ status: 'accepted', acceptedByYou: true, member: true }),
      { kind: 'already-joined', workspaceId: 'w1' },
    ],
    [
      'an invitation its recipient accepted before being removed',
      preview({ status: 'accepted' }),
      ME,
      detail({ status: 'accepted', acceptedByYou: true, member: false }),
      { kind: 'ended', ending: 'removed', viewer: 'invitee' },
    ],
    [
      'an invitation used another way',
      preview({ status: 'accepted' }),
      ME,
      detail({ status: 'accepted', acceptedByYou: false, member: true }),
      { kind: 'ended', ending: 'used', viewer: 'invitee' },
    ],
    [
      'an accepted invitation another account opens',
      preview({ status: 'accepted' }),
      ME,
      'NOT_FOUND',
      { kind: 'wrong-account' },
    ],
    [
      'an accepted brain invitation a signed-out visitor opens',
      acceptedBrainPreview('signed_out'),
      'UNAUTHORIZED',
      'UNAUTHORIZED',
      { kind: 'brain-preview' },
    ],
    [
      'an accepted brain invitation another account opens',
      acceptedBrainPreview('other_account'),
      ME,
      'NOT_FOUND',
      { kind: 'brain-preview' },
    ],
    [
      'a pending invitation another account opens',
      preview(),
      ME,
      'NOT_FOUND',
      { kind: 'wrong-account' },
    ],
    [
      'a pending invitation whose detail asks to sign in',
      preview(),
      ME,
      'UNAUTHORIZED',
      { kind: 'signed-out' },
    ],
    [
      'a pending invitation whose detail cannot be read',
      preview(),
      ME,
      'SERVICE_UNAVAILABLE',
      { kind: 'unavailable' },
    ],
    [
      'a pending invitation whose account cannot be read',
      preview(),
      'SERVICE_UNAVAILABLE',
      detail(),
      { kind: 'unavailable' },
    ],
    [
      'a pending invitation a signed-out visitor opens',
      preview(),
      'UNAUTHORIZED',
      'UNAUTHORIZED',
      { kind: 'signed-out' },
    ],
    ['an unknown link', 'NOT_FOUND', ME, 'NOT_FOUND', { kind: 'not-found' }],
    [
      'a link whose preview cannot be read',
      'SERVICE_UNAVAILABLE',
      ME,
      detail(),
      { kind: 'unavailable' },
    ],
    ['a file invitation link', FILE_PREVIEW, ME, 'NOT_FOUND', { kind: 'not-found' }],
    [
      'a workspace link whose detail is a file invitation',
      preview(),
      ME,
      FILE_DETAIL,
      { kind: 'not-found' },
    ],
    [
      'any link opened by a deactivated account',
      preview(),
      { ...ME, deactivatedAt: '2026-11-10T12:00:00.000Z' },
      detail(),
      { kind: 'deactivated' },
    ],
  ] satisfies [
    string,
    Read<PreviewAnswer>,
    Read<AccountAnswer>,
    Read<DetailAnswer>,
    ReturnType<typeof shape>,
  ][])('reads %s', async (_case, previewRead, meRead, detailRead, expected) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = await loadInvitation(
      client({ preview: previewRead, me: meRead, get: detailRead }),
      ID,
      { signal: new AbortController().signal, now: () => NOW },
    );
    expect(shape(view)).toEqual(expected);
  });

  test.each([
    ['nobody with a workspace', { items: [{ id: 'w2' }] }, detail(), false],
    ['nobody who is already a member', { items: [] }, detail({ member: true }), false],
    ['someone with no workspace', { items: [] }, detail(), true],
    ['someone whose workspaces cannot be read', 'SERVICE_UNAVAILABLE', detail(), true],
  ] as const)('asks %s about themselves', async (_case, workspaces, get, asks) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = await loadInvitation(client({ preview: preview(), me: ME, get, workspaces }), ID, {
      signal: new AbortController().signal,
      now: () => NOW,
    });
    expect(view).toMatchObject({
      kind: 'pending',
      person: asks ? { name: ME.name } : null,
    });
  });

  test('an accepted brain invitation whose access is still being applied is not read as removed', async () => {
    const { viewer: _viewer, ...offer } = acceptedBrainPreview('recipient');
    const get: DetailAnswer = {
      ...offer,
      role: 'editor',
      workspaceId: 'w1',
      workspaceAlias: 'acme',
      workspaceName: 'Acme',
      brainAlias: null,
      invitedBy: INVITER,
      createdAt: PAST,
      acceptedByYou: true,
    };
    const view = await loadInvitation(
      client({
        preview: acceptedBrainPreview('recipient'),
        me: ME,
        get,
        brain: 'MEMBERSHIP_PENDING',
      }),
      ID,
      { signal: new AbortController().signal, now: () => NOW },
    );
    expect(shape(view)).toEqual({ kind: 'brain-already-joined' });
  });

  test('ends the account session only when the account read asks to sign in', async () => {
    for (const me of ['UNAUTHORIZED', 'SERVICE_UNAVAILABLE', ME] as const) {
      endAccountSession.mockReset();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await loadInvitation(client({ preview: preview(), me, get: detail() }), ID, {
        signal: new AbortController().signal,
        now: () => NOW,
      });
      expect(endAccountSession).toHaveBeenCalledTimes(me === 'UNAUTHORIZED' ? 1 : 0);
    }
  });

  test('names the account it loaded on the name you save', async () => {
    const answers: Record<string, unknown> = {
      'GET /v1/me': ME,
      [`GET /v1/invitations/${ID}`]: preview(),
      [`GET /v1/me/invitations/${ID}`]: detail(),
    };
    const { api, sent } = await openCloudPage(
      `/invitations/${ID}`,
      (request) => answers[request] ?? { items: [], nextCursor: null },
    );

    await loadInvitation(api, ID, { signal: new AbortController().signal, now: () => NOW });
    await savePersonName(api, 'Ana Park');

    expect(sent).toContainEqual({ request: 'GET /v1/me', account: null });
    expect(sent).toContainEqual({ request: 'PATCH /v1/me', account: ME.id });
  });
});

describe('where a person lands after declining', () => {
  const none = { items: [], nextCursor: null };
  const one = { items: [{ workspaceStanding: 'guest' }], nextCursor: null };

  test.each([
    ['with a workspace', { workspaces: one }, '/'],
    ['with a brain shared with them', { brains: one }, '/'],
    ['with a page shared with them', { pages: one }, '/'],
    ['with pages shared further down the list', { pages: { ...none, nextCursor: 'older' } }, '/'],
    ['with nothing', {}, '/setup?notice=invitation-declined'],
  ])('%s', async (_case, has: { workspaces?: object; brains?: object; pages?: object }, href) => {
    const api = {
      me: {
        invitations: { decline: async () => detail({ status: 'declined' }) },
        sharedDocuments: { list: async () => has.pages ?? none },
      },
      workspaces: { list: async () => has.workspaces ?? none },
      brains: { list: async () => has.brains ?? none },
    } as unknown as PublicApiClient;
    expect(await declineInvitation(api, ID)).toEqual({ ok: true, href });
  });
});
