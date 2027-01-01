import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { CLIENT_RUNTIME_VERSION_FALLBACK } from '@inkeep/openknowledge-core/client-version';
import { createRemoteAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import {
  currentCloudBrainUrl,
  earlierCloudProjectUrl,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import { compareAppVersions, type PollingState } from '@inkeep/openknowledge-core/cloud-constants';
import type {
  BackgroundHostAccountEvent,
  BackgroundHostAddresses,
  BackgroundHostStatus,
  CloudFolderBranchProposal,
  CloudFolderBranchSelection,
  CloudFolderState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type BrainDeletedEvent,
  BrainDeletedEventSchema,
  type BrainDeleteRequest,
  type BrainDeletion,
  BrainDeletionSchema,
  type CheckBrainDeletionRequest,
  type DeleteUnavailableBrainRequest,
} from '@inkeep/openknowledge-core/local-brain-deletion';
import {
  APP_CHATS_REQUEST,
  APP_POLLING_REQUEST,
  APP_WINDOWS_REQUEST,
  type AppChat,
  type AppWindowEntry,
  BACKGROUND_COPY,
  type BackgroundHostPaths,
  backgroundProcessName,
  CHECK_LOCAL_BRAIN_DELETION_REQUEST,
  type CheckLocalBrainDeletionReply,
  CheckLocalBrainDeletionReplySchema,
  CloudFolderSyncBindingSchema,
  type ControlClient,
  type ControlDrainClient,
  ControlError,
  createUnansweredHostRecovery,
  DELETE_OPEN_LOCAL_BRAIN_REQUEST,
  DELETE_UNAVAILABLE_LOCAL_BRAIN_REQUEST,
  type DeleteUnavailableLocalBrainReply,
  DeleteUnavailableLocalBrainReplySchema,
  type DrainParams,
  GatewayConflictError,
  type GatewayDiscovery,
  type GatewayExpectation,
  type GatewayIdentity,
  type GatewayOwnerFailure,
  GIT_OPERATION_ANSWER_WAIT_MS,
  HOLD_REQUEST,
  type HostSafetyDiagnostic,
  hostShutdownCause,
  inspectGatewayOwner,
  isProcessAlive,
  LOCAL_ENDPOINT_REQUEST,
  LocalEndpointReplySchema,
  type LocalEndpointValue,
  LostControlCall,
  MENU_COPY,
  pinnedHostExpectation,
  QUIT_WINDOWS_ASK,
  type QuitWindowsAnswer,
  type QuitWindowsReply,
  REGISTERED_RETIRE_WAIT_MS,
  readClientInfo,
  registeredStartMs,
  relayMethod,
  TRASH_BRAIN_FOLDER_ASK,
  type TrashBrainFolderAnswer,
  TrashBrainFolderAskSchema,
  type UnansweredHostDeps,
  waitForProcessExit,
  watchControlLiveness,
  writeHostSafetyDiagnostic,
} from '@inkeep/openknowledge-core/server';
import type { DeleteOpenBrainRequest } from '@inkeep/openknowledge-core/shell-bridge';
import {
  type AssetHandoffRecords,
  type CloudFolderBinding,
  createRemoteFolderBindingManager,
  createStagingRoots,
  type FolderRelayEvent,
  type FolderTrashAnswer,
  parseBranchProposal,
  type RemoteFolderBindingManager,
  readFolderMessage,
  STAGING_ROOTS_DIR,
  type StagingRoots,
} from '@inkeep/openknowledge-daemon/bindings';
import {
  assessLockHolder,
  readProcessLockDetailed,
  readProcessStart,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import { z } from 'zod';
import type { DesktopLogger } from '../../desktop-logger.ts';
import {
  BACKGROUND_START_TRIES,
  BACKGROUND_START_TRY_WINDOW_MS,
  BACKGROUND_START_WAIT_MS,
  stillStarting,
} from '../start-tries.ts';
import type { BrainServerConnection } from './brain-server.ts';
import { BackgroundHostDrainError } from './update-drain.ts';
import { type LeavePlace, takePlaceForUpdate } from './update-place.ts';

export const BACKGROUND_RECONNECT_MS = 2_000;
const STARTING_WITHOUT_ANSWER_MS = 60_000;

const gatewayLock = { assess: assessLockHolder, holds: verdictHoldsLock };

export type AppLaunchTrigger = 'app' | 'user';

type ConnectLaunch = AppLaunchTrigger | 'retry' | 'open' | null;

const startsOnItsOwn = (launch: ConnectLaunch): launch is AppLaunchTrigger | 'retry' =>
  launch === 'app' || launch === 'user' || launch === 'retry';

interface BackgroundHostAnswers {
  quitWindows?(): Promise<QuitWindowsAnswer>;
  trashBoundFolder?(folder: string, admit: () => boolean): Promise<FolderTrashAnswer>;
  trashBrainFolder?(folder: string, admit: () => boolean): Promise<TrashBrainFolderAnswer>;
  promptFolder(options: Record<string, unknown>): Promise<string | null>;
  confirmSeedFolder(input: {
    projectUrl: string;
    folder: string;
    projectName: string;
  }): Promise<boolean>;
  updateFromCli(install: boolean): Promise<unknown>;
  chooseBranches?(question: {
    readonly projectUrl: string;
    readonly projectName: string;
    readonly folder: string;
    readonly proposal: CloudFolderBranchProposal;
  }): Promise<readonly CloudFolderBranchSelection[] | null>;
}

function withEarlierAddress(params: Record<string, unknown>): Record<string, unknown> {
  const args: unknown[] = Array.isArray(params.args) ? params.args : [];
  const first = args[0];
  if (typeof first !== 'string') return params;
  return { ...params, args: [earlierCloudProjectUrl(first), ...args.slice(1)] };
}

function bindingsWithEarlierAddress(bindings: readonly CloudFolderBinding[]): CloudFolderBinding[] {
  return bindings.map((binding) => ({
    ...binding,
    projectUrl: earlierCloudProjectUrl(binding.projectUrl),
  }));
}

function handoffsWithEarlierAddress(handoffs: AssetHandoffRecords): AssetHandoffRecords {
  return Object.fromEntries(
    Object.entries(handoffs).map(([brainUrl, records]) => [
      earlierCloudProjectUrl(brainUrl),
      records,
    ]),
  );
}

function withCurrentAddress<
  T extends { readonly projectUrl: string; readonly state?: CloudFolderState | null },
>(entry: T): T {
  const brainUrl = currentCloudBrainUrl(entry.projectUrl);
  return {
    ...entry,
    projectUrl: brainUrl,
    ...(entry.state ? { state: { ...entry.state, projectUrl: brainUrl } } : {}),
  };
}

function branchQuestion(params: Record<string, unknown>) {
  const { projectUrl: brainUrl, projectName: brainName, folder } = params;
  const proposal = parseBranchProposal(params.proposal);
  if (typeof brainUrl !== 'string' || brainUrl === '') return null;
  if (typeof brainName !== 'string' || typeof folder !== 'string' || folder === '') return null;
  return proposal === null
    ? null
    : { projectUrl: currentCloudBrainUrl(brainUrl), projectName: brainName, folder, proposal };
}

export interface BackgroundHostClientDeps {
  readonly platform?: NodeJS.Platform;
  readonly paths: BackgroundHostPaths;
  readonly version: string;
  readonly launch: (trigger: AppLaunchTrigger, expectation?: GatewayExpectation) => void;
  readonly answers: BackgroundHostAnswers;
  readonly appBindings: () => readonly CloudFolderBinding[];
  readonly legacyUploads?: {
    readonly stagingBase: string;
    readonly handoffs: () => AssetHandoffRecords;
    readonly carried: () => void;
  };
  readonly mirrorBindings: (bindings: CloudFolderBinding[]) => void;
  readonly currentPrincipal: (brainUrl: string) => string | null;
  readonly logger: Pick<DesktopLogger, 'info' | 'warn' | 'error'>;
  readonly startWaitMs?: number;
  readonly reconnectMs?: number;
  readonly expectation?: GatewayExpectation | undefined;
  readonly replaceOtherVersion?: boolean;
  readonly unansweredHost?: Partial<
    Pick<
      UnansweredHostDeps,
      'readStart' | 'isAlive' | 'signal' | 'endAfterMs' | 'termGraceMs' | 'killWaitMs'
    >
  >;
  readonly livenessProbe?: { readonly probeMs?: number; readonly timeoutMs?: number };
  readonly onHostReplaced?: () => void;
  readonly onAccountChange?: (origin: string, signedIn: boolean) => void;
  readonly installsOnQuit?: () => boolean;
  readonly onQuit?: () => void;
  readonly appEnding?: () => boolean;
  readonly now?: () => number;
}

export type HostAnswer =
  | { readonly answered: true; readonly reply: unknown }
  | { readonly answered: false };

export type LocalEndpointRead =
  | { readonly state: 'none-yet' }
  | { readonly state: 'available'; readonly endpoint: LocalEndpointValue }
  | { readonly state: 'unavailable' };

export type BackgroundHostStartService =
  | { readonly kind: 'service'; readonly service: GatewayIdentity['service'] | undefined }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'unavailable'; readonly message: string };

type DeletionError = { kind: 'error'; message: string };
type NotStarted = { kind: 'not-started'; reason: 'unanswered' | 'host-update-required' };
type UpdateRequired = { kind: 'refused'; reason: 'host-update-required' };

export interface BackgroundHostClient {
  readonly folderBindings: RemoteFolderBindingManager;
  readonly stagingRoots: StagingRoots;
  readonly stagingBase: string;
  readonly frontDoor: ReturnType<typeof createRemoteAccountAuth>;
  activeService(): GatewayIdentity['service'] | undefined;
  activeTrayHost(): Pick<GatewayDiscovery, 'pid' | 'startedAt'> | null;
  gatewayExpectation(): GatewayExpectation | undefined;
  status(): BackgroundHostStatus;
  onStatus(listener: (status: BackgroundHostStatus) => void): () => void;
  onPersonalSettingsChanged(listener: () => void): () => void;
  attach(): Promise<BackgroundHostStatus>;
  serviceAtStart(): Promise<BackgroundHostStartService>;
  connectForOpen(): Promise<BrainServerConnection>;
  deleteOpenLocalBrain(
    request: DeleteOpenBrainRequest,
    requestId: string,
  ): Promise<
    BrainDeletion | { kind: 'refused'; refusal: { reason: NotStarted['reason'] } } | DeletionError
  >;
  onBrainDeleted(listener: (event: BrainDeletedEvent) => void): () => void;
  checkLocalBrainDeletion(
    request: CheckBrainDeletionRequest,
  ): Promise<CheckLocalBrainDeletionReply | UpdateRequired | DeletionError>;
  deleteUnavailableLocalBrain(
    request: DeleteUnavailableBrainRequest,
    requestId: string,
  ): Promise<DeleteUnavailableLocalBrainReply | UpdateRequired | DeletionError>;
  localEndpoint(): Promise<LocalEndpointRead>;
  start(): Promise<BackgroundHostStatus>;
  addresses(): BackgroundHostAddresses;
  drainForUpdate(timeoutMs?: number): Promise<void>;
  beginQuit(): void;
  resumeAfterUpdate(): void;
  ask(kind: string, params: Record<string, unknown>): Promise<HostAnswer>;
  reportOpenBrains(brains: readonly AppWindowEntry[]): void;
  reportPollingState(state: PollingState): void;
  reportChats(chats: readonly AppChat[]): void;
  close(): void;
}

const FolderListingSchema = z
  .array(CloudFolderSyncBindingSchema.omit({ undrained: true }))
  .nullable();

const StateEventSchema = z.object({
  kind: z.literal('state'),
  projectUrl: z.string(),
  state: z.object({ folder: z.string() }).nullable(),
});

const AccountEventSchema = z.object({
  kind: z.literal('account'),
  origin: z.string(),
  signedIn: z.boolean(),
}) satisfies z.ZodType<BackgroundHostAccountEvent>;

const newerHostMessage = () =>
  `A newer ${backgroundProcessName()} is running. Update this app to use it.`;
const UNVERIFIED_HOST_MESSAGE = `A background process is running that this app can't verify. ${MENU_COPY.unverifiedDetail}`;
const UNANSWERED_HOST_MESSAGE =
  'The background process stopped responding. If it stays unresponsive, this app restarts it within about two minutes.';
const UNANSWERED_REFUSED_MESSAGE =
  "The background process stopped responding, and this app can't confirm it is safe to restart it, so it will not. Check the background process log before trying again.";
const SHUTDOWN_UNCONFIRMED_MESSAGE =
  "Couldn't restart folder sync and AI tools. Don't force OpenKnowledge to quit, which can lose unsaved edits.";
const UPDATE_RESTART_MESSAGE =
  'The background process is restarting for an app update. Try again in a moment.';

function bindingSetKey(bindings: readonly CloudFolderBinding[]): string {
  return JSON.stringify(
    bindings
      .map(({ projectUrl: brainUrl, folder, principalId, projectDir: brainDir }) =>
        JSON.stringify([brainUrl, folder, principalId, brainDir]),
      )
      .sort(),
  );
}

export function createGatewayEventReader(
  logger: Pick<DesktopLogger, 'warn'>,
  onAccount: (event: BackgroundHostAccountEvent) => void,
): (event: Record<string, unknown>) => void {
  const unreadableKinds = new Set<string>();
  return (event) => {
    const account = AccountEventSchema.safeParse(event);
    if (account.success) return onAccount(account.data);
    const kind = typeof event.kind === 'string' ? event.kind : '(none)';
    if (unreadableKinds.has(kind)) return;
    unreadableKinds.add(kind);
    logger.warn(
      { topic: 'gateway', kind, fields: account.error.issues.map((issue) => issue.path.join('.')) },
      'background host sent a gateway event the app cannot read; ignoring events of this kind',
    );
  };
}

export function createBackgroundHostClient(deps: BackgroundHostClientDeps): BackgroundHostClient {
  const windowsInstall = (deps.platform ?? process.platform) === 'win32';
  const startWaitMs = deps.startWaitMs ?? BACKGROUND_START_WAIT_MS;
  const trayHosts = new WeakMap<ControlClient, Pick<GatewayDiscovery, 'pid' | 'startedAt'>>();
  let expectation = deps.expectation;
  let control: ControlClient | null = null;
  let connecting: Promise<ControlClient | null> | null = null;
  let status: BackgroundHostStatus = 'connecting';
  let answeredPid: number | null = null;
  let firstConnect = true;
  let replacement: 'idle' | 'pending' | 'cancelled' = 'idle';
  let replacementTriesSpent = false;
  let waitingToResumeUpdate = false;
  let leaveUpdatePlace: LeavePlace | null = null;
  let unverifiedOwner: {
    readonly pid: number;
    readonly cause: string;
    readonly category: GatewayOwnerFailure;
    readonly diagnosticSaved: boolean;
  } | null = null;
  let diagnosticWriteFailed = false;
  let shutdownDiagnosticPid: number | null = null;
  const savedShutdownDiagnostics = new Map<HostSafetyDiagnostic['phase'], string>();
  let closed = false;
  let ownerStopping = false;
  let quitting = false;
  let heldLaunch: Exclude<ConnectLaunch, null> | 'replacement' | null = null;
  let owedStart: Exclude<ConnectLaunch, null> | null = null;
  let startTries: number[] = [];
  let reconnect: ReturnType<typeof setInterval> | undefined;
  let updateDrain: Promise<void> | null = null;
  const quittingHosts = new WeakSet<ControlDrainClient>();
  const closeSignals = new WeakMap<ControlDrainClient, Promise<void>>();
  const statusListeners = new Set<(status: BackgroundHostStatus) => void>();
  const deletedListeners = new Set<(event: BrainDeletedEvent) => void>();
  const personalSettingsListeners = new Set<() => void>();
  const folderListeners = new Set<(event: FolderRelayEvent) => void>();
  const startWaiters = new Set<() => void>();
  const wakeStartWaiters = () => {
    for (const wake of startWaiters) wake();
  };

  const setStatus = (next: BackgroundHostStatus) => {
    if (next !== 'shutdown-unconfirmed') {
      shutdownDiagnosticPid = null;
      savedShutdownDiagnostics.clear();
    }
    if (next === status) return;
    status = next;
    for (const listener of statusListeners) listener(next);
    wakeStartWaiters();
  };

  const startTryLeft = (): boolean => {
    const now = (deps.now ?? Date.now)();
    startTries = startTries.filter((at) => now - at < BACKGROUND_START_TRY_WINDOW_MS);
    return startTries.length < BACKGROUND_START_TRIES;
  };

  const takeStartTry = (): boolean => {
    if (!startTryLeft()) return false;
    startTries.push((deps.now ?? Date.now)());
    return true;
  };

  const recordSafety = (diagnostic: HostSafetyDiagnostic): boolean => {
    const shutdownKey =
      diagnostic.state === 'shutdown-unconfirmed' ? JSON.stringify(diagnostic) : null;
    if (shutdownKey !== null) {
      if (shutdownDiagnosticPid !== diagnostic.pid) savedShutdownDiagnostics.clear();
      shutdownDiagnosticPid = diagnostic.pid;
      if (savedShutdownDiagnostics.get(diagnostic.phase) === shutdownKey) return true;
      savedShutdownDiagnostics.delete(diagnostic.phase);
    }
    const saved = writeHostSafetyDiagnostic(deps.paths, diagnostic);
    if (saved && shutdownKey !== null) savedShutdownDiagnostics.set(diagnostic.phase, shutdownKey);
    if (!saved && !diagnosticWriteFailed)
      deps.logger.warn(
        { logPath: deps.paths.logPath, phase: diagnostic.phase },
        'the background process diagnostic could not be saved',
      );
    diagnosticWriteFailed = !saved;
    return saved;
  };

  const reportUnverifiedOwner = (owner: {
    readonly pid: number;
    readonly cause: string;
    readonly category: GatewayOwnerFailure;
  }) => {
    if (unverifiedOwner?.pid !== owner.pid || unverifiedOwner.cause !== owner.cause) {
      deps.logger.warn(
        { pid: owner.pid, cause: owner.cause },
        'a background host is running that this app cannot verify; not starting another',
      );
    }
    const alreadySaved =
      unverifiedOwner?.pid === owner.pid &&
      unverifiedOwner.cause === owner.cause &&
      unverifiedOwner.diagnosticSaved;
    const saved =
      alreadySaved ||
      recordSafety({
        observer: 'app',
        pid: owner.pid,
        state: 'unverified',
        phase: 'owner-verification',
        cause: owner.category,
      });
    unverifiedOwner = {
      pid: owner.pid,
      cause: owner.cause,
      category: owner.category,
      diagnosticSaved: saved,
    };
    const now = (deps.now ?? Date.now)();
    setStatus(
      owner.pid !== answeredPid && stillStarting(deps.paths, owner, STARTING_WITHOUT_ANSWER_MS, now)
        ? 'connecting'
        : 'unverified',
    );
  };

  const unverifiedMessage = () => {
    const message =
      unverifiedOwner?.category !== 'control-unanswered'
        ? UNVERIFIED_HOST_MESSAGE
        : deps.expectation || unanswered.refused(unverifiedOwner.pid)
          ? UNANSWERED_REFUSED_MESSAGE
          : UNANSWERED_HOST_MESSAGE;
    return `${message} Log: ${deps.paths.logPath}`;
  };

  const unanswered = createUnansweredHostRecovery({
    paths: deps.paths,
    readStart: (pid) => registeredStartMs(readProcessStart(pid)),
    ...deps.unansweredHost,
  });
  let unansweredRecovery: Promise<void> | null = null;

  const endIfUnanswered = async (owner: {
    readonly pid: number;
    readonly category: GatewayOwnerFailure;
  }) => {
    const end = await unanswered.observe(owner);
    if (end === null) return;
    recordSafety({
      observer: 'app',
      pid: owner.pid,
      state: 'unanswered',
      phase: 'unanswered-end',
      cause: 'control-unanswered',
      outcome: end.outcome,
    });
    if (end.outcome !== 'ended') {
      deps.logger.warn(
        { pid: owner.pid, outcome: end.outcome, cause: end.cause },
        'a background host stopped answering and could not be ended',
      );
      return;
    }
    deps.logger.warn(
      { pid: owner.pid },
      'ended a background host that stopped answering; starting another',
    );
    if (closed || replacement === 'cancelled') return;
    unverifiedOwner = null;
    owedStart ??= 'retry';
    setStatus('connecting');
    armReconnect();
  };

  const recoverIfUnanswered = (owner: {
    readonly pid: number;
    readonly category: GatewayOwnerFailure;
  }) => {
    if (unansweredRecovery !== null) return;
    unansweredRecovery = endIfUnanswered(owner)
      .catch((error: unknown) =>
        deps.logger.error(
          { pid: owner.pid, err: error instanceof Error ? error : new Error(String(error)) },
          'ending a background host that stopped answering failed',
        ),
      )
      .finally(() => {
        unansweredRecovery = null;
      });
  };

  interface PendingTrash {
    readonly client: ControlClient;
    readonly confirmedFolder: string;
  }
  const pendingRemovals = new Map<string, PendingTrash & { readonly projectUrl: string }>();
  const pendingDeletes = new Map<string, PendingTrash>();
  const refuseOtherFolder = (kind: string, requestId: string) => {
    deps.logger.warn(
      { kind, requestId },
      'the background host asked to move a folder other than the one the user confirmed; nothing was moved',
    );
    return {
      ok: false,
      reason: 'path-escape',
      detail: 'The background process named a folder other than the one you confirmed.',
    } as const satisfies FolderTrashAnswer & TrashBrainFolderAnswer;
  };
  const answer = (client: ControlClient, kind: string, params: Record<string, unknown>) => {
    if (kind === QUIT_WINDOWS_ASK)
      return (
        deps.answers.quitWindows?.().then((answer): QuitWindowsReply => {
          if (answer === 'agreed' && deps.installsOnQuit?.() && updateDrain === null)
            return { answer, drainForUpdate: true };
          return { answer };
        }) ?? null
      );
    if (kind === 'trash-bound-folder') {
      const { projectUrl: brainUrl, requestId, folder } = params;
      if (
        typeof requestId !== 'string' ||
        typeof brainUrl !== 'string' ||
        typeof folder !== 'string'
      )
        return null;
      const pending = pendingRemovals.get(requestId);
      if (
        !pending ||
        pending.client !== client ||
        pending.projectUrl !== currentCloudBrainUrl(brainUrl)
      )
        return null;
      if (pending.confirmedFolder !== folder) return refuseOtherFolder(kind, requestId);
      return (
        deps.answers.trashBoundFolder?.(folder, () => {
          if (pendingRemovals.get(requestId) !== pending) return false;
          pendingRemovals.delete(requestId);
          return true;
        }) ?? null
      );
    }
    if (kind === TRASH_BRAIN_FOLDER_ASK) {
      const asked = TrashBrainFolderAskSchema.safeParse(params);
      if (!asked.success) return null;
      const { requestId, folder } = asked.data;
      const pending = pendingDeletes.get(requestId);
      if (pending?.client !== client) return null;
      if (pending.confirmedFolder !== folder) return refuseOtherFolder(kind, requestId);
      return (
        deps.answers.trashBrainFolder?.(folder, () => {
          if (pendingDeletes.get(requestId) !== pending) return false;
          pendingDeletes.delete(requestId);
          return true;
        }) ?? null
      );
    }
    if (kind === 'prompt-folder')
      return deps.answers.promptFolder(
        typeof params.projectUrl === 'string'
          ? { ...params, projectUrl: currentCloudBrainUrl(params.projectUrl) }
          : params,
      );
    if (kind === 'confirm-seed')
      return deps.answers.confirmSeedFolder({
        projectUrl: currentCloudBrainUrl(String(params.projectUrl ?? '')),
        folder: String(params.folder ?? ''),
        projectName: String(params.projectName ?? ''),
      });
    if (kind === 'update-from-cli') return deps.answers.updateFromCli(params.install === true);
    if (kind === 'choose-branches') {
      const question = branchQuestion(params);
      if (question === null || deps.answers.chooseBranches === undefined) return null;
      return deps.answers.chooseBranches(question);
    }
    return null;
  };

  const quitWithHost = (client: ControlClient, event: { readonly [field: string]: unknown }) => {
    if (event.kind !== 'stopping' || event.reason !== 'quit') return;
    if (!deps.onQuit || quittingHosts.has(client)) return;
    quittingHosts.add(client);
    deps.onQuit();
  };

  const followOnlyQuit = (client: ControlClient) => {
    client.answer(async (kind): Promise<QuitWindowsReply | null> => {
      if (kind !== QUIT_WINDOWS_ASK || !deps.answers.quitWindows) return null;
      return { answer: await deps.answers.quitWindows() };
    });
    client
      .subscribe(['menu'], (_topic, event) => quitWithHost(client, event))
      .catch((error: unknown) =>
        deps.logger.warn(
          { pid: client.hello.pid, cause: hostShutdownCause(error) },
          'the background host that is ending will not say whether it was quit',
        ),
      );
  };

  const hostOfAnotherBuild = (client: ControlDrainClient) =>
    client.hello.version !== deps.version ||
    (deps.expectation !== undefined && client.hello.buildId !== deps.expectation.buildId);

  const reportNewerHost = (fields: Record<string, unknown>) => {
    if (status !== 'newer-host')
      deps.logger.warn(fields, 'a newer background host is running; not starting another');
    setStatus('newer-host');
  };

  const leaveNewerAppHost = (owner: {
    readonly control: ControlDrainClient;
    readonly ownerProven?: boolean;
  }) => {
    if (owner.ownerProven === false) return false;
    const client = owner.control;
    const { host, version, pid } = client.hello;
    if (!deps.expectation && (host !== 'app' || deps.version === CLIENT_RUNTIME_VERSION_FALLBACK))
      return false;
    if (
      deps.expectation &&
      version === CLIENT_RUNTIME_VERSION_FALLBACK &&
      version !== deps.version
    ) {
      client.close();
      setStatus('unverified');
      return true;
    }
    const order = compareAppVersions(version, deps.version);
    if (order === null && deps.expectation) {
      client.close();
      setStatus('unverified');
      return true;
    }
    if (order === null || order <= 0) return false;
    client.close();
    replacement = 'cancelled';
    owedStart = null;
    if (reconnect) clearInterval(reconnect);
    reconnect = undefined;
    reportNewerHost({ host: version, app: deps.version, pid });
    return true;
  };

  const folderStates = async (client: ControlClient) => {
    const listed = await client.request('folder-states');
    return Array.isArray(listed) ? listed.map(withCurrentAddress) : listed;
  };

  const selectedBinding = (client: ControlClient, binding: CloudFolderBinding) => {
    const service = client.hello.service;
    return (
      !deps.expectation ||
      (service?.kind === 'configured' && URL.parse(binding.projectUrl)?.origin === service.server)
    );
  };
  const mirror = async (client: ControlClient) => {
    if (firstConnect) return;
    const listed = FolderListingSchema.parse(await folderStates(client));
    const saved = deps.appBindings();
    const bindings = (listed ?? []).map(
      ({ projectUrl: brainUrl, folder, principalId, projectDir: brainDir }) => {
        const root =
          brainDir ??
          saved.find(
            (binding) =>
              binding.projectUrl === brainUrl &&
              binding.folder === folder &&
              binding.principalId === principalId,
          )?.projectDir;
        return {
          projectUrl: brainUrl,
          folder,
          ...(root === undefined ? {} : { projectDir: root }),
          principalId,
        };
      },
    );
    const next = [
      ...bindings.filter((binding) => selectedBinding(client, binding)),
      ...saved.filter((binding) => !selectedBinding(client, binding)),
    ];
    if (bindingSetKey(next) !== bindingSetKey(saved)) deps.mirrorBindings(next);
  };

  let mirroring: Promise<void> | null = null;
  let mirrorAgain = false;
  const mirrorOnStateEvent = (client: ControlClient) => {
    if (mirroring) {
      mirrorAgain = true;
      return;
    }
    mirroring = (async () => {
      do {
        mirrorAgain = false;
        try {
          await mirror(client);
        } catch (error) {
          deps.logger.warn(
            { err: error instanceof Error ? error : new Error(String(error)) },
            'background host folder mirror failed',
          );
        }
        try {
          await folderBindings.refresh();
        } catch (error) {
          deps.logger.warn(
            { err: error instanceof Error ? error : new Error(String(error)) },
            'background host folder state refresh failed',
          );
        }
      } while (mirrorAgain && control === client);
    })().finally(() => {
      mirroring = null;
    });
  };

  const stateEventMatchesApp = (event: unknown): boolean => {
    if (firstConnect) return true;
    const parsed = StateEventSchema.safeParse(event);
    if (!parsed.success) return false;
    const { projectUrl: brainUrl, state } = parsed.data;
    const held = deps.appBindings().filter((binding) => binding.projectUrl === brainUrl);
    if (state === null) return held.length === 0;
    return held.length === 1 && held[0]?.folder === state.folder;
  };

  const readGatewayEvent = createGatewayEventReader(deps.logger, (event) =>
    deps.onAccountChange?.(event.origin, event.signedIn),
  );

  let chats: readonly AppChat[] = [];
  const sendChats = (client: ControlClient) => {
    client
      .request(APP_CHATS_REQUEST, { chats: [...chats] })
      .catch((error: unknown) =>
        deps.logger.warn(
          { err: error instanceof Error ? error : new Error(String(error)) },
          'could not tell the background host which chats are live; the menu lists them after the next change',
        ),
      );
  };

  let polling: PollingState | undefined;
  const sendPollingState = (client: ControlClient) => {
    if (polling === undefined) return;
    client
      .request(APP_POLLING_REQUEST, { state: polling })
      .catch((error: unknown) =>
        deps.logger.warn(
          { err: error instanceof Error ? error : new Error(String(error)) },
          'could not tell the background host the app’s polling state',
        ),
      );
  };

  let openBrains: readonly AppWindowEntry[] = [];
  const sendOpenBrains = (client: ControlClient) => {
    client
      .request(APP_WINDOWS_REQUEST, { projects: [...openBrains] })
      .catch((error: unknown) =>
        deps.logger.warn(
          { err: error instanceof Error ? error : new Error(String(error)) },
          'could not tell the background host which project windows are open; the menu lists them after the next change',
        ),
      );
  };

  const adopt = async (client: ControlClient) => {
    let announced: string | undefined;
    client
      .request(HOLD_REQUEST, {})
      .catch((error: unknown) =>
        deps.logger.warn(
          { err: error instanceof Error ? error : new Error(String(error)) },
          'the background host did not take the app’s hold',
        ),
      );
    client.answer((kind, params) => answer(client, kind, params));
    const device = client.hello.service?.kind === 'device';
    await client.subscribe(
      device
        ? ['menu', 'settings', 'brain-deleted']
        : ['folders', 'gateway', 'menu', 'settings', 'brain-deleted'],
      (topic, event) => {
        if (topic === 'brain-deleted') {
          const receipt = BrainDeletedEventSchema.safeParse(event);
          if (receipt.success) for (const listener of deletedListeners) listener(receipt.data);
          return;
        }
        if (topic === 'settings') {
          for (const listener of personalSettingsListeners) listener();
          return;
        }
        if (topic === 'gateway') return readGatewayEvent(event);
        if (topic === 'menu') {
          if (event.kind === 'stopping')
            announced = typeof event.reason === 'string' ? event.reason : undefined;
          quitWithHost(client, event);
          return;
        }
        if (topic !== 'folders') return;
        const current = withCurrentAddress(readFolderMessage(event) as FolderRelayEvent);
        for (const listener of folderListeners) listener(current);
        if (current.kind === 'state' && !stateEventMatchesApp(current)) mirrorOnStateEvent(client);
      },
    );
    client.onClose(() => {
      if (control !== client) return;
      control = null;
      if (updateDrain !== null) {
        setStatus('connecting');
        return;
      }
      const replaced = announced === 'bundle-replaced' || announced === 'replaced';
      owedStart =
        !closed &&
        replacement !== 'cancelled' &&
        (announced === undefined || announced === 'signal' || replaced)
          ? 'retry'
          : null;
      if (owedStart !== null && replaced)
        deps.logger.info(
          { pid: client.hello.pid, reason: announced },
          'it ended to be replaced, so the app starts it again from this install',
        );
      else if (owedStart !== null)
        deps.logger.warn(
          { pid: client.hello.pid },
          'the connection to the background host closed without an announced stop; the app starts it again',
        );
      setStatus(owedStart !== null ? 'connecting' : 'could-not-start');
      armReconnect();
      if (owedStart !== null) void connect('retry');
    });
    watchControlLiveness(
      client,
      (cause) =>
        deps.logger.warn(
          { pid: client.hello.pid, cause },
          'the background host stopped answering; closing its connection',
        ),
      deps.livenessProbe,
    );
    control = client;
    expectation = pinnedHostExpectation(expectation, client.hello.service);
    wakeStartWaiters();
    const sameBuild = !hostOfAnotherBuild(client);
    if (!device) {
      const legacy = deps.expectation ? undefined : deps.legacyUploads;
      const imported = await client.request('import-bindings', {
        bindings: sameBuild
          ? [...deps.appBindings()]
          : bindingsWithEarlierAddress(deps.appBindings()),
        ...(legacy
          ? {
              stagingBase: legacy.stagingBase,
              handoffs: sameBuild
                ? legacy.handoffs()
                : handoffsWithEarlierAddress(legacy.handoffs()),
            }
          : {}),
      });
      if ((imported as { carried?: unknown } | null)?.carried === true) legacy?.carried();
      firstConnect = false;
      await folderBindings.refresh();
      await mirror(client);
    }
    if (reconnect) clearInterval(reconnect);
    reconnect = undefined;
    owedStart = null;
    if (sameBuild) replacementTriesSpent = false;
    setStatus('running');
    sendPollingState(client);
    if (openBrains.length > 0) sendOpenBrains(client);
    if (chats.length > 0) sendChats(client);
    return client;
  };

  const drain = async (client: ControlDrainClient, timeoutMs: number, params: DrainParams = {}) => {
    let exited = closeSignals.get(client);
    if (exited === undefined) {
      exited = new Promise<void>((resolve) => client.onClose(resolve));
      closeSignals.set(client, exited);
    }
    const held = readProcessLockDetailed({ lockName: 'gateway', lockDir: deps.paths.runDir });
    const ownership =
      held.status === 'live' && held.lock.pid === client.hello.pid ? held.lock : null;
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const complete = async () => {
      await Promise.all([client.request('drain', params, { timeoutMs }), exited]);
      while (!finished && isProcessAlive(client.hello.pid)) {
        const current = readProcessLockDetailed({
          lockName: 'gateway',
          lockDir: deps.paths.runDir,
        });
        if (
          !params.windowsInstall &&
          !quittingHosts.has(client) &&
          ownership !== null &&
          (current.status === 'absent' ||
            current.status === 'stale' ||
            (current.status === 'live' &&
              (current.lock.pid !== ownership.pid ||
                current.lock.startedAt !== ownership.startedAt)))
        )
          return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    try {
      await Promise.race([
        complete(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new BackgroundHostDrainError('incomplete', 'timeout')),
            timeoutMs,
          );
        }),
      ]);
    } catch (error) {
      if (error instanceof BackgroundHostDrainError) throw error;
      throw new BackgroundHostDrainError(
        error instanceof ControlError && error.code === 'busy' ? 'recovery-held' : 'incomplete',
        hostShutdownCause(error),
      );
    } finally {
      finished = true;
      clearTimeout(timer);
    }
    client.close();
  };

  const giveUpdatePlaceBack = () => {
    if (leaveUpdatePlace?.() !== false) leaveUpdatePlace = null;
  };

  const connect = async (launch: ConnectLaunch): Promise<ControlClient | null> => {
    if (closed || updateDrain !== null) {
      if (updateDrain !== null && launch === 'user') owedStart = 'user';
      return null;
    }
    giveUpdatePlaceBack();
    const attached = control;
    if (attached && launch !== 'user') return attached;
    const asked = launch === 'retry' ? (owedStart ?? launch) : launch;
    connecting ??= (async () => {
      const heldBefore = heldLaunch;
      heldLaunch = null;
      const inspect = async () => {
        const owner = await inspectGatewayOwner(deps.paths, {
          client: 'app',
          version: deps.version,
          lock: gatewayLock,
          expectation,
          allowOlderProtocolForDrain:
            deps.replaceOtherVersion === true && replacement !== 'cancelled',
        });
        if (owner.kind === 'owner') {
          const { pid, startedAt } = owner.discovery;
          trayHosts.set(owner.control, { pid, startedAt });
          answeredPid = pid;
        }
        return owner;
      };
      const owner = attached ? { kind: 'owner' as const, control: attached } : await inspect();
      ownerStopping = owner.kind === 'stopping';
      const replaceable = owner.kind === 'older-owner' || owner.kind === 'owner' ? owner : null;
      const replacementControl = replaceable?.control ?? null;
      if (!closed && replaceable && leaveNewerAppHost(replaceable)) return null;
      const startedByTool =
        !deps.expectation && owner.kind === 'owner' && owner.control.hello.host !== 'app';
      let confirmed = owner.kind === 'owner' && !startedByTool ? owner.control : null;
      if (
        closed ||
        updateDrain !== null ||
        (replacement === 'cancelled' && (!confirmed || hostOfAnotherBuild(confirmed)))
      ) {
        replacementControl?.close();
        return null;
      }
      if (owner.kind === 'stopping') {
        if (asked !== null) {
          owedStart = asked;
          setStatus('connecting');
        }
        wakeStartWaiters();
        armReconnect();
        return null;
      }
      if (owner.kind === 'unverified') {
        reportUnverifiedOwner(owner);
        if (asked !== null) owedStart = asked;
        if (!deps.expectation) recoverIfUnanswered(owner);
        armReconnect();
        return null;
      }
      unverifiedOwner = null;
      unanswered.clear();
      let replaced: 'carried' | 'drained' | null = replacement === 'pending' ? 'carried' : null;
      const replacementOwed =
        replacementControl !== null &&
        !quitting &&
        deps.replaceOtherVersion === true &&
        (owner.kind === 'older-owner' || startedByTool || hostOfAnotherBuild(replacementControl));
      const canReplaceNow = replacementOwed && !replacementTriesSpent && startTryLeft();
      if (attached && !canReplaceNow) return attached;
      if (canReplaceNow) {
        deps.logger.info(
          {
            host: replacementControl.hello.version,
            app: deps.version,
            kind: replacementControl.hello.host,
          },
          startedByTool && replacementControl.hello.version === deps.version
            ? 'background host was started by the command-line tool; restarting it from this app'
            : 'background host runs another version; restarting it on this version',
        );
        replacement = 'pending';
        if (owner.kind === 'owner' && !attached) followOnlyQuit(owner.control);
        try {
          await drain(replacementControl, 20_000, { replacing: true });
        } catch (error) {
          deps.logger.warn(
            {
              pid: replacementControl.hello.pid,
              phase: 'version-replacement',
              reason: error instanceof BackgroundHostDrainError ? error.reason : 'incomplete',
              cause: error instanceof BackgroundHostDrainError ? error.category : 'unexpected',
            },
            'background host replacement was postponed',
          );
          recordSafety({
            observer: 'app',
            pid: replacementControl.hello.pid,
            state: 'shutdown-unconfirmed',
            phase: 'version-replacement',
            reason: error instanceof BackgroundHostDrainError ? error.reason : 'incomplete',
            cause: error instanceof BackgroundHostDrainError ? error.category : 'unexpected',
          });
          if (attached) return control;
          if (
            confirmed &&
            !deps.expectation &&
            error instanceof BackgroundHostDrainError &&
            error.reason === 'recovery-held'
          ) {
            try {
              return await adopt(confirmed);
            } catch (error) {
              if (control === confirmed) control = null;
              confirmed.close();
              const cause = hostShutdownCause(error);
              deps.logger.warn(
                { pid: confirmed.hello.pid, phase: 'recovery-reattach', cause },
                'the recovery-held background host could not be reconnected',
              );
              recordSafety({
                observer: 'app',
                pid: confirmed.hello.pid,
                state: 'shutdown-unconfirmed',
                phase: 'recovery-reattach',
                reason: 'recovery-held',
                cause,
              });
              setStatus('shutdown-unconfirmed');
              armReconnect();
            }
          } else {
            replacementControl.close();
            setStatus('shutdown-unconfirmed');
            armReconnect();
          }
          return null;
        }
        if (quittingHosts.has(replacementControl)) {
          replacement = 'idle';
          owedStart = null;
          setStatus('could-not-start');
          armReconnect();
          return null;
        }
        confirmed = null;
        replaced = 'drained';
        expectation = pinnedHostExpectation(expectation, replacementControl.hello.service);
      } else if (replacementOwed) {
        replacementControl.close();
        owedStart = null;
        replacementTriesSpent = true;
        if (replaced !== null) replacement = 'idle';
        setStatus('could-not-start');
        armReconnect();
        return null;
      } else if (startedByTool || owner.kind === 'older-owner') owner.control.close();
      if (owner.kind === 'too-new') {
        reportNewerHost(
          owner.version === null
            ? { pid: owner.pid, cause: owner.cause }
            : { hostDiscoveryVersion: owner.version, pid: owner.pid },
        );
        armReconnect();
        return null;
      }
      const launchOwed =
        !confirmed &&
        (launch === 'user' ||
          (launch !== null && replacement !== 'cancelled') ||
          (replaced !== null && replacement === 'pending'));
      if (confirmed && asked !== null) owedStart = asked;
      const held = launchOwed && quitting && !(replaced === 'drained' && replacement === 'pending');
      const trigger = asked ?? 'replacement';
      const replayed = launch === 'retry' && asked !== 'retry';
      if (held && heldBefore !== trigger)
        deps.logger.info({ trigger, replayed }, 'background host launch held while the app quits');
      if (held) heldLaunch = trigger;
      let unconfirmedCause: 'start-timeout' | 'cli-host-took-slot' | 'another-build-took-slot' =
        'start-timeout';
      let slotTakenBy: { hostPid: number; host: string } | null = null;
      let waitedMs = 0;
      if (launchOwed && !held) {
        if (closed || updateDrain !== null) return null;
        if (launch === 'retry' && deps.appEnding?.() === true) {
          setStatus('could-not-start');
          armReconnect();
          return null;
        }
        if ((startsOnItsOwn(asked) || replaced !== null) && !takeStartTry()) {
          owedStart = null;
          if (replaced !== null) {
            replacement = 'idle';
            replacementTriesSpent = true;
          }
          deps.logger.warn(
            { tries: BACKGROUND_START_TRIES, windowMs: BACKGROUND_START_TRY_WINDOW_MS },
            'the background host did not come up or stay up; the app does not start it again until Try again',
          );
          setStatus('could-not-start');
          armReconnect();
          return null;
        }
        if (asked === 'open') owedStart = null;
        setStatus('connecting');
        deps.launch(asked === 'user' ? 'user' : 'app', expectation);
        const waitStarted = Date.now();
        const deadline = waitStarted + startWaitMs;
        while (!confirmed && !closed && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          const next = await inspect();
          if (
            !closed &&
            (next.kind === 'owner' || next.kind === 'older-owner') &&
            leaveNewerAppHost(next)
          )
            return null;
          if (next.kind === 'older-owner') next.control.close();
          if (!deps.expectation && next.kind === 'owner' && next.control.hello.host !== 'app') {
            next.control.close();
            slotTakenBy = { hostPid: next.control.hello.pid, host: next.control.hello.version };
            unconfirmedCause = 'cli-host-took-slot';
            break;
          }
          if (
            next.kind === 'owner' &&
            (deps.expectation !== undefined || replaced !== null || replacementTriesSpent) &&
            hostOfAnotherBuild(next.control)
          ) {
            next.control.close();
            slotTakenBy = { hostPid: next.control.hello.pid, host: next.control.hello.version };
            unconfirmedCause = 'another-build-took-slot';
            break;
          }
          confirmed = next.kind === 'owner' ? next.control : null;
        }
        waitedMs = Date.now() - waitStarted;
      }
      if (closed || updateDrain !== null) {
        confirmed?.close();
        return null;
      }
      if (!confirmed) {
        if (launchOwed && !held) {
          deps.logger.warn(
            {
              trigger,
              replayed,
              cause: unconfirmedCause,
              waitedMs,
              ...slotTakenBy,
              app: deps.version,
            },
            'background host launch was not confirmed',
          );
          if (startsOnItsOwn(asked)) owedStart = 'retry';
          if (replaced !== null && !startTryLeft()) {
            replacementTriesSpent = true;
            replacement = 'idle';
            owedStart = null;
          }
        }
        setStatus(owedStart !== null ? 'connecting' : 'could-not-start');
        armReconnect();
        return null;
      }
      if (replaced !== null) {
        replacement = 'idle';
        try {
          deps.onHostReplaced?.();
        } catch (error) {
          deps.logger.warn(
            { err: error instanceof Error ? error : new Error(String(error)) },
            'the step after replacing the background host failed; the app attaches to the new host anyway',
          );
        }
      }
      const client = confirmed;
      return adopt(client).catch((error: unknown) => {
        deps.logger.warn(
          { err: error instanceof Error ? error : new Error(String(error)) },
          'background host connection failed',
        );
        if (control === client) control = null;
        client.close();
        setStatus('could-not-start');
        armReconnect();
        return null;
      });
    })()
      .catch((error: unknown) => {
        if (!(error instanceof GatewayConflictError)) throw error;
        if (asked !== null) owedStart = asked;
        if (status !== 'unverified')
          deps.logger.warn({ err: error }, 'Could not verify the background process.');
        setStatus('unverified');
        armReconnect();
        return null;
      })
      .finally(() => {
        connecting = null;
      });
    return connecting;
  };

  function armReconnect() {
    if (reconnect || closed || updateDrain !== null || replacement === 'cancelled') return;
    reconnect = setInterval(
      () => void connect(owedStart !== null ? 'retry' : null),
      deps.reconnectMs ?? BACKGROUND_RECONNECT_MS,
    );
    reconnect.unref?.();
  }

  const unavailableNotice = () =>
    status === 'newer-host'
      ? newerHostMessage()
      : status === 'unverified'
        ? unverifiedMessage()
        : status === 'shutdown-unconfirmed'
          ? `${SHUTDOWN_UNCONFIRMED_MESSAGE} Log: ${deps.paths.logPath}`
          : BACKGROUND_COPY.notRunningNote;

  async function deletionCall<T>(
    brainId: BrainDeleteRequest['brainId'],
    schema: z.ZodType<T>,
    send: (client: ControlClient) => Promise<unknown>,
  ): Promise<T | NotStarted | DeletionError> {
    let client: ControlClient | null = null;
    try {
      client = control ?? (await connect(null));
      if (!client) return { kind: 'not-started', reason: 'unanswered' };
      const reply = schema.safeParse(await send(client));
      if (reply.success) return reply.data;
      deps.logger.warn(
        { event: 'brain-deletion.unreadable', brainId },
        'Could not read the deletion reply.',
      );
      return { kind: 'error', message: 'The answer to the delete could not be read.' };
    } catch (error) {
      if (!client || (error instanceof LostControlCall && error.delivery === 'unsent'))
        return { kind: 'not-started', reason: 'unanswered' };
      if (error instanceof ControlError && error.code === 'unsupported')
        return { kind: 'not-started', reason: 'host-update-required' };
      deps.logger.warn(
        { event: 'brain-deletion.unanswered', brainId, err: error },
        'No deletion reply.',
      );
      return { kind: 'error', message: error instanceof Error ? error.message : String(error) };
    }
  }

  const request = async (kind: string, params: Record<string, unknown>) => {
    const client = control ?? (await connect(null));
    if (!client) throw new ControlError('failed', unavailableNotice());
    if (kind === 'folder-states') return folderStates(client);
    const earlierHost =
      hostOfAnotherBuild(client) && (kind === 'folder' || kind === 'folder-query');
    const addressed = earlierHost ? withEarlierAddress(params) : params;
    if (kind === 'folder' && params.method === 'remove' && Array.isArray(params.args)) {
      const [brainUrl, requestId, confirmedFolder] = params.args;
      if (
        typeof brainUrl !== 'string' ||
        typeof requestId !== 'string' ||
        typeof confirmedFolder !== 'string'
      )
        throw new Error('Invalid folder removal request.');
      pendingRemovals.set(requestId, {
        projectUrl: currentCloudBrainUrl(brainUrl),
        client,
        confirmedFolder,
      });
      try {
        return await client.request(kind, addressed);
      } finally {
        pendingRemovals.delete(requestId);
      }
    }
    return client.request(kind, addressed);
  };

  const stagingBase = join(deps.paths.dataDir, STAGING_ROOTS_DIR);
  const stagingRoots = createStagingRoots(stagingBase);
  const folderBindings = createRemoteFolderBindingManager({
    request,
    roots: {
      loadBindings: deps.appBindings,
      currentPrincipal: deps.currentPrincipal,
      stagingRoots,
      realpath: (folder) => realpathSync(folder),
      logger: deps.logger,
    },
    subscribe: (listener) => {
      folderListeners.add(listener);
      return () => folderListeners.delete(listener);
    },
    onError: (method, error) =>
      deps.logger.warn(
        { method, err: error instanceof Error ? error : new Error(String(error)) },
        'background host folder call failed',
      ),
  });

  const frontDoor = createRemoteAccountAuth(relayMethod(request, 'front-door'), (method, error) =>
    deps.logger.warn(
      { method, err: error instanceof Error ? error : new Error(String(error)) },
      'background host account call failed',
    ),
  );

  return {
    folderBindings,
    stagingRoots,
    stagingBase,
    frontDoor,
    activeService: () => (status === 'running' ? control?.hello.service : undefined),
    activeTrayHost: () => {
      if (status !== 'running' || control === null) return null;
      return trayHosts.get(control) ?? null;
    },
    gatewayExpectation: () => expectation,
    status: () => status,
    onStatus(listener) {
      statusListeners.add(listener);
      return () => statusListeners.delete(listener);
    },
    onPersonalSettingsChanged(listener) {
      personalSettingsListeners.add(listener);
      return () => personalSettingsListeners.delete(listener);
    },
    async ask(kind, params) {
      const client = control ?? (await connect(null));
      if (!client) return { answered: false };
      return { answered: true, reply: await client.request(kind, params) };
    },
    reportChats(reported) {
      chats = [...reported];
      if (control) sendChats(control);
    },
    reportOpenBrains(brains) {
      openBrains = [...brains];
      if (control) sendOpenBrains(control);
    },
    reportPollingState(state) {
      if (polling === state) return;
      polling = state;
      if (control) sendPollingState(control);
    },
    drainForUpdate(
      timeoutMs = 20_000 +
        (windowsInstall ? GIT_OPERATION_ANSWER_WAIT_MS + REGISTERED_RETIRE_WAIT_MS : 0),
    ) {
      if (leaveUpdatePlace !== null) {
        closed = true;
        return Promise.resolve();
      }
      if (updateDrain !== null) return updateDrain;
      waitingToResumeUpdate = false;
      const endHost = async (): Promise<boolean> => {
        if (reconnect) clearInterval(reconnect);
        reconnect = undefined;
        let client = control ?? (await connecting);
        let temporary = false;
        if (client === null) {
          const owner = await inspectGatewayOwner(deps.paths, {
            client: 'app',
            version: deps.version,
            lock: gatewayLock,
            expectation,
          });
          if (owner.kind === 'none') return true;
          if (owner.kind === 'owner' && leaveNewerAppHost(owner)) return false;
          if (owner.kind === 'stopping') {
            if (!(await waitForProcessExit(owner.pid, Date.now() + timeoutMs)))
              throw new BackgroundHostDrainError('incomplete', 'timeout');
            return true;
          }
          if (owner.kind !== 'owner')
            throw new BackgroundHostDrainError('incomplete', `owner-${owner.kind}`);
          client = owner.control;
          followOnlyQuit(owner.control);
          temporary = true;
        }
        try {
          await drain(client, timeoutMs, windowsInstall ? { windowsInstall: true } : {});
          waitingToResumeUpdate = true;
        } catch (error) {
          if (control === null) {
            owedStart ??= 'retry';
            setStatus('connecting');
          }
          throw error;
        } finally {
          if (temporary) client.close();
        }
        return true;
      };
      updateDrain = endHost()
        .then(async (ended) => {
          if (ended) leaveUpdatePlace = await takePlaceForUpdate({ ...deps, startWaitMs, endHost });
          closed = true;
        })
        .catch((error: unknown) => {
          if (waitingToResumeUpdate) owedStart ??= 'retry';
          waitingToResumeUpdate = false;
          const failure =
            error instanceof BackgroundHostDrainError
              ? error
              : new BackgroundHostDrainError('incomplete');
          deps.logger.warn(
            {
              phase: 'update-drain',
              reason: failure.reason,
              cause: failure.category,
              startOwed: owedStart !== null,
            },
            'background host update drain did not complete',
          );
          throw failure;
        })
        .finally(() => {
          updateDrain = null;
          if (closed || control !== null) return;
          armReconnect();
          if (owedStart !== null) void connect('retry');
        });
      return updateDrain;
    },
    beginQuit() {
      quitting = true;
    },
    resumeAfterUpdate() {
      giveUpdatePlaceBack();
      quitting = false;
      heldLaunch = null;
      if (waitingToResumeUpdate && replacement === 'pending') replacement = 'idle';
      waitingToResumeUpdate = false;
      closed = false;
      armReconnect();
      void connect('app');
    },
    async attach() {
      await connect('app');
      return status;
    },
    async serviceAtStart() {
      const startEnds = Date.now() + startWaitMs;
      let attaching: Promise<unknown> | null = connect('app').finally(() => {
        attaching = null;
      });
      for (;;) {
        if (control !== null) return { kind: 'service', service: control.hello.service };
        if (status === 'unverified' && unverifiedOwner?.category === 'different-owner')
          return { kind: 'conflict' };
        const withinStart = Date.now() < startEnds;
        const waiting =
          status === 'unverified' || (status === 'connecting' && ownerStopping)
            ? withinStart
            : status === 'connecting';
        if (closed || !waiting) return { kind: 'unavailable', message: unavailableNotice() };
        await new Promise<void>((resolve, reject) => {
          const stopWaiting = () => {
            startWaiters.delete(wake);
            clearTimeout(startTimer);
          };
          const wake = () => {
            stopWaiting();
            resolve();
          };
          const startTimer = withinStart ? setTimeout(wake, startEnds - Date.now()) : undefined;
          startTimer?.unref?.();
          startWaiters.add(wake);
          attaching?.then(wake, (error: unknown) => {
            stopWaiting();
            reject(error);
          });
        });
      }
    },
    onBrainDeleted(listener) {
      deletedListeners.add(listener);
      return () => deletedListeners.delete(listener);
    },
    async checkLocalBrainDeletion(request) {
      const reply = await deletionCall(
        request.brainId,
        CheckLocalBrainDeletionReplySchema,
        (client) => client.request(CHECK_LOCAL_BRAIN_DELETION_REQUEST, request),
      );
      if (reply.kind !== 'not-started') return reply;
      return reply.reason === 'unanswered'
        ? { kind: 'unavailable', message: unavailableNotice() }
        : { kind: 'refused', reason: reply.reason };
    },
    async deleteUnavailableLocalBrain(request, requestId) {
      const reply = await deletionCall(
        request.brainId,
        DeleteUnavailableLocalBrainReplySchema,
        (client) =>
          client.request(DELETE_UNAVAILABLE_LOCAL_BRAIN_REQUEST, { ...request, requestId }),
      );
      return reply.kind === 'not-started' ? { kind: 'refused', reason: reply.reason } : reply;
    },
    async deleteOpenLocalBrain({ confirmedFolder, ...request }, requestId) {
      const reply = await deletionCall(request.brainId, BrainDeletionSchema, async (client) => {
        if (request.moveFolderToTrash) pendingDeletes.set(requestId, { client, confirmedFolder });
        try {
          return await client.request(DELETE_OPEN_LOCAL_BRAIN_REQUEST, { ...request, requestId });
        } finally {
          pendingDeletes.delete(requestId);
        }
      });
      return reply.kind === 'not-started'
        ? { kind: 'refused', refusal: { reason: reply.reason } }
        : reply;
    },
    async connectForOpen() {
      await connecting;
      const client = await connect(owedStart !== null ? 'retry' : 'open');
      if (client !== null) return { kind: 'connected', control: client };
      return {
        kind: 'unavailable',
        status,
        message:
          updateDrain !== null || waitingToResumeUpdate
            ? UPDATE_RESTART_MESSAGE
            : unavailableNotice(),
      };
    },
    async localEndpoint() {
      const client = control;
      if (client === null || status !== 'running') return { state: 'none-yet' };
      if (client.hello.version !== deps.version) return { state: 'unavailable' };
      let reply: unknown;
      try {
        reply = await client.request(LOCAL_ENDPOINT_REQUEST, {});
      } catch (error) {
        return error instanceof ControlError && error.code === 'unsupported'
          ? { state: 'unavailable' }
          : { state: 'none-yet' };
      }
      const endpoint = LocalEndpointReplySchema.safeParse(reply);
      return endpoint.success
        ? { state: 'available', endpoint: endpoint.data }
        : { state: 'unavailable' };
    },
    async start() {
      if (replacement === 'pending') replacement = 'idle';
      replacementTriesSpent = false;
      owedStart = null;
      startTries = [];
      await connecting;
      await connect('user');
      return status;
    },
    addresses() {
      const info = readClientInfo(deps.paths);
      return {
        localMcpUrl: info?.localMcpUrl ?? null,
        cloudMcpUrl: info?.cloudMcpUrl ?? null,
        logPath: deps.paths.logPath,
      };
    },
    close() {
      replacement = 'cancelled';
      closed = true;
      if (reconnect) clearInterval(reconnect);
      control?.close();
      control = null;
      folderBindings.dispose();
      wakeStartWaiters();
    },
  };
}
