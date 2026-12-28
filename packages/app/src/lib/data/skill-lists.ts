import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { isProjectSkillBundlePath } from '@inkeep/openknowledge-core/util/doc-name';
import { t } from '@lingui/core/macro';
import { type Query, type QueryKey, QueryObserver, queryOptions } from '@tanstack/react-query';
import { refusalOf } from '@/lib/brain-call-failure';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { machineSkillsHidden } from '@/lib/device-skills';
import {
  type DocumentsChangedScope,
  subscribeToDocumentsChanged,
  subscribeToSkillsChanged,
} from '@/lib/documents-events';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { subscribeServerContentChanges } from '@/lib/server-content-changes';
import {
  serverSkillsRevisionReads,
  subscribeServerSkillsRevision,
} from '@/lib/server-skills-revision';
import { skillsIn } from '@/lib/skill-operations';
import { SkillsListResponseSchema } from '@/lib/skills-api';
import { subscribePageBrain } from '@/lib/storage-scope';
import { type BrainReadScope, brainReadKey, pageBrainReadScope } from './brain-read-scope';
import { queryClient } from './query-client';
import { DEVICE_ROOT } from './query-roots';
import { retryTransientOnceWhileOnline } from './resource-error';

export interface SkillList {
  readonly skills: readonly SkillsListEntry[];
  readonly revision?: string;
  readonly changesSeen: number;
  readonly splitSince: Readonly<Record<string, number>>;
}

const GLOBAL_SKILLS_KEY: QueryKey = [DEVICE_ROOT, 'global-skills'];
const READ_LIMIT_MS = 20_000;
const OVERTAKEN_READS = 3;
const SIGNALS_QUIET_MS = 200;
const COPY_SPLIT_GRACE_MS = 2_000;
const COPY_SPLIT_RETRY_MS = 400;

// precedent #project-scope-as-one-unit app-wide: running counts of change signals, compared only with the count a list was read at.
const changes: Record<SkillScope, number> = { project: 0, global: 0 };

async function readList(scope: SkillScope, signal: AbortSignal) {
  const limited = AbortSignal.any([signal, AbortSignal.timeout(READ_LIMIT_MS)]);
  try {
    const skills = await (scope === 'global'
      ? skillsIn('global', { signal: limited })
      : skillsIn('project', { signal: limited, requestScope: takeBrainRequestScope() }));
    const parsed = SkillsListResponseSchema.safeParse(await skills.list());
    if (parsed.success) return parsed.data;
    throw new Error(t`Server returned an incomplete skills response.`, { cause: parsed.error });
  } catch (error) {
    if (scope === 'project' && refusalOf(error)?.status === 501) return { skills: [] };
    throw error;
  }
}

async function readListNotOvertaken(scope: SkillScope, signal: AbortSignal) {
  for (let overtaken = 0; ; overtaken += 1) {
    const changesSeen = changes[scope];
    const listed = await readList(scope, signal);
    if (changesSeen === changes[scope] || overtaken >= OVERTAKEN_READS)
      return { ...listed, changesSeen };
  }
}

function copiesByName(skills: readonly SkillsListEntry[]): Map<string, SkillsListEntry[]> {
  return Map.groupBy(skills, ({ name }) => name);
}

function splitFrom(shown: SkillsListEntry, copies: readonly SkillsListEntry[]): boolean {
  const hosts = new Set(copies.flatMap((copy) => copy.hosts));
  return (
    shown.hosts.length > 1 &&
    copies.length > 1 &&
    hosts.size === shown.hosts.length &&
    shown.hosts.every((host) => hosts.has(host))
  );
}

function holdFreshSplits(
  listed: Omit<SkillList, 'splitSince'>,
  previous: SkillList | undefined,
): SkillList {
  const now = Date.now();
  const before = copiesByName(previous?.skills ?? []);
  const splitSince: Record<string, number> = {};
  const skills = [...copiesByName(listed.skills)].flatMap(([name, copies]) => {
    const [shown, another] = before.get(name) ?? [];
    if (shown === undefined || another !== undefined || !splitFrom(shown, copies)) return copies;
    const since = previous?.splitSince[name] ?? now;
    if (now - since >= COPY_SPLIT_GRACE_MS) return copies;
    splitSince[name] = since;
    return [shown];
  });
  return { ...listed, skills, splitSince };
}

function skillListOptions(scope: SkillScope, queryKey: QueryKey) {
  return queryOptions({
    queryKey,
    queryFn: async ({ client, signal }) => {
      followSkillChanges();
      const listed = await readListNotOvertaken(scope, signal);
      if (listed.changesSeen < changes[scope]) scheduleQuietRead();
      return holdFreshSplits(listed, client.getQueryData<SkillList>(queryKey));
    },
    meta: { skillList: scope, diagnostic: `${scope}-skills` },
    staleTime: ({ state }: Query<SkillList>) =>
      (state.data?.changesSeen ?? 0) < changes[scope] ? 0 : Number.POSITIVE_INFINITY,
    retry: (failureCount, error) =>
      classifyPublicApiError(error).kind !== 'timeout' &&
      retryTransientOnceWhileOnline(failureCount, error),
    refetchInterval: ({ state }) =>
      state.error === null && Object.keys(state.data?.splitSince ?? {}).length > 0
        ? COPY_SPLIT_RETRY_MS
        : false,
  });
}

export function brainSkillsReadOptions(scope: BrainReadScope) {
  const { brainId } = scope;
  return {
    ...skillListOptions('project', brainReadKey(scope, ['brains', 'skills', 'list'], { brainId })),
    enabled: brainId !== null,
  };
}

export function globalSkillsReadOptions() {
  return { ...skillListOptions('global', GLOBAL_SKILLS_KEY), enabled: !machineSkillsHidden() };
}

function readOptions(scope: SkillScope) {
  return scope === 'global'
    ? globalSkillsReadOptions()
    : brainSkillsReadOptions(pageBrainReadScope());
}

export function shownSkillScopes(): readonly SkillScope[] {
  return machineSkillsHidden() ? ['project'] : ['project', 'global'];
}

export function skillListState(scope: SkillScope) {
  return queryClient.getQueryState<SkillList>(readOptions(scope).queryKey);
}

export function readSkillList(
  scope: SkillScope,
  { fresh = false }: { fresh?: boolean } = {},
): Promise<SkillList> {
  const options = readOptions(scope);
  return queryClient.query(fresh ? { ...options, staleTime: 0 } : options);
}

export function skillListsGeneration(
  brain: SkillList | undefined,
  global: SkillList | undefined,
): number {
  return brain === undefined ? -1 : brain.changesSeen + (global?.changesSeen ?? 0);
}

export function isSkillsListCurrent(generation: number): boolean {
  const listed = shownSkillScopes().filter((scope) => skillListState(scope)?.data !== undefined);
  return generation === listed.reduce((sum, scope) => sum + changes[scope], 0);
}

function outOfDate({ meta, state }: Query): boolean {
  const scope = meta?.skillList;
  if (scope !== 'project' && scope !== 'global') return false;
  const list = state.data as SkillList | undefined;
  return state.isInvalidated || (list !== undefined && list.changesSeen < changes[scope]);
}

// precedent #project-scope-as-one-unit app-wide: a pause before reading whichever lists are then shown.
let quiet: ReturnType<typeof setTimeout> | undefined;

function skillsMayHaveChanged(scopes: readonly SkillScope[]): void {
  for (const scope of scopes) {
    changes[scope] += 1;
    void queryClient.invalidateQueries({
      queryKey: readOptions(scope).queryKey,
      exact: true,
      refetchType: 'none',
    });
  }
  scheduleQuietRead();
}

function scheduleQuietRead(): void {
  clearTimeout(quiet);
  quiet = setTimeout(() => {
    void queryClient.refetchQueries(
      { type: 'active', predicate: outOfDate },
      { cancelRefetch: false },
    );
  }, SIGNALS_QUIET_MS);
}

const everyListMayHaveChanged = () => skillsMayHaveChanged(['project', 'global']);

let revisionReadAwaited: number | null = null;

function documentsChanged(channels: readonly string[], scope?: DocumentsChangedScope): void {
  if (!channels.includes('files')) return;
  if (scope?.reconnect !== true || skillListState('project')?.data?.revision === undefined) {
    everyListMayHaveChanged();
    return;
  }
  revisionReadAwaited = serverSkillsRevisionReads();
  skillsMayHaveChanged(['global']);
}

function serverRevisionRead(revision: string | undefined, read: number): void {
  if (revisionReadAwaited === null || read <= revisionReadAwaited) return;
  revisionReadAwaited = null;
  if (revision === undefined || revision !== skillListState('project')?.data?.revision)
    skillsMayHaveChanged(['project']);
}

registerBrainScopeReset(() => {
  revisionReadAwaited = null;
  queryClient.removeQueries({ predicate: ({ meta }) => meta?.skillList === 'project' });
  skillsMayHaveChanged(['global']);
});

// precedent #project-scope-as-one-unit app-wide: whether the page listens for changes, which no switch undoes.
let following = false;

function followSkillChanges(): void {
  if (following || typeof window === 'undefined') return;
  following = true;
  subscribeToSkillsChanged(everyListMayHaveChanged);
  subscribeToDocumentsChanged(documentsChanged);
  subscribeServerContentChanges((documentPaths) => {
    if (documentPaths === undefined || documentPaths.some(isProjectSkillBundlePath))
      everyListMayHaveChanged();
  });
  subscribeServerSkillsRevision(serverRevisionRead);
}

export function watchSkillLists(onChange: () => void): () => void {
  const brain = new QueryObserver(queryClient, brainSkillsReadOptions(pageBrainReadScope()));
  const global = new QueryObserver(queryClient, globalSkillsReadOptions());
  const stops = [
    brain.subscribe(onChange),
    global.subscribe(onChange),
    subscribePageBrain(() => brain.setOptions(brainSkillsReadOptions(pageBrainReadScope()))),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}

function untilSkillLists(done: () => boolean, signal: AbortSignal): Promise<void> {
  if (signal.aborted || done()) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  const finish = () => {
    signal.removeEventListener('abort', finish);
    stop();
    resolve();
  };
  const stop = watchSkillLists(() => {
    if (done()) finish();
  });
  signal.addEventListener('abort', finish, { once: true });
  return promise;
}

export function whenSkillListsCatchUp(signal: AbortSignal): Promise<void> {
  const after = { ...changes };
  return untilSkillLists(
    () =>
      shownSkillScopes().every(
        (scope) => (skillListState(scope)?.data?.changesSeen ?? -1) >= after[scope],
      ),
    signal,
  );
}

export async function whenSkillsListShows(
  matches: (skills: readonly SkillsListEntry[]) => boolean,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<void> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), timeoutMs);
  const shown = () =>
    skillListState('project')?.data !== undefined &&
    matches(shownSkillScopes().flatMap((scope) => skillListState(scope)?.data?.skills ?? []));
  await untilSkillLists(
    shown,
    signal === undefined ? limit.signal : AbortSignal.any([signal, limit.signal]),
  );
  clearTimeout(timer);
}
