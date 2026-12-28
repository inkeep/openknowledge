import {
  CommentMentionDirectorySchema,
  commentMentionToken,
  isUserMentionId,
  mentionCandidatesFilledIn,
} from '@inkeep/openknowledge-core/comments-api';
import {
  classifyPublicApiError,
  PAGE_LIMIT_MAX,
  type PublicApiClient,
  paginate,
} from '@inkeep/openknowledge-core/public-api';
import { t } from '@lingui/core/macro';
import {
  hashKey,
  type Query,
  type QueryFunctionContext,
  type QueryKey,
  skipToken,
  useQuery,
} from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { z } from 'zod';
import {
  commentsAvailabilityKnown,
  commentsAvailable,
  subscribeCommentsAvailable,
} from '@/comments/provider';
import { requirePublicApiClient } from '@/lib/brain-api-support';
import { brainCapabilities, isCloudHost, subscribeBrowserBrain } from '@/lib/brain-capabilities';
import { brainDirectoryScope, subscribeBrainDirectoryScope } from '@/lib/brain-directory-scope';
import { hasSinglePageAccess, isBrainGuest } from '@/lib/brain-guest';
import { connectLocalApi } from '@/lib/local-api-client';
import {
  presentedPendingBrain,
  subscribePresentedPendingBrain,
} from '@/lib/pending-brain-presentation';
import { connectPublicApi } from '@/lib/public-api-client';
import {
  type BrainReadScope,
  brainReadKey,
  pageBrainReadScope,
  refuseAnotherBrain,
  useBrainReadScope,
} from './brain-read-scope';
import { walkEveryPage } from './page-walk';
import { bindPersistedWrite, persistedEntry, readPersisted } from './persisted-resources';
import { queryClient } from './query-client';
import { readAgain } from './read-again';
import {
  readEveryoneWithBrainAccess,
  readPagesRestartingWhenChanged,
  readWorkspaceBrainAccess,
} from './settings-reads';

export const MENTION_PEOPLE_REVALIDATE_MS = 60_000;
const STORED_FOR_MS = 7 * 86_400_000;

export const PENDING_MENTION_NAME = '…';

export type MentionPeopleAvailability = 'available' | 'unavailable' | 'unknown';

export function mentionPeopleAvailability(): MentionPeopleAvailability {
  if (hasSinglePageAccess()) return 'unavailable';
  if (
    presentedPendingBrain() === null &&
    (commentsAvailable() || brainCapabilities().mentionPeopleAtLaunch)
  )
    return 'available';
  return commentsAvailabilityKnown() ? 'unavailable' : 'unknown';
}

export function mentionPeopleAvailable(): boolean {
  return mentionPeopleAvailability() === 'available';
}

export function mentionNamePending(
  availability: MentionPeopleAvailability,
  listLoaded: boolean,
  firstLoadInFlight: boolean,
): boolean {
  return !listLoaded && (firstLoadInFlight || availability === 'unknown');
}

export function subscribeMentionPeopleAvailability(listener: () => void): () => void {
  const stopComments = subscribeCommentsAvailable(listener);
  const stopScope = subscribeBrainDirectoryScope(listener);
  const stopPending = subscribePresentedPendingBrain(listener);
  return () => {
    stopComments();
    stopScope();
    stopPending();
  };
}

const mentionDirectorySchema = CommentMentionDirectorySchema.extend({
  viewers: CommentMentionDirectorySchema.shape.candidates.optional(),
});
type MentionDirectory = z.output<typeof mentionDirectorySchema>;

const byNameThenId = (
  left: { readonly displayName: string; readonly userId: string },
  right: { readonly displayName: string; readonly userId: string },
) => left.displayName.localeCompare(right.displayName) || left.userId.localeCompare(right.userId);

type BrainMemberRow = Awaited<ReturnType<typeof readEveryoneWithBrainAccess>>['items'][number];

function mentionPeopleFromMembers(items: readonly BrainMemberRow[]): MentionDirectory {
  const candidates: MentionDirectory['candidates'] = [];
  const viewers: MentionDirectory['candidates'] = [];
  for (const {
    user: { id: userId, name, email },
    role,
  } of items) {
    if (!isUserMentionId(userId)) continue;
    const person = { userId, displayName: name, email, mentionToken: commentMentionToken(userId) };
    if (role === 'editor' || role === 'owner') candidates.push(person);
    else viewers.push(person);
  }
  return {
    candidates: candidates.sort(byNameThenId),
    viewers,
    people: items
      .map(({ user: { id: userId, name } }) => ({ userId, displayName: name, removed: false }))
      .sort(byNameThenId),
    peopleComplete: false,
  };
}

export function needsWorkspaceCandidates(directory: MentionDirectory | undefined): boolean {
  return Boolean(directory?.viewers?.length);
}

export function candidatesWithWorkspaceAccess(
  directory: MentionDirectory,
  workspaceIds: readonly string[] | undefined,
) {
  if (needsWorkspaceCandidates(directory) && workspaceIds === undefined) return [];
  return knownMentionCandidates(directory, workspaceIds);
}

export function knownMentionCandidates(
  directory: MentionDirectory | undefined,
  workspaceIds: readonly string[] | undefined,
) {
  if (!directory) return [];
  if (!directory.viewers?.length || workspaceIds === undefined) return directory.candidates;
  const eligible = new Set(workspaceIds);
  return [
    ...directory.candidates,
    ...directory.viewers.filter(({ userId }) => eligible.has(userId)),
  ].sort(byNameThenId);
}

export async function readGuestMentions(
  accountApi: PublicApiClient,
  brainId: string,
  signal: AbortSignal | undefined,
): Promise<MentionDirectory> {
  const { items } = await readPagesRestartingWhenChanged(() =>
    paginate((input) => accountApi.brains.mentionCandidates.list(input, { signal }), {
      brainId,
      limit: PAGE_LIMIT_MAX,
    }),
  );
  const candidates = items
    .filter(({ user }) => isUserMentionId(user.id))
    .map(({ user, mentionToken }) => ({
      userId: user.id,
      displayName: user.name || user.email || t`Someone`,
      email: user.email,
      mentionToken,
    }))
    .sort(byNameThenId);
  return {
    candidates,
    people: candidates.map(({ userId, displayName }) => ({ userId, displayName, removed: false })),
    peopleComplete: false,
  };
}

export async function readMentionPeople(
  accountApi: PublicApiClient,
  brainId: string,
  signal: AbortSignal | undefined,
): Promise<z.output<typeof CommentMentionDirectorySchema>> {
  const [everyone, workspace] = await Promise.all([
    readEveryoneWithBrainAccess({ accountApi }, brainId, signal),
    readWorkspaceBrainAccess({ accountApi }, brainId, signal),
  ]);
  const directory = mentionPeopleFromMembers(everyone.items);
  return {
    people: directory.people,
    peopleComplete: directory.peopleComplete,
    candidates: candidatesWithWorkspaceAccess(
      directory,
      workspace.items.map(({ user }) => user.id),
    ),
  };
}

function latestByUserId<Row extends { userId: string }>(rows: Row[]): Row[] {
  const lastIndex = new Map(rows.map(({ userId }, index) => [userId, index]));
  return rows.filter(({ userId }, index) => lastIndex.get(userId) === index);
}

async function localMentionPeople(signal: AbortSignal): Promise<MentionDirectory> {
  const api = await connectLocalApi({ validation: 'full' });
  if (api === undefined) throw new Error('No local server is available');
  const readPages = () =>
    walkEveryPage(
      ({ cursor, limit }) =>
        api.comments.mentionCandidates.list(cursor === undefined ? {} : { cursor, limit }, {
          signal,
        }),
      signal,
    );
  let walk = await readPages();
  if (!walk.complete && classifyPublicApiError(walk.cause).cause === 'LISTING_CHANGED')
    walk = await readPages();
  if (!walk.complete) throw walk.cause;
  return {
    candidates: latestByUserId(walk.pages.flatMap((page) => page.items)),
    people: latestByUserId(walk.pages.flatMap((page) => page.people)),
    peopleComplete: walk.pages.every((page) => page.peopleComplete),
  };
}

function storedList<T>(name: string, version: number, schema: z.ZodType<T>) {
  const entry = () => persistedEntry(name, version);
  return {
    read: (): T | undefined => {
      const stored = entry();
      return stored === undefined ? undefined : (readPersisted(stored, schema) ?? undefined);
    },
    keep: async (read: () => Promise<T>): Promise<T> => {
      const stored = entry();
      const write =
        stored === undefined
          ? undefined
          : bindPersistedWrite(stored, STORED_FOR_MS, () => entry()?.name);
      const answer = await read();
      write?.(answer);
      return answer;
    },
  };
}

const storedPeople = storedList(
  'mention-people',
  4,
  z.preprocess(mentionCandidatesFilledIn, mentionDirectorySchema),
);
const storedWorkspaceIds = storedList('workspace-mention-ids', 1, z.array(z.string()));

type MentionAccess = 'unavailable' | 'guest' | 'member';

function mentionAccess(): MentionAccess {
  if (!mentionPeopleAvailable()) return 'unavailable';
  return isBrainGuest() ? 'guest' : 'member';
}

function subscribeMentionAccess(listener: () => void): () => void {
  const stopAvailability = subscribeMentionPeopleAvailability(listener);
  const stopBrain = subscribeBrowserBrain(listener);
  return () => {
    stopAvailability();
    stopBrain();
  };
}

interface MentionRead<T> {
  readonly queryKey: QueryKey;
  readonly queryFn: ((context: QueryFunctionContext) => Promise<T>) | typeof skipToken;
  readonly staleTime: number;
  readonly gcTime?: number;
  readonly initialData?: () => T | undefined;
  readonly initialDataUpdatedAt?: number;
}

const MENTION_READ = 'mention-people';

function mentionReadKey(scope: BrainReadScope, list: string): QueryKey {
  return brainReadKey(scope, [MENTION_READ, list], { brainId: scope.brainId });
}

function cloudMentionRead<T>(
  scope: BrainReadScope,
  read: (accountApi: PublicApiClient, brainId: string, signal: AbortSignal) => Promise<T>,
) {
  return async ({ signal }: QueryFunctionContext): Promise<T> => {
    if (scope.brainId === null) throw new Error('No Cloud brain is open');
    const accountApi = await requirePublicApiClient(() => connectPublicApi({ validation: 'full' }));
    return read(accountApi, scope.brainId, signal);
  };
}

function unavailableMentionRead(): MentionRead<never> {
  return {
    queryKey: [MENTION_READ, 'unavailable'],
    queryFn: skipToken,
    staleTime: MENTION_PEOPLE_REVALIDATE_MS,
  };
}

function mentionPeopleRead(
  scope: BrainReadScope,
  access: MentionAccess,
): MentionRead<MentionDirectory> {
  switch (access) {
    case 'unavailable':
      return unavailableMentionRead();
    case 'guest':
      return {
        queryKey: mentionReadKey(scope, 'guest'),
        queryFn: cloudMentionRead(scope, readGuestMentions),
        staleTime: MENTION_PEOPLE_REVALIDATE_MS,
      };
    case 'member': {
      const readCloud = cloudMentionRead(scope, async (accountApi, brainId, signal) =>
        mentionPeopleFromMembers(
          (await readEveryoneWithBrainAccess({ accountApi }, brainId, signal)).items,
        ),
      );
      return {
        queryKey: mentionReadKey(scope, 'brain'),
        queryFn: (context) =>
          storedPeople.keep(async () => {
            refuseAnotherBrain(scope);
            return isCloudHost() ? readCloud(context) : localMentionPeople(context.signal);
          }),
        staleTime: MENTION_PEOPLE_REVALIDATE_MS,
        gcTime: Number.POSITIVE_INFINITY,
        initialData: storedPeople.read,
        initialDataUpdatedAt: 0,
      };
    }
  }
}

function workspaceMentionIdsRead(
  scope: BrainReadScope,
  access: MentionAccess,
): MentionRead<string[]> {
  if (access !== 'member') return unavailableMentionRead();
  const readIds = cloudMentionRead(scope, async (accountApi, brainId, signal) =>
    (await readWorkspaceBrainAccess({ accountApi }, brainId, signal)).items.map(
      ({ user }) => user.id,
    ),
  );
  return {
    queryKey: mentionReadKey(scope, 'workspace'),
    queryFn: (context) =>
      storedWorkspaceIds.keep(async () => {
        refuseAnotherBrain(scope);
        return readIds(context);
      }),
    staleTime: MENTION_PEOPLE_REVALIDATE_MS,
    gcTime: Number.POSITIVE_INFINITY,
    initialData: storedWorkspaceIds.read,
    initialDataUpdatedAt: 0,
  };
}

function useMentionReadScope(): readonly [BrainReadScope, MentionAccess] {
  useSyncExternalStore(subscribeBrainDirectoryScope, brainDirectoryScope, brainDirectoryScope);
  const access = useSyncExternalStore(subscribeMentionAccess, mentionAccess, mentionAccess);
  return [useBrainReadScope(), access];
}

export function useMentionPeople({ enabled = true }: { readonly enabled?: boolean } = {}) {
  const [scope, access] = useMentionReadScope();
  return useQuery({ ...mentionPeopleRead(scope, access), enabled }, queryClient);
}

export function useWorkspaceMentionIds({ enabled }: { readonly enabled: boolean }) {
  const [scope, access] = useMentionReadScope();
  return useQuery({ ...workspaceMentionIdsRead(scope, access), enabled }, queryClient);
}

type MentionReadOf<T> = (scope: BrainReadScope, access: MentionAccess) => MentionRead<T>;

function shownRead<T>(readOf: MentionReadOf<T>): MentionRead<T> {
  return readOf(pageBrainReadScope(), mentionAccess());
}

function knownAnswer<T>(readOf: MentionReadOf<T>): T | undefined {
  const { queryKey, initialData } = shownRead(readOf);
  return queryClient.getQueryData<T>(queryKey) ?? initialData?.();
}

async function loadShown<T>(readOf: MentionReadOf<T>, revalidate: boolean): Promise<T | undefined> {
  const options = shownRead(readOf);
  if (options.queryFn === skipToken) return undefined;
  const stillShown = () => hashKey(shownRead(readOf).queryKey) === hashKey(options.queryKey);
  try {
    const answer = await queryClient.query({
      ...options,
      staleTime: revalidate ? 0 : options.staleTime,
    });
    return stillShown() ? answer : undefined;
  } catch (error) {
    if (stillShown()) throw error;
    return undefined;
  }
}

export function knownMentionPeople(): MentionDirectory | undefined {
  return knownAnswer(mentionPeopleRead);
}

export function subscribeShownMentionPeople(onAnswer: () => void): () => void {
  return queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual) return;
    if (event.query.queryHash === hashKey(shownRead(mentionPeopleRead).queryKey)) onAnswer();
  });
}

export function knownWorkspaceMentionIds(): readonly string[] | undefined {
  return knownAnswer(workspaceMentionIdsRead);
}

export function knownMentionPeopleFresh(): boolean {
  const { queryKey } = shownRead(mentionPeopleRead);
  const query = queryClient.getQueryCache().find({ queryKey, exact: true });
  return query?.state.data !== undefined && !query.isStaleByTime(MENTION_PEOPLE_REVALIDATE_MS);
}

export function loadShownMentionPeople(revalidate: boolean): Promise<MentionDirectory | undefined> {
  return loadShown(mentionPeopleRead, revalidate);
}

export function loadShownWorkspaceMentionIds(
  revalidate: boolean,
): Promise<readonly string[] | undefined> {
  return loadShown(workspaceMentionIdsRead, revalidate);
}

const mentionReads = {
  predicate: ({ queryKey }: Query) =>
    queryKey.some((part) => Array.isArray(part) && part[0] === MENTION_READ),
};

export function forgetMentionPeople(): void {
  void readAgain(queryClient, mentionReads);
}

export function __resetMentionPeopleForTests(): void {
  queryClient.removeQueries(mentionReads);
}
