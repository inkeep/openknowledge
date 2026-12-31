import { randomUUID } from 'node:crypto';
import { type Dirent, realpathSync, type Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import { newBrainPollMs } from '@inkeep/openknowledge-core/cloud-constants';
import { isReservedConfigSegment } from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import {
  type CloudFolderBindAdvice,
  type CloudFolderBindResult,
  type CloudFolderBranchProposal,
  type CloudFolderBranchSelection,
  type CloudFolderGitBlocker,
  type CloudFolderLinkedResult,
  type CloudFolderSafetyHold,
  type CloudFolderState,
  cloudFolderHoldCauses,
  cloudFolderLinked,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  protectedFolderOf,
  withFolderPermissionNotice,
} from '@inkeep/openknowledge-core/protected-folder';
import {
  classifyFolderState,
  type FolderSyncBlocked,
  type FolderSyncBlockedCode,
  type FolderSyncBrain,
  type FolderSyncOutcome,
  type FolderSyncRefusal,
  type FolderSyncRefusalCode,
  type FolderSyncReply,
  type FolderSyncReport,
  type FolderSyncRequest,
  type FolderSyncRetry,
} from '@inkeep/openknowledge-core/server';
import {
  ACCOUNT_CHANGED_REFUSAL,
  type CloudFolderBinding,
  type FolderPreflight,
  isPlainFolder,
  type LocalBrainAt,
  type LocalFolderBindingManager,
  linkedLocalBrainNotice,
  localBrainNotice,
  localBrainRefusal,
  settleFolderPass,
} from '@inkeep/openknowledge-daemon/bindings';
import { quantity } from '../../brain/quantity.ts';
import { brainCliUpdateAdvice } from '../../brain/running-product.ts';
import { agentFolderPath } from '../children/local-brain-create.ts';
import type { BrainSetupOutcome } from './brain-credentials.ts';
import type {
  CloudBrain,
  CloudCall,
  CloudWorkspace,
  FolderSyncCloud,
} from './folder-sync-cloud.ts';
import {
  folderSyncRecordsGuidance,
  folderSyncRecordsProblem,
  folderSyncRecordsText,
} from './folder-sync-records.ts';
import { commandWord } from './folder-sync-running.ts';
import type {
  FolderApproval,
  FolderUploadDestination,
  PendingFolderBrain,
  PendingFolderBrains,
} from './pending-folder-brains.ts';

export type FolderSyncManager = Pick<
  LocalFolderBindingManager,
  | 'folderAnswered'
  | 'localBrainAt'
  | 'preflightFolder'
  | 'bind'
  | 'branchProposal'
  | 'syncPassState'
  | 'onState'
  | 'rescan'
>;

export type FolderSyncCallEvent = Readonly<{
  event: 'folder-sync.call';
  op: FolderSyncRequest['kind'];
  result: FolderSyncReport['result'] | 'refused' | 'threw';
  code?: string;
  brainId?: string;
  waitedMs: number;
  err?: unknown;
}>;

export interface FolderSyncServiceDeps {
  readonly home: string;
  readonly platform?: NodeJS.Platform;
  readonly cliCommand: string;
  readonly productName: string;
  readonly hostKind: 'app' | 'cli';
  readonly appSignedIn: () => boolean;
  readonly manager: FolderSyncManager;
  readonly bindings: () => readonly CloudFolderBinding[];
  readonly syncing: <T>(work: () => Promise<T>) => Promise<T>;
  readonly ensureCredential: (brainUrl: string, readAs?: string) => Promise<void>;
  readonly whenBrainOpens: (brainUrl: string, accountId: string) => Promise<BrainSetupOutcome>;
  readonly currentPrincipal: (brainUrl: string) => string | null;
  readonly cloud: () => Promise<FolderSyncCloud | FolderSyncRefusal>;
  pending(): PendingFolderBrains;
  readonly lockHolder: (
    brainUrl: string,
    folder: string,
  ) => Promise<{ readonly pid: number; readonly lockPath: string } | null>;
  readonly event?: (fields: FolderSyncCallEvent, message: string) => void;
  readonly now?: () => number;
  readonly pollMs?: (waitedMs: number) => number;
  readonly quietMs?: number;
}

export type FolderSyncService = (
  request: FolderSyncRequest,
  signal: AbortSignal,
) => Promise<FolderSyncReply>;

type CreateFolderRequest = Extract<FolderSyncRequest, { kind: 'create_from_folder' }>;

interface SyncedBrain extends FolderSyncBrain {
  readonly projectUrl: string;
  readonly uploadTo: string;
  readonly signIn:
    | { readonly kind: 'read-as'; readonly accountId: string | undefined }
    | { readonly kind: 'when-open'; readonly accountId: string };
}

type CloudRefusal = Extract<CloudCall<never>, { kind: 'refused' }>;

const FOLDER_SIZE_ENTRY_LIMIT = 200_000;
const FOLDER_STAT_BATCH_SIZE = 16;

function shownBrain({ id, name, alias, qualifiedName, url }: SyncedBrain): FolderSyncBrain {
  return { id, name, alias, qualifiedName, url };
}

function refused(
  code: FolderSyncRefusalCode,
  message: string,
  extra: Omit<FolderSyncRefusal, 'kind' | 'code' | 'message' | 'retryable'> = {},
  retryable = false,
): FolderSyncRefusal {
  return { kind: 'refused', code, message, retryable, ...extra };
}

function cloudRefused(
  refusal: CloudRefusal,
  extra: Omit<FolderSyncRefusal, 'kind' | 'code' | 'message' | 'retryable'> = {},
): FolderSyncRefusal {
  return refused(refusal.code, refusal.message, extra, refusal.retryable);
}

const CREATION_FAILED_MESSAGE = 'Cloud could not create the brain.';

function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function newBrainIn(workspace: CloudWorkspace): string {
  if (workspace.kind === 'personal')
    return `a new Cloud brain in the personal workspace ${workspace.name}, which only you can open and edit until you invite somebody`;
  if (workspace.kind === 'team')
    return `a new Cloud brain in the workspace ${workspace.name}, which everyone in that workspace can open and edit`;
  return `a new Cloud brain in the workspace ${workspace.name}`;
}

function existingBrain(qualifiedName: string, audience: CloudBrain['audience']): string {
  if (audience === 'team')
    return `the Cloud brain ${qualifiedName}, which everyone in its workspace and any Guest Editor can open and edit, and any Guest Viewer can open`;
  if (audience === 'restricted')
    return `the Cloud brain ${qualifiedName}, which only the people added to it can open, and only its Editors and Owners can edit`;
  return `the Cloud brain ${qualifiedName}`;
}

function finishableIn(workspace: Pick<CloudWorkspace, 'id' | 'kind'>, brain: CloudBrain): boolean {
  if (brain.workspaceId !== workspace.id) return false;
  if (workspace.kind === null || brain.audience === null) return true;
  return brain.audience === (workspace.kind === 'personal' ? 'restricted' : 'team');
}

function stillFinishes(record: PendingFolderBrain, brain: CloudBrain): boolean {
  return finishableIn({ id: record.workspaceId, kind: record.workspaceKind ?? null }, brain);
}

function onDisk(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

export interface FolderSize {
  readonly files: number;
  readonly bytes: number;
  readonly complete: boolean;
}

export async function folderSize(folder: string): Promise<FolderSize> {
  let files = 0;
  let bytes = 0;
  let seen = 0;
  let complete = true;
  const pending: Promise<Stats | null>[] = [];
  const flush = async () => {
    for (const stat of await Promise.all(pending)) {
      if (stat === null) complete = false;
      else bytes += stat.size;
    }
    pending.length = 0;
  };
  const walk = async (directory: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      complete = false;
      return;
    }
    for (const entry of entries) {
      if (++seen > FOLDER_SIZE_ENTRY_LIMIT) {
        complete = false;
        return;
      }
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== '.git' && !isReservedConfigSegment(entry.name)) await walk(path);
      } else if (entry.isFile()) {
        files += 1;
        pending.push(lstat(path).catch(() => null));
        if (pending.length === FOLDER_STAT_BATCH_SIZE) await flush();
      }
    }
  };
  await walk(folder);
  await flush();
  return { files, bytes, complete };
}

function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function folderContents(size: FolderSize): string {
  const contents = `${quantity(size.files, 'file')} (${sizeText(size.bytes)})`;
  return size.complete ? contents : `at least ${contents}`;
}

function blockerText(blocker: CloudFolderGitBlocker): string {
  switch (blocker.kind) {
    case 'detached':
      return `the repository at ${blocker.coverageRoot || 'the top of the folder'} has no branch checked out`;
    case 'submodule':
      return `${blocker.path} is a Git submodule (${blocker.state}), which folder sync cannot follow`;
    case 'unverified':
      return `the repository at ${blocker.path ?? blocker.coverageRoot ?? 'the top of the folder'} could not be checked (${blocker.cause})`;
  }
}

type UnattendedBranches =
  | { readonly kind: 'none' }
  | { readonly kind: 'selections'; readonly selections: readonly CloudFolderBranchSelection[] }
  | { readonly kind: 'blocked'; readonly message: string };

function unattendedBranches(proposal: CloudFolderBranchProposal | null): UnattendedBranches {
  if (proposal === null || isPlainFolder(proposal)) return { kind: 'none' };
  if (!proposal.confirmable)
    return {
      kind: 'blocked',
      message: `A Git repository in that folder cannot be synced as it is: ${proposal.blockers.map(blockerText).join('; ')}. Change that, then try again.`,
    };
  if (proposal.blockers.some((blocker) => blocker.kind === 'detached')) return { kind: 'none' };
  return {
    kind: 'selections',
    selections: proposal.repositories.flatMap((repository) =>
      repository.suggestedRef === null
        ? []
        : [{ coverageRoot: repository.coverageRoot, branchRef: repository.suggestedRef }],
    ),
  };
}

const PREFLIGHT_CODES: Readonly<
  Record<Extract<FolderPreflight, { ok: false }>['reason'], FolderSyncRefusalCode>
> = {
  'folder-missing': 'folder-missing',
  'not-a-folder': 'not-a-folder',
  error: 'folder-unreadable',
  'folder-unreadable': 'folder-unreadable',
  'unsafe-location': 'unsafe-location',
  'inside-project': 'inside-brain',
  'local-brain': 'inside-brain',
  'already-bound': 'already-bound',
  'non-empty': 'non-empty',
  'unsupported-project-filesystem': 'unsupported-project-filesystem',
  cancelled: 'upload-consent-required',
  locked: 'already-bound',
  cap: 'brain-create-failed',
  unavailable: 'cloud-unavailable',
  'branches-blocked': 'git-branches-required',
  'branch-selection-stale': 'git-branches-required',
  'not-original': 'already-bound',
};

const ADVICE_CODES: Readonly<
  Record<
    CloudFolderBindAdvice,
    { readonly code: FolderSyncRefusalCode; readonly retryable: boolean }
  >
> = {
  'choose-folder': { code: 'folder-unreadable', retryable: false },
  reconnect: { code: 'cloud-unavailable', retryable: true },
  'request-access': { code: 'brain-action-permission', retryable: false },
  'project-missing': { code: 'cloud-brain-required', retryable: false },
  update: { code: 'cloud-unavailable', retryable: false },
  retry: { code: 'cloud-unavailable', retryable: true },
};

const needsAppUpdate = (hold: CloudFolderSafetyHold): boolean =>
  hold.kind === 'protocol-upgrade-required' &&
  cloudFolderHoldCauses(hold).some((cause) => cause.detail.cause === 'client-outdated');

export function createFolderSyncService(deps: FolderSyncServiceDeps): FolderSyncService {
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? newBrainPollMs;
  const { manager, cliCommand } = deps;
  const signInCode: FolderSyncRefusalCode =
    deps.hostKind === 'app' ? 'cloud-sign-in-required' : 'cloud-cli-sign-in-required';

  const readRefusal = (
    refusal: Pick<Extract<FolderPreflight, { ok: false }>, 'reason' | 'message'>,
    folder: string,
  ): { readonly message: string; readonly unreadable?: true } =>
    refusal.reason === 'folder-unreadable'
      ? {
          message: withFolderPermissionNotice(
            refusal.message,
            protectedFolderOf(folder, {
              platform: deps.platform ?? process.platform,
              userHome: deps.home,
            }),
          ),
          unreadable: true,
        }
      : { message: refusal.message };

  const syncCommand = (folder: string) =>
    `${cliCommand} brains sync_folder --op.folder ${commandWord(folder)}`;

  const keepsSyncing = (folder: string) =>
    `The ${deps.productName} app keeps this folder in sync while it is open or its icon is running. With neither, sync stops about two minutes after this call: call \`sync_folder\` again for another pass, run \`${syncCommand(folder)} --watch\` in a terminal to keep it syncing until Ctrl-C, or open the app.`;

  const whileRunning = (folder: string) =>
    `It works while sync runs, which this call keeps on for about two minutes; after that, call \`sync_folder\` (\`${syncCommand(folder)}\`) first.`;

  const blockedStep = (code: FolderSyncBlockedCode, brain: SyncedBrain, folder: string) => {
    const brainFlag = `--brain ${commandWord(brain.qualifiedName)}`;
    switch (code) {
      case 'review-pending':
        return `Sync paused before a large change. Review it with \`${cliCommand} folder-sync review ${brainFlag}\`. ${whileRunning(folder)}`;
      case 'conflict':
        return `A page needs you to resolve it before it can sync. See which pages and what each needs with \`${cliCommand} folder-sync status ${brainFlag}\`. ${whileRunning(folder)}`;
      case 'git-branches-required':
        return `Git needs a branch choice. See what it needs with \`${cliCommand} folder-sync status ${brainFlag}\`; when it names \`branch\`, \`${cliCommand} folder-sync branch ${brainFlag}\` syncs the brain with the checked-out branch. ${whileRunning(folder)}`;
      case 'auth-expired':
        return `Sign in again with \`${cliCommand} login\`, then run \`${syncCommand(folder)}\`.`;
      case 'locked':
        return 'Another program syncs this folder now. Close it, then run the sync again.';
      case 'folder-missing':
        return `The folder is gone. Put it back where it was, then run \`${cliCommand} folder-sync reconnect ${brainFlag}\`. ${whileRunning(folder)}`;
      case 'disk-full':
        return `The disk is full. Free some space, then run \`${syncCommand(folder)}\`.`;
      case 'offline':
        return `Cloud cannot be reached. Run \`${syncCommand(folder)}\` once you are online.`;
      case 'needs-attention':
      case 'error':
        return `See what stops it with \`${cliCommand} folder-sync status ${brainFlag}\`. ${whileRunning(folder)}`;
    }
  };

  const updateStep = (brain: SyncedBrain, folder: string) =>
    `OpenKnowledge Cloud needs a newer version of this app to sync this folder, so sync is paused. Ask the user to do this: ${brainCliUpdateAdvice()}. The folder stays linked to the Cloud brain ${brain.qualifiedName}, so do not make another brain for it: after the update, call \`sync_folder\` or run \`${syncCommand(folder)}\` to finish syncing with that brain.`;

  const report = async (
    outcome: FolderSyncOutcome | { readonly kind: 'setting-up' },
    state: CloudFolderState | null,
    brain: SyncedBrain,
    folder: string,
    created: boolean,
  ): Promise<FolderSyncReport> => {
    const pass = {
      created,
      brain: shownBrain(brain),
      folder,
      phase: state?.phase ?? null,
      pending: state?.pending ?? 0,
    };
    if (outcome.kind === 'settled')
      return { result: 'synced', ...pass, next: `Synced. ${keepsSyncing(folder)}` };
    if (outcome.kind === 'setting-up')
      return {
        result: 'syncing',
        ...pass,
        next: `The folder is linked and Cloud is still setting up the brain. Sync starts by itself once the brain is ready, for about two minutes after this call. Call \`sync_folder\` again, or run \`${syncCommand(folder)}\`, to wait for it.`,
      };
    if (outcome.kind === 'progressing')
      return {
        result: 'syncing',
        ...pass,
        next: `Sync is still working, and keeps working for about two minutes after this call. Call \`sync_folder\` again, or run \`${syncCommand(folder)}\`, to wait for it.`,
      };
    const holder =
      outcome.code === 'locked' ? await deps.lockHolder(brain.projectUrl, folder) : null;
    const problem = state === null ? null : folderSyncRecordsProblem(state);
    const step =
      problem === null
        ? state?.pauseReason === null && state.safety?.holds.some(needsAppUpdate)
          ? updateStep(brain, folder)
          : blockedStep(outcome.code, brain, folder)
        : folderSyncRecordsText(
            folderSyncRecordsGuidance(problem, { brainUrl: brain.projectUrl, folder, cliCommand }),
          ).join('\n');
    const blocked: FolderSyncBlocked = {
      code: outcome.code,
      message:
        holder === null
          ? step
          : `Process ${holder.pid} holds the folder lock ${holder.lockPath}. ${step}`,
      ...(holder === null ? {} : { holderPid: holder.pid, lockPath: holder.lockPath }),
    };
    return { result: 'blocked', ...pass, blocked, next: blocked.message };
  };

  const settle = async (
    brain: SyncedBrain,
    folder: string,
    created: boolean,
    deadline: number,
    signal: AbortSignal,
  ): Promise<FolderSyncReport> => {
    const { outcome, state } = await settleFolderPass(manager, brain.projectUrl, {
      deadline,
      signal,
      now,
      ...(deps.quietMs === undefined ? {} : { quietMs: deps.quietMs }),
    });
    return report(outcome, state, brain, folder, created);
  };

  const linkedReport = (
    brain: SyncedBrain,
    folder: string,
    created: boolean,
  ): Promise<FolderSyncReport> => {
    const state = manager.syncPassState(brain.projectUrl);
    const outcome = state === null ? null : classifyFolderState(state);
    return report(
      outcome?.kind === 'blocked' ? outcome : { kind: 'progressing' },
      state,
      brain,
      folder,
      created,
    );
  };

  const consentRefusal = async (
    folder: string,
    uploadTo: string,
    owner: LocalBrainAt | Promise<LocalBrainAt>,
  ): Promise<FolderSyncRefusal> => {
    const [size, found] = await Promise.all([folderSize(folder), owner]);
    const localBrain = typeof found === 'string' ? undefined : localBrainNotice(found);
    return refused(
      'upload-consent-required',
      `The folder has ${folderContents(size)}. Files that ignore rules or size limits skip stay on this computer, and the others upload to ${uploadTo}. ${localBrain === undefined ? '' : `${localBrain} `}Uploading needs the user's consent: tell the user ${localBrain === undefined ? '' : 'about that local brain, '}the folder, the file count, the size and who can open and who can edit the files, ask, and only after a yes call again with uploadConsent.`,
      {
        folder,
        files: size.files,
        bytes: size.bytes,
        countComplete: size.complete,
        uploadTo,
        ...(localBrain === undefined ? {} : { localBrain }),
      },
    );
  };

  const retryOf = (
    qualifiedName: string,
    folder: string,
    uploadConsent: boolean,
  ): FolderSyncRetry => ({
    command: `${cliCommand} brains bind_folder --brain ${commandWord(qualifiedName)} --op.folder ${commandWord(folder)}${uploadConsent ? ' --op.uploadConsent' : ''}`,
    brain: qualifiedName,
    op: { kind: 'bind_folder', folder, uploadConsent },
  });

  const bindRefusal = (
    bound: Exclude<CloudFolderBindResult, CloudFolderLinkedResult>,
    folder: string,
    consentWithheld: boolean,
    branchesBlockedText: string | null,
  ): {
    readonly code: FolderSyncRefusalCode;
    readonly retryable: boolean;
    readonly message: string;
    readonly needsApproval?: boolean;
    readonly unreadable?: true;
  } => {
    if (consentWithheld)
      return {
        code: 'upload-consent-required',
        retryable: false,
        message: bound.message,
        needsApproval: true,
      };
    if (branchesBlockedText !== null)
      return { code: 'git-branches-required', retryable: false, message: branchesBlockedText };
    if (bound.reason === 'cancelled')
      return { code: 'git-branches-required', retryable: false, message: bound.message };
    if (bound.reason === 'error' && bound.advice !== undefined)
      return { ...ADVICE_CODES[bound.advice], message: bound.message };
    if (bound.reason === 'unavailable')
      return bound.message === ACCOUNT_CHANGED_REFUSAL.message
        ? {
            code: 'cloud-unavailable',
            retryable: true,
            message: bound.message,
            needsApproval: true,
          }
        : { code: signInCode, retryable: false, message: bound.message, needsApproval: true };
    return {
      code: PREFLIGHT_CODES[bound.reason],
      retryable: false,
      ...readRefusal(bound, folder),
    };
  };

  const bindAndSettle = (
    brain: SyncedBrain,
    folder: string,
    uploadConsent: (purpose: 'upload' | 'retry') => boolean,
    checkCreation: (() => Promise<FolderSyncReply | null>) | null,
    deadline: number,
    signal: AbortSignal,
    answerOnceLinked = false,
  ): Promise<FolderSyncReply> =>
    deps.syncing(async (): Promise<FolderSyncReply> => {
      const { opening } = await signedInTo(brain);
      const created = checkCreation !== null;
      const notLinked = async (reply: FolderSyncReply): Promise<FolderSyncReply> =>
        opening !== undefined && (await Promise.race([opening, null])) === 'gone'
          ? creationFailed(folder, created)
          : reply;
      const owner = answerOnceLinked ? 'none' : await manager.localBrainAt(folder);
      const stopped = created ? await checkCreation() : canceledBeforeLink(folder, signal);
      if (stopped !== null) return notLinked(stopped);
      let consentWithheld = false;
      let branchesBlockedText: string | null = null;
      const bound = await manager.bind(brain.projectUrl, brain.name, folder, {
        confirmSeedFolder: async () => {
          const given = uploadConsent('upload');
          consentWithheld = !given;
          return given;
        },
        chooseBranches: async ({ proposal }) => {
          const choice = unattendedBranches(proposal);
          if (choice.kind === 'blocked') branchesBlockedText = choice.message;
          return choice.kind === 'selections' ? choice.selections : null;
        },
      });
      if (!cloudFolderLinked(bound)) {
        const { retryable, ...failure } = bindRefusal(
          bound,
          folder,
          consentWithheld,
          branchesBlockedText,
        );
        if (!created) {
          if (failure.code === 'upload-consent-required')
            return consentRefusal(folder, brain.uploadTo, owner);
          return notLinked(
            refused(
              failure.code,
              failure.message,
              {
                folder,
                ...(bound.unsafeLocation === undefined
                  ? {}
                  : { unsafeLocation: bound.unsafeLocation }),
              },
              retryable,
            ),
          );
        }
        const retry = retryOf(
          brain.qualifiedName,
          folder,
          !failure.needsApproval && uploadConsent('retry'),
        );
        const consent =
          failure.code === 'upload-consent-required'
            ? (await consentRefusal(folder, brain.uploadTo, owner)).message
            : null;
        return notLinked({
          kind: 'report',
          report: {
            result: 'created-not-synced',
            created: true,
            brain: shownBrain(brain),
            folder,
            failure: { ...failure, message: consent ?? failure.message },
            retry,
            next:
              consent === null
                ? `The Cloud brain exists but the folder is not syncing with it. Fix what the failure names, then run \`${retry.command}\`, or call \`bind_folder\` with \`retry.brain\` and \`retry.op\`; it uses the same brain.`
                : `The Cloud brain exists, but the folder now holds files and nothing was uploaded. ${consent} Only if the user agrees, finish by running \`${retry.command} --op.uploadConsent\` or by calling \`bind_folder\` with \`retry.brain\` and \`retry.op\` with uploadConsent true; it uses the same brain.`,
          },
        });
      }
      if (answerOnceLinked)
        return { kind: 'report', report: await linkedReport(brain, bound.folder, created) };
      const reply = await settleOnceOpen(opening, brain, bound.folder, created, deadline, signal);
      if (reply.kind !== 'report' || typeof owner === 'string') return reply;
      return {
        kind: 'report',
        report: { ...reply.report, next: `${linkedLocalBrainNotice(owner)} ${reply.report.next}` },
      };
    });

  const signedInTo = async ({
    projectUrl,
    signIn,
  }: SyncedBrain): Promise<{ readonly opening: Promise<BrainSetupOutcome> | undefined }> => {
    if (signIn.kind === 'when-open')
      return { opening: deps.whenBrainOpens(projectUrl, signIn.accountId) };
    await deps.ensureCredential(projectUrl, signIn.accountId);
    return { opening: undefined };
  };

  const creationFailed = (folder: string, created: boolean): FolderSyncRefusal =>
    created
      ? refused('brain-create-failed', CREATION_FAILED_MESSAGE, { folder }, true)
      : refused(
          'brain-create-failed',
          `${CREATION_FAILED_MESSAGE} Call \`create_from_folder\` to make a new one.`,
          { folder },
        );

  const settleOnceOpen = async (
    opening: Promise<BrainSetupOutcome> | undefined,
    brain: SyncedBrain,
    folder: string,
    created: boolean,
    deadline: number,
    signal: AbortSignal,
  ): Promise<FolderSyncReply> => {
    const opened = opening === undefined ? 'ready' : await openedBy(opening, deadline, signal);
    if (opened === 'gone') return creationFailed(folder, created);
    return {
      kind: 'report',
      report:
        opened === 'waiting'
          ? await report(
              { kind: 'setting-up' },
              manager.syncPassState(brain.projectUrl),
              brain,
              folder,
              created,
            )
          : await settle(brain, folder, created, deadline, signal),
    };
  };

  const openedBy = async (
    opening: Promise<BrainSetupOutcome>,
    deadline: number,
    signal: AbortSignal,
  ): Promise<BrainSetupOutcome | 'waiting'> => {
    const answered = new AbortController();
    const waiting = sleep(Math.max(0, deadline - now()), 'waiting' as const, {
      signal: AbortSignal.any([signal, answered.signal]),
    }).catch(() => 'waiting' as const);
    try {
      return await Promise.race([opening, waiting]);
    } finally {
      answered.abort();
    }
  };

  const syncedBrain = (
    cloud: FolderSyncCloud,
    brain: CloudBrain,
    workspaceAlias: string,
  ): SyncedBrain | FolderSyncRefusal => {
    const qualifiedName = `${workspaceAlias}/${brain.alias}`;
    if (brain.projectUrl === null)
      return refused(
        'cloud-unavailable',
        'The Cloud brain has no address yet. Try again shortly.',
        {},
        true,
      );
    return {
      id: brain.id,
      name: brain.name,
      alias: brain.alias,
      qualifiedName,
      url: brain.url ?? brain.projectUrl,
      projectUrl: brain.projectUrl,
      uploadTo: existingBrain(qualifiedName, brain.audience),
      signIn:
        brain.status === 'pending' && cloud.accountId !== undefined
          ? { kind: 'when-open', accountId: cloud.accountId }
          : {
              kind: 'read-as',
              accountId: brain.status === 'ready' ? cloud.accountId : undefined,
            },
    };
  };

  const resolveFolder = (folder: string, cwd: string | undefined): string | FolderSyncRefusal =>
    agentFolderPath(folder, cwd, deps.home) ??
    refused(
      'folder-not-absolute',
      `The folder ${folder} is not an absolute path. Pass the full path to the folder.`,
    );

  const canceledBeforeLink = (folder: string, signal: AbortSignal): FolderSyncRefusal | null =>
    signal.aborted
      ? refused(
          'cloud-unavailable',
          'The call was canceled before the folder could be read, so nothing was made or synced. Call again to retry.',
          { folder },
          true,
        )
      : null;

  const canceledBeforeAnswer = async (
    folder: string,
    signal: AbortSignal,
  ): Promise<FolderSyncRefusal | null> => {
    await manager.folderAnswered(folder, signal);
    return canceledBeforeLink(folder, signal);
  };

  const checkedFolder = async (
    folder: string,
    cwd: string | undefined,
    signal: AbortSignal,
  ): Promise<Extract<FolderPreflight, { ok: true }> | FolderSyncRefusal> => {
    const path = resolveFolder(folder, cwd);
    if (typeof path !== 'string') return path;
    const canceled = await canceledBeforeAnswer(path, signal);
    if (canceled !== null) return canceled;
    const checked = await manager.preflightFolder(path);
    if (checked.ok) return checked;
    const { message, ...unreadable } = readRefusal(checked, path);
    return refused(PREFLIGHT_CODES[checked.reason], message, {
      folder: path,
      ...unreadable,
      ...(checked.unsafeLocation === undefined ? {} : { unsafeLocation: checked.unsafeLocation }),
    });
  };

  const waitForBrain = async (
    cloud: FolderSyncCloud,
    accepted: { readonly brainId: string },
    deadline: number,
    signal: AbortSignal,
  ): Promise<
    | { readonly kind: 'ready'; readonly brain: CloudBrain }
    | { readonly kind: 'failed'; readonly message: string }
    | { readonly kind: 'refused'; readonly refusal: CloudRefusal }
    | {
        readonly kind: 'pending';
        readonly brain: CloudBrain | null;
        readonly lastRefusal: CloudRefusal | null;
      }
  > => {
    const startedAt = now();
    let described: CloudBrain | null = null;
    for (;;) {
      const brain = await cloud.brain(accepted.brainId);
      if (brain.kind === 'refused' && !brain.retryable) return { kind: 'refused', refusal: brain };
      if (brain.kind === 'answered') {
        if (brain.value.status === 'failed')
          return { kind: 'failed', message: CREATION_FAILED_MESSAGE };
        if (brain.value.status !== 'pending' && brain.value.projectUrl !== null)
          return { kind: 'ready', brain: brain.value };
        described = brain.value;
      }
      const asked = brain.kind === 'refused' ? (brain.retryAfterMs ?? 0) : 0;
      const delay = Math.max(pollMs(now() - startedAt), asked);
      if (now() + delay > deadline || signal.aborted)
        return {
          kind: 'pending',
          brain: described,
          lastRefusal: brain.kind === 'refused' ? brain : null,
        };
      await sleep(delay, undefined, { signal }).catch(() => undefined);
    }
  };

  const recordedDestination = (origin: string, folder: string) => {
    const recorded = deps.pending().destination(folder);
    return recorded !== null && recorded.origin === origin ? recorded : null;
  };

  const approvalWorkspace = (recorded: FolderUploadDestination | null) =>
    recorded?.question?.workspaceId ?? recorded?.workspaceId;

  const recordDestination = (
    origin: string,
    folder: string,
    workspaceId: string,
    change: Partial<
      Pick<FolderUploadDestination, 'nameRequired' | 'question' | 'namedBrains'>
    > = {},
  ): string => {
    const recorded = recordedDestination(origin, folder);
    const asked = randomUUID();
    deps.pending().setDestination({
      folder,
      origin,
      workspaceId,
      nameRequired: change.nameRequired ?? recorded?.nameRequired ?? false,
      asked,
      question: change.question ?? recorded?.question,
      namedBrains: change.namedBrains ?? recorded?.namedBrains,
    });
    return asked;
  };

  const lastAsked = (origin: string, folder: string) =>
    recordedDestination(origin, folder)?.asked ?? null;

  const recordDestinationIfUnmoved = (
    origin: string,
    folder: string,
    askedBefore: string | null,
    workspaceId: string,
    nameRequired?: boolean,
  ): string | null =>
    lastAsked(origin, folder) === askedBefore
      ? recordDestination(origin, folder, workspaceId, { nameRequired })
      : askedBefore;

  const askedAboutAnother = (
    origin: string,
    folder: string,
    request: CreateFolderRequest,
    workspaceId: string,
  ) =>
    request.uploadConsent &&
    request.workspaceId === undefined &&
    (approvalWorkspace(recordedDestination(origin, folder)) ?? workspaceId) !== workspaceId;

  const dropOwned = (record: PendingFolderBrain) => {
    if (deps.pending().get(record.folder)?.idempotencyKey === record.idempotencyKey)
      deps.pending().drop(record.folder);
  };

  const ASK_WHICH =
    'Ask the user which workspace to use instead, then call again with its ID as workspaceId; for a folder with files, set uploadConsent only after the user agrees to upload it to that workspace.';

  const CHOOSE_AGAIN = `Nothing was uploaded there. ${ASK_WHICH}`;

  const DESTINATION_GONE = `The workspace this folder was going to is no longer available. ${CHOOSE_AGAIN}`;

  const listedChoices = async (
    cloud: FolderSyncCloud,
    refusal: FolderSyncRefusal,
    lost: string,
    signal?: AbortSignal,
    noneCanHold: string = sentence(refusal.message),
  ): Promise<FolderSyncRefusal> => {
    if (signal?.aborted) return { ...refusal, message: lost };
    const listed = await cloud.workspaces().catch(
      (): CloudRefusal => ({
        kind: 'refused',
        code: 'cloud-unavailable',
        message: '',
        sent: 'not-applied',
        retryable: true,
      }),
    );
    if (listed.kind === 'refused')
      return {
        ...refusal,
        message: `${lost} ${
          isSignInRefusal(listed.code)
            ? 'Sign in again to see the workspaces this account can use.'
            : 'The workspaces this account can use could not be listed right now; call again shortly to see them.'
        }`,
      };
    const workspaces = listed.value
      .filter((workspace) => workspace.canCreateBrains)
      .map((workspace) => ({ id: workspace.id, name: workspace.name }));
    return workspaces.length === 0
      ? {
          ...refusal,
          message: `${noneCanHold} No other workspace this account belongs to can hold a new brain.`,
        }
      : { ...refusal, message: lost, workspaces };
  };

  const withWorkspaceChoices = async (
    cloud: FolderSyncCloud,
    refusal: FolderSyncRefusal,
    folder: string,
    workspaceId: string,
    askedBefore: string | null,
    signal?: AbortSignal,
  ): Promise<FolderSyncRefusal> => {
    if (refusal.code !== 'workspace-required') return refusal;
    recordDestinationIfUnmoved(cloud.origin, folder, askedBefore, workspaceId, true);
    return listedChoices(cloud, refusal, `${sentence(refusal.message)} ${CHOOSE_AGAIN}`, signal);
  };

  const workspaceFor = async (
    cloud: FolderSyncCloud,
    requested: string | undefined,
    folder: string,
    consented: boolean,
    finishing = false,
  ): Promise<CloudWorkspace | FolderSyncRefusal> => {
    const listed = await cloud.workspaces();
    if (listed.kind === 'refused') return cloudRefused(listed);
    const able = listed.value.filter(
      (workspace) =>
        workspace.canCreateBrains ||
        (finishing && workspace.id === requested && workspace.atBrainLimit === true),
    );
    const candidates = able.map((workspace) => ({ id: workspace.id, name: workspace.name }));
    const recorded = recordedDestination(cloud.origin, folder);
    if (requested === undefined && recorded?.nameRequired === true)
      return refused('workspace-required', DESTINATION_GONE, { workspaces: candidates });
    if (requested !== undefined) {
      const named = able.find(
        (workspace) => workspace.id === requested || workspace.alias === requested,
      );
      if (named !== undefined) return named;
      return refused(
        'workspace-required',
        `No workspace named ${requested} can hold a new brain for this account. Pass one of the listed workspaces as workspaceId.`,
        { workspaces: candidates },
      );
    }
    const only = able.length === 1 ? able[0] : undefined;
    if (only !== undefined && consented && (approvalWorkspace(recorded) ?? only.id) !== only.id)
      return refused('workspace-required', DESTINATION_GONE, { workspaces: candidates });
    if (only !== undefined) return only;
    return refused(
      'workspace-required',
      able.length === 0
        ? 'No workspace this account belongs to can hold a new brain.'
        : 'More than one workspace can hold the brain. Ask the user which, then pass its ID as workspaceId.',
      { workspaces: candidates },
    );
  };

  const asksForRecorded = (
    recorded: Pick<PendingFolderBrain, 'workspaceId' | 'workspaceAlias' | 'name'> & {
      readonly alias?: string;
    },
    request: CreateFolderRequest,
  ) =>
    (request.workspaceId === undefined ||
      request.workspaceId === recorded.workspaceId ||
      request.workspaceId === recorded.workspaceAlias) &&
    (request.name === undefined || request.name === recorded.name) &&
    (request.alias === undefined || request.alias === recorded.alias);

  const recordedBrain = async (
    cloud: FolderSyncCloud,
    brainId: string,
  ): Promise<CloudBrain | 'gone' | 'failed' | FolderSyncRefusal> => {
    if (
      deps
        .bindings()
        .some((binding) => parseCloudBrainUrl(binding.projectUrl)?.projectId === brainId)
    )
      return 'gone';
    const brain = await cloud.brain(brainId);
    if (brain.kind === 'answered') return brain.value.status === 'failed' ? 'failed' : brain.value;
    if (brain.code === 'cloud-brain-required') return 'gone';
    return cloudRefused(brain);
  };

  const describedBrain = (brainId: string, brain: CloudBrain | null) =>
    brain === null ? brainId : `${brain.workspaceAlias}/${brain.alias}, named ${brain.name},`;

  const linkInstructions = (folder: string, brainId: string) =>
    `Wait until the brain is ready. Check its workspace, who can open it and who can edit it. If the brain and folder both have files, choose an empty folder instead. If at least one is empty, call \`bind_folder\` with brain ${brainId} and folder ${folder}, or run \`${retryOf(brainId, folder, false).command}\`.`;

  const existingBrainRefusal = (folder: string, brainId: string): FolderSyncRefusal =>
    refused(
      'invalid-arguments',
      `This folder already has a Cloud brain that this call cannot finish. ${linkInstructions(folder, brainId)}`,
      { folder },
    );

  const lostBrainRefusal = (
    origin: string,
    folder: string,
    request: CreateFolderRequest,
    standing: PendingFolderBrain | null,
    brain: CloudBrain | null,
  ): FolderSyncRefusal | null => {
    const lost = recordedDestination(origin, folder)?.namedBrains?.find(
      (named) => named.brainId !== standing?.brainId && asksForRecorded(named, request),
    );
    if (lost === undefined) return null;
    const gone =
      'This call could be an answer about uploading the folder to a Cloud brain that an earlier call made and this call cannot finish, so nothing was uploaded.';
    const another =
      'To make another brain from this folder, call again without uploadConsent and with a different name or alias, then ask the user about that brain.';
    if (standing === null) return refused('cloud-brain-required', `${gone} ${another}`, { folder });
    if (standing.brainId === null)
      return refused(
        'cloud-brain-required',
        `${gone} A later call may also have made an empty brain from this folder, which Cloud has not confirmed. List the user's brains first and, if it is there, sync the folder with it by calling \`bind_folder\` instead of making another. ${another}`,
        { folder },
      );
    return refused(
      'invalid-arguments',
      `${gone} A later call made the brain ${describedBrain(standing.brainId, brain)} from this folder. ${linkInstructions(folder, standing.brainId)}`,
      { folder },
    );
  };

  const namesDestination = (request: CreateFolderRequest) =>
    request.workspaceId !== undefined || request.name !== undefined || request.alias !== undefined;

  const askedElsewhereRefusal = (
    cloud: FolderSyncCloud,
    recorded: PendingFolderBrain,
    brain: CloudBrain | null,
    elsewhere: string,
    signal?: AbortSignal,
  ): Promise<FolderSyncRefusal> => {
    const refusal = refused('workspace-required', elsewhere);
    if (recorded.brainId === null)
      return listedChoices(cloud, refusal, `${elsewhere} ${ASK_WHICH}`, signal);
    const made = brain === null ? recorded.brainId : `${brain.workspaceAlias}/${brain.alias}`;
    const finish = `${elsewhere} Cloud already made the brain ${describedBrain(recorded.brainId, brain)} from this folder. To finish it, call again with ${recorded.workspaceId} as workspaceId, setting uploadConsent only after the user agrees to upload the folder there.`;
    return listedChoices(
      cloud,
      refusal,
      `${finish} For another workspace, ask the user to delete ${made} in OpenKnowledge Cloud first, then call again with that workspace's ID as workspaceId, setting uploadConsent only after the user agrees to upload the folder to that workspace.`,
      signal,
      finish,
    );
  };

  const askedMeanwhileRefusal = (cloud: FolderSyncCloud): Promise<FolderSyncRefusal> => {
    const askedMeanwhile =
      'While this call was preparing the brain, the user was asked about uploading this folder to another workspace, so nothing was uploaded.';
    return listedChoices(
      cloud,
      refused('workspace-required', askedMeanwhile),
      `${askedMeanwhile} ${ASK_WHICH}`,
    );
  };

  const replayed = async (
    cloud: FolderSyncCloud,
    recorded: PendingFolderBrain,
    brain: CloudBrain | null,
    request: CreateFolderRequest,
  ): Promise<
    { readonly record: PendingFolderBrain; readonly fromEarlierCall: true } | FolderSyncRefusal
  > => {
    if (!askedAboutAnother(recorded.origin, recorded.folder, request, recorded.workspaceId)) {
      if (recorded.workspaceKind === undefined && recorded.brainId !== null) {
        const workspace = await workspaceFor(
          cloud,
          recorded.workspaceId,
          recorded.folder,
          false,
          true,
        );
        if (workspace.kind === 'refused') return workspace;
        return { record: { ...recorded, workspaceKind: workspace.kind }, fromEarlierCall: true };
      }
      return { record: recorded, fromEarlierCall: true };
    }
    return askedElsewhereRefusal(
      cloud,
      recorded,
      brain,
      `An earlier call started making a brain from this folder in ${recorded.workspaceAlias}, but the user was last asked about uploading it to another workspace, so nothing was uploaded.`,
    );
  };

  const expiredApproval = (folder: string) =>
    refused(
      'cloud-brain-required',
      'This upload approval no longer matches the folder, account or destination. Nothing was uploaded. Call create_from_folder without approvalId or uploadConsent and ask the user again.',
      { folder, approvalExpired: true },
    );

  const pendingUnchanged = (folder: string, before: PendingFolderBrain | null) => {
    const current = deps.pending().get(folder);
    return (
      current?.idempotencyKey === before?.idempotencyKey && current?.brainId === before?.brainId
    );
  };

  type WorkspaceCheck = Promise<'unchanged' | 'changed' | FolderSyncRefusal>;

  interface ReservedBrain {
    readonly record: PendingFolderBrain;
    readonly fromEarlierCall: boolean;
    readonly checkedBesideCreate?: {
      readonly first: WorkspaceCheck;
      readonly again: () => WorkspaceCheck;
    };
  }

  const pendingRecord = async (
    cloud: FolderSyncCloud,
    folder: string,
    request: CreateFolderRequest,
    askedBefore: string | null,
    approval: FolderApproval | undefined,
  ): Promise<ReservedBrain | FolderSyncRefusal> => {
    const stored = deps.pending().get(folder);
    const recorded = stored?.origin === cloud.origin ? stored : null;
    const brain =
      recorded === null || recorded.brainId === null
        ? null
        : await recordedBrain(cloud, recorded.brainId);
    if (brain !== null && typeof brain === 'object' && 'kind' in brain) return brain;
    const unfinished = brain === 'gone' || brain === 'failed' ? null : recorded;
    const current = brain === 'gone' || brain === 'failed' ? null : brain;
    if (approval !== undefined) {
      if (approval.brainId !== null && approval.brainId !== unfinished?.brainId)
        return expiredApproval(folder);
      if (recorded?.idempotencyKey === approval.idempotencyKey && !unfinished)
        return expiredApproval(folder);
      if (
        stored &&
        stored.idempotencyKey !== approval.idempotencyKey &&
        stored.idempotencyKey !== approval.replacesKey
      )
        return expiredApproval(folder);
    }
    const lost = request.uploadConsent
      ? lostBrainRefusal(cloud.origin, folder, request, unfinished, current)
      : null;
    if (lost !== null) return lost;
    if (unfinished !== null && asksForRecorded(unfinished, request)) {
      if (approval && unfinished.idempotencyKey !== approval.idempotencyKey)
        return expiredApproval(folder);
      return replayed(cloud, unfinished, current, request);
    }
    if (recorded !== null && brain === 'failed' && !namesDestination(request))
      return refused(
        'brain-create-failed',
        `The Cloud brain ${recorded.workspaceAlias}/${recorded.alias} that an earlier call started making from this folder failed and was not made. To make a new brain from this folder, call again with its workspaceId, name or alias.`,
        { folder },
      );
    if (current !== null)
      return refused(
        'invalid-arguments',
        `This folder is already being made into the Cloud brain ${current.workspaceAlias}/${current.alias}, named ${current.name}. Call again without name, alias and workspaceId to finish that brain. For a different brain, ask the user to delete ${current.workspaceAlias}/${current.alias} in OpenKnowledge Cloud first, then call again.`,
        { folder },
      );
    if (recorded !== null && !approval) dropOwned(recorded);
    const name = request.name ?? basename(folder).trim();
    const reserve = (
      workspace: Pick<PendingFolderBrain, 'workspaceId' | 'workspaceAlias' | 'workspaceKind'>,
      alias: string,
    ): PendingFolderBrain => {
      const record: PendingFolderBrain = {
        folder,
        origin: cloud.origin,
        ...workspace,
        name,
        alias,
        idempotencyKey: approval?.idempotencyKey ?? randomUUID(),
        brainId: null,
      };
      deps.pending().put(record);
      return record;
    };
    const approvedAlias = request.alias ?? approval?.freeAlias;
    if (approval && approvedAlias !== undefined && request.workspaceId !== undefined) {
      const { workspaceId } = request;
      const { workspaceAlias, workspaceKind } = approval;
      const check = async (): WorkspaceCheck => {
        const workspace = await workspaceFor(
          cloud,
          workspaceId,
          folder,
          request.uploadConsent,
          true,
        );
        if (workspace.kind === 'refused') return workspace;
        return workspace.kind === workspaceKind ? 'unchanged' : 'changed';
      };
      const first = check();
      first.catch(() => undefined);
      return {
        record: reserve({ workspaceId, workspaceAlias, workspaceKind }, approvedAlias),
        fromEarlierCall: false,
        checkedBesideCreate: { first, again: check },
      };
    }
    const previewed =
      request.alias === undefined && request.workspaceId !== undefined
        ? cloud.previewAlias(request.workspaceId, name)
        : null;
    previewed?.catch(() => undefined);
    const workspace = await workspaceFor(cloud, request.workspaceId, folder, request.uploadConsent);
    if (workspace.kind === 'refused') return workspace;
    if (approval && workspace.kind !== approval.workspaceKind) return expiredApproval(folder);
    let alias = request.alias;
    if (alias === undefined) {
      const preview = await (previewed !== null && workspace.id === request.workspaceId
        ? previewed
        : cloud.previewAlias(workspace.id, name));
      if (preview.kind === 'refused')
        return withWorkspaceChoices(
          cloud,
          cloudRefused(preview),
          folder,
          workspace.id,
          askedBefore,
        );
      if (askedAboutAnother(cloud.origin, folder, request, workspace.id))
        return askedMeanwhileRefusal(cloud);
      alias = preview.value;
    }
    if (
      approval &&
      (lastAsked(cloud.origin, folder) !== askedBefore || !pendingUnchanged(folder, stored))
    )
      return expiredApproval(folder);
    return {
      record: reserve(
        {
          workspaceId: workspace.id,
          workspaceAlias: workspace.alias,
          workspaceKind: workspace.kind,
        },
        alias,
      ),
      fromEarlierCall: false,
    };
  };

  interface UploadDestination {
    readonly workspace: CloudWorkspace;
    readonly pending: PendingFolderBrain | null;
    readonly uploadTo: string;
  }

  const uploadDestination = async (
    cloud: FolderSyncCloud,
    folder: string,
    request: CreateFolderRequest,
    recorded: PendingFolderBrain | null,
  ): Promise<UploadDestination | FolderSyncRefusal> => {
    const unfinished =
      recorded !== null && recorded.origin === cloud.origin && asksForRecorded(recorded, request)
        ? recorded
        : null;
    const requested = unfinished?.workspaceId ?? request.workspaceId;
    if (unfinished !== null && unfinished.brainId !== null) {
      const workspace = await workspaceFor(cloud, requested, folder, false, true);
      if (workspace.kind === 'refused') return workspace;
      const brain = await recordedBrain(cloud, unfinished.brainId);
      if (typeof brain === 'object') {
        if ('kind' in brain) return brain;
        const lost = lostBrainRefusal(cloud.origin, folder, request, unfinished, brain);
        if (lost !== null) return lost;
        if (!finishableIn(workspace, brain)) return existingBrainRefusal(folder, brain.id);
        return {
          workspace,
          pending: unfinished,
          uploadTo: existingBrain(`${workspace.alias}/${brain.alias}`, brain.audience),
        };
      }
    }
    const unconfirmed =
      recorded?.origin === cloud.origin && recorded.brainId === null ? recorded : null;
    const lost = lostBrainRefusal(cloud.origin, folder, request, unconfirmed, null);
    if (lost !== null) return lost;
    const workspace = await workspaceFor(cloud, requested, folder, false);
    if (workspace.kind === 'refused') return workspace;
    return {
      workspace,
      pending: unconfirmed && asksForRecorded(unconfirmed, request) ? unconfirmed : null,
      uploadTo: newBrainIn(workspace),
    };
  };

  const askToUpload = async (
    cloud: FolderSyncCloud,
    folder: string,
    request: CreateFolderRequest,
    signal: AbortSignal,
  ): Promise<FolderSyncRefusal> => {
    const questionBefore = recordedDestination(cloud.origin, folder)?.question?.id;
    const before = deps.pending().get(folder);
    const requestedName = request.name ?? basename(folder).trim();
    const findingFreeAlias =
      request.alias === undefined && request.workspaceId !== undefined
        ? cloud.previewAlias(request.workspaceId, requestedName).catch(() => null)
        : null;
    const destination = await uploadDestination(cloud, folder, request, before);
    if ('kind' in destination) return destination;
    const { workspace, pending, uploadTo } = destination;
    const workspaceId = workspace.id;
    if (!cloud.accountId)
      return refused(signInCode, 'Sign in again to confirm which account will upload the folder.');
    const [question, free] = await Promise.all([
      consentRefusal(folder, uploadTo, manager.localBrainAt(folder)),
      pending === null && workspaceId === request.workspaceId ? findingFreeAlias : null,
    ]);
    if (signal.aborted)
      return refused(
        'cloud-unavailable',
        'The call was canceled before the user could be asked, so nothing was uploaded. Call again to ask.',
        { folder },
        true,
      );
    const recorded = recordedDestination(cloud.origin, folder);
    const latest = recorded?.question;
    if (latest !== undefined && latest.id !== questionBefore && latest.workspaceId !== workspaceId)
      return askedMeanwhileRefusal(cloud);
    if (!pendingUnchanged(folder, before))
      return refused(
        'cloud-unavailable',
        'Setup changed while checking this folder. Call again to see the current destination.',
        { folder },
        true,
      );
    const approvalId = randomUUID();
    recordDestination(cloud.origin, folder, workspaceId, {
      question: {
        id: approvalId,
        workspaceId,
        approval: {
          accountId: cloud.accountId,
          workspaceAlias: workspace.alias,
          workspaceKind: workspace.kind,
          name: pending?.name ?? requestedName,
          alias: pending?.alias ?? request.alias,
          ...(free?.kind === 'answered' ? { freeAlias: free.value } : {}),
          idempotencyKey: pending?.idempotencyKey ?? randomUUID(),
          replacesKey: pending === null ? before?.idempotencyKey : undefined,
          brainId: pending?.brainId ?? null,
        },
      },
      ...(pending === null || pending.brainId === null
        ? {}
        : {
            namedBrains: [
              ...(recorded?.namedBrains ?? []).filter((brain) => brain.brainId !== pending.brainId),
              {
                brainId: pending.brainId,
                workspaceId: pending.workspaceId,
                workspaceAlias: pending.workspaceAlias,
                name: pending.name,
                alias: pending.alias,
              },
            ],
          }),
    });
    return {
      ...question,
      approvalId,
      message: `${question.message} Include this approvalId with the confirmation.`,
    };
  };

  const isSignInRefusal = (code: FolderSyncRefusalCode) =>
    code === 'cloud-sign-in-required' || code === 'cloud-cli-sign-in-required';

  const createRefused = (
    refusal: CloudRefusal,
    record: PendingFolderBrain,
    fromEarlierCall: boolean,
    uploadConsent: boolean,
  ): FolderSyncRefusal => {
    const { folder } = record;
    if (!fromEarlierCall) {
      if (refusal.sent === 'not-applied') dropOwned(record);
      return cloudRefused(refusal, { folder });
    }
    if (refusal.retryable || isSignInRefusal(refusal.code) || refusal.code === 'workspace-required')
      return cloudRefused(refusal, { folder });
    const made = `${record.workspaceAlias}/${record.alias}`;
    const brain = record.brainId ?? made;
    if (refusal.code === 'client-outdated')
      return refused(
        refusal.code,
        `${sentence(refusal.message)} ${record.brainId === null ? `An earlier call from this folder may already have made the brain ${made}` : `The brain ${brain}, which an earlier call made from this folder, exists`}. After the update, call again with the same arguments: that call finishes this brain instead of making another.`,
        { folder },
      );
    if (refusal.sent === 'unknown')
      return refused(
        refusal.code,
        `${sentence(refusal.message)} ${record.brainId === null ? `Cloud may still have made the brain ${made} from this folder, so the next call resends the same request and finishes that brain if it exists.` : `The brain ${brain}, which an earlier call made from this folder, exists. The next call resends the same request and finishes it.`}`,
        { folder },
      );
    const bindRoute = (consent: boolean) =>
      `call \`bind_folder\` with brain ${brain}, folder ${folder}${consent ? ' and uploadConsent true' : ''}, or run \`${retryOf(brain, folder, consent).command}\``;
    if (record.brainId !== null) {
      if (refusal.code === 'cloud-brain-required') {
        dropOwned(record);
        return refused(
          refusal.code,
          `${sentence(refusal.message)} The brain ${brain}, which an earlier call made from this folder, is gone, so the next call makes a new one.`,
          { folder },
        );
      }
      return refused(
        refusal.code,
        `${sentence(refusal.message)} The brain ${brain}, which an earlier call made from this folder, exists. To sync the folder with it, ${bindRoute(uploadConsent)}.`,
        { folder },
      );
    }
    dropOwned(record);
    if (refusal.code === 'alias-taken')
      return refused(
        refusal.code,
        `${sentence(refusal.message)} No brain was made from this folder. Call again without alias to take a free one, or pass another alias.`,
        { folder },
      );
    return refused(
      refusal.code,
      `${sentence(refusal.message)} An earlier call from this folder may already have made the brain ${made} before this answer. If listing brains shows it, ${bindRoute(false)}; otherwise fix what the message names and call again.`,
      { folder },
    );
  };

  const resolveApproval = (cloud: FolderSyncCloud, folder: string, input: CreateFolderRequest) => {
    const { approvalId } = input;
    if (approvalId === undefined)
      return { request: input, approval: undefined, approvalCurrent: () => true };
    const currentQuestion = () => recordedDestination(cloud.origin, folder)?.question;
    const question = currentQuestion();
    const approval = question?.approval;
    if (
      !input.uploadConsent ||
      question?.id !== approvalId ||
      !approval ||
      cloud.accountId !== approval.accountId
    )
      return expiredApproval(folder);

    const stored = deps.pending().get(folder);
    const alias =
      stored?.idempotencyKey === approval.idempotencyKey ? stored.alias : approval.alias;
    const target = { ...approval, workspaceId: question.workspaceId, alias };
    if (!asksForRecorded(target, input)) return expiredApproval(folder);
    return {
      request: { ...input, workspaceId: target.workspaceId, name: target.name, alias },
      approval,
      approvalCurrent: () => {
        const latest = currentQuestion();
        return (
          latest?.id === approvalId && latest.approval?.idempotencyKey === approval.idempotencyKey
        );
      },
    };
  };

  const createFromFolder = async (
    input: CreateFolderRequest,
    signal: AbortSignal,
  ): Promise<FolderSyncReply> => {
    const checked = await checkedFolder(input.folder, input.cwd, signal);
    if ('kind' in checked) return checked;
    const deadline = now() + input.waitMs;
    const { folder } = checked;
    const isAskedByTheApp = input.answerOnceLinked;
    const held = isAskedByTheApp ? localBrainRefusal(await manager.localBrainAt(folder)) : null;
    if (held !== null) {
      const { code, message, retryable } = bindRefusal(held, folder, false, null);
      return refused(code, message, { folder }, retryable);
    }
    const branches = unattendedBranches(await manager.branchProposal(folder));
    if (branches.kind === 'blocked')
      return refused('git-branches-required', `${branches.message} No Cloud brain was created.`, {
        folder,
      });
    const cloud = await deps.cloud();
    if ('kind' in cloud) return cloud;
    const resolved = resolveApproval(cloud, folder, input);
    if ('kind' in resolved) return resolved;
    const { request, approval, approvalCurrent } = resolved;
    const { approvalId } = request;
    if (checked.populated && !request.uploadConsent)
      return askToUpload(cloud, folder, request, signal);
    const askedBefore = lastAsked(cloud.origin, folder);
    const pendingBrain = await pendingRecord(cloud, folder, request, askedBefore, approval);
    if ('kind' in pendingBrain) return pendingBrain;
    const { fromEarlierCall, checkedBesideCreate } = pendingBrain;
    let { record } = pendingBrain;
    if (!approvalCurrent()) return expiredApproval(folder);
    const asked = request.uploadConsent
      ? recordDestinationIfUnmoved(cloud.origin, folder, askedBefore, record.workspaceId)
      : askedBefore;
    const create = ({ workspaceId, name, alias, idempotencyKey }: PendingFolderBrain) =>
      cloud.createBrain({ workspaceId, name, alias, idempotencyKey });
    let accepted = await create(record);
    if (
      accepted.kind === 'refused' &&
      accepted.code === 'alias-taken' &&
      request.alias === undefined &&
      approval?.freeAlias === record.alias
    ) {
      const free = await cloud.previewAlias(record.workspaceId, record.name);
      if (
        free.kind === 'answered' &&
        deps.pending().get(folder)?.idempotencyKey === record.idempotencyKey
      ) {
        record = { ...record, alias: free.value };
        deps.pending().put(record);
        accepted = await create(record);
      }
    }
    const lostApproval = () => {
      if (!request.uploadConsent) return null;
      const current = deps.pending().get(folder);
      const replacement =
        current?.origin === cloud.origin && current.idempotencyKey !== record.idempotencyKey
          ? current
          : null;
      return lostBrainRefusal(cloud.origin, folder, request, replacement, null);
    };
    if (accepted.kind === 'refused') {
      const brain =
        accepted.code === 'brain-create-failed' && record.brainId !== null
          ? await recordedBrain(cloud, record.brainId)
          : null;
      if (brain !== null && typeof brain === 'object') {
        if ('kind' in brain) return { ...brain, folder };
        return existingBrainRefusal(folder, brain.id);
      }
      const refusal = createRefused(
        brain === 'gone' || brain === 'failed'
          ? { ...accepted, code: 'cloud-brain-required' }
          : accepted,
        record,
        fromEarlierCall,
        request.uploadConsent && approvalId === undefined && brain === null,
      );
      return (
        (refusal.code === 'cloud-brain-required' ? lostApproval() : null) ??
        withWorkspaceChoices(cloud, refusal, record.folder, record.workspaceId, asked, signal)
      );
    }
    if (
      approval !== undefined &&
      record.brainId !== null &&
      accepted.value.brainId !== record.brainId
    )
      return expiredApproval(folder);
    if (request.uploadConsent)
      recordDestinationIfUnmoved(cloud.origin, folder, asked, record.workspaceId, false);
    const { failed, settingUp } = accepted.value;
    const made = { ...record, brainId: accepted.value.brainId };
    if (
      failed === undefined &&
      deps.pending().get(folder)?.idempotencyKey === record.idempotencyKey
    )
      deps.pending().put(made);
    let workspaceCheck = await checkedBesideCreate?.first;
    if (typeof workspaceCheck === 'object' && workspaceCheck.retryable)
      workspaceCheck = await checkedBesideCreate?.again();
    const usable =
      failed !== undefined
        ? ({ kind: 'failed', message: CREATION_FAILED_MESSAGE } as const)
        : settingUp !== undefined && cloud.accountId !== undefined
          ? ({ kind: 'ready', brain: settingUp } as const)
          : await waitForBrain(cloud, accepted.value, deadline, signal);
    if (usable.kind === 'failed') {
      dropOwned(record);
      return lostApproval() ?? refused('brain-create-failed', usable.message, { folder }, true);
    }
    if (usable.kind === 'refused') {
      if (usable.refusal.code === 'cloud-brain-required') {
        dropOwned(record);
        return (
          lostApproval() ??
          refused(
            'cloud-brain-required',
            'The Cloud brain this folder was being made into is gone, so nothing was synced. Call again to make a new one.',
            { folder },
            true,
          )
        );
      }
      return cloudRefused(usable.refusal, { folder });
    }
    const stillAsked = () => !askedAboutAnother(cloud.origin, folder, request, record.workspaceId);
    if (!stillAsked())
      return askedElsewhereRefusal(
        cloud,
        made,
        usable.brain,
        'While this call was making the brain, the user was asked about uploading this folder to another workspace, so nothing was uploaded.',
        signal,
      );
    const stillPending = () => deps.pending().get(folder)?.idempotencyKey === record.idempotencyKey;
    const createdNotSynced = (
      failure: Extract<FolderSyncReport, { result: 'created-not-synced' }>['failure'],
      retry: FolderSyncRetry,
      next: string,
    ): FolderSyncReply => {
      return {
        kind: 'report',
        report: {
          result: 'created-not-synced',
          created: true,
          brain: {
            id: accepted.value.brainId,
            name: record.name,
            alias: record.alias,
            qualifiedName: `${record.workspaceAlias}/${record.alias}`,
            url: cloud.origin,
          },
          folder,
          failure,
          retry,
          next,
        },
      };
    };
    const askAgain = (accountError?: FolderSyncRefusal) =>
      createdNotSynced(
        accountError
          ? { code: accountError.code, message: accountError.message, needsApproval: true }
          : {
              code: 'upload-consent-required',
              needsApproval: true,
              message:
                'Cloud accepted the brain, but the upload approval is no longer current. Nothing was uploaded.',
            },
        retryOf(made.brainId, folder, false),
        `${accountError ? sentence(accountError.message) : 'Check the account.'} Get fresh consent before uploading. ${linkInstructions(folder, made.brainId)}`,
      );
    const checkCreation = () => {
      if (!approvalCurrent()) return askAgain();
      return stillPending()
        ? null
        : (lostApproval() ?? existingBrainRefusal(folder, accepted.value.brainId));
    };
    const late = checkCreation();
    if (late !== null) return late;
    if (workspaceCheck === 'changed') return askAgain();
    if (typeof workspaceCheck === 'object') return askAgain(workspaceCheck);
    if (usable.kind === 'pending') {
      const op = {
        kind: 'create_from_folder' as const,
        folder,
        name: record.name,
        alias: record.alias,
        workspaceId: record.workspaceId,
        uploadConsent: request.uploadConsent,
        ...(approvalId === undefined ? {} : { approvalId }),
      };
      const command = `${cliCommand} brains create_from_folder --op.folder ${commandWord(folder)} --op.workspaceId ${commandWord(record.workspaceId)} --op.name ${commandWord(record.name)} --op.alias ${commandWord(record.alias)}${request.uploadConsent ? ' --op.uploadConsent' : ''}${approvalId === undefined ? '' : ` --op.approvalId ${commandWord(approvalId)}`}`;
      return createdNotSynced(
        usable.lastRefusal === null
          ? { code: 'brain-not-ready', message: 'Cloud is still preparing the brain.' }
          : { code: usable.lastRefusal.code, message: usable.lastRefusal.message },
        { command, op },
        `${
          usable.lastRefusal === null
            ? 'Cloud is still preparing the brain.'
            : `Cloud could not be read while the brain was being made: ${sentence(usable.lastRefusal.message)}`
        } Shortly, call \`create_from_folder\` again with \`retry.op\`, or run \`${command}\`; either finishes the same brain.`,
      );
    }
    if (!stillFinishes(record, usable.brain)) return existingBrainRefusal(folder, usable.brain.id);
    const brain = syncedBrain(cloud, usable.brain, record.workspaceAlias);
    if ('kind' in brain) return brain;
    return bindAndSettle(
      brain,
      folder,
      (purpose) =>
        request.uploadConsent &&
        stillPending() &&
        stillAsked() &&
        approvalCurrent() &&
        (!approval ||
          (purpose === 'upload' && deps.currentPrincipal(brain.projectUrl) === approval.accountId)),
      async () => {
        if (signal.aborted)
          return createdNotSynced(
            {
              code: 'cloud-unavailable',
              message: 'The call was canceled before the folder was linked.',
            },
            retryOf(made.brainId, folder, false),
            linkInstructions(folder, made.brainId),
          );
        if (approval) {
          const active = await deps.cloud();
          if ('kind' in active) return askAgain(active);
          if (
            active.origin !== cloud.origin ||
            active.accountId !== approval.accountId ||
            deps.currentPrincipal(brain.projectUrl) !== approval.accountId
          )
            return askAgain();
        }
        return checkCreation();
      },
      deadline,
      signal,
      request.answerOnceLinked,
    );
  };

  const brainById = async (
    cloud: FolderSyncCloud,
    brainId: string,
    folder: string,
  ): Promise<SyncedBrain | FolderSyncRefusal> => {
    const found = await cloud.brain(brainId);
    if (found.kind === 'refused') return cloudRefused(found);
    if (found.value.status === 'failed') return creationFailed(folder, false);
    return syncedBrain(cloud, found.value, found.value.workspaceAlias);
  };

  const bindFolder = async (
    request: Extract<FolderSyncRequest, { kind: 'bind_folder' }>,
    signal: AbortSignal,
  ): Promise<FolderSyncReply> => {
    const folder = resolveFolder(request.folder, request.cwd);
    if (typeof folder !== 'string') return folder;
    const calledAt = now();
    const cloud = await deps.cloud();
    if ('kind' in cloud) return cloud;
    const brain = await brainById(cloud, request.brainId, folder);
    if ('kind' in brain) return brain;
    const cloudMs = now() - calledAt;
    const canceled = await canceledBeforeAnswer(folder, signal);
    if (canceled !== null) return canceled;
    const deadline = now() + request.waitMs - cloudMs;
    return bindAndSettle(brain, folder, () => request.uploadConsent, null, deadline, signal);
  };

  const notBound = () =>
    refused(
      'not-bound',
      `That folder or brain is not synced on this computer. Sync a folder first with \`${cliCommand} brains create_from_folder\` or \`${cliCommand} brains bind_folder\`.`,
    );

  const syncFolder = async (
    request: Extract<FolderSyncRequest, { kind: 'sync_folder' }>,
    signal: AbortSignal,
  ): Promise<FolderSyncReply> => {
    const deadline = now() + request.waitMs;
    let binding: CloudFolderBinding | undefined;
    if ('folder' in request.target) {
      const path = resolveFolder(request.target.folder, request.cwd);
      if (typeof path !== 'string') return path;
      const real = onDisk(path);
      binding = deps
        .bindings()
        .find((entry) => entry.folder === path || onDisk(entry.folder) === real);
    } else {
      const { brainId } = request.target;
      binding = deps
        .bindings()
        .find((entry) => parseCloudBrainUrl(entry.projectUrl)?.projectId === brainId);
    }
    if (binding === undefined) return notBound();
    const brainId = parseCloudBrainUrl(binding.projectUrl)?.projectId;
    if (brainId === undefined) return notBound();
    const cloud = await deps.cloud();
    if ('kind' in cloud) return cloud;
    const { folder } = binding;
    const brain = await brainById(cloud, brainId, folder);
    if ('kind' in brain) return brain;
    return deps.syncing(async () => {
      const { opening } = await signedInTo(brain);
      return settleOnceOpen(opening, brain, folder, false, deadline, signal);
    });
  };

  const answer = (request: FolderSyncRequest, signal: AbortSignal): Promise<FolderSyncReply> => {
    if (deps.hostKind === 'cli' && deps.appSignedIn())
      return Promise.resolve(
        refused(
          'app-account-owns-sync',
          `The ${deps.productName} app is signed in on this computer, so its folders sync with its account, while the app is open or its icon is running. Ask the user to open the app, then try again.`,
        ),
      );
    switch (request.kind) {
      case 'create_from_folder':
        return createFromFolder(request, signal);
      case 'bind_folder':
        return bindFolder(request, signal);
      case 'sync_folder':
        return syncFolder(request, signal);
    }
  };

  const record = (
    request: FolderSyncRequest,
    startedAt: number,
    reply: FolderSyncReply | undefined,
    thrown: unknown,
  ) => {
    const waitedMs = Math.max(0, Math.round(now() - startedAt));
    const base = { event: 'folder-sync.call' as const, op: request.kind, waitedMs };
    if (reply === undefined) {
      deps.event?.(
        { ...base, result: 'threw', err: thrown },
        `folder sync ${request.kind} threw after ${waitedMs} ms`,
      );
      return;
    }
    if (reply.kind === 'refused') {
      deps.event?.(
        { ...base, result: 'refused', code: reply.code },
        `folder sync ${request.kind} refused (${reply.code}) after ${waitedMs} ms`,
      );
      return;
    }
    const { report: answered } = reply;
    const code =
      answered.result === 'blocked'
        ? answered.blocked.code
        : answered.result === 'created-not-synced'
          ? answered.failure.code
          : undefined;
    deps.event?.(
      {
        ...base,
        result: answered.result,
        brainId: answered.brain.id,
        ...(code === undefined ? {} : { code }),
      },
      `folder sync ${request.kind} answered ${answered.result} in ${waitedMs} ms`,
    );
  };

  return async (request, signal) => {
    const startedAt = now();
    let reply: FolderSyncReply | undefined;
    let thrown: unknown;
    try {
      reply = await answer(request, signal);
      return reply;
    } catch (error) {
      thrown = error;
      throw error;
    } finally {
      record(request, startedAt, reply, thrown);
    }
  };
}
