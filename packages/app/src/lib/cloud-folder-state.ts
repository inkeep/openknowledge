import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  type CloudFolderActivityRow,
  type CloudFolderBindAdvice,
  type CloudFolderBindFailureReason,
  type CloudFolderBranchAnswer,
  type CloudFolderBranchRequest,
  type CloudFolderCommandFailureReason,
  type CloudFolderCommandResult,
  type CloudFolderConfirmBranchesRequest,
  type CloudFolderConfirmBranchesResult,
  type CloudFolderConflictContent,
  type CloudFolderGitCoverageResult,
  type CloudFolderOpenResult,
  type CloudFolderResolution,
  type CloudFolderReviewItemContentResult,
  type CloudFolderReviewItemRequest,
  type CloudFolderReviewKeepPausedResult,
  type CloudFolderReviewPageRequest,
  type CloudFolderReviewPageResult,
  type CloudFolderReviewRefusal,
  type CloudFolderReviewResult,
  type CloudFolderReviewRevisionExpectation,
  type CloudFolderReviewStatusResult,
  type CloudFolderSafety,
  type CloudFolderSafetyCommandResult,
  type CloudFolderSafetyExpectation,
  type CloudFolderStageChoiceRequest,
  type CloudFolderStageResult,
  type CloudFolderState,
  type CloudFolderUnsafeLocation,
  type CloudFolderUnstageChoiceRequest,
  type CloudFolderUploadRecheckOutcome,
  cloudFolderActivityKeptUntilDismissed,
  type OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { t } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import { appliedWindowView, subscribeAppliedWindowView } from '@/lib/applied-window-report';
import { getBrainScopeGeneration, registerBrainScopeReset } from '@/lib/brain-scope';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { desktopWindowKind } from '@/lib/note-window-mode';
import { toast } from '@/lib/toast';
import { unreadableFolderCopy } from '@/lib/unreadable-folder-copy';

export type CloudFolderBindFailure = {
  readonly message: string;
  readonly advice?: CloudFolderBindAdvice;
} & (
  | { readonly reason: 'unsafe-location'; readonly unsafeLocation: CloudFolderUnsafeLocation }
  | {
      readonly reason: 'local-brain';
      readonly brainName: string;
      readonly movingToCloud?: true;
      readonly unsafeLocation?: never;
    }
  | {
      readonly reason: 'unsupported-project-filesystem';
      readonly folder: string;
      readonly unsafeLocation?: never;
    }
  | {
      readonly reason: Exclude<
        CloudFolderBindFailureReason,
        'unsafe-location' | 'local-brain' | 'unsupported-project-filesystem'
      >;
      readonly folder?: string;
      readonly unsafeLocation?: never;
    }
);

function cloudFolderUnsafeLocationCopy(location: CloudFolderUnsafeLocation): string {
  switch (location) {
    case 'home-directory':
      return t`That's your home folder. Choose a folder inside it instead.`;
    case 'filesystem-root':
      return t`That's the top of a drive. Choose a folder inside it instead.`;
    case 'volume-root':
      return t`That's the top of a mounted disk, disk image or network share. Choose a folder inside it instead.`;
    case 'app-bundle':
      return t`That folder is inside an app. Choose a folder for your files instead.`;
    case 'trash':
      return t`That folder is in the Trash. Put it back, then choose it again.`;
    case 'system-directory':
      return t`That's a system folder. Choose a folder for your files instead.`;
    case 'settings-folder':
      return t`That folder holds settings or keys for your computer or its apps. Choose a folder for your files instead.`;
  }
}

function cloudFolderBindAdviceCopy(advice: CloudFolderBindAdvice): string {
  switch (advice) {
    case 'choose-folder':
      return t`This folder's sync records can't be used, so nothing was uploaded. Choose a new, empty folder to get the cloud copy.`;
    case 'reconnect':
      return t`Couldn't reach this brain; try again once you're back online`;
    case 'request-access':
      return t`This account can't open this brain; ask a workspace administrator for access`;
    case 'project-missing':
      return t`This brain couldn't be found; it may have been deleted, or this account can't see it`;
    case 'update':
      return t`Update OpenKnowledge to sync this brain to a local folder`;
    case 'retry':
      return t`Couldn't check this brain; try again in a moment`;
  }
}

export function cloudFolderBindFailureCopy(failure: CloudFolderBindFailure): string | null {
  if (failure.advice !== undefined) return cloudFolderBindAdviceCopy(failure.advice);
  switch (failure.reason) {
    case 'cancelled':
      return null;
    case 'non-empty':
      return t`That folder has files, and OpenKnowledge couldn't confirm they're this brain's. Choose an empty folder to download this brain into.`;
    case 'inside-project':
      return t`That folder is already part of another OpenKnowledge brain`;
    case 'local-brain': {
      const brain = escapeNameForDisplay(failure.brainName);
      if (failure.movingToCloud)
        return t`That folder is the local brain ${brain}, which is moving to the cloud. Wait for the move to finish in the OpenKnowledge app, or stop the move there.`;
      return `${t`That folder is already the local brain ${brain}.`} ${t`Open that brain and choose Move to cloud instead.`}`;
    }
    case 'locked':
      return t`Another OpenKnowledge process is using that folder`;
    case 'cap':
      return t`This brain has too many documents for a local folder`;
    case 'already-bound':
      return t`Folder sync already uses that folder or part of it, maybe for this brain, or for another brain, account or OpenKnowledge app on this device`;
    case 'unavailable':
      return t`Sign in first`;
    case 'branches-blocked':
      return t`Couldn't link that folder: a Git repository in that folder needs attention first`;
    case 'branch-selection-stale':
      return t`The branches changed. Try again to choose branches.`;
    case 'not-original':
      return t`That isn't this brain's folder. Nothing was changed.`;
    case 'folder-unreadable':
      return unreadableFolderCopy(failure.folder);
    case 'unsafe-location':
      return cloudFolderUnsafeLocationCopy(failure.unsafeLocation);
    case 'unsupported-project-filesystem':
      return t`The drive containing ${failure.folder} can't safely save pages. Choose a folder on an APFS, ext4, or NTFS drive.`;
    case 'not-started':
      return t`This folder is linked, but folder sync couldn't start.`;
    case 'error':
      return t`Folder sync couldn't do that. Try again.`;
  }
}

export function cloudFolderBindChoosePrimary(failure: CloudFolderBindFailure): boolean {
  if (failure.advice === 'choose-folder') return true;
  const reasons = {
    cancelled: false,
    'non-empty': true,
    'inside-project': true,
    'local-brain': true,
    locked: true,
    cap: false,
    'already-bound': true,
    unavailable: false,
    'branches-blocked': true,
    'branch-selection-stale': false,
    'not-original': true,
    'folder-unreadable': false,
    'unsafe-location': true,
    'unsupported-project-filesystem': true,
    'not-started': false,
    error: false,
  } satisfies Record<CloudFolderBindFailureReason, boolean>;
  return reasons[failure.reason];
}

export function cloudFolderCommandFailureCopy(
  reason: CloudFolderCommandFailureReason,
  limitBytes?: number,
): string {
  switch (reason) {
    case 'not-bound':
      return t`This folder isn't syncing right now`;
    case 'offline':
      return t`Come back online to repair`;
    case 'not-stuck':
      return t`This file is syncing normally again`;
    case 'stale':
      return t`This file changed since you opened it; the sides were refreshed`;
    case 'busy':
      return t`Folder sync is busy. Try again in a moment.`;
    case 'path-refused':
      return t`Couldn't sync this path. Check that it's included in sync and stays inside the folder.`;
    case 'held-stage-instead':
      return t`Folder sync is paused, so this choice can only be staged for now`;
    case 'name-taken':
      return t`Another page has this name in the cloud now. To keep your version, rename this file in the folder on your computer.`;
    case 'too-large': {
      if (limitBytes === undefined)
        return t`This file is larger than the upload limit; make it smaller and try again`;
      const limit = formatLocalizedFileSize(limitBytes);
      return t`This file is larger than the ${limit} upload limit; make it smaller and try again`;
    }
    case 'error':
      return t`Folder sync couldn't do that. Try again.`;
  }
}

const BRIDGE_UNAVAILABLE = 'desktop-bridge-unavailable';

const INFO_TOAST_COALESCE_MS = 5_000;

function cloudBridge(): OkDesktopBridge['cloud'] | undefined {
  return typeof window === 'undefined' ? undefined : window.okDesktop?.cloud;
}

export function cloudFolderBridgeAvailable(): boolean {
  return cloudBridge() !== undefined;
}

const states = new Map<string, CloudFolderState | null>();
const unreadable = new Set<string>();
const requested = new Set<string>();
const live = new Set<string>();
const desktopAnswered = new Set<string>();
const listeners = new Set<() => void>();
const seedReaders = new Set<() => void>();
const subscribers = new Map<string, (listener: () => void) => () => void>();
const announcedRows = new Set<string>();
const announcedPaths = new Map<string, number>();
const baselined = new Set<string>();
const openRequests = new Set<string>();
let detachBridge: (() => void) | null = null;
let attachment = 0;

registerBrainScopeReset(() => {
  desktopAnswered.clear();
});

function notify(): void {
  for (const listener of listeners) listener();
}

export function requestCloudFolderOpen(projectUrl: string): void {
  openRequests.add(projectUrl);
  notify();
}

export function settleCloudFolderOpenRequest(projectUrl: string): void {
  if (openRequests.delete(projectUrl)) notify();
}

function infoToastText(row: CloudFolderActivityRow): string | null {
  const path = row.path;
  const detail = row.detail;
  if (row.reason === 'delete-lost-to-edit') {
    return t`${path} didn't delete: it changed in the cloud after your last sync, so your copy is back.`;
  }
  if (row.reason === 'link-delete-lost-to-change') {
    return t`${path} didn't delete: this link's target changed in the cloud since your last sync, so it's back with the new target.`;
  }
  if (row.reason === 'link-delete-refused') {
    return t`${path} didn't delete: this account can't delete it from this brain, so it's back.`;
  }
  if (row.reason === 'link-delete-workspace-read-only') {
    return t`${path} didn't delete: this workspace is read-only, so it's back.`;
  }
  if (row.reason === 'create-collision-suffixed' && detail !== null && detail.length > 0) {
    return t`Your new ${path} is now ${detail}: the cloud already had a ${path}.`;
  }
  return null;
}

function announceInfoRows(brainUrl: string, state: CloudFolderState | null): void {
  if (state === null) return;
  const first = !baselined.has(brainUrl);
  baselined.add(brainUrl);
  const now = Date.now();
  for (const row of state.activity) {
    if (row.kind !== 'info' || !row.unseen) continue;
    const rowKey = `${brainUrl}\0${row.id}`;
    if (announcedRows.has(rowKey)) continue;
    announcedRows.add(rowKey);
    if (first) continue;
    const text = infoToastText(row);
    if (text === null) continue;
    const pathKey = `${brainUrl}\0${row.path}`;
    const previous = announcedPaths.get(pathKey);
    if (previous !== undefined && now - previous < INFO_TOAST_COALESCE_MS) continue;
    announcedPaths.set(pathKey, now);
    toast.show({
      title: text,
      actions: {
        main: { kind: 'act', label: t`Show`, onSelect: () => requestCloudFolderOpen(brainUrl) },
      },
    });
  }
}

function publish(projectUrl: string, state: CloudFolderState | null, read = true): void {
  states.set(projectUrl, state);
  if (read) unreadable.delete(projectUrl);
  else unreadable.add(projectUrl);
  live.add(projectUrl);
  announceInfoRows(projectUrl, state);
  notify();
}

function attachBridge(): void {
  if (detachBridge !== null) return;
  const stopFolderState =
    cloudBridge()?.onFolderState(({ projectUrl, state }) => {
      desktopAnswered.add(projectUrl);
      publish(projectUrl, state);
    }) ?? NOOP_UNSUBSCRIBE;
  const stopReport = subscribeAppliedWindowView(() => {
    for (const read of seedReaders) read();
  });
  detachBridge = () => {
    stopReport();
    stopFolderState();
  };
}

function releaseBridge(): void {
  if (listeners.size > 0) return;
  const detach = detachBridge;
  detachBridge = null;
  attachment += 1;
  requested.clear();
  live.clear();
  desktopAnswered.clear();
  if (detach !== null) detach();
}

function reportShowsBrain(projectUrl: string): boolean {
  const view = appliedWindowView();
  return (
    view?.kind === 'brain' &&
    view.brain.host === 'cloud' &&
    cloudBrainBaseUrl(view.brain.account.server, view.brain.brainId) === projectUrl
  );
}

function sameBinding(shown: CloudFolderState, next: CloudFolderState): boolean {
  return (
    shown.folder === next.folder &&
    (shown.safety?.bindingId ?? null) === (next.safety?.bindingId ?? null)
  );
}

function seed(projectUrl: string): void {
  if (requested.has(projectUrl)) return;
  if (desktopWindowKind() === 'main' && !reportShowsBrain(projectUrl)) return;
  requested.add(projectUrl);
  const cloud = cloudBridge();
  if (cloud === undefined) {
    publish(projectUrl, null);
    return;
  }
  const seededAt = attachment;
  const generation = getBrainScopeGeneration();
  const settle = (state: CloudFolderState | null, read: boolean): void => {
    if (seededAt !== attachment) return;
    if (!read) requested.delete(projectUrl);
    const accept =
      read && generation === getBrainScopeGeneration() && !desktopAnswered.has(projectUrl);
    if (accept) {
      const updatedThisVisit = live.has(projectUrl) ? states.get(projectUrl) : undefined;
      if (updatedThisVisit && state && sameBinding(updatedThisVisit, state)) notify();
      else publish(projectUrl, state);
      return;
    }
    if (!live.has(projectUrl)) publish(projectUrl, state, read);
  };
  void cloud
    .getFolderState({ projectUrl })
    .then((state) => settle(state, true))
    .catch(() => settle(null, false));
}

const NOOP_UNSUBSCRIBE = (): void => {};
const DETACHED_SUBSCRIBE = (): (() => void) => NOOP_UNSUBSCRIBE;

function subscriberFor(projectUrl: string | null): (listener: () => void) => () => void {
  if (projectUrl === null) return DETACHED_SUBSCRIBE;
  const existing = subscribers.get(projectUrl);
  if (existing !== undefined) return existing;
  const subscribe = (listener: () => void): (() => void) => {
    const read = () => seed(projectUrl);
    listeners.add(listener);
    seedReaders.add(read);
    attachBridge();
    read();
    return () => {
      listeners.delete(listener);
      seedReaders.delete(read);
      releaseBridge();
    };
  };
  subscribers.set(projectUrl, subscribe);
  return subscribe;
}

export function subscribeCloudFolderState(
  projectUrl: string | null,
  listener: () => void,
): () => void {
  return subscriberFor(projectUrl)(listener);
}

export function getCloudFolderState(
  projectUrl: string | null,
): CloudFolderState | null | undefined {
  if (projectUrl === null) return null;
  return states.has(projectUrl) ? states.get(projectUrl) : undefined;
}

export function cloudFolderStateIsRead(projectUrl: string): boolean {
  return states.has(projectUrl) && !unreadable.has(projectUrl);
}

export function useCloudFolderState(
  projectUrl: string | null,
): CloudFolderState | null | undefined {
  return useSyncExternalStore(
    subscriberFor(projectUrl),
    () => getCloudFolderState(projectUrl),
    () => null,
  );
}

export function useReadableCloudFolderState(
  projectUrl: string,
): CloudFolderState | null | undefined {
  return useSyncExternalStore(
    subscriberFor(projectUrl),
    () => (cloudFolderStateIsRead(projectUrl) ? getCloudFolderState(projectUrl) : undefined),
    () => undefined,
  );
}

export function useCloudFolderOpenRequest(projectUrl: string): boolean {
  return useSyncExternalStore(
    subscriberFor(projectUrl),
    () => openRequests.has(projectUrl),
    () => false,
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type CloudFolderCommandFailure = Extract<CloudFolderCommandResult, { ok: false }>;

function commandFailure(message: string): CloudFolderCommandFailure {
  return { ok: false, reason: 'error', message };
}

async function askDesktop<Answer>(
  ask: (cloud: OkDesktopBridge['cloud']) => Promise<Answer>,
  failed: (message: string) => Answer,
): Promise<Answer> {
  const cloud = cloudBridge();
  if (cloud === undefined) return failed(BRIDGE_UNAVAILABLE);
  try {
    return await ask(cloud);
  } catch (error) {
    return failed(errorMessage(error));
  }
}

export async function openCloudFolder(projectUrl: string): Promise<CloudFolderOpenResult> {
  return askDesktop<CloudFolderOpenResult>(
    (cloud) => cloud.openFolder({ projectUrl }),
    () => ({ ok: false, reason: 'error' }),
  );
}

export async function retryCloudFolderDoc(
  projectUrl: string,
  documentPath: string,
): Promise<CloudFolderCommandResult> {
  return askDesktop<CloudFolderCommandResult>(
    (cloud) => cloud.retryFolderDoc({ projectUrl, documentPath }),
    commandFailure,
  );
}

export async function recheckCloudFolderUpload(
  projectUrl: string,
  relPath: string,
): Promise<CloudFolderUploadRecheckOutcome> {
  return askDesktop<CloudFolderUploadRecheckOutcome>(
    (cloud) => cloud.recheckFolderUpload({ projectUrl, relPath }),
    commandFailure,
  );
}

export async function repairCloudFolderDoc(
  projectUrl: string,
  documentPath: string,
): Promise<CloudFolderCommandResult> {
  return askDesktop<CloudFolderCommandResult>(
    (cloud) => cloud.repairFolderDoc({ projectUrl, documentPath }),
    commandFailure,
  );
}

export async function resolveCloudFolderDoc(
  projectUrl: string,
  documentPath: string,
  resolution: CloudFolderResolution,
  revision?: string,
): Promise<CloudFolderCommandResult> {
  return askDesktop<CloudFolderCommandResult>(
    (cloud) =>
      cloud.resolveFolderDoc({
        projectUrl,
        documentPath,
        resolution,
        ...(revision === undefined ? {} : { revision }),
      }),
    commandFailure,
  );
}

export async function fetchCloudFolderConflict(
  projectUrl: string,
  documentPath: string,
): Promise<CloudFolderConflictContent | null> {
  return askDesktop<CloudFolderConflictContent | null>(
    (cloud) => cloud.folderConflictContent({ projectUrl, documentPath }),
    () => null,
  );
}

export async function repairCloudFolder(projectUrl: string): Promise<CloudFolderCommandResult> {
  return askDesktop<CloudFolderCommandResult>(
    (cloud) => cloud.repairFolder({ projectUrl }),
    commandFailure,
  );
}

export async function retryCloudFolder(projectUrl: string): Promise<CloudFolderCommandResult> {
  return askDesktop<CloudFolderCommandResult>(async (cloud) => {
    await cloud.retryFolder({ projectUrl });
    return { ok: true };
  }, commandFailure);
}

export async function markCloudFolderSeen(projectUrl: string): Promise<void> {
  const current = states.get(projectUrl) ?? null;
  if (current !== null) {
    const activity = current.activity.map((row) =>
      row.unseen && !cloudFolderActivityKeptUntilDismissed(row) ? { ...row, unseen: false } : row,
    );
    const unseen = activity.filter((row) => row.unseen).length;
    if (unseen !== current.unseen || activity.some((row, index) => row !== current.activity[index]))
      publish(projectUrl, { ...current, unseen, activity });
  }
  await cloudBridge()
    ?.markFolderSeen({ projectUrl })
    .catch((error: unknown) => {
      console.warn('[folder-sync] marking notices as seen failed:', error);
    });
}

export async function dismissCloudFolderActivity(projectUrl: string, rowId: string): Promise<void> {
  await cloudBridge()?.dismissFolderActivity({ projectUrl, rowId });
}

function safetyUnavailable(message: string): CloudFolderSafetyCommandResult {
  return { ok: false, reason: 'busy', message, status: null };
}

function withKnownProjection(
  known: CloudFolderSafety | null,
  next: CloudFolderSafety,
): CloudFolderSafety {
  if (known === null || known.bindingId !== next.bindingId) return next;
  return {
    ...next,
    ...(next.settling === undefined && known.settling !== undefined
      ? { settling: known.settling }
      : {}),
    ...(next.review === undefined && known.review !== undefined ? { review: known.review } : {}),
    ...(next.pendingOutcomeCount === undefined && known.pendingOutcomeCount !== undefined
      ? { pendingOutcomeCount: known.pendingOutcomeCount }
      : {}),
    ...(next.unknownOutcomeCount === undefined && known.unknownOutcomeCount !== undefined
      ? { unknownOutcomeCount: known.unknownOutcomeCount }
      : {}),
    ...(next.outcomes === undefined && known.outcomes !== undefined
      ? { outcomes: known.outcomes }
      : {}),
  };
}

function adoptSafety(projectUrl: string, safety: CloudFolderSafety | null): void {
  if (safety === null) return;
  const current = states.get(projectUrl) ?? null;
  if (current === null) return;
  const known = current.safety ?? null;
  if (
    known !== null &&
    known.bindingId === safety.bindingId &&
    known.generation > safety.generation
  )
    return;
  publish(projectUrl, { ...current, safety: withKnownProjection(known, safety) });
}

async function askAboutSafety<Answer extends { readonly status: CloudFolderSafety | null }>(
  projectUrl: string,
  ask: (cloud: OkDesktopBridge['cloud']) => Promise<Answer>,
  failed: (message: string) => Answer,
): Promise<Answer> {
  const answer = await askDesktop(ask, failed);
  adoptSafety(projectUrl, answer.status);
  return answer;
}

export async function fetchCloudFolderSafety(
  projectUrl: string,
): Promise<CloudFolderSafetyCommandResult> {
  return askAboutSafety<CloudFolderSafetyCommandResult>(
    projectUrl,
    (cloud) => cloud.folderSafetyStatus({ projectUrl }),
    safetyUnavailable,
  );
}

export async function reconnectCloudFolder(
  projectUrl: string,
  expect: CloudFolderSafetyExpectation,
): Promise<CloudFolderSafetyCommandResult> {
  return askAboutSafety<CloudFolderSafetyCommandResult>(
    projectUrl,
    (cloud) => cloud.reconnectFolder({ projectUrl, ...expect }),
    safetyUnavailable,
  );
}

export async function confirmCloudFolderReplacement(
  projectUrl: string,
  expect: CloudFolderSafetyExpectation,
): Promise<CloudFolderSafetyCommandResult> {
  return askAboutSafety<CloudFolderSafetyCommandResult>(
    projectUrl,
    (cloud) => cloud.confirmFolderReplacement({ projectUrl, ...expect }),
    safetyUnavailable,
  );
}

export async function fetchCloudFolderGitCoverage(
  projectUrl: string,
): Promise<CloudFolderGitCoverageResult> {
  return askAboutSafety<CloudFolderGitCoverageResult>(
    projectUrl,
    (cloud) => cloud.folderGitCoverage({ projectUrl }),
    (message) => ({ ok: false, reason: 'busy', message, status: null }),
  );
}

export async function confirmCloudFolderBranches(
  projectUrl: string,
  request: CloudFolderConfirmBranchesRequest,
): Promise<CloudFolderConfirmBranchesResult> {
  return askAboutSafety<CloudFolderConfirmBranchesResult>(
    projectUrl,
    (cloud) => cloud.confirmFolderBranches({ projectUrl, ...request }),
    (message) => ({
      ok: false,
      reason: 'busy',
      message,
      status: null,
      problems: [],
      coverageRevision: null,
    }),
  );
}

function reviewUnavailable(message: string): CloudFolderReviewRefusal {
  return {
    ok: false,
    reason: 'busy',
    message,
    status: null,
    review: null,
    staleReasons: [],
    missingVariants: [],
  };
}

export async function fetchCloudFolderReviewStatus(
  projectUrl: string,
  expect: CloudFolderSafetyExpectation,
): Promise<CloudFolderReviewStatusResult> {
  return askAboutSafety<CloudFolderReviewStatusResult>(
    projectUrl,
    (cloud) => cloud.folderReviewStatus({ projectUrl, ...expect }),
    reviewUnavailable,
  );
}

export async function fetchCloudFolderReviewPage(
  projectUrl: string,
  request: CloudFolderReviewPageRequest,
): Promise<CloudFolderReviewPageResult> {
  return askAboutSafety<CloudFolderReviewPageResult>(
    projectUrl,
    (cloud) => cloud.folderReviewPage({ projectUrl, ...request }),
    reviewUnavailable,
  );
}

export async function refreshCloudFolderReview(
  projectUrl: string,
  expect: CloudFolderSafetyExpectation,
): Promise<CloudFolderReviewResult> {
  return askAboutSafety<CloudFolderReviewResult>(
    projectUrl,
    (cloud) => cloud.folderReviewRefresh({ projectUrl, ...expect }),
    reviewUnavailable,
  );
}

export async function keepCloudFolderReviewPaused(
  projectUrl: string,
  expect: CloudFolderSafetyExpectation,
): Promise<CloudFolderReviewKeepPausedResult> {
  return askAboutSafety<CloudFolderReviewKeepPausedResult>(
    projectUrl,
    (cloud) => cloud.folderReviewKeepPaused({ projectUrl, ...expect }),
    reviewUnavailable,
  );
}

export async function resumeCloudFolderReview(
  projectUrl: string,
  exact: CloudFolderReviewRevisionExpectation,
): Promise<CloudFolderReviewResult> {
  return askAboutSafety<CloudFolderReviewResult>(
    projectUrl,
    (cloud) => cloud.folderReviewResume({ projectUrl, ...exact }),
    reviewUnavailable,
  );
}

export async function approveCloudFolderReview(
  projectUrl: string,
  exact: CloudFolderReviewRevisionExpectation,
): Promise<CloudFolderReviewResult> {
  return askAboutSafety<CloudFolderReviewResult>(
    projectUrl,
    (cloud) => cloud.folderReviewApprove({ projectUrl, ...exact }),
    reviewUnavailable,
  );
}

export async function rejectCloudFolderReview(
  projectUrl: string,
  exact: CloudFolderReviewRevisionExpectation,
): Promise<CloudFolderReviewResult> {
  return askAboutSafety<CloudFolderReviewResult>(
    projectUrl,
    (cloud) => cloud.folderReviewReject({ projectUrl, ...exact }),
    reviewUnavailable,
  );
}

export async function fetchCloudFolderReviewItem(
  projectUrl: string,
  request: CloudFolderReviewItemRequest,
): Promise<CloudFolderReviewItemContentResult> {
  return askDesktop<CloudFolderReviewItemContentResult>(
    (cloud) => cloud.folderReviewItemContent({ projectUrl, ...request }),
    (message) => ({ ok: false, reason: 'busy', message }),
  );
}

function stageUnavailable(message: string): CloudFolderStageResult {
  return { ok: false, reason: 'busy', message, status: null };
}

export async function stageCloudFolderConflictChoice(
  projectUrl: string,
  request: CloudFolderStageChoiceRequest,
): Promise<CloudFolderStageResult> {
  return askAboutSafety<CloudFolderStageResult>(
    projectUrl,
    (cloud) => cloud.stageFolderConflictChoice({ projectUrl, ...request }),
    stageUnavailable,
  );
}

export async function unstageCloudFolderConflictChoice(
  projectUrl: string,
  request: CloudFolderUnstageChoiceRequest,
): Promise<CloudFolderStageResult> {
  return askAboutSafety<CloudFolderStageResult>(
    projectUrl,
    (cloud) => cloud.unstageFolderConflictChoice({ projectUrl, ...request }),
    stageUnavailable,
  );
}

export function subscribeCloudFolderBranchRequests(
  listener: (request: CloudFolderBranchRequest) => void,
): () => void {
  return cloudBridge()?.onFolderBranchRequest(listener) ?? NOOP_UNSUBSCRIBE;
}

export async function answerCloudFolderBranchRequest(
  answer: CloudFolderBranchAnswer,
): Promise<void> {
  await cloudBridge()
    ?.answerFolderBranchRequest(answer)
    .catch((error: unknown) => {
      console.warn('[folder-sync] sending the branch answer failed:', error);
    });
}

export function _resetCloudFolderState(): void {
  const detach = detachBridge;
  detachBridge = null;
  attachment += 1;
  states.clear();
  unreadable.clear();
  requested.clear();
  live.clear();
  desktopAnswered.clear();
  listeners.clear();
  seedReaders.clear();
  subscribers.clear();
  announcedRows.clear();
  announcedPaths.clear();
  baselined.clear();
  openRequests.clear();
  if (detach !== null) detach();
}
