import {
  type BrainAudience,
  BrainCapabilitiesSchema,
  type BrainCapabilityList,
  type CloudBrain,
  classifyPublicApiError,
  createPublicApiClient,
  type DocumentGeneralAccess,
  onlyCloudBrain,
  type PublicApiClient,
  type PublicApiOutputs,
  paginate,
  type UnknownVariant,
  workspaceIdentity,
} from '@inkeep/openknowledge-core/public-api';
import { type QueryKey, queryOptions, useQuery } from '@tanstack/react-query';
import { connectBrainApi, requirePublicApiClient } from '@/lib/brain-api-support';
import { isKnownCloudEditor, useIsKnownCloudEditor } from '@/lib/brain-capabilities';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import {
  type BrainReadScope,
  brainReadKey,
  pageBrainReadScope,
  refuseAnotherBrain,
  useBrainReadScope,
} from '@/lib/data/brain-read-scope';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { channelReadPolicy, queryClient } from '@/lib/data/query-client';
import { OLDEST_WORKSPACES_FIRST } from '@/lib/data/settings-keys';
import { readAllPages, readWorkspaces } from '@/lib/data/settings-reads';
import { connectPublicApi } from '@/lib/public-api-client';
import { warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';

type DocumentAccessRead = PublicApiOutputs['brains']['documents']['access']['list'];
export type DocumentAccessPerson = Exclude<DocumentAccessRead['items'][number], UnknownVariant>;
type ListedInvitation = PublicApiOutputs['workspaces']['invitations']['list']['items'][number];
export type PendingFileInvitation = Extract<ListedInvitation, { readonly kind: 'document' }>;
export type ShareBrainRead = Omit<CloudBrain, 'capabilities'> & {
  readonly capabilities: BrainCapabilityList | null;
};
export type DirectoryMember =
  PublicApiOutputs['workspaces']['members']['list']['items'][number]['user'];

export type GeneralAccess = DocumentGeneralAccess;

export interface DocumentAccess {
  readonly audience: BrainAudience;
  readonly generalAccess: GeneralAccess | 'unrecognized';
  readonly generalAccessEtag: string;
  readonly people: readonly DocumentAccessPerson[];
  readonly otherGrants?: readonly UnknownVariant[];
}

const PAGE_LIMIT = 100;
const CURSOR_RESTARTS = 5;

function accountApi(): Promise<PublicApiClient> {
  return requirePublicApiClient(() => connectPublicApi({ validation: 'except-outputs' }));
}

function restartsFromFirstPage(error: unknown): boolean {
  return classifyPublicApiError(error).cause === 'LISTING_CHANGED';
}

function knownAudience(audience: string): BrainAudience | null {
  return audience === 'team' || audience === 'restricted' ? audience : null;
}

export function knownGeneralAccess(generalAccess: string): DocumentAccess['generalAccess'] {
  return generalAccess === 'restricted' || generalAccess === 'workspace'
    ? generalAccess
    : 'unrecognized';
}

async function readAllAccess(
  scope: BrainReadScope,
  documentId: string,
  signal: AbortSignal,
): Promise<DocumentAccess> {
  refuseAnotherBrain(scope);
  const { brainId, api } = await connectBrainApi('except-outputs');
  const people: DocumentAccessPerson[] = [];
  const otherGrants: UnknownVariant[] = [];
  let first: DocumentAccessRead | null = null;
  let cursor: string | null = null;
  do {
    const page: DocumentAccessRead = await api.brains.documents.access.list(
      {
        brainId,
        documentId,
        limit: PAGE_LIMIT,
        ...(cursor === null ? {} : { cursor }),
      },
      { signal },
    );
    if (first === null) first = page;
    for (const entry of page.items) {
      if (entry.kind === 'unknown') otherGrants.push(entry);
      else people.push(entry);
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  const generalAccess = knownGeneralAccess(first.generalAccess);
  return {
    audience:
      knownAudience(first.brain.audience) ??
      (generalAccess === 'workspace' ? 'team' : 'restricted'),
    generalAccess,
    generalAccessEtag: first.etag,
    people,
    ...(otherGrants.length > 0 ? { otherGrants } : {}),
  };
}

async function currentAccess(
  scope: BrainReadScope,
  documentId: string,
  signal: AbortSignal,
): Promise<DocumentAccess> {
  for (let restart = 0; ; restart += 1) {
    try {
      return await readAllAccess(scope, documentId, signal);
    } catch (error) {
      if (restart === CURSOR_RESTARTS || !restartsFromFirstPage(error) || signal.aborted)
        throw error;
    }
  }
}

export function documentAccessReadOptions(scope: BrainReadScope, documentId: string) {
  return queryOptions({
    ...channelReadPolicy(['project-authorization'], { diagnostic: 'document-access' }),
    queryKey: brainReadKey(scope, ['brains', 'documents', 'access', 'list'], {
      brainId: scope.brainId,
      documentId,
    }),
    queryFn: ({ signal }) => currentAccess(scope, documentId, signal),
    staleTime: 30_000,
  });
}

const INVITATIONS_LIST = ['workspaces', 'invitations', 'list'];

export function documentInvitationsKey(scope: BrainReadScope, documentId: string): QueryKey {
  return brainReadKey(scope, INVITATIONS_LIST, {
    brainId: scope.brainId,
    kind: 'document',
    documentId,
  });
}

export function documentInvitationsReadOptions(
  scope: BrainReadScope,
  { workspaceId, documentId }: { readonly workspaceId: string; readonly documentId: string },
) {
  const { brainId } = scope;
  return queryOptions({
    ...channelReadPolicy(['project-authorization'], { diagnostic: 'document-invitations' }),
    queryKey: brainReadKey(scope, INVITATIONS_LIST, {
      workspaceId,
      brainId,
      kind: 'document',
      status: 'pending',
      documentId,
    }),
    queryFn: async ({ signal }): Promise<readonly PendingFileInvitation[]> => {
      if (brainId === null) throw new Error('No Cloud brain is open');
      const api = await accountApi();
      const { items } = await readAllPages(
        paginate((input) => api.workspaces.invitations.list(input, { signal }), {
          workspaceId,
          brainId,
          kind: 'document' as const,
          status: 'pending' as const,
          documentId,
          limit: PAGE_LIMIT,
        }),
      );
      return items.filter((item): item is PendingFileInvitation => item.kind === 'document');
    },
    staleTime: 30_000,
  });
}

export function shareBrainReadOptions(
  scope: BrainReadScope,
  { includeUsage }: { readonly includeUsage: boolean },
) {
  const { brainId } = scope;
  return queryOptions({
    ...channelReadPolicy(
      includeUsage ? ['project-authorization', 'capacity'] : ['project-authorization'],
    ),
    queryKey: brainReadKey(scope, ['brains', 'get'], {
      brainId,
      ...(includeUsage ? { includeUsage } : {}),
      unreadableCapabilities: 'kept',
    }),
    queryFn: async ({ signal }): Promise<ShareBrainRead> => {
      if (brainId === null) throw new Error('No Cloud brain is open');
      const api = await accountApi();
      const input = includeUsage ? { brainId, includeUsage } : { brainId };
      return decodedShareBrain(onlyCloudBrain(await api.brains.get(input, { signal })));
    },
    staleTime: 60_000,
  });
}

export function useShareBrain({ enabled }: { readonly enabled: boolean }) {
  const scope = useBrainReadScope();
  const includeUsage = useIsKnownCloudEditor();
  return useQuery({ ...shareBrainReadOptions(scope, { includeUsage }), enabled }, queryClient);
}

export function loadShareBrain(): Promise<ShareBrainRead> {
  return queryClient.query(
    shareBrainReadOptions(pageBrainReadScope(), { includeUsage: isKnownCloudEditor() }),
  );
}

function decodedShareBrain(brain: CloudBrain): ShareBrainRead {
  const capabilities = BrainCapabilitiesSchema.safeParse(brain.capabilities);
  if (capabilities.success) return { ...brain, capabilities: capabilities.data };
  warnUnreadablePublicApiResponse(
    'share',
    'brains.get',
    200,
    capabilities.error.issues.map(({ path }) => ['capabilities', ...path].join('.')),
  );
  return { ...brain, capabilities: null };
}

type WorkspaceEntry = NonNullable<ReturnType<typeof workspaceIdentity>>;

function shareWorkspaceEntries(
  rows: readonly PublicApiOutputs['workspaces']['list']['items'][number][],
) {
  return rows.map(workspaceIdentity).filter((row) => row !== undefined);
}

export async function loadCloudBrainShareAddress(
  brain: CloudBrainRef,
): Promise<{ readonly brain: CloudBrain; readonly workspaces: readonly WorkspaceEntry[] }> {
  const brainApi = createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation: 'except-outputs',
    ...configuredClients().cloudBrain(brain).transport,
  });
  const accountApi = createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation: 'except-outputs',
    ...configuredClients().account(brain.account).transport,
  });
  const [brainRead, workspaces] = await Promise.all([
    brainApi.brains.get({ brainId: brain.brainId }).then((read) => onlyCloudBrain(read)),
    readAllPages(
      paginate((input) => accountApi.workspaces.list(input), {
        limit: PAGE_LIMIT,
        ...OLDEST_WORKSPACES_FIRST,
      }),
    ),
  ]);
  return { brain: brainRead, workspaces: shareWorkspaceEntries(workspaces.items) };
}

type WorkspaceList = Awaited<ReturnType<typeof readWorkspaces>>;

function shownShareWorkspaces({ items, otherWorkspaces = [] }: WorkspaceList) {
  return shareWorkspaceEntries([...items, ...otherWorkspaces]);
}

export function shareWorkspacesReadOptions(scope: BrainReadScope) {
  return queryOptions({
    queryKey: brainReadKey(scope, ['workspaces', 'list'], {}),
    queryFn: async ({ signal }) =>
      readWorkspaces(
        {
          accountApi: await requirePublicApiClient(() =>
            connectPublicApi({ validation: 'full', cache: 'no-store' }),
          ),
        },
        signal,
      ),
    select: shownShareWorkspaces,
    staleTime: 300_000,
    meta: { diagnostic: 'workspace-access' },
  });
}

export async function shareAccountClients(): Promise<{ readonly accountApi: PublicApiClient }> {
  return { accountApi: await accountApi() };
}
