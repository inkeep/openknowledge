import {
  canonicalCloudBrainPath,
  isCloudBrainPath,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { CloudBrainId } from '@inkeep/openknowledge-core/names';
import type { CloudBrain, PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { brainBootstrapPath, onlyCloudBrain } from '@inkeep/openknowledge-core/public-api';
import { brainPathPrefix } from '@inkeep/openknowledge-core/utils/asset-href';
import { type Query, type QueryKey, queryOptions } from '@tanstack/react-query';
import { notFound, redirect } from '@tanstack/react-router';
import { rewriteEntry, routeOfBrainAddress } from '@/lib/app-route';
import { startArrivalServerRead } from '@/lib/arrival-server-read';
import { noteBrainAccessChecked, recheckBrainAccess } from '@/lib/brain-admission';
import { RETRY_WITH_BACKOFF } from '@/lib/brain-admission-state';
import { getBrowserBrainId, isDesktopPage } from '@/lib/brain-capabilities';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import { getBrainScope, subscribeBrainScope } from '@/lib/brain-scope';
import {
  accountSignInHref,
  getBrainSessionRevision,
  hasBrainSessionEnded,
  reportBrainSessionEnded,
} from '@/lib/brain-session-ended';
import { CLOUD_CREATION_SETTLES_WITHIN_MS } from '@/lib/cloud-creation-window';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { accountQueryPrefix, queryClient } from '@/lib/data/query-client';
import { docPathFromHash } from '@/lib/doc-hash';
import { startEarlyBrainData } from '@/lib/early-brain-data';
import {
  forgetRouteBrain,
  forgetRoutesOfBrain,
  offlineRouteEntry,
  readRouteBrain,
  rememberRouteBrain,
} from '@/lib/offline-routes';
import {
  hasAccountSessionEnded,
  pageAccountChangeNoted,
  pageAccountId,
  subscribeAccountSession,
} from '@/lib/page-account';
import {
  type PendingBrainPath,
  type PendingBrainServerAnswer,
  pendingBrainAt,
  pendingBrainRoute,
} from '@/lib/pending-brain-record';
import { publicApiFetch, takeBrainRequestScope } from '@/lib/public-api-client';
import { readSavedPageList } from '@/lib/saved-page-list';
import { hasUnsentDocuments } from '@/lib/unsent-documents';
import {
  type AccessRead,
  accessFailure,
  type BrainAccessClassification,
  type BrainMembership,
  describeAccessFailure,
  type NoAccess,
  pendingBrainAccess,
  readBrainAccess,
  readBrainMembership,
  type SavedBrainAccess,
} from './brain-access';
import {
  accessPresentation,
  afterEntryInterrupted,
  answeredCloudBrain,
  type BrainEntryAnswers,
  type EntryInterruption,
  enterBrain,
  forgetBrainEntry,
  NO_BRAIN_ENTRY_ANSWERS,
} from './brain-entry-state';
import { type FileAccess, presentedBrainAccessAt, setPresentedBrainAccess } from './file-access';
import {
  accountApiOf,
  knownSignedInAccount,
  readShellQuery,
  readSignedInAccount,
  type SignedInAccount,
  signedInSessionQueryOptions,
  workspaceBrainApiOf,
} from './shell-data';
import { shellBrainPath } from './shell-paths';

interface ParkedAnswer {
  readonly answered: Promise<void>;
  at: number | null;
}

type BrainMember = Extract<BrainMembership, { readonly kind: 'member' }>;
type BrainRefusal = FileAccess | NoAccess;

interface EntryAttempt {
  revision: number;
}

interface EntryCheckOptions {
  readonly cancelled?: () => boolean;
  readonly attempt?: EntryAttempt;
  readonly answered?: AnsweredBrain;
  readonly savedBrainId?: CloudBrainId;
  readonly behindSavedPage?: boolean;
}

type ArrivalById =
  | { readonly answered: AnsweredBrain }
  | { readonly savedBrainId: CloudBrainId; readonly behindSavedPage: true };

export interface AnsweredBrain {
  readonly brain: CloudBrain;
  readonly at: number;
  readonly generation: number;
}

interface StartedEntry {
  readonly brainPath: string;
  readonly path: DocumentPath | null;
  readonly access: Promise<BrainAccessClassification>;
  readonly attempt: EntryAttempt;
  readonly brainId?: string;
  readonly accountId?: string | null;
  readonly parked?: ParkedAnswer;
}

interface BrainEntry {
  readonly brainPath: string;
  readonly preload: boolean;
  readonly hash: string;
  readonly address?: string;
  readonly signal: AbortSignal;
}

export function openBrainRootByOneForm(): void {
  const { pathname, search, hash } = window.location;
  if (isCloudBrainPath(pathname) || brainPathPrefix(pathname) !== pathname) return;
  rewriteEntry(window.history.state, `${pathname}/${search}${hash}`);
}

const BRAIN_ENTRY_REUSE_MS = 10_000;
const BRAIN_ENTRY_KEY = 'project-entry';
const BRAIN_MEMBERSHIP_KEY = 'project-entry-membership';
// precedent #project-scope-as-one-unit app-wide: only a rerun for the project last entered reuses its answers, and no read in flight before a recheck is reused after it, except the started entry check a recheck joins.
let entryAnswers: BrainEntryAnswers = NO_BRAIN_ENTRY_ANSWERS;
// precedent #project-scope-as-one-unit app-wide: an entry check started at page load, behind a saved brain, from the answer that found a brain by its ID, or settled before a Cloud page link enters or leaves a brain with uploads running; the next entry of that project and page takes it while its session and account still hold, and a parked answer only within ten seconds of answering.
let startedEntry: StartedEntry | null = null;

function entryDocPath(hash: string): DocumentPath | null {
  return docPathFromHash(hash.startsWith('#') ? hash : `#${hash}`);
}

function reuseFor(reuse: boolean): number {
  return reuse ? BRAIN_ENTRY_REUSE_MS : 0;
}

function brainMembershipQueryOptions(
  api: PublicApiClient,
  workspaceId: string,
  brainId: string,
  principalId: string,
  reuse: boolean,
  savedBrainId?: CloudBrainId,
) {
  return queryOptions({
    queryKey: [
      accountQueryPrefix(principalId),
      BRAIN_MEMBERSHIP_KEY,
      entryAnswers.generation,
      workspaceId,
      brainId,
    ],
    staleTime: (query: Query<BrainMembership>) =>
      reuseFor(reuse && query.state.data?.kind === 'member'),
    retry: false,
    queryFn: ({ signal }) =>
      readBrainMembership(
        api,
        { workspaceId, brainId, principalId },
        signal,
        savedBrainId === undefined
          ? undefined
          : async () => onlyCloudBrain(await api.brains.get({ brainId: savedBrainId }, { signal })),
      ),
  });
}

function recentMember(queryKey: QueryKey): BrainMember | null {
  const known = queryClient.getQueryState<BrainMembership>(queryKey);
  return known?.data?.kind === 'member' &&
    !known.isInvalidated &&
    Date.now() - known.dataUpdatedAt < BRAIN_ENTRY_REUSE_MS
    ? known.data
    : null;
}

function reusesMemberAnswer(queryKey: QueryKey, reuse: boolean): boolean {
  return reuse && recentMember(queryKey) !== null;
}

export function recentlyEnteredAs(brainPath: string, principalId: string): BrainMember | null {
  const [, workspaceId = '', brainId = ''] = brainPath.split('/');
  const api = accountApiOf(principalId);
  return recentMember(
    brainMembershipQueryOptions(api, workspaceId, brainId, principalId, true).queryKey,
  );
}

function brainAccessQueryOptions(
  brainPath: string,
  hash: string,
  principalId: string,
  reuse: boolean,
  { answered, savedBrainId, behindSavedPage = false }: EntryCheckOptions = {},
) {
  const [, workspaceId = '', brainId = ''] = brainPath.split('/');
  const path = entryDocPath(hash);
  const api = accountApiOf(principalId);
  return queryOptions({
    queryKey: [
      accountQueryPrefix(principalId),
      BRAIN_ENTRY_KEY,
      entryAnswers.generation,
      workspaceId,
      brainId,
      path,
    ],
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal, queryKey }) => {
      const membership = brainMembershipQueryOptions(
        api,
        workspaceId,
        brainId,
        principalId,
        reuse,
        savedBrainId,
      );
      const access = (readMembership: () => Promise<BrainMembership>) =>
        readBrainAccess(
          savedBrainId === undefined ? workspaceBrainApiOf(principalId, workspaceId) : api,
          { workspaceId, brainId: savedBrainId ?? brainId, principalId, path },
          signal,
          readMembership,
        );
      if (answered?.generation === entryAnswers.generation) {
        const member: BrainMembership = { kind: 'member', brain: answered.brain, principalId };
        void queryClient.cancelQueries({ queryKey: membership.queryKey, exact: true });
        queryClient.setQueryData(membership.queryKey, member, { updatedAt: answered.at });
        return access(async () => member);
      }
      if (!reusesMemberAnswer(membership.queryKey, reuse)) {
        if (!behindSavedPage) startServerReadBefore(brainPath, principalId);
        return access(() => readShellQuery(membership));
      }
      const known = await readShellQuery(membership);
      if (known.kind !== 'member') return access(async () => known);
      const previous = queryClient.getQueryData<BrainAccessClassification>(queryKey);
      return previous?.kind === 'member' && previous.brain === known.brain ? previous : known;
    },
  });
}

function startServerReadBefore(brainPath: string, principalId: string): void {
  if (!isDesktopPage() || presentedBrainAccessAt(brainPath) !== null) return;
  const [, workspace = '', brainId = ''] = brainPath.split('/');
  const { server } = workspaceBrainApiOf(principalId, workspace).brains;
  startArrivalServerRead(
    { server: configuredClients().cloudServer, accountId: principalId },
    brainPath,
    (signal) => server.get({ brainId }, { signal }),
  );
}

export function startBrainData(brainId: string, principalId: string): void {
  const scope = takeBrainRequestScope();
  const brain = scope.brain?.kind === 'cloud' ? scope.brain.brain : null;
  const path = `${canonicalCloudBrainPath(brainId)}${brainBootstrapPath(brainId)}`;
  startEarlyBrainData(brainId, principalId, {
    config: () =>
      publicApiFetch('project')(path, {
        signal: scope.signal,
        headers: {
          [CLOUD_REQUEST_HEADER.expectedPrincipalId]: principalId,
          Accept: 'application/json',
        },
      }),
    listing:
      brain?.brainId === brainId &&
      brain.account.accountId === principalId &&
      pageAccountId() === principalId
        ? async () => {
            const { listBrainEntries } = await loadBrainListing();
            scope.signal.throwIfAborted();
            return listBrainEntries({ recursive: true }, scope.signal, scope, () =>
              readSavedPageList(brain),
            );
          }
        : undefined,
  });
}

export function startBrainEntryAtPageLoad(): void {
  const { pathname } = window.location;
  const brainPath = brainPathPrefix(pathname);
  if (brainPath === null || isCloudBrainPath(pathname)) return;
  startedEntry = newEntry(
    brainPath,
    routeOfBrainAddress(brainPath, window.location),
    stillAtAddress(brainPath),
  );
}

export function startBrainEntryById(
  brainPath: string,
  hash: string,
  arrival: ArrivalById,
): { readonly dropUnlessEntered: () => void } {
  const atBrain = stillAtAddress(brainPath);
  const brainId = 'answered' in arrival ? arrival.answered.brain.id : arrival.savedBrainId;
  parkEntry({ ...newEntry(brainPath, hash, atBrain, arrival), brainId });
  const started = startedEntry;
  return {
    dropUnlessEntered: () => {
      if (atBrain()) return;
      if (startedEntry === started) startedEntry = null;
      entryAnswers = { ...entryAnswers, lastEntered: null };
    },
  };
}

function newEntry(
  brainPath: string,
  hash: string,
  stillWanted: () => boolean,
  options: EntryCheckOptions = {},
): StartedEntry {
  const attempt = { revision: getBrainSessionRevision() };
  return {
    brainPath,
    path: entryDocPath(hash),
    access: classifyBrainEntry(brainPath, hash, stillWanted, { ...options, attempt }),
    attempt,
  };
}

export interface CheckedEntry {
  readonly access: BrainAccessClassification;
  readonly current: () => boolean;
  readonly enter: () => void;
  readonly retire: () => void;
}

export async function checkBeforeBrainEntry(
  brainPath: string,
  hash: string,
  signal: AbortSignal,
): Promise<BrainAccessClassification> {
  const checked = await checkBeforeLeaving(brainPath, hash, () => signal.aborted);
  checked.enter();
  return checked.access;
}

export async function checkBeforeLeaving(
  brainPath: string,
  hash: string,
  cancelled: () => boolean,
): Promise<CheckedEntry> {
  const attempt = { revision: getBrainSessionRevision() };
  const accountId = pageAccountId();
  const { generation } = entryAnswers;
  const access = await classifyBrainEntry(brainPath, hash, () => !cancelled(), {
    cancelled,
    attempt,
  });
  const current = () => entryAnswers.generation === generation;
  let published: StartedEntry | null = null;
  return {
    access,
    current,
    enter: () => {
      if (access.kind === 'signed-out' || cancelled() || !current()) return;
      published = {
        brainPath,
        path: entryDocPath(hash),
        access: Promise.resolve(access),
        attempt,
        accountId,
      };
      startedEntry = published;
    },
    retire: () => {
      if (published !== null && startedEntry === published) startedEntry = null;
    },
  };
}

export async function brainIdAt(brainPath: string): Promise<string | null> {
  const account = await readSignedInAccount({ retry: false });
  const access = await readShellQuery(brainAccessQueryOptions(brainPath, '', account.id, false));
  return access.kind === 'member' ? access.brain.id : null;
}

function stillAtAddress(brainPath: string): () => boolean {
  return () => brainPathPrefix(window.location.pathname) === brainPath;
}

function takeStartedEntry(brainPath: string, hash: string): StartedEntry | null {
  const entry = startedEntry;
  const answeredAt = entry?.parked?.at ?? null;
  if (
    entry?.brainPath !== brainPath ||
    entry.path !== entryDocPath(hash) ||
    entry.attempt.revision !== getBrainSessionRevision() ||
    hasAccountSessionEnded() ||
    (entry.accountId !== undefined && entry.accountId !== pageAccountId()) ||
    (answeredAt !== null && Date.now() - answeredAt > BRAIN_ENTRY_REUSE_MS)
  ) {
    startedEntry = null;
    return null;
  }
  if (entry.parked === undefined) startedEntry = null;
  return entry;
}

function parkEntry(entry: StartedEntry): ParkedAnswer {
  if (entry.parked !== undefined) return entry.parked;
  const settle = () => {
    parked.at = Date.now();
  };
  const parked: ParkedAnswer = { answered: entry.access.then(settle, settle), at: null };
  startedEntry = { ...entry, parked };
  return parked;
}

subscribeBrainScope(() => {
  if (
    isDesktopPage() &&
    startedEntry?.parked?.at === null &&
    startedEntry.brainPath === getBrainScope().brainPath &&
    startedEntry.attempt.revision === getBrainSessionRevision() - 1
  )
    startedEntry.attempt.revision += 1;
});

export function resetBrainEntryForTests(): void {
  startedEntry = null;
  forgetBrainEntryAnswers();
  entryAnswers = { ...entryAnswers, lastEntered: null };
}

export function brainEntryGeneration(): number {
  return entryAnswers.generation;
}

export function forgetBrainEntryAnswers(): void {
  entryAnswers = forgetBrainEntry(entryAnswers);
  if (startedEntry?.parked?.at !== null) startedEntry = null;
  void queryClient.invalidateQueries({
    queryKey: signedInSessionQueryOptions().queryKey,
    exact: true,
  });
}

interface InterruptedEntry {
  readonly kind: 'interrupted';
  readonly reason: EntryInterruption;
  readonly after:
    | { readonly after: 'account-read' | 'access-read' }
    | ({ readonly after: 'failed-read' } & ReturnType<typeof describeAccessFailure>);
}

function entryInterruption(revision: number, accountId: string | null): EntryInterruption | null {
  if (pageAccountChangeNoted()) return 'page-account-changed';
  if (accountId !== null && pageAccountId() !== accountId) return 'page-bound-to-another-account';
  if (revision !== getBrainSessionRevision()) return 'session-changed';
  return null;
}

function interruptedEntry(
  reason: EntryInterruption,
  after: InterruptedEntry['after'],
): InterruptedEntry {
  return { kind: 'interrupted', reason, after };
}

function pendingBrainPath(brainPath: string): PendingBrainPath | null {
  const [, workspaceAlias = '', alias = ''] = brainPath.split('/');
  return workspaceAlias === '' || alias === '' ? null : { workspaceAlias, alias };
}

function openingPendingBrain(
  account: SignedInAccount,
  brainPath: string,
): BrainAccessClassification | null {
  if (presentedBrainAccessAt(brainPath) !== null) return null;
  const path = pendingBrainPath(brainPath);
  const record = path === null ? undefined : pendingBrainAt(account.id, path);
  if (record?.phase !== 'accepted') return null;
  if (Date.now() - record.createdAt > CLOUD_CREATION_SETTLES_WITHIN_MS) return null;
  return pendingBrainAccess(record, account, 'skipped');
}

function reconcilePendingBrain(
  account: SignedInAccount,
  brainPath: string,
  access: BrainAccessClassification,
): BrainAccessClassification {
  const path = pendingBrainPath(brainPath);
  if (path === null || pendingBrainAt(account.id, path) === undefined) return access;
  const pendingWhileServerSays = (answer: PendingBrainServerAnswer) => {
    const route = pendingBrainRoute(account.id, path, answer);
    if (route.kind !== 'pending') return access;
    return pendingBrainAccess(
      route.record,
      account,
      answer.kind === 'unknown' ? 'failed' : 'answered',
    );
  };
  switch (access.kind) {
    case 'member':
      pendingBrainRoute(account.id, path, {
        kind: 'served',
        brainId: access.brain.id,
        ready: true,
      });
      return access;
    case 'setting-up':
      return pendingWhileServerSays({
        kind: 'served',
        brainId: access.brain.id,
        ready: false,
      });
    case 'none':
      return pendingWhileServerSays({ kind: 'absent' });
    case 'unavailable':
    case 'offline':
      return pendingWhileServerSays({ kind: 'unknown' });
    case 'pending':
    case 'saved':
    case 'file':
    case 'signed-out':
      return access;
  }
}

export async function classifyBrainEntry(
  brainPath: string,
  hash: string,
  stillWanted: () => boolean,
  options: EntryCheckOptions = {},
): Promise<BrainAccessClassification> {
  const checked = await checkEntryOnce(brainPath, hash, options);
  if (checked.kind !== 'interrupted') return checked;
  const outcome = afterEntryInterrupted(checked.reason, {
    sessionEnded: hasBrainSessionEnded(),
    stillWanted: stillWanted(),
  });
  console.warn('[brain-entry] access check interrupted', {
    reason: checked.reason,
    outcome,
    ...checked.after,
  });
  return outcome === 'check-again'
    ? classifyBrainEntry(brainPath, hash, stillWanted, { ...options, answered: undefined })
    : { kind: 'unavailable' };
}

async function checkEntryOnce(
  brainPath: string,
  hash: string,
  options: EntryCheckOptions,
): Promise<BrainAccessClassification | InterruptedEntry> {
  const { cancelled, attempt = { revision: 0 }, savedBrainId, behindSavedPage } = options;
  attempt.revision = getBrainSessionRevision();
  const entered = enterBrain(entryAnswers, brainPath);
  entryAnswers = entered.answers;
  const { reuse } = entered;
  const knownAccount = knownSignedInAccount();
  if (knownAccount !== undefined) {
    const pending = openingPendingBrain(knownAccount, brainPath);
    if (pending !== null && entryInterruption(attempt.revision, knownAccount.id) === null)
      return pending;
  }
  let read: AccessRead = 'account';
  const readAccess = async (accountId: string) => {
    const access = await readShellQuery(
      brainAccessQueryOptions(brainPath, hash, accountId, reuse, options),
    );
    return access.kind === 'none' && savedBrainId !== undefined
      ? { ...access, askedById: savedBrainId }
      : access;
  };
  const savedAccountId = behindSavedPage === true ? pageAccountId() : null;
  const alongsideAccount = savedAccountId === null ? null : readAccess(savedAccountId);
  const refusedBefore = alongsideAccount === null ? [] : [refusalFrom(alongsideAccount)];
  try {
    const account = await Promise.race([
      readSignedInAccount({ retry: false, staleTime: reuseFor(reuse) }),
      ...refusedBefore,
    ]);
    if ('kind' in account) {
      const afterRefusal = entryInterruption(attempt.revision, savedAccountId);
      return afterRefusal === null
        ? account
        : interruptedEntry(afterRefusal, { after: 'access-read' });
    }
    const afterAccount = entryInterruption(attempt.revision, account.id);
    if (afterAccount !== null) return interruptedEntry(afterAccount, { after: 'account-read' });
    const opening = openingPendingBrain(account, brainPath);
    if (opening !== null) return opening;
    read = 'project';
    if (cancelled?.()) return { kind: 'unavailable' };
    const access = await (alongsideAccount !== null && account.id === savedAccountId
      ? alongsideAccount
      : readAccess(account.id));
    const afterAccess = entryInterruption(attempt.revision, account.id);
    if (afterAccess !== null) return interruptedEntry(afterAccess, { after: 'access-read' });
    if (cancelled?.()) return { kind: 'unavailable' };
    const reconciled = reconcilePendingBrain(account, brainPath, access);
    if (
      reconciled.kind === 'member' &&
      !isDesktopPage() &&
      getBrowserBrainId() === null &&
      getBrainScope().brainPath === brainPath
    )
      startBrainData(reconciled.brain.id, reconciled.principalId);
    return reconciled;
  } catch (error) {
    const refused = await alongsideAccount?.catch(() => null);
    const afterFailure = entryInterruption(attempt.revision, null);
    if (afterFailure !== null)
      return interruptedEntry(afterFailure, {
        after: 'failed-read',
        ...describeAccessFailure(error, read),
      });
    if (refused != null && isRefusal(refused)) return refused;
    return accessFailure(error, read);
  }
}

function isRefusal(access: BrainAccessClassification): access is BrainRefusal {
  return access.kind === 'none' || access.kind === 'file';
}

function refusalFrom(access: Promise<BrainAccessClassification>): Promise<BrainRefusal> {
  return new Promise((resolve) => {
    access.then(
      (answer) => {
        if (isRefusal(answer)) resolve(answer);
      },
      () => undefined,
    );
  });
}

export function forgetRefusedBrain(brain: CloudBrainRef): void {
  if (hasUnsentDocuments({ per: 'brain', brain })) return;
  forgetRoutesOfBrain(brain.brainId, brain.account.accountId);
}

interface BrainEntryCheck {
  readonly access: BrainAccessClassification | null;
  readonly answered: Promise<void> | null;
}

const NO_ENTRY_CHECK: BrainEntryCheck = { access: null, answered: null };

function savedBrainAt(brainPath: string, arrivedAt?: string): SavedBrainAccess | null {
  const presented = presentedBrainAccessAt(brainPath);
  if (presented?.kind === 'saved') return presented;
  if (presented !== null) return null;
  const route = offlineRouteEntry(brainPath, configuredClients().cloudServer);
  const principal = route?.bootstrap.principal ?? null;
  if (route === null || principal === null) return null;
  if (arrivedAt !== undefined && arrivedAt !== route.brain.brainId) return null;
  return {
    kind: 'saved',
    openedById: arrivedAt !== undefined,
    brain: route.brain,
    name: route.name,
    config: route.bootstrap.config,
    principal,
  };
}

function shownByIdAt(brainPath: string): CloudBrainId | undefined {
  const shown = presentedBrainAccessAt(brainPath);
  if (shown?.kind === 'none') return shown.askedById;
  if (shown?.kind !== 'saved' || !shown.openedById) return undefined;
  const { brainId } = shown.brain;
  return readRouteBrain(brainPath, configuredClients().cloudServer)?.brainId === brainId
    ? brainId
    : undefined;
}

export function forgetAnotherBrainAt(brainPath: string, brainId: string | null): void {
  const shown = presentedBrainAccessAt(brainPath);
  if (shown?.kind === 'none' && shown.askedById !== undefined && shown.askedById !== brainId) {
    setPresentedBrainAccess(brainPath, { kind: 'none' });
    void recheckBrainAccess();
  }
  if (brainId === null) return;
  const saved = readRouteBrain(brainPath, configuredClients().cloudServer);
  if (saved === null || saved.brainId === brainId) return;
  forgetRouteBrain(brainPath);
  startedEntry = null;
  forgetBrainEntryAnswers();
}

async function accountKnownOrAnswered(checking: Promise<BrainAccessClassification>): Promise<void> {
  if (pageAccountId() !== null) return;
  const bound = Promise.withResolvers<void>();
  const stop = subscribeAccountSession(() => {
    if (pageAccountId() !== null) bound.resolve();
  });
  try {
    await Promise.race([checking, bound.promise]);
  } finally {
    stop();
  }
}

function followMovedBrain(
  { brainPath, address = `${brainPath}/` }: BrainEntry,
  brainId: CloudBrainId | undefined,
  access: BrainAccessClassification,
): void {
  if (access.kind !== 'member' || access.brain.id !== brainId) return;
  const movedTo = shellBrainPath(access.brain.workspaceAlias, access.brain.alias);
  if (movedTo === brainPath) return;
  forgetRouteBrain(brainPath);
  const answered = answeredCloudBrain(access, configuredClients().cloudServer);
  if (answered !== null) rememberRouteBrain(movedTo, answered.brain);
  throw redirect({ href: `${movedTo}${address.slice(brainPath.length)}`, replace: true });
}

async function askByIdBeforeRefusing(
  { brainPath, hash, signal }: BrainEntry,
  savedBrainId: CloudBrainId,
): Promise<BrainAccessClassification> {
  const answer = await classifyBrainEntry(brainPath, hash, () => !signal.aborted, { savedBrainId });
  return answer.kind === 'none' ? { ...answer, askedById: undefined } : answer;
}

function behindSavedPage(access: BrainAccessClassification): BrainAccessClassification {
  const cloudHasNotSaid =
    access.kind === 'unavailable' || (access.kind === 'none' && access.refusedByCloud !== true);
  if (!cloudHasNotSaid) return access;
  const retry = access.retry?.kind === 'after' ? access.retry : RETRY_WITH_BACKOFF;
  return { ...access, kind: 'unavailable', retry };
}

export async function checkBrainEntry(entry: BrainEntry): Promise<BrainEntryCheck> {
  const { brainPath, preload, hash, signal } = entry;
  if (isCloudBrainPath(brainPath)) throw notFound();
  if (preload || signal.aborted) return NO_ENTRY_CHECK;
  const savedBrainId = shownByIdAt(brainPath);
  const taken = takeStartedEntry(brainPath, hash);
  const remembered = savedBrainAt(brainPath, taken?.brainId);
  const started =
    taken ??
    newEntry(
      brainPath,
      hash,
      remembered === null ? () => !signal.aborted : stillAtAddress(brainPath),
      { behindSavedPage: isDesktopPage() && remembered !== null, savedBrainId },
    );
  const checking = started.access;
  if (remembered !== null) {
    const parked = parkEntry(started);
    const drawing = presentedBrainAccessAt(brainPath) === null;
    if (drawing) await accountKnownOrAnswered(checking);
    if (signal.aborted) return NO_ENTRY_CHECK;
    const saved = drawing ? savedBrainAt(brainPath, started.brainId) : null;
    if (saved !== null) {
      const settled = await Promise.race([checking, Promise.resolve(null)]);
      if (settled === null) {
        noteBrainAccessChecked(brainPath, 'awaiting');
        return { access: saved, answered: parked.answered };
      }
      const answer = behindSavedPage(settled);
      if (answer.kind === 'unavailable' && pageAccountId() !== null) {
        noteBrainAccessChecked(brainPath, 'failed', answer.retry);
        return { access: saved, answered: null };
      }
    }
  }
  const cancelled = Promise.withResolvers<null>();
  const onAbort = () => cancelled.resolve(null);
  signal.addEventListener('abort', onAbort, { once: true });
  const checked = await Promise.race([checking, cancelled.promise]).finally(() =>
    signal.removeEventListener('abort', onAbort),
  );
  if (checked === null || signal.aborted) return NO_ENTRY_CHECK;
  const shown = presentedBrainAccessAt(brainPath);
  const askedById = savedBrainId ?? started.brainId;
  let access = checked;
  if (shown?.kind === 'saved') {
    if (isRefusal(checked) && askedById === undefined) {
      access = await askByIdBeforeRefusing(entry, shown.brain.brainId);
      if (signal.aborted) return NO_ENTRY_CHECK;
      followMovedBrain(entry, shown.brain.brainId, access);
    }
    access = behindSavedPage(access);
  }
  if (isDesktopPage()) followMovedBrain(entry, remembered?.brain.brainId ?? savedBrainId, access);
  noteBrainAccessChecked(
    brainPath,
    accessPresentation(access).answer === 'definitive' && access.kind !== 'setting-up'
      ? 'confirmed'
      : access.kind === 'unavailable'
        ? 'failed'
        : 'awaiting',
    access.kind === 'unavailable' ? access.retry : undefined,
  );
  if (access.kind === 'file' || (access.kind === 'none' && access.refusedByCloud === true)) {
    const refused = remembered?.brain ?? readRouteBrain(brainPath, configuredClients().cloudServer);
    if (refused !== null && (askedById === undefined || askedById === refused.brainId))
      forgetRefusedBrain(refused);
  }
  const signedOutHere = hasAccountSessionEnded() && pageAccountId() !== null;
  if (access.kind === 'signed-out' && !signedOutHere) {
    if (getBrainScope().brainPath === brainPath && getBrowserBrainId() !== null)
      reportBrainSessionEnded(brainPath);
    else
      throw redirect({
        href: accountSignInHref(brainPath, hash, entry.address),
        reloadDocument: true,
      });
  }
  return { access, answered: null };
}
