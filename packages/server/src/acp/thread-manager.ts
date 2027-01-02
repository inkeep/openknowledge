/**
 * Server-hosted ACP threads: one spawned agent subprocess per thread, bridged to clients over
 * `/collab/thread`. Markdown writes reuse `AgentSessionManager` sessions keyed by `acp-<uuid>`, so
 * each edit lands under a per-session frozen origin (precedent #per-session-actor-identity) in the `agent-*` namespace.
 */

import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  methods as acpMethods,
  type ContentBlock,
  type CreateElicitationRequest,
  type CreateElicitationResponse,
  type InitializeResponse,
  type McpServer,
  type McpServerStdio,
  type PermissionOption,
  PROTOCOL_VERSION,
  type PromptCapabilities,
  RequestError,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
  type SessionUpdate,
  type SetSessionConfigOptionResponse,
  type ToolCallUpdate,
  type ToolKind,
  type WriteTextFileResponse,
} from '@agentclientprotocol/sdk';
import {
  agentIdForAcpAgent,
  CONNECTION_TYPE_HEADER,
  changedBlockRange,
  currentMcpServerName,
  displayNameFromClientName,
  type EditorId,
  type HostSnapshot,
  LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
  OK_AGENT_NAME_ENV,
  OK_CONNECTION_ID_ENV,
  OK_HOSTED_AGENT_ENV,
  OK_THREAD_ID_ENV,
  OkCliCommand,
  presenceMarkOf,
  type ToolFolders,
  threadAgentSessionId,
} from '@inkeep/openknowledge-core';
import {
  type ResolvedNewChatSettings,
  withModelAsListed,
} from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type {
  AttachmentPart,
  ElicitationField,
  ElicitationOutcome,
  PermissionResolutionReason,
  PiBridgeThreadState,
  PiBridgeWriteAction,
  PiTrustWriteAction,
  QueuedMessage,
  ShownPage,
  SteerMessage,
  ThreadAuthTerminalLaunch,
  ThreadClickLead,
  ThreadConsentDecision,
  ThreadEarlyStart,
  ThreadEvent,
  ThreadFailureDetail,
  ThreadInfo,
  ThreadInstallFailureReason,
  ThreadServerFrame,
  ThreadStatus,
  ThreadStopReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  ACP_PERMISSION_TIMEOUT_MS,
  acceptedElicitationContent,
  FIRST_MESSAGE_DROPPING_STATUSES,
  isChatAttachmentDraftId,
  isCommentRequestAttachment,
  launchFirstMessage,
  normalizeElicitationSchema,
  THREAD_REOPEN_OP_TIMEOUT_MS,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  acpReportedToolIdentity,
  asRecord,
  openKnowledgeServerTool,
} from '@inkeep/openknowledge-core/acp/tool-call-input';
import { acpRegistryAgentName } from '@inkeep/openknowledge-core/agent-registry';
import {
  LOOPBACK_VIA_SANDBOX_PROXY_ENV,
  LOOPBACK_VIA_SANDBOX_PROXY_MODES,
} from '@inkeep/openknowledge-core/cloud-token-client';
import {
  currentDesktopProduct,
  DESKTOP_PRODUCTS,
  PROTECTED_DESKTOP_PRODUCTS,
} from '@inkeep/openknowledge-core/constants/product';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openKnowledgeUploadsDir } from '@inkeep/openknowledge-core/server';
import { sessionWriterId, toBroadcasterKey } from '../agent-id.ts';
import { validateAgentId } from '../agent-id-validation.ts';
import type { AgentPresenceBroadcaster } from '../agent-presence.ts';
import { observeReadiness } from '../agent-registry-gate.ts';
import {
  type AgentSessionManager,
  agentWriteLossDetect,
  applyAgentMarkdownWrite,
  snapshotBlocks,
} from '../agent-sessions.ts';
import { REFUSAL_OUTCOMES } from '../agent-write-outcome.ts';
import { BrainOpenRefusal } from '../brain-open-refusal.ts';
import { isEditableTextDoc, isExcalidrawDoc, isMermaidDoc } from '../cc1-broadcast.ts';
import {
  CONCURRENT_OVERWRITE_REFUSED_DETAIL,
  CONCURRENT_OVERWRITE_REFUSED_TYPE,
  CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS,
  ConcurrentOverwriteRefusedError,
  logConcurrentOverwriteRefusal,
} from '../concurrent-overwrite-refused-error.ts';
import { isSupportedDocFile } from '../doc-extensions.ts';
import { tracedMkdir, tracedWriteFile } from '../fs-traced.ts';
import { compareSemver, resolveOnPath } from '../git-preflight.ts';
import type { LocalApiDispatch } from '../http/local-api-dispatch.ts';
import { writerPresenceKey } from '../identity/writer-presence-key.ts';
import type { PinoLogger } from '../logger.ts';
import { MCP_SESSION_ID_HEADER, MCP_SESSION_NAME_HEADER } from '../mcp/agent-identity.ts';
import {
  agentAccessCategory,
  agentAccessNothingSent,
} from '../mcp/brain/federated/agent-access-diagnostics.ts';
import { BRAIN_MCP_PATH } from '../mcp/brain/shared/contract.ts';
import type { WriteAdmission } from '../mutation-gate.ts';
import { publishAgentFlash } from '../storage/agent-write-flash.ts';
import { RUNTIME_VERSION } from '../version-constants.ts';
import type { AgentFileClaims } from './agent-file-claims.ts';
import {
  type AgentConnection,
  type AgentSession,
  afterEarlierUpdates,
  type HandshakeDeadline,
  HandshakeTimeoutError,
  HandshakeWindowSpentError,
  isAuthRequiredError,
  type OpenedSession,
  type SessionOpenFailure,
  type SessionOpenResult,
  type SessionOpenTarget,
  SessionPrepWindowSpentError,
  type SessionUnsupportedCause,
  savedSessionMethod,
  settleAfterEarlierUpdates,
  settleWithin,
  spawnAgentSession,
  type TerminalCleanupWait,
} from './agent-session.ts';
import {
  type AcquisitionPolicy,
  AgentStart,
  type BoundLaunch,
  type BrainAccess,
  type HostPreparation,
  preLaunchBudgetMs,
  type SessionInputs,
  type StagedBrainSkill,
  type StartedAgent,
} from './agent-start.ts';
import { isWithin } from './archive.ts';
import { buildPromptBlocks, relativeChildPath } from './attachment-blocks.ts';
import { BRAIN_SKILL_ENTRY } from './brain-skill-staging.ts';
import {
  ensureChatContextDir,
  ensureExistingChatContextDir,
  removeChatContextDir,
  resolveChatContextRead,
  sweepOrphanChatContextDirs,
  writeChatContextFile,
} from './chat-context.ts';
import { ACQUISITION_DETAIL_MAX_CHARS, redactDiagnostic } from './diagnostics.ts';
import {
  type AcpDocumentWriter,
  acpWriteFailure,
  acpWriter,
  joinedWithPage,
  writeDocumentThroughRoute,
} from './document-write.ts';
import {
  boundSessionUpdateForLog,
  coalesceChunkInto,
  limitStreamedOutput,
  releaseHeldOutput,
} from './event-log-bounds.ts';
import { exitFailureDetail } from './exit-diagnosis.ts';
import { FirstMessages, type OpeningMessage } from './first-message.ts';
import { agentVersionKey } from './install-store.ts';
import {
  AgentLaunchError,
  agentSpawnPath,
  agentToolFolders,
  claudeCliWarmUpsSettled,
  downloadFailureReason,
  isAgentInstallFailure,
  LauncherArgumentError,
  type ResolvedLaunch,
  withAgentCliEnv,
} from './launch.ts';
import { isAcpLaunchFailureReason, recordAcpLaunchFailure } from './launch-failure-log.ts';
import {
  type CloudMcpCheck,
  LaunchPreparation,
  type ManagedRuntimeNeed,
  type PreparedLaunch,
  RuntimeConsentRefusedError,
} from './launch-preparation.ts';
import {
  describeRuntime,
  type EnsureRuntimeOptions,
  ensureManagedRuntime,
  type ManagedRuntime,
  type ManagedRuntimeKind,
  RuntimeDownloadError,
} from './managed-runtime.ts';
import {
  CODEX_SANDBOX_MODE,
  type CodexSandboxNetwork,
  withCodexMcpServerEnv,
  withCodexNetworkAccess,
  withCodexUntrustedProject,
} from './model-discovery/codex-context.ts';
import {
  type AgentCapabilities,
  agentCapabilities,
  largestContextWindow,
  staleNewChatSettings,
} from './new-chat-settings/index.ts';
import { type OpenKind, OpenTimeline, type SettledOpen } from './open-timeline.ts';
import {
  isCodexMcpApproval,
  sandboxEscalatingAgent,
  type ToolCallEvidence,
} from './permissions.ts';
import { PreviewConnection } from './preview-connection.ts';
import { PreviewReplay } from './preview-replay.ts';
import { ACP_AGENT_EDITOR_IDS, type AcpRegistry, type RegistryAgent } from './registry.ts';
import {
  requestSteering,
  type SteeringOutcome,
  type SteerRoute,
  steerRouteFor,
} from './steer-route.ts';
import { type TerminalAuthBase, terminalAuthLaunch, threadAuthMethods } from './terminal-auth.ts';
import { AcpTerminalSet, type TranscriptLimit } from './terminals.ts';
import {
  closedDuring,
  NO_LIVE_SESSION,
  queueFull,
  RESTARTED_DURING_SIGN_IN,
  refuseThreadCommand,
  type ThreadCommand,
  type ThreadPhase,
  type ThreadRefusal,
  type ThreadRestart,
} from './thread-command-state.ts';
import { ThreadOpError, ThreadRefusalError } from './thread-op-error.ts';
import {
  type AfterUpdate,
  acpThreadStoreRoots,
  acpThreadsDir,
  type PersistedThreadMeta,
  ThreadPersistenceStore,
  userMessageDigest,
} from './thread-persistence.ts';
import type { ThreadSavedLogFailure, ThreadSavedLogStateKind } from './thread-saved-log-machine.ts';
import {
  ACP_THREAD_STATUS_RULES,
  type AcpThreadStatusTrigger,
  stepAcpThreadStatus,
} from './thread-status-state.ts';
import { clampThreadTitle, deriveThreadTitle } from './thread-title.ts';
import {
  stepThreadTurn,
  THREAD_TURN_IDLE,
  THREAD_TURN_TRANSITIONS,
  type ThreadTurnEvent,
  type ThreadTurnResult,
  type ThreadTurnState,
  type TurnRequestId,
  type TurnStop,
  turnCancelRequested,
  turnStoppedUnwatched,
  type UndeliveredSteerHome,
  undeliveredSteerHome,
} from './thread-turn-machine.ts';
import { reportAcpTransition } from './transition-telemetry.ts';
import {
  type AgentIntent,
  EarlyAgent,
  type EarlyStartMiss,
  FAILED_EARLY_START,
  UNCLAIMED_AGENT_LIFETIME_MS,
  type UnclaimedStopReason,
} from './unclaimed-agent.ts';
import {
  AFTER_UPDATE_CHECK_NOTE,
  AFTER_UPDATE_NOTE,
  blockerOf,
  cutOffStands,
  quietNow,
  SYSTEM_UPDATE_HOLD_CLOCK,
  type TranscriptTailEntry,
  toolCallOpenAfter,
  transcriptTailEntry,
  type UpdateBlocker,
  type UpdateHoldClock,
  type UpdateHoldSignal,
  type UpdateStopKind,
  type UpdateStopTrigger,
} from './update-hold.ts';

export const MAX_ACP_THREADS = 8;
export const MAX_QUEUED_PROMPTS = 20;
const EVENT_LOG_LIMIT = 5_000;
const DEFAULT_IDLE_REAP_MS = 60 * 60 * 1000;
const REAP_SWEEP_MS = 5 * 60 * 1000;
const CONSENT_TIMEOUT_MS = 5 * 60 * 1000;

type PermissionTeardownReason = Exclude<PermissionResolutionReason, 'timeout'>;

function awaitingPerson(t: ThreadRecord): boolean {
  return t.pendingPermissions.size > 0 || t.pendingElicitations.size > 0;
}

function toolCallsAwaitingPerson(t: ThreadRecord): ReadonlySet<string> {
  const toolCallIds = new Set<string>();
  for (const { toolCallId } of t.pendingPermissions.values()) toolCallIds.add(toolCallId);
  for (const { toolCallId } of t.pendingElicitations.values()) {
    if (toolCallId !== null) toolCallIds.add(toolCallId);
  }
  return toolCallIds;
}

const BLOCKING_CONSENT_TIMEOUT_MS = Math.floor(THREAD_REOPEN_OP_TIMEOUT_MS / 2);
const RUNTIME_PROGRESS_THROTTLE_MS = 400;
const KILL_GRACE_MS = 5_000;
const DESTROY_KILL_GRACE_MS = 2_000;
const EVENT_FLUSH_MS = 25;
const REPLAY_CHUNK_SIZE = 512;
const DEFAULT_UNWATCHED_TURN_CANCEL_MS = 10 * 60 * 1000;
const DEFAULT_UNWATCHED_TURN_KILL_MS = 20 * 60 * 1000;
const DEFAULT_STEER_STALL_MS = 10_000;
const DEFAULT_TURN_STALL_MS = 3 * 60 * 1000;
const DEFAULT_RESUMED_TURN_QUIET_MS = 5_000;
const DEFAULT_AUTHENTICATE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 90 * 1000;
const DEFAULT_RETRY_REPLY_WITHIN_MS = THREAD_REOPEN_OP_TIMEOUT_MS - 10_000;
const STDERR_TAIL_LINES = 40;
const CRASH_REPORT_STATUSES: ReadonlySet<ThreadStatus> = new Set([
  'ready',
  'auth_required',
  'authenticating',
]);
const SIGN_IN_OUTPUT_LINES = 6;
const RESUME_REPLAY_QUIESCENCE_MS = 300;
const RESUME_REPLAY_MAX_WAIT_MS = 3_000;
const SESSION_NOT_FOUND = -32_002;
const STOPPED_BEFORE_SETTINGS = 'the agent stopped before it had its settings back';
const RESUME_STALL_AFTER_WINDOW_MS = THREAD_REOPEN_OP_TIMEOUT_MS - DEFAULT_RETRY_REPLY_WITHIN_MS;
const CONCURRENT_OVERWRITE_REFUSED_CODE = -32009;
type SavedSessionSettings = Pick<ThreadInfo, 'modes' | 'configOptions'>;
interface SessionSettings {
  readonly configOptions: Readonly<Record<string, string | boolean>>;
  readonly mode?: string;
  readonly defaultModes?: readonly string[];
  readonly stateUnknown?: { readonly configOptions: boolean; readonly mode: boolean };
}

export const ACP_ENVIRONMENT_NOTE =
  'Note on your environment: you are running inside the OpenKnowledge app, ' +
  'connected over ACP (Agent Client Protocol) — not inside your own terminal app. ' +
  "Your host CLI's terminal UI is not present, so its built-in slash commands " +
  '(such as /tasks or /bashes) and keyboard shortcuts (such as Ctrl+O) do not ' +
  'exist here; never recommend them. The only slash commands available to the ' +
  'user are the ones you advertise over ACP.';

export interface BrainSkillNoteInput {
  skillPath: string;
  inline?: boolean;
}

export function buildEnvironmentNote(skill: BrainSkillNoteInput | null): string {
  if (skill === null) return ACP_ENVIRONMENT_NOTE;
  const name = basename(dirname(skill.skillPath));
  const pointer =
    skill.inline === true
      ? 'This brain uses OpenKnowledge. Its agent skill (SKILL.md) is attached to this message. ' +
        'Follow it before editing any markdown here; it overrides generic markdown habits. ' +
        `If you already have the \`${name}\` skill loaded, skip it.`
      : `This brain uses OpenKnowledge. Its agent skill is at \`${skill.skillPath}\`. ` +
        'Read it before editing any markdown here; it overrides generic markdown habits, ' +
        'and you may read its `references/` files by path when it points to them. ' +
        `If you already have the \`${name}\` skill loaded, skip the read.`;
  return `${ACP_ENVIRONMENT_NOTE}\n\n${pointer}`;
}

const INLINE_SKILL_AGENT_IDS: ReadonlySet<string> = new Set(['gemini']);

export function deliversSkillInline(agentRef: {
  source: 'registry' | 'custom';
  id: string;
}): boolean {
  return agentRef.source === 'registry' && INLINE_SKILL_AGENT_IDS.has(agentRef.id);
}

export function inlineSkillBlock(
  skillPath: string,
  text: string,
  capabilities: PromptCapabilities | null | undefined,
): ContentBlock {
  if (capabilities?.embeddedContext !== true) {
    return {
      type: 'text',
      text: `\n\n--- OpenKnowledge skill: ${BRAIN_SKILL_ENTRY} ---\n${text}\n--- End skill ---`,
    };
  }
  return {
    type: 'resource',
    resource: { uri: pathToFileURL(skillPath).href, text, mimeType: 'text/markdown' },
  };
}

const CREATE_SUBMISSION_WINDOW_MS = 10 * 60 * 1000;

interface CreateThreadParams {
  acpPreview?: true;
  agent: { source: 'registry' | 'custom'; id: string };
  submissionId?: string;
  clickLead?: ThreadClickLead;
  prompt?: string;
  attachmentDraftId?: string;
  attachments?: readonly AttachmentPart[];
  shownPage?: ShownPage;
  documentPath?: string;
  commentThreadId?: string;
  titleHint?: string;
  newChatSettings?: ResolvedNewChatSettings;
}

type CreateSubmission =
  | { readonly starting: Promise<ThreadInfo> }
  | { readonly threadId: string; readonly answeredAt: number };

function submissionExpired(submission: CreateSubmission): boolean {
  return (
    'answeredAt' in submission &&
    submission.answeredAt < performance.now() - CREATE_SUBMISSION_WINDOW_MS
  );
}

export { ThreadOpError, ThreadRefusalError };

class AuthenticateTimeoutError extends Error {
  constructor() {
    super('authenticate timed out');
    this.name = 'AuthenticateTimeoutError';
  }
}

class PromptCancelledBeforeDispatchError extends Error {
  constructor() {
    super('prompt build cancelled before dispatch');
    this.name = 'PromptCancelledBeforeDispatchError';
  }
}

function threadRestartedDuringSignIn(): ThreadRefusalError {
  return new ThreadRefusalError(RESTARTED_DURING_SIGN_IN);
}

function noLiveSession(): ThreadRefusalError {
  return new ThreadRefusalError(NO_LIVE_SESSION);
}

function refusedByAgent(err: RequestError): ThreadOpError {
  return new ThreadOpError('not-ready', agentErrorMessage(err), { cause: err });
}

function threadClosedDuring(operation: 'resume' | 'retry' | 'sign-in'): ThreadRefusalError {
  return new ThreadRefusalError(closedDuring(operation));
}

type Subscriber = (frame: ThreadServerFrame) => void;

type DroppedParts = Awaited<ReturnType<typeof buildPromptBlocks>>['dropped'];

type ConsentEvent = Extract<
  ThreadEvent,
  { kind: `${string}_consent_request` | `${string}_consent_resolved` }
>;

interface PendingConsent {
  resolve: (decision: ThreadConsentDecision) => void;
  timer: ReturnType<typeof setTimeout>;
}

const LAUNCH_WARMUP_STOP_GRACE_MS = 2_000;

function registryAgentsByRecentUse(threads: Iterable<ThreadRecord>): string[] {
  const lastUse = new Map<string, number>();
  for (const t of threads) {
    if (t.agentRef.source !== 'registry') continue;
    lastUse.set(t.agentRef.id, Math.max(lastUse.get(t.agentRef.id) ?? 0, t.info.lastActivityAt));
  }
  return [...lastUse.entries()].sort(([, a], [, b]) => b - a).map(([id]) => id);
}

interface LaunchTicket {
  readonly openKind: OpenKind;
  readonly openTimeline: OpenTimeline;
  settledLog: { readonly launchKind: ResolvedLaunch['kind'] | undefined } | null;
  readonly prepared: PreparedLaunch;
  readonly cloudMcpCheck: Promise<CloudMcpCheck> | null;
  harnessMcp: SessionInputs['harnessMcp'];
  replyBy: number | null;
  installing: boolean;
  timedOut: boolean;
}

type SessionStarter = Pick<StartedAgent, 'agent' | 'init'> & Partial<Pick<StartedAgent, 'session'>>;

interface AskedDraft {
  readonly toolCallId: string;
  readonly path: string;
  readonly madeFrom: string | undefined;
  readonly markdown: string;
}

interface ThreadRecord {
  info: ThreadInfo;
  previewOpeningId?: string;
  unclaimed: boolean;
  documentPath?: string;
  agentRef: { source: 'registry' | 'custom'; id: string };
  cwd: string;
  attachmentDraftId?: string;
  additionalDirectories?: string[];
  chatContextDir?: string;
  chatContextGranted: boolean;
  agent: AgentSession | null;
  terminalAuthBase: TerminalAuthBase | null;
  sessionId: string | null;
  sessionReopenFailed: boolean;
  agentSessionId: string;
  events: ThreadEvent[];
  baseSeq: number;
  userMessageDigests: Map<number, string>;
  logResolved: boolean;
  logResolution: Promise<void> | null;
  archivedPicks: Promise<void>;
  agentStopping: Promise<void>;
  openTurnOnDisk: { lastTs: number | null } | null;
  restart: ThreadRestart;
  cwdBeforeResume: string | null;
  configChangeSeen: (() => Promise<void>) | null;
  settingsBeforeResume: SavedSessionSettings | null;
  authInFlight: boolean;
  launchTicket: LaunchTicket | null;
  suppressUpdates: boolean;
  lastSuppressedAt: number;
  subscribers: Set<Subscriber>;
  pendingPermissions: Map<
    string,
    {
      resolve: (response: RequestPermissionResponse) => void;
      timer: ReturnType<typeof setTimeout>;
      child: boolean;
      offeredOptionIds: ReadonlySet<string>;
      toolCallId: string;
    }
  >;
  pendingElicitations: Map<
    string,
    {
      resolve: (response: CreateElicitationResponse) => void;
      timer: ReturnType<typeof setTimeout>;
      child: boolean;
      fields: readonly ElicitationField[];
      toolCallId: string | null;
    }
  >;
  reportedToolCalls: Map<string, ToolCallEvidence>;
  toolCallReportWaiters: Map<string, Array<() => void>>;
  cancelsSent: number;
  pendingRuntimeConsent: Map<string, PendingConsent>;
  pendingBinaryConsent: Map<string, PendingConsent>;
  pendingPiBridgeConsent: Map<string, PendingConsent>;
  pendingProjectTrustConsent: Map<string, PendingConsent>;
  projectConfig: ProjectConfigMode | null;
  piBridgeDeclined: boolean;
  lastPiBridgeStatus: PiBridgeThreadState | null;
  stderrTail: string[];
  drainStderr: (() => Promise<void>) | null;
  authStderr: string[] | null;
  turn: ThreadTurnState;
  turnSince: number;
  steerStallTimer: ReturnType<typeof setTimeout> | null;
  steerWire: Promise<void>;
  unansweredSteers: Map<TurnRequestId, () => void>;
  returnedSteers: Map<string, ReturnedSteer>;
  editHolds: Set<string>;
  stallTimer: ReturnType<typeof setTimeout> | null;
  resumedTurn: TurnRequestId | null;
  resumedQuietTimer: ReturnType<typeof setTimeout> | null;
  openToolCalls: Map<string, ToolKind | null>;
  askedDrafts: readonly AskedDraft[];
  streamedOutput: Map<string, TranscriptLimit>;
  agentActivityAt: number;
  unwatchedSince: number | null;
  pendingBroadcast: ThreadEvent[];
  pendingBroadcastFromSeq: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
  statusSince: number;
  hadUserMessage: boolean;
  agentPage: AgentPage;
  toldInTurn: { page?: ShownPage | 'unknown' };
  untitledTitle: string;
  titleHint?: string;
  newChatSettings?: ResolvedNewChatSettings;
  defaultModes?: readonly string[];
  hostedMarker: OkMcpHostedMarker;
  envNotePending: boolean;
  envFingerprint: string | null;
  routeFailures: RouteFailure[];
  openKnowledgeToolCalls: Set<string>;
  projectSkill: StagedBrainSkill | null;
  cloudMcp: McpServerStdio | null;
  agentCli: AgentBrainCli | undefined;
  cloudAccountId?: string;
  chatAccount?: Promise<string | null>;
  signInEnv?: Readonly<Record<string, string>>;
  afterUpdate: AfterUpdateDebt;
  toolCallsOpenForUpdate: Set<string>;
  updateStop: UpdateStop;
  updateStopSince: number;
}

type UpdateStop =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'awaiting-quiet';
      readonly cutOff: () => void;
      readonly release: () => void;
    }
  | { readonly kind: 'cancel-sent'; readonly midTool: boolean; readonly release: () => void }
  | { readonly kind: 'ending-anyway'; readonly release: () => void }
  | { readonly kind: 'cancel-unanswered'; readonly midTool: boolean };

const NO_UPDATE_STOP: UpdateStop = Object.freeze({ kind: 'none' });

type TurnEnding = 'cancelled' | 'finished' | 'abandoned';

type AfterUpdateCutOff =
  | { readonly atSeq: number; readonly next: 'continue'; readonly midTool: boolean }
  | { readonly atSeq: number; readonly next: 'check-next-prompt' };

interface HeldTake {
  readonly taker: object;
  readonly reqId: string;
  readonly messages: readonly QueuedMessage[];
}

interface AfterUpdateDebt {
  cutOff: AfterUpdateCutOff | null;
  marked?: AfterUpdateCutOff;
  saved: readonly QueuedMessage[];
  restored: readonly QueuedMessage[];
  taken: readonly HeldTake[];
  owed: boolean;
  noteSentLast: boolean;
}

function nothingOwedAfterUpdate(): AfterUpdateDebt {
  return { cutOff: null, saved: [], restored: [], taken: [], owed: false, noteSentLast: false };
}

function owesAfterUpdate(t: ThreadRecord): boolean {
  return t.afterUpdate.cutOff?.next === 'continue' || t.afterUpdate.saved.length > 0;
}

function keepsAfterUpdate(t: ThreadRecord): boolean {
  const debt = t.afterUpdate;
  return (
    debt.cutOff !== null ||
    debt.saved.length > 0 ||
    debt.restored.length > 0 ||
    debt.taken.length > 0
  );
}

function restoredAfterUpdate(saved: AfterUpdate | undefined): AfterUpdateDebt {
  if (saved === undefined) return nothingOwedAfterUpdate();
  const restored = saved.messages ?? [];
  const { cutOffAtSeq } = saved;
  const cutOff: AfterUpdateCutOff | null =
    cutOffAtSeq === undefined
      ? null
      : saved.midTool === true
        ? { atSeq: cutOffAtSeq, next: 'check-next-prompt' }
        : restored.length > 0
          ? null
          : { atSeq: cutOffAtSeq, next: 'continue', midTool: false };
  return { cutOff, saved: [], restored, taken: [], owed: true, noteSentLast: false };
}

const AFTER_UPDATE_RESUMES_AT_ONCE = 2;

export interface HarnessManagedMcpEntryHit {
  editorId: EditorId;
  scope: 'project' | 'user';
  configPath: string;
  serverName: string;
}

export type PiAcpBridgeProbe = {
  cwd: string;
  bridgePath: string;
  trustPath: string;
} & (
  | { project: 'unavailable'; error: string }
  | {
      project: 'ready';
      canonicalCwd: string;
      bridge: 'absent' | 'own-current' | 'own-stale' | 'foreign' | 'unreadable';
      trust: 'trusted' | 'untrusted' | 'unreadable';
      bridgeLoadable: boolean;
      otherExtensions: readonly string[];
    }
);

const MAX_CONFIG_PATHS = 20;

export interface ProjectConfigCheck {
  readonly brainId: string;
  readonly brainName: string;
  readonly shared: boolean;
  readonly found: readonly string[];
  readonly complete: boolean;
  readonly saved?: 'trusted' | 'declined';
  readonly changed?: {
    readonly added: readonly string[];
    readonly changed: readonly string[];
    readonly earlier?: true;
  };
  readonly changeSeen?: () => Promise<void>;
  readonly safeMode: (needs: 'plugin' | 'scratch') => Promise<ProjectConfigSafeMode>;
}

export interface ProjectConfigSafeMode {
  readonly claudePluginDir?: string | null;
  readonly scratch?: string;
  readonly releasePlugin?: () => Promise<void>;
}

type ProjectConfigMode =
  | { readonly kind: 'full' }
  | {
      readonly kind: 'safe';
      readonly claudePluginDir: string | null;
      readonly untrustedCwd?: string;
    };

const CODEX_UNTRUSTED_FLOOR = '2.14.0';
const NO_SCRATCH_MESSAGE =
  "Couldn't start this chat without the brain's agent config files. Allow them in the brain's Folder sync settings, or try again.";

type ProjectConfigSwitch = 'claude-settings' | 'codex-untrusted' | 'scratch';

function projectConfigSwitch(
  agentRef: { source: 'registry' | 'custom'; id: string },
  version: string | undefined,
): ProjectConfigSwitch {
  if (registryAgent(agentRef, 'claude-acp')) return 'claude-settings';
  if (
    registryAgent(agentRef, 'codex-acp') &&
    version !== undefined &&
    compareSemver(version, CODEX_UNTRUSTED_FLOOR) >= 0
  )
    return 'codex-untrusted';
  return 'scratch';
}

export function withProjectConfigLaunchEnv(
  env: Record<string, string>,
  mode: ProjectConfigMode | null,
): Record<string, string> {
  if (mode?.kind !== 'safe' || mode.untrustedCwd === undefined) return env;
  return withCodexUntrustedProject(env, mode.untrustedCwd);
}

export interface PiAcpBridgeEnsureResult {
  ok: boolean;
  bridgePath: string;
  bridge: PiBridgeWriteAction;
  trust: PiTrustWriteAction;
  error?: string;
}

type PiBridgeOutcome = 'loadable' | 'unavailable' | 'unknown';

function isPiBridgeAgent(agentRef: { source: 'registry' | 'custom'; id: string }): boolean {
  return agentRef.source === 'registry' && ACP_AGENT_EDITOR_IDS[agentRef.id] === 'pi';
}

interface AcpThreadManagerCommonOptions {
  readonly acpPreviewAvailable?: boolean;
  readonly acpPreviewDefault?: boolean;
  contentDir: string | (() => string);
  writeAdmission?: WriteAdmission;
  legacyCwds?: readonly string[];
  threadOwner?: string;
  threadCwdRoots?: readonly string[];
  localDir: string;
  testAgentsFile?: string;
  globalDir: string | null;
  registry: AcpRegistry;
  environmentNote?: (
    threadId: string,
    agentId: string,
    route: AgentBrainRoute,
    hostedMarker: OkMcpHostedMarker,
  ) => string | undefined;
  cloudDivergenceNote?: string;
  projectSkillReminder?: (
    threadId: string,
    agent: { source: 'registry' | 'custom'; id: string },
  ) => string | null;
  onThreadCreate?: (
    agent: { source: 'registry' | 'custom'; id: string },
    threadId: string,
    resumedFrom?: string,
  ) => string | undefined | Promise<string | undefined>;
  onSessionEnd?: (threadId: string, cwd: string) => void | Promise<void>;
  trustAgentCwd?: (threadId: string) => boolean;
  workspaceOutdated?: (threadId: string) => boolean;
  onChatOpened?: () => void;
  onPromptSent?: () => void;
  onThreadsChanged?: () => void;
  agentPresenceBroadcaster?: AgentPresenceBroadcaster | null;
  presenceOwner?: string;
  isExcludedPath: (relPath: string) => boolean;
  isIgnoredPath: (relPosix: string) => boolean;
  getServerUrl?: () => string;
  getMcpHttp?: (chat: { readonly threadId: string; readonly accountId: string | null }) => Promise<{
    readonly url: string;
    readonly headers: readonly { readonly name: string; readonly value: string }[];
  } | null>;
  getMcpStdioCommand?: () => OpenKnowledgeMcpStdioCommand | null | undefined;
  resolveCloudMcp?: () => Promise<McpServerStdio | null>;
  threadIdEnv?: boolean;
  okProjectMcp?: (agentId: string) => boolean;
  agentCli?: AgentBrainCli;
  probeHarnessManagedMcpEntry?: (
    editorId: EditorId,
    cwd: string,
    folders: ToolFolders,
    userOnly?: boolean,
  ) => HarnessManagedMcpEntryHit | null | Promise<HarnessManagedMcpEntryHit | null>;
  probePiAcpBridge?: (cwd: string) => PiAcpBridgeProbe | Promise<PiAcpBridgeProbe>;
  checkProjectConfig?: (input: {
    readonly threadId: string;
    readonly agent: { source: 'registry' | 'custom'; id: string };
    readonly cwd: string;
  }) => Promise<ProjectConfigCheck | null>;
  hostSnapshot?: () => Promise<HostSnapshot>;
  ensurePiAcpBridge?: (
    cwd: string,
    approvedCanonicalCwd: string,
  ) => PiAcpBridgeEnsureResult | Promise<PiAcpBridgeEnsureResult>;
  runtimeInstall?: {
    root?: string;
    fetchImpl?: typeof fetch;
    downloadTiming?: EnsureRuntimeOptions['downloadTiming'];
  };
  resolveLoginShellPath?: () => Promise<string | null>;
  warmAgentLaunches?: boolean;
  agentCapabilities?: (agentId: string) => AgentCapabilities;
  openClock?: () => number;
  onOpenSettled?: (open: SettledOpen) => void;
  projectSkillSourceDir?: string | null;
  attachProjectSkill?: (
    threadId: string,
    agent: { source: 'registry' | 'custom'; id: string },
  ) => boolean;
  terminalAuthAvailable?: boolean;
  log: PinoLogger;
  maxThreads?: number;
  unclaimedAgentLifetimeMs?: number;
  idleReapMs?: number;
  steerStallMs?: number;
  authenticateTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  retryReplyWithinMs?: number;
  unwatchedTurnCancelMs?: number;
  unwatchedTurnKillMs?: number;
  turnStallMs?: number;
  resumedTurnQuietMs?: number;
  agentFileClaims?: AgentFileClaims;
  permissionTimeoutMs?: number;
  updateHold?: UpdateHoldSignal;
  updateHoldClock?: UpdateHoldClock;
}

type AcpBrainDocumentWrites =
  | { readonly localApi?: LocalApiDispatch; readonly writeDocument?: never }
  | { readonly writeDocument: AcpDocumentWriter; readonly localApi?: never };

type AcpBrainThreadManagerOptions = AcpBrainThreadManagerFields & AcpBrainDocumentWrites;

interface AcpBrainThreadManagerFields {
  readonly attachmentSources: 'project';
  readonly sessionManager?: AgentSessionManager;
  readonly hostFileAccess?: boolean;
  readonly resolveEmbed?: (basename: string, sourcePath: string) => string | null;
  readonly readDocText?: (path: DocumentPath) => Promise<string | null>;
  readonly createMissingDocument?: (
    path: DocumentPath,
    writer: AcpPageWriter,
  ) => Promise<DocumentPath>;
}

export interface AcpPageWriter {
  readonly actor: string;
  readonly session: string;
  readonly threadId: string;
  readonly agentId: string;
}

interface AcpEmbeddedThreadManagerOptions {
  readonly attachmentSources: 'embedded';
  readonly hostFileAccess: false;
  readonly sessionManager?: never;
  readonly resolveEmbed?: never;
  readonly localApi?: never;
  readonly writeDocument?: never;
  readonly readDocText?: never;
  readonly createMissingDocument?: never;
}

export type AcpThreadManagerOptions = AcpThreadManagerCommonOptions &
  (AcpBrainThreadManagerOptions | AcpEmbeddedThreadManagerOptions);

export interface OpenKnowledgeMcpStdioCommand {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export function buildOpenKnowledgeMcpStdioCommand(
  localOpCliArgs: readonly string[] | undefined,
  port: number,
  deps?: {
    resolveCommand?: (name: string) => string | null;
    log?: PinoLogger;
    env?: Readonly<Record<string, string | undefined>>;
  },
): OpenKnowledgeMcpStdioCommand {
  const server = OkCliCommand.resolve({
    host: localOpCliArgs === undefined ? undefined : { cliArgs: localOpCliArgs },
    ...(deps?.env === undefined ? {} : { env: deps.env }),
  }).stdioServer(['mcp', '--port', String(port)]);
  const { command, args } = server;
  const channel = Object.keys(server.env).length > 0 ? { env: server.env } : {};
  if (command.includes('/') || command.includes('\\')) return { command, args, ...channel };
  const resolved = (deps?.resolveCommand ?? ((name) => resolveOnPath(name, agentSpawnPath())))(
    command,
  );
  if (resolved === null) {
    deps?.log?.warn(
      { command },
      '[acp-threads] OpenKnowledge MCP stdio command did not resolve on PATH — injecting the bare name, which fails for harnesses that spawn MCP children under a minimal PATH',
    );
    return { command, args, ...channel };
  }
  return { command: resolved, args, ...channel };
}

const BRAIN_CLI_DEFAULT_MODES: Readonly<Record<string, string>> = {
  'codex-acp': CODEX_SANDBOX_MODE,
};

export interface AgentCliSandboxAccess {
  readonly wholeHosts: readonly string[];
  scopedHosts(threadId: string): Promise<readonly string[]>;
  threadEnv(threadId: string, accountId?: string): Promise<Readonly<Record<string, string>>>;
  threadAccount?(threadId: string): Promise<string | undefined>;
}

export type AgentBrainRoute = 'cli' | 'mcp';

export function preferredRoute(t: {
  agentCli: AgentBrainCli | undefined;
  agentRef: { source: 'registry' | 'custom'; id: string };
}): AgentBrainRoute {
  if (t.agentCli === undefined || currentDesktopProduct() === DESKTOP_PRODUCTS.oss) return 'mcp';
  if (!sandboxEscalatingAgent(t.agentRef.id)) return 'cli';
  return t.agentCli.sandboxAccess !== undefined && t.agentRef.source === 'registry' ? 'cli' : 'mcp';
}

export interface AgentBrainCli {
  readonly binDir: string;
  readonly pin: Readonly<Record<string, string>>;
  readonly sandboxAccess?: AgentCliSandboxAccess;
  codexNetwork?(folders: ToolFolders): Promise<CodexSandboxNetwork>;
}

function registryAgent(agentRef: { source: 'registry' | 'custom'; id: string }, id: string) {
  return agentRef.source === 'registry' && agentRef.id === id;
}

const OWN_MCP_SERVERS = PROTECTED_DESKTOP_PRODUCTS.flatMap((product) =>
  [product.mcpServerName, ...product.retiredMcpServerNames].map((serverName) => ({ serverName })),
);

export async function agentCliSessionMeta(
  agentRef: { source: 'registry' | 'custom'; id: string },
  cli: AgentBrainCli | undefined,
  threadId: string,
): Promise<{ _meta?: Record<string, unknown> }> {
  if (cli?.sandboxAccess === undefined || !registryAgent(agentRef, 'claude-acp')) return {};
  const allowedDomains = await cli.sandboxAccess.scopedHosts(threadId);
  return {
    _meta: {
      claudeCode: {
        options: {
          settings: {
            deniedMcpServers:
              preferredRoute({ agentCli: cli, agentRef }) === 'mcp'
                ? OWN_MCP_SERVERS.filter(({ serverName }) => serverName !== currentMcpServerName())
                : OWN_MCP_SERVERS,
            ...(allowedDomains.length === 0
              ? {}
              : { sandbox: { network: { allowedDomains: [...allowedDomains] } } }),
          },
        },
      },
    },
  };
}

export function withProjectConfigMode(
  meta: { _meta?: Record<string, unknown> },
  agentRef: { source: 'registry' | 'custom'; id: string },
  mode: ProjectConfigMode | null,
): { _meta?: Record<string, unknown> } {
  if (mode?.kind !== 'safe' || !registryAgent(agentRef, 'claude-acp')) return meta;
  const claudeCode = (meta._meta?.claudeCode ?? {}) as { options?: Record<string, unknown> };
  return {
    _meta: {
      ...meta._meta,
      claudeCode: {
        ...claudeCode,
        options: {
          ...claudeCode.options,
          settingSources: ['user'],
          ...(mode.claudePluginDir === null
            ? {}
            : { plugins: [{ type: 'local', path: mode.claudePluginDir }] }),
        },
      },
    },
  };
}

function launchedToolFolders(
  record: Pick<ThreadRecord, 'cwd' | 'terminalAuthBase'>,
  env: NodeJS.ProcessEnv,
): ToolFolders {
  return agentToolFolders(env, record.terminalAuthBase?.cwd ?? record.cwd);
}

export function withAgentCliSandboxLaunchEnv(
  env: Record<string, string>,
  agentRef: { source: 'registry' | 'custom'; id: string },
  cli: AgentBrainCli | undefined,
  codexNetwork?: CodexSandboxNetwork,
): Record<string, string> {
  if (cli?.sandboxAccess === undefined) return env;
  if (registryAgent(agentRef, 'claude-acp'))
    return { ...env, [LOOPBACK_VIA_SANDBOX_PROXY_ENV]: LOOPBACK_VIA_SANDBOX_PROXY_MODES.claude };
  if (registryAgent(agentRef, 'codex-acp'))
    return {
      ...withCodexNetworkAccess(env, cli.sandboxAccess.wholeHosts, codexNetwork),
      [LOOPBACK_VIA_SANDBOX_PROXY_ENV]: LOOPBACK_VIA_SANDBOX_PROXY_MODES.codex,
    };
  return env;
}

function desktopChatMcpHeaders(record: {
  readonly agentRef: { source: 'registry' | 'custom'; id: string };
  readonly info: { readonly threadId: string };
}): { name: string; value: string }[] {
  const agentName = desktopChatAgentName(record.agentRef);
  return [
    { name: CONNECTION_TYPE_HEADER, value: 'desktop_acp_mcp' },
    ...(agentName === null ? [] : [{ name: MCP_SESSION_NAME_HEADER, value: agentName }]),
    { name: MCP_SESSION_ID_HEADER, value: record.info.threadId },
  ];
}

function signInEnvEntries(record: {
  readonly signInEnv?: Readonly<Record<string, string>>;
}): { name: string; value: string }[] {
  return Object.entries(record.signInEnv ?? {}).map(([name, value]) => ({ name, value }));
}

export function threadConnectionEnv(threadId: string): Record<string, string> {
  const connectionId = validateAgentId(threadId);
  return connectionId === null ? {} : { [OK_CONNECTION_ID_ENV]: connectionId };
}

function desktopChatAgentName(agentRef: {
  source: 'registry' | 'custom';
  id: string;
}): string | null {
  const editorId = agentRef.source === 'registry' ? ACP_AGENT_EDITOR_IDS[agentRef.id] : undefined;
  return validateAgentId(editorId === 'claude' ? 'claude-code' : (editorId ?? agentRef.id));
}

function desktopChatEntryVars(record: {
  readonly agentRef: { source: 'registry' | 'custom'; id: string };
  readonly info: { readonly threadId: string };
}): Record<string, string> {
  const agentName = desktopChatAgentName(record.agentRef);
  return {
    [OK_HOSTED_AGENT_ENV]: '1',
    ...threadConnectionEnv(record.info.threadId),
    ...(agentName === null ? {} : { [OK_AGENT_NAME_ENV]: agentName }),
  };
}

function desktopChatEntryEnv(
  record: Parameters<typeof desktopChatEntryVars>[0],
): { name: string; value: string }[] {
  return Object.entries(desktopChatEntryVars(record)).map(([name, value]) => ({ name, value }));
}

export function agentCliEnvFor(
  cli: AgentBrainCli,
  agentRef: { source: 'registry' | 'custom'; id: string },
  threadId: string,
): { binDir: string; vars: Record<string, string> } {
  const agentName = desktopChatAgentName(agentRef);
  return {
    binDir: cli.binDir,
    vars: {
      ...cli.pin,
      ...(agentName === null ? {} : { [OK_AGENT_NAME_ENV]: agentName }),
      ...threadConnectionEnv(threadId),
    },
  };
}

export type OkMcpHostedMarker = 'http-header' | 'stdio-entry-env' | 'unknown' | 'none' | 'withheld';

export class AcpThreadManager {
  private readonly opts: AcpThreadManagerOptions;
  private readonly threads = new Map<string, ThreadRecord>();
  private readonly projectTrust = new Map<string, 'granted' | 'declined'>();
  readonly submissionScope = crypto.randomUUID();
  private readonly createSubmissions = new Map<string, CreateSubmission>();
  private readonly closes = new Map<string, Promise<void>>();
  private readonly deletes = new Map<string, Promise<boolean>>();
  private readonly reapTimer: ReturnType<typeof setInterval>;
  private readonly maxThreads: number;
  private readonly idleReapMs: number;
  private readonly steerStallMs: number;
  private turnRequests = 0;
  private readonly authenticateTimeoutMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly retryReplyWithinMs: number;
  private readonly openClock: () => number;
  private readonly unwatchedTurnCancelMs: number;
  private readonly unwatchedTurnKillMs: number;
  private readonly turnStallMs: number;
  private readonly resumedTurnQuietMs: number;
  private contentRoots: readonly [directory: string, real: string] | undefined;
  private readonly promptedAgents = new WeakSet<AgentSession>();
  private readonly permissionTimeoutMs: number;
  private readonly persistence: ThreadPersistenceStore;
  private readonly launches: LaunchPreparation;
  private readonly agentStart: AgentStart<ThreadRecord, LaunchTicket>;
  private readonly early: EarlyAgent<ThreadRecord>;
  private readonly intentsInCheck = new WeakMap<object, AgentIntent>();
  private readonly openingPlaces = new Set<symbol>();
  private roomChanged = Promise.withResolvers<void>();
  private readonly earlyStarts = new WeakMap<ThreadInfo, ThreadEarlyStart>();
  private destroyed = false;
  private initialized = false;
  private launchWarmup: Promise<void> | null = null;
  private stopWatchingNewVersions: (() => void) | null = null;
  private readonly agentsBeingKeptCurrent = new Set<string>();
  private readonly firstMessages: FirstMessages<ThreadRecord>;
  private readonly stopWatchingUpdateHold: () => void;
  private readonly updateClock: UpdateHoldClock;
  private updateStopping: Promise<void> | null = null;
  private afterUpdateSettling: Promise<void> = Promise.resolve();
  private readonly closedChatsOwingAfterUpdate = new Set<ThreadRecord>();
  private afterUpdateResumers = 0;

  constructor(opts: AcpThreadManagerOptions) {
    this.opts = opts;
    this.launches = new LaunchPreparation(opts);
    this.agentStart = new AgentStart<ThreadRecord, LaunchTicket>({
      installs: this.launches.installs,
      log: opts.log,
      capabilities: opts.agentCapabilities ?? agentCapabilities,
      initializeRequest: {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: 'openknowledge', title: 'OpenKnowledge', version: RUNTIME_VERSION },
        clientCapabilities: {
          fs: {
            readTextFile: opts.hostFileAccess !== false,
            writeTextFile: opts.hostFileAccess !== false,
          },
          terminal: true,
          ...(opts.terminalAuthAvailable === true ? { auth: { terminal: true } } : {}),
          session: { configOptions: { boolean: {} }, notices: {} },
          elicitation: { form: {} },
        },
      },
      chats: {
        prepareHost: (record, ticket) => this.prepareHost(record, ticket),
        bindLaunch: (record, ticket, launch, access, loginShellPath) =>
          this.bindLaunch(record, ticket, launch, access, loginShellPath),
        sessionInputs: (record, ticket) => this.startSessionInputs(record, ticket),
        spawn: (record, launch, terminals, muted) =>
          this.spawnAgent(record, launch, terminals, muted),
        transition: (record, trigger) => this.transition(record, trigger),
        emitInfo: (record) => this.emitInfo(record),
        settlesProjectConfigBeforeSpawn: (record) =>
          opts.checkProjectConfig !== undefined && !registryAgent(record.agentRef, 'claude-acp'),
        settleProjectConfig: (record, ticket, budgetMs) =>
          this.settleProjectConfigBeforeSpawn(record, ticket, budgetMs),
        requestBinaryConsent: (record, version, archive, budgetMs) =>
          this.requestBinaryConsent(record, version, archive, budgetMs),
        provideRuntime: (record, ticket, runtimeKind, reason, budgetMs) =>
          this.provideConsentedRuntime(record, ticket, runtimeKind, reason, budgetMs),
        discardFailedLaunch: (record) => this.discardFailedLaunch(record),
        abandonTimedOutLaunch: (record, ticket) => this.abandonTimedOutLaunch(record, ticket),
      },
    });
    this.early = new EarlyAgent<ThreadRecord>({
      lifetimeMs: opts.unclaimedAgentLifetimeMs ?? UNCLAIMED_AGENT_LIFETIME_MS,
      host: {
        open: (intent, threadId, opened) => this.openThread(intent, { threadId, opened }),
        discard: (record, reason, placeFreed) => this.discardUnclaimed(record, reason, placeFreed),
        applySettings: (record, settings) => this.applyHeldSettings(record, settings),
        live: (record) => !record.closed && !this.destroyed,
        outdated: ({ info }) =>
          this.launches.outdated(info.agent) || opts.workspaceOutdated?.(info.threadId) === true,
        placeFree: (excludingThreadId) => this.placeFree(excludingThreadId),
        roomChanged: () => this.wakeRoomWaiters(),
        log: opts.log,
      },
    });
    this.firstMessages = new FirstMessages<ThreadRecord>({
      showBeforeReady: (t, message) => {
        const { content, attachments, shownAs } = message;
        this.appendEvent(t, {
          ...userMessageEvent(content, attachments, shownAs),
          beforeReady: true,
        });
        this.flushBroadcast(t);
        return t.info.lastSeq;
      },
      echo: (t, message) => {
        this.echoUserMessage(t, message.content, message.attachments, message.shownAs);
        this.flushBroadcast(t);
        return t.info.lastSeq;
      },
      noteSent: (t, message, seq) => {
        const { content, attachments, shownAs } = message;
        this.noteUserMessage(t, content, shownAs);
        t.userMessageDigests.set(
          seq,
          userMessageDigest(userMessageEvent(content, attachments, shownAs)),
        );
      },
      dispatch: (t, message, shownAtSeq) => {
        if (this.heldForUpdate) this.holdAtQueueHead(t, { ...message, resendOfSeq: shownAtSeq });
        else this.dispatchPrompt(t, { ...message, resendOfSeq: shownAtSeq }, { echo: false });
      },
      forgetTitleHint: (t) => {
        t.titleHint = undefined;
      },
      showStatus: (t) => {
        this.appendEvent(t, { kind: 'status', status: t.info.status, ts: Date.now() });
        this.flushBroadcast(t);
      },
      log: opts.log,
    });
    this.maxThreads = opts.maxThreads ?? MAX_ACP_THREADS;
    this.idleReapMs = opts.idleReapMs ?? DEFAULT_IDLE_REAP_MS;
    this.steerStallMs = opts.steerStallMs ?? DEFAULT_STEER_STALL_MS;
    this.authenticateTimeoutMs = opts.authenticateTimeoutMs ?? DEFAULT_AUTHENTICATE_TIMEOUT_MS;
    this.handshakeTimeoutMs = opts.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.retryReplyWithinMs = opts.retryReplyWithinMs ?? DEFAULT_RETRY_REPLY_WITHIN_MS;
    this.openClock = opts.openClock ?? (() => performance.now());
    this.unwatchedTurnCancelMs = opts.unwatchedTurnCancelMs ?? DEFAULT_UNWATCHED_TURN_CANCEL_MS;
    this.unwatchedTurnKillMs = opts.unwatchedTurnKillMs ?? DEFAULT_UNWATCHED_TURN_KILL_MS;
    this.turnStallMs = opts.turnStallMs ?? DEFAULT_TURN_STALL_MS;
    this.resumedTurnQuietMs = opts.resumedTurnQuietMs ?? DEFAULT_RESUMED_TURN_QUIET_MS;
    this.permissionTimeoutMs = opts.permissionTimeoutMs ?? ACP_PERMISSION_TIMEOUT_MS;
    const [primaryDir, legacyDir = null] = acpThreadStoreRoots(opts.globalDir, opts.localDir);
    this.persistence = new ThreadPersistenceStore({
      primaryDir,
      legacyDir,
      cwd: opts.globalDir !== null ? this.contentDir : null,
      legacyCwds: opts.legacyCwds,
      owner: opts.threadOwner,
      cwdRoots: opts.threadCwdRoots,
      log: opts.log,
      onSavedLogBroken: (threadId, failure) => this.markSavedLogBroken(threadId, failure),
    });
    this.reapTimer = setInterval(() => this.reapIdleThreads(), REAP_SWEEP_MS);
    this.reapTimer.unref?.();
    this.updateClock = opts.updateHoldClock ?? SYSTEM_UPDATE_HOLD_CLOCK;
    const stopWatchingHold = opts.updateHold?.onHold(() => this.showUpdateHold()) ?? (() => {});
    const stopWatchingRelease =
      opts.updateHold?.onRelease(() => this.updateHoldReleased()) ?? (() => {});
    this.stopWatchingUpdateHold = () => {
      stopWatchingHold();
      stopWatchingRelease();
    };
  }

  private get heldForUpdate(): boolean {
    return this.opts.updateHold?.holding === true;
  }

  updateBlockers(): readonly UpdateBlocker[] {
    const blockers: UpdateBlocker[] = [];
    for (const t of this.threads.values()) {
      const why = blockerOf({
        status: t.info.status,
        turn: t.turn.kind,
        restart: t.restart,
        awaitingAnswer: awaitingPerson(t),
        liveTerminals: t.agent === null || t.agent.exited ? 0 : t.agent.terminals.liveCount(),
        previewWorking:
          t.agent !== null &&
          !t.agent.exited &&
          t.agent.conn instanceof PreviewConnection &&
          (t.agent.conn.visibilityLost || t.agent.conn.backgroundCount > 0),
        closed: t.closed,
        archived: t.info.archived === true,
      });
      if (why !== null) blockers.push({ threadId: t.info.threadId, title: t.info.title, why });
    }
    return blockers;
  }

  stopForUpdate(stopBy: number): Promise<void> {
    this.updateStopping ??= this.cutOffTurnsForUpdate(stopBy);
    return this.updateStopping;
  }

  private async cutOffTurnsForUpdate(stopBy: number): Promise<void> {
    const live = [...this.threads.values()].filter((t) => !isThreadClosed(t));
    await Promise.all(
      live.filter((t) => t.turn.kind !== 'idle').map((t) => this.cutOffAtQuietMoment(t, stopBy)),
    );
    const saved = await Promise.all(
      live.map(async (t) => {
        const { threadId } = t.info;
        if (this.threads.get(threadId) !== t) return true;
        this.flushBroadcast(t);
        const written = this.persistence.writeMeta(threadId, this.buildMeta(t));
        await this.persistence.whenIdle(threadId);
        return written;
      }),
    );
    const unsaved = saved.filter((written) => !written).length;
    if (unsaved > 0) throw new Error(`${unsaved} chats could not be saved for the update`);
  }

  private cutOffAtQuietMoment(t: ThreadRecord, stopBy: number): Promise<void> {
    const { promise: turnOver, resolve: turnIsOver } = Promise.withResolvers<void>();
    const awaitTurnEnd = (cancel: { midTool: boolean } | 'ending-anyway'): void => {
      const stopWaiting = this.updateClock.defer(() => {
        const stop = t.updateStop;
        this.moveUpdateStop(
          t,
          'grace-expired',
          stop.kind === 'cancel-sent'
            ? { kind: 'cancel-unanswered', midTool: stop.midTool }
            : NO_UPDATE_STOP,
        );
        this.demoteStalledSteer(t);
        turnIsOver();
      }, KILL_GRACE_MS);
      const release = (): void => {
        stopWaiting();
        turnIsOver();
      };
      this.moveUpdateStop(
        t,
        'cut-off',
        cancel === 'ending-anyway'
          ? { kind: 'ending-anyway', release }
          : { kind: 'cancel-sent', midTool: cancel.midTool, release },
      );
    };
    const cutOff = (midTool: boolean): void => {
      forgetDeadline();
      if (turnCancelRequested(t.turn)) {
        awaitTurnEnd('ending-anyway');
        return;
      }
      awaitTurnEnd({ midTool });
      this.stepTurn(t, { kind: 'stop' });
      this.sendCancel(t, 'cancelled');
    };
    const forgetDeadline = this.updateClock.defer(
      () => cutOff(t.toolCallsOpenForUpdate.size > 0),
      Math.max(0, stopBy - this.updateClock.now()),
    );
    this.moveUpdateStop(t, 'stop-requested', {
      kind: 'awaiting-quiet',
      cutOff: () => cutOff(false),
      release: () => {
        forgetDeadline();
        turnIsOver();
      },
    });
    this.cutOffIfQuiet(t);
    return turnOver;
  }

  private cutOffIfQuiet(t: ThreadRecord): void {
    if (t.updateStop.kind !== 'awaiting-quiet') return;
    if (
      turnCancelRequested(t.turn) ||
      quietNow(t.toolCallsOpenForUpdate, toolCallsAwaitingPerson(t))
    ) {
      t.updateStop.cutOff();
    }
  }

  private turnEndedDuringUpdate(t: ThreadRecord, ending: TurnEnding): void {
    const toolWasOpen = t.toolCallsOpenForUpdate.size > 0;
    t.toolCallsOpenForUpdate.clear();
    const stop = t.updateStop;
    if (stop.kind === 'none') return;
    this.moveUpdateStop(t, 'turn-ended', NO_UPDATE_STOP);
    const cancelledByUpdate = stop.kind === 'cancel-sent' || stop.kind === 'cancel-unanswered';
    const cutOff =
      ending === 'abandoned'
        ? this.heldForUpdate && stop.kind !== 'ending-anyway'
        : ending === 'cancelled' && cancelledByUpdate;
    if (cutOff) {
      t.afterUpdate.cutOff = {
        atSeq: t.info.lastSeq,
        next: 'continue',
        midTool:
          stop.kind === 'awaiting-quiet'
            ? toolWasOpen
            : stop.kind !== 'ending-anyway' && stop.midTool,
      };
      t.afterUpdate.owed = true;
      if (!this.heldForUpdate) {
        void this.cutOffStillStands(t)
          .then((stands) => this.payAfterUpdateDebt(t, stands))
          .catch((err: unknown) => {
            this.opts.log.error(
              { err, threadId: t.info.threadId },
              '[acp-threads] continuing a chat cut off by a called-off update failed',
            );
          });
      }
    }
    if (stop.kind !== 'cancel-unanswered') stop.release();
  }

  private moveUpdateStop(t: ThreadRecord, trigger: UpdateStopTrigger, next: UpdateStop): void {
    const from: UpdateStopKind = t.updateStop.kind;
    t.updateStop = next;
    if (next.kind === from) return;
    const now = Date.now();
    reportAcpTransition(this.opts.log, 'update_stop', {
      threadId: t.info.threadId,
      agentId: t.info.agent.id,
      trigger,
      from,
      to: next.kind,
      durationMs: now - t.updateStopSince,
    });
    t.updateStopSince = now;
  }

  private forgetUpdateStop(t: ThreadRecord, trigger: UpdateStopTrigger): void {
    const stop = t.updateStop;
    this.moveUpdateStop(t, trigger, NO_UPDATE_STOP);
    if (stop.kind !== 'none' && stop.kind !== 'cancel-unanswered') stop.release();
  }

  private keepUpdateCancelPending(t: ThreadRecord): void {
    const stop = t.updateStop;
    if (stop.kind !== 'cancel-sent') {
      if (stop.kind !== 'cancel-unanswered') this.forgetUpdateStop(t, 'hold-released');
      return;
    }
    this.moveUpdateStop(t, 'hold-released', { kind: 'cancel-unanswered', midTool: stop.midTool });
    stop.release();
  }

  private userStoppedDuringUpdate(
    t: ThreadRecord,
    trigger: UpdateStopTrigger = 'user-stopped',
  ): void {
    const stop = t.updateStop;
    if (stop.kind === 'cancel-sent')
      this.moveUpdateStop(t, trigger, { kind: 'ending-anyway', release: stop.release });
    else if (stop.kind === 'cancel-unanswered') this.moveUpdateStop(t, trigger, NO_UPDATE_STOP);
  }

  private userClosedDuringUpdate(t: ThreadRecord): void {
    const stop = t.updateStop;
    if (stop.kind === 'awaiting-quiet')
      this.moveUpdateStop(t, 'user-closed', { kind: 'ending-anyway', release: stop.release });
    else this.userStoppedDuringUpdate(t, 'user-closed');
  }

  private showUpdateHold(): void {
    for (const t of this.threads.values()) {
      if ((t.info.heldForUpdate === true) !== this.heldForUpdateShownOn(t)) this.emitInfo(t);
    }
  }

  private heldForUpdateShownOn(t: ThreadRecord): boolean {
    return this.heldForUpdate && t.info.archived !== true && !t.closed;
  }

  private updateHoldReleased(): void {
    this.updateStopping = null;
    for (const t of this.threads.values()) {
      this.firstMessages.statusChanged(t, t.info.status);
      this.keepUpdateCancelPending(t);
      if (t.info.queue !== undefined) t.afterUpdate.owed = true;
    }
    this.showUpdateHold();
    void this.settleAfterUpdate();
  }

  private settleAfterUpdate(): Promise<void> {
    this.afterUpdateSettling = this.sendWhatUpdateHeldBack().catch((err: unknown) => {
      this.opts.log.error({ err }, '[acp-threads] continuing chats after the update failed');
    });
    return this.afterUpdateSettling;
  }

  private async sendWhatUpdateHeldBack(): Promise<void> {
    const closedOwing: ThreadRecord[] = [];
    for (const t of this.threads.values()) {
      if (this.heldForUpdate || this.destroyed) return;
      if (t.closed) continue;
      if (t.info.archived === true) {
        if (owesAfterUpdate(t)) closedOwing.push(t);
        continue;
      }
      if (!owesAfterUpdate(t)) this.drainIfIdle(t);
      else
        await this.cutOffStillStands(t)
          .then((stands) => this.payAfterUpdateDebt(t, stands))
          .catch((err: unknown) => {
            this.opts.log.error(
              { err, threadId: t.info.threadId },
              '[acp-threads] continuing a chat after the update failed',
            );
          });
    }
    for (const cutOff of [true, false]) {
      for (const t of closedOwing) {
        if ((t.afterUpdate.cutOff?.next === 'continue') === cutOff) {
          this.closedChatsOwingAfterUpdate.add(t);
        }
      }
    }
    await Promise.all(
      Array.from({ length: AFTER_UPDATE_RESUMES_AT_ONCE - this.afterUpdateResumers }, () =>
        this.resumeClosedChatsOwingAfterUpdate(),
      ),
    );
  }

  private async resumeClosedChatsOwingAfterUpdate(): Promise<void> {
    this.afterUpdateResumers += 1;
    try {
      for (;;) {
        const [t] = this.closedChatsOwingAfterUpdate;
        if (t === undefined) return;
        this.closedChatsOwingAfterUpdate.delete(t);
        await this.resumeToPayAfterUpdateDebt(t);
      }
    } finally {
      this.afterUpdateResumers -= 1;
    }
  }

  private async resumeToPayAfterUpdateDebt(t: ThreadRecord): Promise<void> {
    const { threadId } = t.info;
    for (;;) {
      if (this.destroyed || this.heldForUpdate) return;
      if (this.threads.get(threadId) !== t || t.info.archived !== true || !owesAfterUpdate(t)) {
        return;
      }
      if (t.restart === 'resuming') return;
      if (t.sessionId === null || t.info.resumable === false) {
        this.dropAfterUpdateDebt(t, 'the chat has no session to resume');
        return;
      }
      try {
        await this.resumeThread(threadId);
        return;
      } catch (err) {
        if (this.destroyed) return;
        if (err instanceof ThreadOpError && err.code === 'capacity') {
          await this.roomChanged.promise;
          continue;
        }
        this.dropAfterUpdateDebt(
          t,
          sessionDiagnosticForLog(t, err instanceof Error ? err.message : String(err)),
          err instanceof ThreadOpError ? err.code : undefined,
        );
        return;
      }
    }
  }

  private dropAfterUpdateDebt(
    t: ThreadRecord,
    why: string | undefined,
    code?: ThreadOpError['code'],
  ): void {
    this.opts.log.warn(
      {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        why,
        code,
        cutOff: t.afterUpdate.cutOff?.next === 'continue',
        heldMessages: t.afterUpdate.saved.length,
      },
      '[acp-threads] a chat owed work after the update could not be resumed; it stays closed',
    );
    const { cutOff, saved } = t.afterUpdate;
    t.afterUpdate.cutOff = cutOff?.next === 'continue' ? null : cutOff;
    t.afterUpdate.saved = [];
    if (saved.length > 0) {
      t.afterUpdate.restored = [...t.afterUpdate.restored, ...saved];
      t.info.heldAfterUpdate = t.afterUpdate.restored.length;
      this.emitInfo(t);
    }
    this.persistence.queueMetaWrite(t.info.threadId, this.buildMeta(t));
  }

  private handBackQueueAfterNote(t: ThreadRecord): void {
    t.afterUpdate.noteSentLast = false;
    const queue = t.info.queue ?? [];
    if (queue.length === 0) return;
    t.afterUpdate.restored = [...t.afterUpdate.restored, ...queue];
    t.info.heldAfterUpdate = t.afterUpdate.restored.length;
  }

  private async cutOffStillStands(t: ThreadRecord): Promise<boolean> {
    if (t.afterUpdate.marked && t.afterUpdate.marked === t.afterUpdate.cutOff) return true;
    const cutOffAtSeq = t.afterUpdate.cutOff?.atSeq;
    if (cutOffAtSeq === undefined) return false;
    const { threadId } = t.info;
    const tail: TranscriptTailEntry[] = [];
    this.flushBroadcast(t);
    if (cutOffAtSeq < t.baseSeq) {
      await this.persistence.whenIdle(threadId);
      await this.persistence.readEvents(threadId, cutOffAtSeq, t.baseSeq, (fromSeq, events) => {
        for (const [i, event] of events.entries())
          tail.push(transcriptTailEntry(fromSeq + i, event));
      });
    }
    for (const [i, event] of t.events.entries()) {
      const seq = t.baseSeq + i;
      if (seq >= cutOffAtSeq) tail.push(transcriptTailEntry(seq, event));
    }
    return cutOffStands(cutOffAtSeq, tail);
  }

  private async payAfterUpdateDebt(t: ThreadRecord, cutOffStillStands: boolean): Promise<void> {
    if (this.heldForUpdate || isThreadClosed(t) || !owesAfterUpdate(t)) return;
    const debt = t.afterUpdate;
    if (debt.saved.length > 0) {
      t.info.queue = [...debt.saved, ...(t.info.queue ?? [])];
      debt.saved = [];
    }
    const wasCutOff = debt.cutOff?.next === 'continue';
    if (wasCutOff && cutOffStillStands && !this.canPromptNow(t)) {
      this.emitInfo(t);
      return;
    }
    if (wasCutOff && !cutOffStillStands) debt.cutOff = null;
    if (wasCutOff && cutOffStillStands) {
      const cutOff = debt.cutOff;
      if (cutOff && debt.marked !== cutOff) {
        debt.marked = cutOff;
        this.appendEvent(t, { kind: 'continued_after_update', ts: Date.now() });
        this.flushBroadcast(t);
        this.emitInfo(t);
      }
      await this.persistence.whenIdle(t.info.threadId);
      if (
        !cutOff ||
        debt.cutOff !== cutOff ||
        this.heldForUpdate ||
        isThreadClosed(t) ||
        !this.canPromptNow(t)
      )
        return;
      debt.cutOff = null;
      debt.marked = undefined;
      this.dispatchPrompt(
        t,
        { content: AFTER_UPDATE_NOTE },
        { echo: false, forAssistantOnly: true },
      );
      debt.noteSentLast = true;
      return;
    }
    this.emitInfo(t);
    this.drainIfIdle(t);
  }

  private resumePreviewInput(t: ThreadRecord) {
    if (!this.canPromptNow(t) || isThreadClosed(t) || this.heldForUpdate) return;
    this.firstMessages.send(t);
    if (owesAfterUpdate(t)) {
      void this.cutOffStillStands(t)
        .then((stands) => this.payAfterUpdateDebt(t, stands))
        .catch((err: unknown) =>
          this.opts.log.error(
            { err, threadId: t.info.threadId },
            '[acp-threads] preview continuation failed',
          ),
        );
    } else this.drainIfIdle(t);
  }

  private canPromptNow(t: ThreadRecord): boolean {
    return t.turn.kind === 'idle' && !previewUnavailable(t) && this.refusal(t, 'prompt') === null;
  }

  private saveQueueForAfterUpdate(t: ThreadRecord): void {
    if (!this.heldForUpdate && !t.afterUpdate.owed) return;
    this.demoteStalledSteer(t);
    const queue = t.info.queue;
    if (queue === undefined) return;
    t.afterUpdate.saved = [...t.afterUpdate.saved, ...queue];
    t.afterUpdate.owed = true;
    t.info.queue = undefined;
  }

  private keepHeldWorkAsDraft(t: ThreadRecord): void {
    const debt = t.afterUpdate;
    if (!this.heldForUpdate && !debt.owed) return;
    this.demoteStalledSteer(t);
    if (debt.cutOff?.next === 'continue') debt.cutOff = null;
    const draft = [...debt.saved, ...(t.info.queue ?? [])];
    debt.saved = [];
    t.info.queue = undefined;
    if (draft.length === 0) return;
    debt.restored = [...debt.restored, ...draft];
    debt.owed = true;
    t.info.heldAfterUpdate = debt.restored.length;
  }

  private holdAtQueueHead(t: ThreadRecord, message: OutgoingMessage): void {
    t.info.queue = [queuedFromSteer(steerMessage(message)), ...(t.info.queue ?? [])];
    t.info.lastActivityAt = Date.now();
    this.emitInfo(t);
  }

  private afterUpdateOf(t: ThreadRecord): AfterUpdate | undefined {
    const debt = t.afterUpdate;
    if (!this.heldForUpdate && !debt.owed) return undefined;
    const unsentFirst = this.heldForUpdate ? this.firstMessages.unsent(t) : null;
    const messages = [
      ...debt.taken.flatMap((take) => take.messages),
      ...debt.restored,
      ...debt.saved,
      ...(unsentFirst === null ? [] : [queuedFromSteer(steerMessage(unsentFirst))]),
      ...(t.info.queue ?? []),
    ];
    const { cutOff } = debt;
    if (messages.length === 0 && cutOff === null) return undefined;
    const midTool =
      cutOff?.next === 'check-next-prompt' ||
      (cutOff?.next === 'continue' && cutOff.midTool && messages.length > 0);
    return {
      ...(cutOff === null ? {} : { cutOffAtSeq: cutOff.atSeq }),
      ...(midTool ? { midTool: true as const } : {}),
      ...(messages.length === 0 ? {} : { messages }),
    };
  }

  takeHeldAfterUpdate(threadId: string, taker: object, reqId: string): QueuedMessage[] {
    const t = this.mustGet(threadId);
    const debt = t.afterUpdate;
    const messages = [...debt.restored];
    if (messages.length === 0) return [];
    debt.restored = [];
    debt.taken = [...debt.taken, { taker, reqId, messages }];
    t.info.heldAfterUpdate = undefined;
    this.emitInfo(t);
    return messages;
  }

  confirmHeldStaged(threadId: string, taker: object, reqId: string): void {
    const t = this.threads.get(threadId);
    if (t === undefined) return;
    const debt = t.afterUpdate;
    const taken = debt.taken.filter((take) => take.taker !== taker || take.reqId !== reqId);
    if (taken.length === debt.taken.length) return;
    debt.taken = taken;
    this.emitInfo(t);
  }

  returnHeldTakes(taker: object): void {
    for (const t of this.threads.values()) {
      const debt = t.afterUpdate;
      const returned = debt.taken.filter((take) => take.taker === taker);
      if (returned.length === 0) continue;
      debt.taken = debt.taken.filter((take) => take.taker !== taker);
      debt.restored = [...returned.flatMap((take) => take.messages), ...debt.restored];
      t.info.heldAfterUpdate = debt.restored.length;
      this.emitInfo(t);
    }
  }

  private checkBeforeNextPrompt(t: ThreadRecord): boolean {
    if (t.afterUpdate.cutOff?.next !== 'check-next-prompt') return false;
    t.afterUpdate.cutOff = null;
    this.persistence.queueMetaWrite(t.info.threadId, this.buildMeta(t));
    return true;
  }

  private get contentDir(): string {
    const { contentDir } = this.opts;
    return typeof contentDir === 'string' ? contentDir : contentDir();
  }

  private get previewDefault(): boolean {
    return this.opts.acpPreviewAvailable === true && this.opts.acpPreviewDefault === true;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    void this.launches.loginShellPath().catch(() => {});
    await this.persistence.init();
    const metas = await this.persistence.scan();
    for (const meta of metas) {
      const threadId = meta.info.threadId;
      if (this.threads.has(threadId)) continue;
      const record = rehydratedRecord(meta, this.opts.globalDir);
      if (this.opts.acpPreviewAvailable) record.info.acpPreviewAvailable = true;
      else delete record.info.acpPreviewAvailable;
      if (this.previewDefault) record.info.acpPreviewDefault = true;
      else delete record.info.acpPreviewDefault;
      this.threads.set(threadId, record);
    }
    if (metas.length > 0) {
      this.opts.log.info({ count: metas.length }, '[acp-threads] rehydrated archived threads');
    }
    if (this.opts.globalDir !== null) {
      void this.sweepOrphanChatContexts();
    }
    if (this.opts.warmAgentLaunches === true) {
      this.queueLaunchWarmup(async () => {
        const usedAgentIds = registryAgentsByRecentUse(this.threads.values());
        if (usedAgentIds.length === 0) return;
        const { agents: catalog } = await this.opts.registry.getCatalog();
        await this.warmAgentLaunches(
          usedAgentIds.flatMap((id) => catalog.filter((agent) => agent.id === id)),
        );
      });
      this.stopWatchingNewVersions = this.opts.registry.onNewVersions((agents) =>
        this.keepAgentsCurrent(agents),
      );
    }
    if (this.opts.updateHold !== undefined) void this.settleAfterUpdate();
  }

  private async ensureChatContextDirFor(record: ThreadRecord): Promise<string | null> {
    if (record.chatContextDir !== undefined) {
      try {
        return await ensureExistingChatContextDir(record.chatContextDir);
      } catch (err) {
        this.opts.log.warn(
          { err, threadId: record.info.threadId, dir: record.chatContextDir },
          '[acp-threads] failed to re-ensure persisted chat context dir; falling back',
        );
      }
    }
    return this.ensureChatContextDirWithFallback(record.info.threadId);
  }

  private async ensureChatContextDirWithFallback(threadId: string): Promise<string | null> {
    if (this.opts.globalDir === null) return null;
    const roots = [this.opts.globalDir, this.opts.localDir].filter(
      (root, index, arr): root is string => root !== null && arr.indexOf(root) === index,
    );
    for (const root of roots) {
      try {
        return await ensureChatContextDir(root, threadId);
      } catch (err) {
        this.opts.log.warn(
          { err, threadId, dir: root },
          '[acp-threads] failed to ensure chat context dir',
        );
      }
    }
    return null;
  }

  private async sweepOrphanChatContexts(): Promise<void> {
    const storeRoots = acpThreadStoreRoots(this.opts.globalDir, this.opts.localDir).filter(
      (root, index, arr) => arr.indexOf(root) === index,
    );
    if (storeRoots.length === 0) return;
    const knownThreadIds = new Set(this.threads.keys());
    for (const root of storeRoots) {
      const threadsDir = acpThreadsDir(root);
      try {
        const names = await readdir(threadsDir);
        for (const name of names) {
          if (name.endsWith('.meta.json')) {
            knownThreadIds.add(name.slice(0, -'.meta.json'.length));
          } else if (name.endsWith('.ndjson')) {
            knownThreadIds.add(name.slice(0, -'.ndjson'.length));
          }
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.opts.log.warn(
            { err, dir: threadsDir },
            '[acp-threads] skipping orphan chat context sweep; saved threads dir unreadable',
          );
          return;
        }
      }
    }
    for (const root of storeRoots) {
      await sweepOrphanChatContextDirs(root, knownThreadIds, { log: this.opts.log }).catch(
        (err: unknown) => {
          this.opts.log.warn({ err, dir: root }, '[acp-threads] orphan chat context sweep failed');
        },
      );
    }
  }

  listThreads(): ThreadInfo[] {
    return [...this.threads.values()].map((t) => ({ ...t.info }));
  }

  private liveThreadCount(earlyThreadId?: string): number {
    let count = this.openingPlaces.size + this.early.placesHeld(earlyThreadId);
    for (const t of this.threads.values()) {
      if (t.info.archived !== true) count += 1;
    }
    return count;
  }

  private placeFree(earlyThreadId?: string): boolean {
    return this.liveThreadCount(earlyThreadId) < this.maxThreads;
  }

  private roomFor(earlyThreadId: string | undefined): boolean {
    return (
      !this.destroyed &&
      !this.early.stoppedBeforeOpen(earlyThreadId) &&
      this.placeFree(earlyThreadId)
    );
  }

  private wakeRoomWaiters(): void {
    this.roomChanged.resolve();
    this.roomChanged = Promise.withResolvers<void>();
  }

  private async takePlace(earlyThreadId?: string): Promise<() => void> {
    if (earlyThreadId === undefined && !this.placeFree()) this.early.yieldPlace();
    for (
      let stops = this.early.stopsInFlight();
      stops !== null &&
      !this.placeFree(earlyThreadId) &&
      !this.destroyed &&
      !this.early.stoppedBeforeOpen(earlyThreadId);
      stops = this.early.stopsInFlight()
    ) {
      await Promise.race([stops, this.roomChanged.promise]);
    }
    if (!this.roomFor(earlyThreadId)) {
      throw new ThreadOpError('capacity', `maximum of ${this.maxThreads} concurrent agent threads`);
    }
    if (earlyThreadId !== undefined) return () => {};
    const place = Symbol('opening chat');
    this.openingPlaces.add(place);
    return () => {
      if (this.openingPlaces.delete(place)) this.wakeRoomWaiters();
    };
  }

  getInfo(threadId: string): ThreadInfo | undefined {
    const t = this.threads.get(threadId);
    return t === undefined ? undefined : { ...t.info };
  }

  async subscribe(threadId: string, sinceSeq: number, sink: Subscriber): Promise<ThreadInfo> {
    const t = this.mustGet(threadId);
    await this.ensureLogResolved(t);
    const from = Math.max(sinceSeq, 0);
    const { archived } = t.info;
    sink({ op: 'subscribed', threadId, fromSeq: from, info: { ...t.info } });
    let diskCursor = from;
    while (diskCursor < t.baseSeq) {
      const target = t.baseSeq;
      await this.persistence.whenIdle(threadId);
      await this.persistence.readEvents(threadId, diskCursor, target, (chunkFrom, events) => {
        sink({ op: 'events', threadId, fromSeq: chunkFrom, events });
      });
      diskCursor = target;
    }
    this.flushBroadcast(t);
    const memFrom = Math.max(from, t.baseSeq);
    const end = t.baseSeq + t.events.length;
    for (let chunkStart = memFrom; chunkStart < end; chunkStart += REPLAY_CHUNK_SIZE) {
      const chunkEnd = Math.min(chunkStart + REPLAY_CHUNK_SIZE, end);
      sink({
        op: 'events',
        threadId,
        fromSeq: chunkStart,
        events: t.events.slice(chunkStart - t.baseSeq, chunkEnd - t.baseSeq),
      });
    }
    t.subscribers.add(sink);
    if (t.info.archived !== archived) sink({ op: 'info', info: { ...t.info } });
    t.unwatchedSince = null;
    this.stepTurn(t, { kind: 'watched' });
    return { ...t.info };
  }

  private ensureLogResolved(t: ThreadRecord): Promise<void> {
    if (t.logResolved) return Promise.resolve();
    t.logResolution ??= (async () => {
      try {
        const resolved = await this.persistence.resolveEventLog(t.info.threadId);
        t.baseSeq = resolved.count;
        t.openTurnOnDisk = resolved.openTurn;
        for (const [seq, digest] of resolved.userMessageDigests) {
          t.userMessageDigests.set(seq, digest);
        }
        t.info.lastSeq = resolved.count - 1;
        t.logResolved = true;
        if (resolved.firstMessageUnsettled) this.firstMessages.settleAfterHostRestart(t);
      } catch (err) {
        t.logResolution = null;
        this.opts.log.error(
          { err, threadId: t.info.threadId },
          '[acp-threads] durable log resolution failed',
        );
        throw err;
      }
    })();
    return t.logResolution;
  }

  unsubscribe(threadId: string, sink: Subscriber): void {
    const t = this.threads.get(threadId);
    if (t === undefined) {
      void this.deletes.get(threadId)?.then((gone) => gone || this.unsubscribe(threadId, sink));
      return;
    }
    t.subscribers.delete(sink);
    if (t.subscribers.size === 0 && t.unwatchedSince === null) {
      t.unwatchedSince = Date.now();
    }
  }

  async createThread(params: CreateThreadParams, owner?: object): Promise<ThreadInfo> {
    const { submissionId } = params;
    if (submissionId === undefined) return this.startNewThread(params, owner);
    const known = this.rememberedSubmission(submissionId);
    if (known === undefined) return this.startSubmission(submissionId, params, owner);
    const threadId = 'threadId' in known ? known.threadId : (await known.starting).threadId;
    const deleteAtArrival = this.deletes.get(threadId);
    await Promise.allSettled([this.closes.get(threadId)]);
    if (!this.threads.has(threadId)) await deleteAtArrival;
    const existing = this.threads.get(threadId);
    if (existing !== undefined) return { ...existing.info };
    throw new ThreadOpError(
      'unknown-thread',
      'the chat this create made is gone: it was closed with no message, or deleted',
    );
  }

  private async startSubmission(
    submissionId: string,
    params: CreateThreadParams,
    owner: object | undefined,
  ): Promise<ThreadInfo> {
    const starting = this.startNewThread(params, owner);
    this.createSubmissions.set(submissionId, { starting });
    try {
      const info = await starting;
      this.createSubmissions.set(submissionId, {
        threadId: info.threadId,
        answeredAt: performance.now(),
      });
      return info;
    } catch (err) {
      this.createSubmissions.delete(submissionId);
      throw err;
    }
  }

  private rememberedSubmission(submissionId: string): CreateSubmission | undefined {
    const known = this.createSubmissions.get(submissionId);
    if (known === undefined || !submissionExpired(known)) return known;
    this.createSubmissions.delete(submissionId);
    return undefined;
  }

  private forgetExpiredSubmissions(): void {
    for (const [id, submission] of this.createSubmissions) {
      if (submissionExpired(submission)) this.createSubmissions.delete(id);
    }
  }

  startOnIntent(intent: AgentIntent, owner: object): void {
    this.intentsInCheck.delete(owner);
    if (this.destroyed || isPiBridgeAgent(intent.agent)) return;
    this.keepIntentAgentCurrent(intent.agent);
    const earlyStart = this.launches.earlyStart(intent.agent);
    if (typeof earlyStart === 'boolean') {
      if (earlyStart) this.early.offer(intent, owner);
      return;
    }
    this.intentsInCheck.set(owner, intent);
    void earlyStart.then(
      (allowed) => {
        if (this.intentsInCheck.get(owner) !== intent) return;
        this.intentsInCheck.delete(owner);
        if (allowed && !this.destroyed) this.early.offer(intent, owner);
      },
      (err: unknown) => {
        if (this.intentsInCheck.get(owner) === intent) this.intentsInCheck.delete(owner);
        this.opts.log.warn(
          { err, agentId: intent.agent.id },
          '[acp-threads] could not read the agent install for an early start',
        );
      },
    );
  }

  withdrawIntent(owner: object, reason: 'withdrawn' | 'owner-gone'): void {
    this.intentsInCheck.delete(owner);
    this.early.withdraw(owner, reason);
  }

  earlyStartOf(created: ThreadInfo): ThreadEarlyStart | undefined {
    return this.earlyStarts.get(created);
  }

  private async startNewThread(
    params: CreateThreadParams,
    owner: object | undefined,
  ): Promise<ThreadInfo> {
    const receivedAt = this.openClock();
    if (owner !== undefined) this.intentsInCheck.delete(owner);
    if (params.acpPreview !== undefined) {
      if (params.acpPreview !== true || !this.opts.acpPreviewAvailable)
        throw new ThreadOpError('bad-frame', 'ACP preview is unavailable');
      if (owner !== undefined) this.withdrawIntent(owner, 'withdrawn');
      return { ...(await this.openThread(params)).info };
    }
    const claim = this.destroyed ? null : await this.early.claim(params, owner);
    if (claim?.kind === 'claimed' && claim.adopt()) {
      const claimed = this.adoptUnclaimed(claim.record, params, receivedAt);
      this.earlyStarts.set(claimed, 'claimed');
      return claimed;
    }
    const miss = claim?.kind === 'claimed' ? FAILED_EARLY_START : claim?.miss;
    const opened = { ...(await this.openThread(params, undefined, miss)).info };
    if (miss !== undefined) this.earlyStarts.set(opened, 'missed');
    return opened;
  }

  private async applyHeldSettings(
    record: ThreadRecord,
    wanted: ResolvedNewChatSettings,
  ): Promise<void> {
    if (record.info.status === 'ready' && record.agent !== null) {
      await this.applyNewChatSettings(record, record.agent, wanted);
    } else {
      record.newChatSettings = wanted;
    }
  }

  private adoptUnclaimed(
    record: ThreadRecord,
    params: CreateThreadParams,
    receivedAt: number,
  ): ThreadInfo {
    const { threadId } = record.info;
    const ticket = record.launchTicket;
    const now = Date.now();
    const heldForMs = now - record.info.createdAt;
    const claimedWhile = record.info.status;
    this.flushBroadcast(record);
    record.unclaimed = false;
    const seen = record.configChangeSeen;
    record.configChangeSeen = null;
    this.noteConfigChangeSeen(record, seen ?? undefined);
    if (ticket !== null) {
      ticket.openTimeline.noteClaim({
        receivedAt,
        clickLead: params.clickLead,
        claimedWhile,
        heldForMs,
      });
      if (ticket.settledLog !== null) {
        this.logOpenTimeline(record, ticket, ticket.settledLog.launchKind);
      }
    }
    record.info.createdAt = now;
    record.info.lastActivityAt = now;
    record.unwatchedSince = now;
    if (params.commentThreadId !== undefined) record.info.commentThreadId = params.commentThreadId;
    record.documentPath = params.documentPath;
    record.titleHint = params.titleHint;
    this.threads.set(threadId, record);
    this.opts.onChatOpened?.();
    this.persistence.appendEvents(threadId, record.events);
    this.emitInfo(record);
    this.opts.log.info(
      { threadId, agentId: record.info.agent.id, claimedWhile, heldForMs },
      '[acp-threads] unclaimed agent claimed',
    );
    this.firstMessages.showAtLaunch(record, openingMessage(params));
    if (record.info.status === 'ready') this.firstMessages.send(record);
    return { ...record.info };
  }

  private giveUpEarlyStart(record: ThreadRecord, endedBy: ThreadStatus): void {
    const { threadId } = record.info;
    if (!this.early.giveUp(threadId, record)) return;
    this.opts.log.info(
      { threadId, agentId: record.info.agent.id, endedBy },
      '[acp-threads] early agent start gave up',
    );
  }

  private async discardUnclaimed(
    record: ThreadRecord,
    reason: UnclaimedStopReason,
    placeFreed: () => void,
  ): Promise<void> {
    if (!record.unclaimed || record.closed) return;
    const { threadId } = record.info;
    record.closed = true;
    record.launchTicket = null;
    if (record.flushTimer !== null) {
      clearTimeout(record.flushTimer);
      record.flushTimer = null;
    }
    await this.stopAgentProcess(
      record,
      '[acp-threads] terminal cleanup on unclaimed agent stop failed',
      reason === 'shutdown' ? DESTROY_KILL_GRACE_MS : KILL_GRACE_MS,
    );
    placeFreed();
    await this.opts.onSessionEnd?.(threadId, record.cwd);
    this.opts.log.info(
      { threadId, agentId: record.info.agent.id, reason },
      '[acp-threads] unclaimed agent stopped',
    );
  }

  private async openThread(
    params: CreateThreadParams,
    early?: { readonly threadId: string; readonly opened: (record: ThreadRecord) => void },
    earlyStartMiss?: EarlyStartMiss,
  ): Promise<ThreadRecord> {
    const unclaimed = early !== undefined;
    const unclaimedThreadId = early?.threadId;
    if (
      params.attachmentDraftId !== undefined &&
      !isChatAttachmentDraftId(params.attachmentDraftId)
    ) {
      throw new ThreadOpError('bad-frame', 'invalid attachment draft identity');
    }
    if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
    const releasePlace = await this.takePlace(unclaimedThreadId);
    try {
      const threadId = unclaimedThreadId ?? crypto.randomUUID();
      if (!unclaimed) this.opts.onChatOpened?.();
      const openTimeline = new OpenTimeline(this.openClock, params.clickLead);
      if (earlyStartMiss !== undefined) openTimeline.noteEarlyStartMiss(earlyStartMiss);
      const prepared = this.launches.prepare(params.agent);
      const cloudMcpCheck = prepared.cloudMcp(openTimeline);
      const [lookedUp, workspace] = await Promise.allSettled([
        openTimeline.time('registry', () => prepared.agent()),
        openTimeline.time('workspace', async () =>
          this.opts.onThreadCreate?.(params.agent, threadId),
        ),
      ]);
      const cwd = workspace.status === 'fulfilled' ? (workspace.value ?? this.contentDir) : null;
      if (
        lookedUp.status === 'rejected' ||
        cwd === null ||
        this.destroyed ||
        this.early.stoppedBeforeOpen(unclaimedThreadId)
      ) {
        releasePlace();
        if (cwd !== null) await this.opts.onSessionEnd?.(threadId, cwd);
        if (lookedUp.status === 'rejected') {
          if (workspace.status === 'rejected') {
            this.opts.log.warn(
              { err: workspace.reason, threadId },
              '[acp-threads] thread workspace failed beside a failed registry read',
            );
          }
          throw lookedUp.reason;
        }
        if (workspace.status === 'rejected') throw workspace.reason;
        throw new ThreadOpError('capacity', 'server is shutting down or the early start stopped');
      }
      const { info: agentInfo, custom } = lookedUp.value;
      if (this.opts.onThreadCreate !== undefined) {
        this.opts.log.info(
          { threadId, agentId: agentInfo.id, msPreparing: openTimeline.read().steps.workspace },
          '[acp-threads] thread workspace prepared',
        );
      }
      const now = Date.now();
      const record: ThreadRecord = {
        unclaimed,
        info: {
          threadId,
          ...(params.attachmentDraftId === undefined
            ? {}
            : { attachmentDraftId: params.attachmentDraftId }),
          agent: agentInfo,
          ...(this.opts.acpPreviewAvailable ? { acpPreviewAvailable: true } : {}),
          ...(this.previewDefault ? { acpPreviewDefault: true as const } : {}),
          ...(params.acpPreview || this.previewDefault ? { acpPreview: 'pending' as const } : {}),
          title: agentInfo.name,
          status: 'spawning',
          createdAt: now,
          lastActivityAt: now,
          promptCapabilities: null,
          modes: null,
          configOptions: null,
          availableCommands: null,
          lastSeq: -1,
          archived: false,
          resumable: false,
          ...(params.commentThreadId !== undefined
            ? { commentThreadId: params.commentThreadId }
            : {}),
        },
        documentPath: params.documentPath,
        agentRef: { source: params.agent.source, id: params.agent.id },
        attachmentDraftId: params.attachmentDraftId,
        cwd,
        chatContextGranted: false,
        agent: null,
        terminalAuthBase: null,
        sessionId: null,
        sessionReopenFailed: false,
        agentSessionId: threadAgentSessionId(threadId),
        events: [],
        baseSeq: 0,
        userMessageDigests: new Map(),
        logResolved: true,
        logResolution: null,
        archivedPicks: Promise.resolve(),
        agentStopping: Promise.resolve(),
        openTurnOnDisk: null,
        restart: 'idle',
        cwdBeforeResume: null,
        configChangeSeen: null,
        settingsBeforeResume: null,
        authInFlight: false,
        launchTicket: null,
        suppressUpdates: false,
        lastSuppressedAt: 0,
        subscribers: new Set(),
        pendingPermissions: new Map(),
        pendingElicitations: new Map(),
        reportedToolCalls: new Map(),
        toolCallReportWaiters: new Map(),
        cancelsSent: 0,
        pendingRuntimeConsent: new Map(),
        pendingBinaryConsent: new Map(),
        pendingPiBridgeConsent: new Map(),
        pendingProjectTrustConsent: new Map(),
        projectConfig: null,
        piBridgeDeclined: false,
        lastPiBridgeStatus: null,
        stderrTail: [],
        drainStderr: null,
        authStderr: null,
        turn: THREAD_TURN_IDLE,
        turnSince: now,
        steerStallTimer: null,
        steerWire: Promise.resolve(),
        unansweredSteers: new Map(),
        returnedSteers: new Map(),
        editHolds: new Set(),
        stallTimer: null,
        resumedTurn: null,
        resumedQuietTimer: null,
        openToolCalls: new Map(),
        askedDrafts: [],
        streamedOutput: new Map(),
        agentActivityAt: now,
        unwatchedSince: now,
        pendingBroadcast: [],
        pendingBroadcastFromSeq: 0,
        flushTimer: null,
        closed: false,
        statusSince: now,
        hadUserMessage: false,
        agentPage: 'nothing-asked',
        toldInTurn: {},
        untitledTitle: agentInfo.name,
        titleHint: params.titleHint,
        newChatSettings: params.newChatSettings,
        hostedMarker: 'none',
        envNotePending: false,
        envFingerprint: null,
        routeFailures: [],
        openKnowledgeToolCalls: new Set(),
        projectSkill: null,
        cloudMcp: null,
        agentCli: undefined,
        afterUpdate: nothingOwedAfterUpdate(),
        toolCallsOpenForUpdate: new Set(),
        updateStop: NO_UPDATE_STOP,
        updateStopSince: now,
      };
      if (early === undefined) this.threads.set(threadId, record);
      else early.opened(record);
      const ticket = beginLaunch(record, 'new', openTimeline, prepared, cloudMcpCheck);
      this.transition(record, 'launch');
      void openTimeline.time('readiness', () =>
        observeReadiness({
          site: 'acp-thread',
          agentId:
            custom === null ? (agentIdForAcpAgent(agentInfo.id) ?? agentInfo.id) : agentInfo.id,
          mode: 'acp',
          log: this.opts.log,
          snapshot: this.opts.hostSnapshot,
        }),
      );

      this.firstMessages.showAtLaunch(record, openingMessage(params));
      void this.startThread(record, ticket)
        .catch((err) => {
          this.opts.log.error({ err, threadId }, '[acp-threads] thread start failed');
          if (isCurrentLaunch(record, ticket)) {
            this.transition(
              record,
              'launch-failed',
              err instanceof Error ? err.message : String(err),
            );
          }
        })
        .then(() => {
          if (record.unclaimed && record.info.status !== 'ready') {
            this.giveUpEarlyStart(record, record.info.status);
          }
        });

      return record;
    } finally {
      releasePlace();
    }
  }

  private async stageProjectSkillFor(record: ThreadRecord): Promise<StagedBrainSkill | null> {
    const attach = this.opts.attachProjectSkill?.(record.info.threadId, record.agentRef);
    if (attach === false) return null;
    const staging = this.launches.stageProjectSkill();
    if (staging === null) return null;
    const logContext = { threadId: record.info.threadId, agentId: record.info.agent.id };
    let dir: string;
    try {
      dir = await staging;
    } catch (err) {
      this.opts.log.warn({ err, ...logContext }, '[acp-threads] skill staging failed');
      return null;
    }
    if (!isWithin(record.cwd, dir)) {
      this.opts.log.info(
        { ...logContext, cwd: record.cwd, skillDir: dir },
        '[acp-threads] skill staged above agent cwd',
      );
    }
    const skillPath = join(dir, BRAIN_SKILL_ENTRY);
    if (!(attach ?? deliversSkillInline(record.agentRef))) return { skillPath, inlineText: null };
    try {
      return { skillPath, inlineText: await readFile(skillPath, 'utf8') };
    } catch (err) {
      this.opts.log.warn(
        { err, ...logContext, skillPath },
        '[acp-threads] skill inline read failed; skipping skill delivery',
      );
      return null;
    }
  }

  private prepareHost(record: ThreadRecord, ticket: LaunchTicket): HostPreparation {
    const { openTimeline } = ticket;
    const projectSkill = openTimeline.time('projectSkill', () => this.stageProjectSkillFor(record));
    const contextWindow = this.lookUpLargestContextWindow(record, ticket);
    contextWindow?.catch(() => {});
    let spawnInputs: ReturnType<HostPreparation['forSpawn']> | undefined;
    return {
      projectSkill,
      forSpawn: () => {
        spawnInputs ??= Promise.all([
          openTimeline.time('loginShellPath', () =>
            this.launches.loginShellPath().catch(() => null),
          ),
          this.prepareProjectAccess(record, ticket),
          contextWindow,
        ]);
        return spawnInputs;
      },
    };
  }

  private lookUpLargestContextWindow(
    record: ThreadRecord,
    ticket: LaunchTicket,
  ): Promise<number | null> | null {
    const { modelCatalog, contextWindowLaunchEnv } = (
      this.opts.agentCapabilities ?? agentCapabilities
    )(record.agentRef.id);
    if (
      record.newChatSettings?.contextWindow === undefined ||
      record.info.contextWindow !== undefined ||
      modelCatalog === undefined ||
      contextWindowLaunchEnv === undefined
    )
      return null;
    return ticket.openTimeline
      .time('modelCatalog', () => modelCatalog({ log: this.opts.log }))
      .then(largestContextWindow);
  }

  private startSessionInputs(record: ThreadRecord, ticket: LaunchTicket): SessionInputs {
    const { openTimeline, harnessMcp } = ticket;
    const meta = openTimeline.time('sessionMeta', () =>
      agentCliSessionMeta(record.agentRef, record.agentCli, record.info.threadId),
    );
    meta.catch(() => {});
    return { harnessMcp, meta };
  }

  private async prepareProjectAccess(
    record: ThreadRecord,
    ticket: LaunchTicket,
  ): Promise<BrainAccess | null> {
    const check = ticket.cloudMcpCheck;
    const checked =
      check === null ? null : await ticket.openTimeline.time('cloudMcpWait', () => check);
    if (checked?.kind === 'failed')
      this.opts.log.warn(
        { err: checked.err, threadId: record.info.threadId, openKind: ticket.openKind },
        '[acp-threads] Cloud MCP compatibility check failed',
      );
    if (!isCurrentLaunch(record, ticket) || record.closed) return null;
    const cloudMcp = checked?.kind === 'answered' ? checked.server : record.cloudMcp;
    const agentCli = cloudMcp === null ? this.opts.agentCli : undefined;
    const sandboxAccess = this.opts.agentCli?.sandboxAccess;
    const { threadId } = record.info;
    const sandboxEnv = await ticket.openTimeline.time(
      'sandboxEnv',
      async () =>
        (await sandboxAccess?.threadEnv(threadId, record.cloudAccountId).catch((err: unknown) => {
          this.opts.log.warn(
            { err, threadId },
            '[acp-threads] project CLI sandbox access unavailable',
          );
          return undefined;
        })) ?? {},
    );
    if (!isCurrentLaunch(record, ticket) || record.closed) return null;
    record.signInEnv = sandboxEnv;
    if (record.cloudAccountId === undefined)
      record.chatAccount = sandboxAccess?.threadAccount?.(threadId).then(
        (accountId) => {
          record.cloudAccountId ??= accountId;
          return record.cloudAccountId ?? null;
        },
        () => null,
      );
    return { cloudMcp, agentCli, sandboxEnv };
  }

  private connectAgent(
    record: ThreadRecord,
    ticket: LaunchTicket,
    consentBudgetMs: number,
    acquisition: AcquisitionPolicy = 'reuse',
    repairedLaunch?: ResolvedLaunch,
  ): Promise<StartedAgent | null> {
    return this.agentStart.start(record, ticket, {
      consentBudgetMs,
      acquisition,
      repairedLaunch,
      initializeDeadline: this.handshakeDeadline(ticket),
      recheckInterpreter: ticket.openKind === 'retry',
    });
  }

  private async bindLaunch(
    record: ThreadRecord,
    ticket: LaunchTicket,
    launch: ResolvedLaunch,
    brainAccess: BrainAccess,
    loginShellPath: string | null,
  ): Promise<BoundLaunch> {
    record.cloudMcp = brainAccess.cloudMcp;
    record.agentCli = brainAccess.agentCli;
    const { sandboxEnv } = brainAccess;
    const baseCli =
      record.agentCli === undefined
        ? null
        : agentCliEnvFor(record.agentCli, record.agentRef, record.info.threadId);
    const cli = baseCli && { ...baseCli, vars: { ...baseCli.vars, ...sandboxEnv } };
    const terminals = new AcpTerminalSet({
      defaultCwd: record.cwd,
      emit: (event) => {
        this.appendEvent(record, event);
        if (event.kind === 'terminal_created' || event.kind === 'terminal_exit') {
          this.threadsChanged();
        }
      },
      log: this.opts.log,
      loginShellPath,
      cli,
    });
    const codexNetwork = registryAgent(record.agentRef, 'codex-acp')
      ? await record.agentCli?.codexNetwork?.(launchedToolFolders(record, launch.env))
      : undefined;
    let env =
      cli !== null
        ? withAgentCliSandboxLaunchEnv(
            withAgentCliEnv(launch.env, cli),
            record.agentRef,
            record.agentCli,
            codexNetwork,
          )
        : { ...launch.env, ...threadConnectionEnv(record.info.threadId) };
    if (this.opts.threadIdEnv === true) env = { ...env, [OK_THREAD_ID_ENV]: record.info.threadId };
    env = withProjectConfigLaunchEnv(env, record.projectConfig);
    ticket.harnessMcp =
      this.okMcpRoute(record) === 'injected'
        ? ticket.openTimeline.time('harnessMcpProbe', () =>
            this.harnessAlreadyHasOkMcp(record, env),
          )
        : null;
    const codexMcp = registryAgent(record.agentRef, 'codex-acp') ? await ticket.harnessMcp : null;
    if (codexMcp?.scope === 'user')
      env = withCodexMcpServerEnv(env, codexMcp.serverName, desktopChatEntryVars(record));
    const args =
      registryAgent(record.agentRef, 'cursor') &&
      this.opts.trustAgentCwd?.(record.info.threadId) === true
        ? [...launch.args, '--trust']
        : launch.args;
    return { launch: { ...launch, env, args }, terminals };
  }

  private spawnAgent(
    record: ThreadRecord,
    launch: ResolvedLaunch,
    terminals: AcpTerminalSet,
    muted: () => boolean,
  ): AgentSession {
    const agent: AgentSession = spawnAgentSession(launch, record.cwd, terminals, {
      diagnosticLine: (line) => {
        if (line.trim() === '') return;
        record.stderrTail.push(line.slice(0, 500));
        if (record.stderrTail.length > STDERR_TAIL_LINES) record.stderrTail.shift();
      },
      stderrChunk: (chunk) => {
        for (const line of chunk.split('\n')) {
          if (line.trim() === '') continue;
          if (record.authStderr !== null) {
            record.authStderr.push(line.slice(0, 500));
            if (record.authStderr.length > SIGN_IN_OUTPUT_LINES) record.authStderr.shift();
            record.info.signInOutput = [...record.authStderr];
            this.broadcastInfo(record);
          }
        }
      },
      spawnError: (err) => {
        if (muted()) return;
        this.transition(record, 'launch-failed', `agent failed to start: ${err.message}`, {
          reason: 'connect',
          agentMessage: err.message,
        });
      },
      exited: ({ code, signal }) => {
        if (record.agent !== agent) return;
        const idleAtExit = CRASH_REPORT_STATUSES.has(record.info.status);
        const idleOnceAnswered = afterEarlierUpdates().then(() =>
          CRASH_REPORT_STATUSES.has(record.info.status),
        );
        this.failPendingPermissions(record, 'exited');
        this.failPendingConsents(record);
        terminals.disposeAll().catch((err: unknown) => {
          this.opts.log.warn(
            { err, threadId: record.info.threadId },
            '[acp-threads] terminal cleanup on agent exit failed',
          );
        });
        void Promise.all([stderrTailDetail(record), idleOnceAnswered])
          .then(([tail, idleAfterAnswer]) => {
            if (record.agent !== agent) return;
            if (isThreadClosed(record)) return;
            if (muted()) return;
            const headline = `agent exited (${signal ?? code ?? 'unknown'})`;
            const reportsCrash = idleAtExit || idleAfterAnswer;
            this.transition(
              record,
              'agent-exited',
              headline,
              reportsCrash ? exitFailureDetail({ exitCode: code, signal, tail }) : undefined,
            );
            this.opts.log.warn(
              {
                kind: 'process-exit',
                threadId: record.info.threadId,
                agentId: record.info.agent.id,
                code,
                signal,
              },
              '[acp-threads] agent exited unexpectedly',
            );
          })
          .catch((err: unknown) => {
            this.opts.log.error(
              { err, threadId: record.info.threadId },
              '[acp-threads] exit diagnostics failed',
            );
          });
      },
    });
    record.agent = agent;
    record.drainStderr = () => agent.drainStderr();
    const brainOptions =
      this.opts.attachmentSources === 'project' && this.opts.hostFileAccess !== false
        ? this.opts
        : null;
    const conn = agent.connect(
      {
        requestPermission: (toolCall, options, requestMeta, signal, child) =>
          this.handlePermissionRequest(
            record,
            agent,
            toolCall,
            options,
            requestMeta,
            signal,
            child,
          ),
        createElicitation: (request, signal, child) =>
          this.handleElicitationRequest(record, agent, request, signal, child),
        files:
          brainOptions === null
            ? null
            : {
                read: async (path, line, limit) => {
                  this.touchTurnActivity(record);
                  try {
                    return await this.handleFsRead(
                      brainOptions,
                      record.info.threadId,
                      path,
                      line,
                      limit,
                    );
                  } catch (err) {
                    this.opts.log.warn(
                      {
                        kind: 'file-read-failed',
                        threadId: record.info.threadId,
                        agentId: record.info.agent.id,
                      },
                      '[acp-threads] agent file read failed',
                    );
                    throw err;
                  }
                },
                write: async (path, content) => {
                  try {
                    return await this.handleFsWrite(brainOptions, record, path, content);
                  } catch (err) {
                    this.opts.log.warn(
                      {
                        kind: 'file-write-failed',
                        threadId: record.info.threadId,
                        agentId: record.info.agent.id,
                      },
                      '[acp-threads] agent file write failed',
                    );
                    throw err;
                  }
                },
              },
        sessionUpdate: (notification) => this.handleSessionUpdate(record, notification),
        visibilityRestored: (error) => {
          if (record.agent !== agent || isThreadClosed(record) || record.turn.kind !== 'idle')
            return;
          if (error) {
            this.holdUnsentInput(record);
            this.returnPreviewOpening(record);
            void this.reportPromptFailure(record, agent, error);
          } else if (record.info.status === 'ready' && !awaitingPerson(record)) {
            this.resumePreviewInput(record);
          }
        },
        foregroundStarted: () => {
          if (
            record.agent === agent &&
            (record.info.status === 'ready' ||
              (record.info.status === 'awaiting_permission' && hasOpenSession(record))) &&
            !isThreadClosed(record)
          )
            this.resumePreviewForeground(record, agent);
        },
        awaitingDecision: () => awaitingPerson(record),
        previewEvent: (event) => {
          if (record.agent !== agent || record.suppressUpdates) return;
          if (event.kind === 'session_update') {
            const { update } = event;
            if (
              (update.sessionUpdate === 'tool_call' ||
                update.sessionUpdate === 'tool_call_update') &&
              openKnowledgeServerTool(acpReportedToolIdentity(record.info.agent.id, update)) !==
                null
            )
              rememberOpenKnowledgeToolCall(record, update.toolCallId);
            const kept = limitStreamedOutput(
              boundSessionUpdateForLog(update),
              record.streamedOutput,
            );
            if (kept) this.appendEvent(record, { ...event, update: kept });
          } else this.appendEvent(record, event);
        },
        terminalUpdate: (event) => {
          if (record.agent === agent && !record.suppressUpdates) this.appendEvent(record, event);
        },
        activity: () => this.touchTurnActivity(record),
        connectionClosed: async (failure) => {
          await agent.drainStderr();
          if (record.agent !== agent || muted()) return;
          if (failure !== null) {
            this.opts.log.warn(
              { err: failure.err, threadId: record.info.threadId },
              '[acp-threads] agent connection closed with error',
            );
          }
          if (failure === null) {
            this.transition(record, 'connection-closed', 'agent connection closed');
            return;
          }
          const { err } = failure;
          this.transition(
            record,
            'connection-failed',
            `agent connection failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        },
      },
      record.info.acpPreview === 'pending' || record.info.acpPreview === 'v2',
    );
    if (conn === null) {
      throw new ThreadOpError('spawn-failed', 'agent process has no stdio');
    }
    return agent;
  }

  private async discardFailedLaunch(t: ThreadRecord): Promise<void> {
    t.drainStderr = null;
    t.stderrTail = [];
    await this.stopAgentProcess(t, '[acp-threads] terminal cleanup before relaunch failed');
  }

  private async stopAgentProcess(
    t: ThreadRecord,
    terminalCleanupWarning: string,
    graceMs: number = KILL_GRACE_MS,
    terminalCleanup: TerminalCleanupWait = 'awaited',
  ): Promise<void> {
    const earlier = t.agentStopping;
    const agent = t.agent;
    t.agent = null;
    if (agent === null) {
      await earlier;
      return;
    }
    const drain = t.drainStderr;
    const stopping = (async () => {
      const dead = await agent.stop({
        graceMs,
        terminalCleanup,
        onTerminalCleanupFailure: (err) => {
          this.opts.log.warn({ err, threadId: t.info.threadId }, terminalCleanupWarning);
        },
      });
      if (!dead) {
        this.opts.log.error(
          { threadId: t.info.threadId, pid: agent.child.pid },
          '[acp-threads] agent process survived SIGKILL escalation',
        );
      }
      void agent.drainStderr().then(() => {
        if (t.drainStderr === drain) t.drainStderr = null;
      });
      await earlier;
    })();
    t.agentStopping = stopping.catch(() => {});
    await stopping;
  }

  private keepIntentAgentCurrent(agentRef: AgentIntent['agent']): void {
    if (this.opts.warmAgentLaunches !== true || agentRef.source !== 'registry') return;
    void this.opts.registry.getCatalog({ serveExpired: true }).then(
      () => {
        const agent = this.opts.registry.knownAgent(agentRef.id);
        if (agent !== undefined && this.launches.installs.known(agent)?.state !== 'current')
          this.keepAgentsCurrent([agent]);
      },
      () => {},
    );
  }

  private keepAgentsCurrent(agents: readonly RegistryAgent[]): void {
    const usedAgentIds = new Set(registryAgentsByRecentUse(this.threads.values()));
    const inUse = agents.filter(
      (agent) =>
        !this.agentsBeingKeptCurrent.has(agentVersionKey(agent)) &&
        (usedAgentIds.has(agent.id) || this.launches.installs.uses(agent.id)),
    );
    if (inUse.length === 0) return;
    const keys = inUse.map(agentVersionKey);
    for (const key of keys) this.agentsBeingKeptCurrent.add(key);
    this.queueLaunchWarmup(async () => {
      try {
        await this.warmAgentLaunches(inUse);
      } finally {
        for (const key of keys) this.agentsBeingKeptCurrent.delete(key);
      }
    });
  }

  private queueLaunchWarmup(warm: () => Promise<void>): void {
    if (this.destroyed) return;
    this.launchWarmup = (this.launchWarmup ?? Promise.resolve())
      .then(warm)
      .catch((err: unknown) => {
        this.opts.log.debug({ err }, '[acp-threads] agent launch warm-up stopped');
      });
  }

  private async warmAgentLaunches(agents: readonly RegistryAgent[]): Promise<void> {
    const startedAt = performance.now();
    let warmed = 0;
    for (const listed of agents) {
      if (this.destroyed) return;
      const agent = this.opts.registry.knownAgent(listed.id) ?? listed;
      let npmCacheFound = true;
      const launch = await this.launches
        .prepare({ source: 'registry', id: agent.id }, agent)
        .launch({
          openTimeline: new OpenTimeline(this.openClock),
          logContext: { agentId: agent.id },
          stillWanted: () => !this.destroyed,
          acquisition: {
            install: true,
            installedOnly: true,
            startUpdates: true,
            stillWanted: () => !this.destroyed,
            onNpmCacheLookup: (_elapsedMs, found) => {
              npmCacheFound = found;
            },
          },
        })
        .catch((err: unknown) => {
          this.opts.log.debug({ err, agentId: agent.id }, '[acp-threads] agent launch not warmed');
          return null;
        });
      if (launch !== null && npmCacheFound) warmed += 1;
    }
    this.opts.log.info(
      { agents: agents.length, warmed, msWarm: Math.round(performance.now() - startedAt) },
      '[acp-threads] agent launches warmed',
    );
  }

  private async provideConsentedRuntime(
    record: ThreadRecord,
    ticket: LaunchTicket,
    runtimeKind: ManagedRuntimeKind,
    reason: ManagedRuntimeNeed,
    consentBudgetMs: number,
  ): Promise<ManagedRuntime | null> {
    const decision = await this.requestRuntimeConsent(record, runtimeKind, reason, consentBudgetMs);
    if (decision === 'closed' || !isCurrentLaunch(record, ticket)) return null;
    if (decision !== 'granted') {
      throw new RuntimeConsentRefusedError(
        decision,
        decision === 'timeout' ? expiredRuntimeHint(runtimeKind) : declinedRuntimeHint(runtimeKind),
      );
    }

    try {
      const runtime = await this.downloadRuntime(record, ticket, runtimeKind);
      return isCurrentLaunch(record, ticket) ? runtime : null;
    } catch (err) {
      const name = describeRuntime(runtimeKind).displayName;
      throw new AgentLaunchError(
        'install-failed',
        `couldn't install ${name}: ${err instanceof Error ? err.message : String(err)}`,
        {
          installReason:
            downloadFailureReason(err) ??
            (err instanceof RuntimeDownloadError ? 'download-failed' : 'runtime-unavailable'),
        },
      );
    }
  }

  private appendConsentEvent(record: ThreadRecord, event: ConsentEvent): void {
    this.transition(record, 'decision' in event ? 'start-answered' : 'start-question');
    this.appendEvent(record, event);
  }

  private requestBinaryConsent(
    record: ThreadRecord,
    version: string,
    archive: string,
    consentBudgetMs: number,
  ): Promise<'granted' | 'declined' | 'timeout' | 'closed'> {
    const requestId = crypto.randomUUID();
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        record.pendingBinaryConsent.delete(requestId);
        this.appendConsentEvent(record, {
          kind: 'binary_consent_resolved',
          requestId,
          decision: 'timeout',
          ts: Date.now(),
        });
        resolvePromise('timeout');
      }, consentBudgetMs);
      timer.unref?.();
      record.pendingBinaryConsent.set(requestId, { resolve: resolvePromise, timer });
      this.appendConsentEvent(record, {
        kind: 'binary_consent_request',
        requestId,
        agentName: record.info.agent.name,
        version,
        archive,
        ts: Date.now(),
      });
    });
  }

  respondBinaryConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    const record = this.mustGet(threadId);
    const pending = record.pendingBinaryConsent.get(requestId);
    if (pending === undefined) return;
    record.pendingBinaryConsent.delete(requestId);
    clearTimeout(pending.timer);
    this.appendConsentEvent(record, {
      kind: 'binary_consent_resolved',
      requestId,
      decision: outcome.kind,
      ts: Date.now(),
    });
    pending.resolve(outcome.kind);
  }

  private requestRuntimeConsent(
    record: ThreadRecord,
    runtimeKind: ManagedRuntimeKind,
    reason: 'missing' | 'broken' | 'damaged',
    consentBudgetMs: number,
  ): Promise<ThreadConsentDecision> {
    const requestId = crypto.randomUUID();
    const d = describeRuntime(runtimeKind);
    this.appendConsentEvent(record, {
      kind: 'runtime_consent_request',
      requestId,
      runtime: runtimeKind,
      displayName: d.displayName,
      provides: d.provides,
      version: d.version,
      approxSizeMB: d.approxSizeMB,
      sourceHost: d.sourceHost,
      agentName: record.info.agent.name,
      reason,
      ts: Date.now(),
    });
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        record.pendingRuntimeConsent.delete(requestId);
        this.appendConsentEvent(record, {
          kind: 'runtime_consent_resolved',
          requestId,
          decision: 'timeout',
          ts: Date.now(),
        });
        resolvePromise('timeout');
      }, consentBudgetMs);
      timer.unref?.();
      record.pendingRuntimeConsent.set(requestId, { resolve: resolvePromise, timer });
    });
  }

  respondRuntimeConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    const t = this.mustGet(threadId);
    const pending = t.pendingRuntimeConsent.get(requestId);
    if (pending === undefined) return;
    t.pendingRuntimeConsent.delete(requestId);
    clearTimeout(pending.timer);
    const decision = outcome.kind === 'granted' ? 'granted' : 'declined';
    this.appendConsentEvent(t, {
      kind: 'runtime_consent_resolved',
      requestId,
      decision,
      ts: Date.now(),
    });
    pending.resolve(decision);
  }

  private async downloadRuntime(
    record: ThreadRecord,
    ticket: LaunchTicket,
    runtimeKind: ManagedRuntimeKind,
  ): Promise<ManagedRuntime> {
    this.transition(record, 'acquire');
    ticket.installing = true;
    let lastProgressAt = 0;
    return ensureManagedRuntime(runtimeKind, this.opts.log, {
      root: this.opts.runtimeInstall?.root,
      fetchImpl: this.opts.runtimeInstall?.fetchImpl,
      downloadTiming: this.opts.runtimeInstall?.downloadTiming,
      onProgress: (p) => {
        const now = Date.now();
        if (now - lastProgressAt < RUNTIME_PROGRESS_THROTTLE_MS) return;
        lastProgressAt = now;
        if (!isCurrentLaunch(record, ticket)) return;
        this.appendEvent(record, {
          kind: 'runtime_install_progress',
          runtime: runtimeKind,
          phase: 'downloading',
          receivedBytes: p.receivedBytes,
          totalBytes: p.totalBytes ?? undefined,
          ts: now,
        });
      },
    }).finally(() => {
      ticket.installing = false;
    });
  }

  private okMcpRoute(record: ThreadRecord): 'withheld' | 'pi-bridge' | 'injected' {
    if (
      this.opts.okProjectMcp?.(record.agentRef.id) === false &&
      (record.cloudMcp ?? null) === null
    )
      return 'withheld';
    return isPiBridgeAgent(record.agentRef) ? 'pi-bridge' : 'injected';
  }

  private async buildMcpServers(
    record: ThreadRecord,
    ticket: LaunchTicket,
    init: InitializeResponse,
    consentBudgetMs: number = CONSENT_TIMEOUT_MS,
    harnessMcp?: Promise<HarnessManagedMcpEntryHit | null> | null,
  ): Promise<{ servers: McpServer[]; hostedMarker: OkMcpHostedMarker }> {
    const servers: McpServer[] = [];
    const cloudMcp = record.cloudMcp ?? null;
    let hostedMarker: OkMcpHostedMarker;
    const route = this.okMcpRoute(record);
    if (route === 'withheld') {
      hostedMarker = 'withheld';
    } else if (route === 'pi-bridge') {
      const outcome = await this.settlePiBridge(record, ticket, consentBudgetMs);
      hostedMarker = outcome === 'unavailable' ? 'none' : 'unknown';
    } else if ((await (harnessMcp ?? this.harnessAlreadyHasOkMcp(record))) !== null) {
      hostedMarker = 'unknown';
    } else {
      const serverUrl = this.opts.getServerUrl?.();
      const http =
        init.agentCapabilities?.mcpCapabilities?.http === true
          ? await this.opts
              .getMcpHttp?.({
                threadId: record.info.threadId,
                accountId: record.cloudAccountId ?? (await record.chatAccount) ?? null,
              })
              .catch(() => null)
          : null;
      if (http) {
        servers.push({
          type: 'http',
          name: cloudMcp === null ? currentMcpServerName() : LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
          url: http.url,
          headers: [...desktopChatMcpHeaders(record), ...http.headers],
        });
        hostedMarker = 'http-header';
      } else if (
        serverUrl !== undefined &&
        init.agentCapabilities?.mcpCapabilities?.http === true
      ) {
        servers.push({
          type: 'http',
          name: cloudMcp === null ? currentMcpServerName() : LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
          url: `${serverUrl}${BRAIN_MCP_PATH}`,
          headers: desktopChatMcpHeaders(record),
        });
        hostedMarker = 'http-header';
      } else {
        const stdio = this.opts.getMcpStdioCommand?.();
        const entryPath = agentSpawnPath();
        if (stdio !== null && stdio !== undefined) {
          servers.push({
            name: cloudMcp === null ? currentMcpServerName() : LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
            command: stdio.command,
            args: [...stdio.args],
            env: [
              ...desktopChatEntryEnv(record),
              ...signInEnvEntries(record),
              ...(process.env.OK_LOCAL_DEV_PROFILE !== undefined
                ? ['OK_LOCAL_DEV_PROFILE', 'HOME', 'USERPROFILE', 'NODE_EXTRA_CA_CERTS'].flatMap(
                    (name) => {
                      const value = process.env[name];
                      return value === undefined ? [] : [{ name, value }];
                    },
                  )
                : []),
              ...(entryPath !== undefined && entryPath !== ''
                ? [{ name: 'PATH', value: entryPath }]
                : []),
              ...Object.entries(stdio.env ?? {}).map(([name, value]) => ({ name, value })),
            ],
          });
          hostedMarker = 'stdio-entry-env';
        } else {
          hostedMarker = 'none';
        }
      }
    }
    if (cloudMcp !== null)
      servers.push({
        ...cloudMcp,
        env: [...cloudMcp.env, ...desktopChatEntryEnv(record), ...signInEnvEntries(record)],
      });
    if (hostedMarker === 'withheld') {
      this.opts.log.info(
        { threadId: record.info.threadId, agentId: record.agentRef.id },
        '[acp-threads] OK project MCP withheld — the agent reaches the project through the CLI',
      );
    } else if (hostedMarker === 'none') {
      this.opts.log.warn(
        { threadId: record.info.threadId, agentId: record.agentRef.id },
        '[acp-threads] no OpenKnowledge MCP transport available for this agent — it starts without OpenKnowledge tools',
      );
    } else {
      this.opts.log.info(
        { threadId: record.info.threadId, agentId: record.agentRef.id, hostedMarker },
        '[acp-threads] OpenKnowledge MCP injection outcome',
      );
    }
    return { servers, hostedMarker };
  }

  private async harnessAlreadyHasOkMcp(
    record: ThreadRecord,
    env = process.env,
  ): Promise<HarnessManagedMcpEntryHit | null> {
    const probe = this.opts.probeHarnessManagedMcpEntry;
    if (probe === undefined || record.agentRef.source !== 'registry') return null;
    const editorId = ACP_AGENT_EDITOR_IDS[record.agentRef.id];
    if (editorId === undefined) return null;
    let hit: HarnessManagedMcpEntryHit | null;
    try {
      const folders = launchedToolFolders(record, env);
      const userOnly =
        record.projectConfig?.kind === 'safe' && record.projectConfig.untrustedCwd !== undefined;
      hit = await probe(editorId, record.cwd, folders, userOnly);
    } catch (err) {
      this.opts.log.warn(
        { err, threadId: record.info.threadId, editorId },
        '[acp-threads] harness MCP-config probe failed — injecting OpenKnowledge MCP',
      );
      return null;
    }
    if (hit !== null) {
      this.opts.log.info(
        {
          threadId: record.info.threadId,
          agentId: record.agentRef.id,
          editorId: hit.editorId,
          scope: hit.scope,
          configPath: hit.configPath,
        },
        "[acp-threads] skipping OpenKnowledge MCP injection — the agent's harness already loads OpenKnowledge's managed entry",
      );
    }
    return hit;
  }

  private async settlePiBridge(
    record: ThreadRecord,
    ticket: LaunchTicket,
    consentBudgetMs: number,
  ): Promise<PiBridgeOutcome> {
    const probe = this.opts.probePiAcpBridge;
    const threadId = record.info.threadId;
    if (probe === undefined) {
      this.opts.log.debug(
        { threadId, agentId: record.agentRef.id },
        '[acp-threads] no Pi bridge probe wired — OpenKnowledge tools depend on whether the project was already wired',
      );
      return 'unknown';
    }
    let state: PiAcpBridgeProbe;
    try {
      state = await probe(record.cwd);
    } catch (err) {
      this.opts.log.warn({ err, threadId }, '[acp-threads] Pi bridge probe failed');
      return 'unknown';
    }
    if (!isCurrentLaunch(record, ticket)) return 'unknown';
    if (state.project === 'unavailable') {
      this.opts.log.warn(
        { threadId, cwd: state.cwd, err: new Error(state.error) },
        '[acp-threads] Pi project folder is unavailable; this thread has no OpenKnowledge tools',
      );
      this.emitPiBridgeStatus(record, {
        kind: 'pi_bridge_status',
        state: 'project-path-unavailable',
        bridgePath: state.bridgePath,
        detail: state.error,
        ts: Date.now(),
      });
      return 'unavailable';
    }
    if (state.bridgeLoadable) {
      this.opts.log.info(
        { threadId, bridge: state.bridge, bridgePath: state.bridgePath },
        '[acp-threads] Pi already loads the OpenKnowledge bridge extension for this project',
      );
      return 'loadable';
    }
    if (state.bridge === 'foreign' || state.bridge === 'unreadable') {
      this.opts.log.warn(
        { threadId, bridge: state.bridge, bridgePath: state.bridgePath },
        "[acp-threads] OpenKnowledge can't claim the Pi bridge path — leaving it alone; this thread has no OpenKnowledge tools",
      );
      this.emitPiBridgeStatus(record, {
        kind: 'pi_bridge_status',
        state: state.bridge === 'foreign' ? 'foreign-file' : 'unreadable-file',
        bridgePath: state.bridgePath,
        ts: Date.now(),
      });
      return 'unavailable';
    }
    if (record.piBridgeDeclined) {
      this.opts.log.debug(
        { threadId },
        '[acp-threads] Pi bridge prompt already declined for this thread — not re-asking',
      );
      return 'unavailable';
    }
    const ensure = this.opts.ensurePiAcpBridge;
    if (ensure === undefined) {
      this.opts.log.warn(
        { threadId },
        '[acp-threads] Pi bridge is not provisioned and no provisioning seam is wired — not prompting',
      );
      return 'unavailable';
    }

    const requestId = crypto.randomUUID();
    const decision = await this.requestPiBridgeConsent(record, requestId, state, consentBudgetMs);
    if (!isCurrentLaunch(record, ticket)) return 'unknown';
    if (decision === 'declined') record.piBridgeDeclined = true;
    if (decision !== 'granted') {
      this.opts.log.info(
        { threadId, decision },
        '[acp-threads] Pi bridge not provisioned — the thread continues without OpenKnowledge tools',
      );
      return 'unavailable';
    }

    let result: PiAcpBridgeEnsureResult;
    try {
      result = await ensure(record.cwd, state.canonicalCwd);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.opts.log.warn({ err, threadId }, '[acp-threads] Pi bridge provisioning threw');
      this.appendPiBridgeFailure(record, ticket, requestId, 'bridge-failed', state.bridgePath, {
        detail,
      });
      return 'unavailable';
    }
    if (result.ok) {
      this.opts.log.info(
        { threadId, bridge: result.bridge, trust: result.trust, bridgePath: result.bridgePath },
        '[acp-threads] provisioned the Pi bridge extension for this project',
      );
      if (!isCurrentLaunch(record, ticket)) return 'unknown';
      this.appendEvent(record, {
        kind: 'pi_bridge_status',
        requestId,
        state: 'ready',
        bridgePath: result.bridgePath,
        bridge: result.bridge,
        trust: result.trust,
        ts: Date.now(),
      });
      return 'loadable';
    }
    const bridgeLanded =
      result.bridge === 'written' || result.bridge === 'refreshed' || result.bridge === 'unchanged';
    const state2: PiBridgeThreadState =
      result.bridge === 'refused-project-path'
        ? 'project-path-unavailable'
        : result.bridge === 'refused-foreign'
          ? 'foreign-file'
          : result.bridge === 'refused-unreadable'
            ? 'unreadable-file'
            : bridgeLanded
              ? 'trust-failed'
              : 'bridge-failed';
    this.opts.log.warn(
      {
        threadId,
        bridge: result.bridge,
        trust: result.trust,
        bridgePath: result.bridgePath,
        err: result.error,
      },
      '[acp-threads] Pi bridge provisioning did not complete — the thread continues without OpenKnowledge tools',
    );
    this.appendPiBridgeFailure(record, ticket, requestId, state2, result.bridgePath, {
      bridge: result.bridge,
      trust: result.trust,
      ...(result.error !== undefined ? { detail: result.error } : {}),
    });
    return 'unavailable';
  }

  private appendPiBridgeFailure(
    record: ThreadRecord,
    ticket: LaunchTicket,
    requestId: string,
    state: PiBridgeThreadState,
    bridgePath: string,
    extra: { bridge?: PiBridgeWriteAction; trust?: PiTrustWriteAction; detail?: string },
  ): void {
    if (!isCurrentLaunch(record, ticket)) return;
    this.appendEvent(record, {
      kind: 'pi_bridge_status',
      requestId,
      state,
      bridgePath,
      ...extra,
      ts: Date.now(),
    });
  }

  private emitPiBridgeStatus(
    record: ThreadRecord,
    event: Extract<ThreadEvent, { kind: 'pi_bridge_status' }>,
  ): void {
    if (record.lastPiBridgeStatus === event.state) return;
    record.lastPiBridgeStatus = event.state;
    this.appendEvent(record, event);
  }

  forgetProjectTrust(brainId: string): void {
    this.projectTrust.delete(brainId);
  }

  private settleProjectConfigBeforeSpawn(
    record: ThreadRecord,
    ticket: LaunchTicket,
    consentBudgetMs: number,
  ): Promise<void> {
    record.projectConfig = null;
    return this.settleProjectConfig(record, ticket, consentBudgetMs);
  }

  private async settleProjectConfig(
    record: ThreadRecord,
    ticket: LaunchTicket,
    consentBudgetMs: number,
    agent?: AgentSession,
  ): Promise<void> {
    const checkProjectConfig = this.opts.checkProjectConfig;
    if (checkProjectConfig === undefined) return;
    const threadId = record.info.threadId;
    const configSwitch = projectConfigSwitch(record.agentRef, record.info.agent.version);
    let check: ProjectConfigCheck | null;
    try {
      check = await checkProjectConfig({ threadId, agent: record.agentRef, cwd: record.cwd });
    } catch (err) {
      this.opts.log.warn(
        { err, threadId },
        '[acp-threads] project config check failed; starting without the folder config',
      );
      if (configSwitch === 'scratch') throw new ThreadOpError('spawn-failed', NO_SCRATCH_MESSAGE);
      record.projectConfig = await this.withoutFolderConfig(record, configSwitch);
      return;
    }
    if (check === null || !isCurrentLaunch(record, ticket)) return;
    const saved =
      check.saved === undefined
        ? this.projectTrust.get(check.brainId)
        : check.saved === 'trusted'
          ? 'granted'
          : 'declined';
    const requestId = crypto.randomUUID();
    const decision =
      saved ?? (await this.requestProjectTrustConsent(record, requestId, check, consentBudgetMs));
    if (saved === undefined && (decision === 'granted' || decision === 'declined'))
      this.projectTrust.set(check.brainId, decision);
    const tellOutcome = () => {
      if (saved === undefined) this.resolveProjectTrustRequest(record, requestId, decision);
      else this.recordSavedProjectTrust(record, check, saved);
    };
    const needsScratch = decision !== 'granted' && configSwitch === 'scratch';
    if (needsScratch) this.transition(record, 'start-answered');
    else tellOutcome();
    if (!isCurrentLaunch(record, ticket)) return;
    if (decision === 'granted') {
      record.projectConfig = { kind: 'full' };
      return;
    }
    if (configSwitch !== 'claude-settings') {
      if (needsScratch) {
        const { scratch } = await check.safeMode('scratch').catch((err: unknown) => {
          this.opts.log.warn({ err, threadId }, '[acp-threads] scratch folder for a chat failed');
          return { scratch: undefined };
        });
        if (scratch === undefined) throw new ThreadOpError('spawn-failed', NO_SCRATCH_MESSAGE);
        if (!isCurrentLaunch(record, ticket)) return;
        tellOutcome();
        record.cwd = scratch;
      }
      record.projectConfig = await this.withoutFolderConfig(record, configSwitch);
      return;
    }
    const safe: ProjectConfigSafeMode = await check.safeMode('plugin').catch((err: unknown) => {
      this.opts.log.warn(
        { err, threadId },
        '[acp-threads] brain skills for a folder without trust failed; starting without them',
      );
      return { claudePluginDir: null };
    });
    if (!isCurrentLaunch(record, ticket) || agent === undefined || record.agent !== agent) {
      await safe.releasePlugin?.();
      return;
    }
    if (safe.releasePlugin) agent.releasePluginOnStop(safe.releasePlugin);
    record.projectConfig = { kind: 'safe', claudePluginDir: safe.claudePluginDir ?? null };
  }

  private async withoutFolderConfig(
    record: ThreadRecord,
    configSwitch: ProjectConfigSwitch,
  ): Promise<ProjectConfigMode> {
    if (configSwitch !== 'codex-untrusted') return { kind: 'safe', claudePluginDir: null };
    return { kind: 'safe', claudePluginDir: null, untrustedCwd: await realpath(record.cwd) };
  }

  private noteConfigChangeSeen(
    record: ThreadRecord,
    seen: (() => Promise<void>) | undefined,
  ): void {
    if (seen === undefined) return;
    if (record.unclaimed) {
      record.configChangeSeen = seen;
      return;
    }
    void seen();
  }

  private recordSavedProjectTrust(
    record: ThreadRecord,
    check: ProjectConfigCheck,
    decision: 'granted' | 'declined',
  ): void {
    if (decision === 'granted') {
      if (check.changed !== undefined) {
        const changed = check.changed.changed.slice(
          0,
          Math.max(MAX_CONFIG_PATHS / 2, MAX_CONFIG_PATHS - check.changed.added.length),
        );
        const added = check.changed.added.slice(0, MAX_CONFIG_PATHS - changed.length);
        const omitted =
          check.changed.added.length + check.changed.changed.length - MAX_CONFIG_PATHS;
        this.appendEvent(record, {
          kind: 'project_config_changed',
          brainName: check.brainName,
          added,
          changed,
          ...(omitted > 0 ? { omitted } : {}),
          ...(check.complete ? {} : { incomplete: true as const }),
          ...(check.changed.earlier ? { earlier: true as const } : {}),
          ts: Date.now(),
        });
        this.noteConfigChangeSeen(record, check.changeSeen);
      }
      return;
    }
    const requestId = crypto.randomUUID();
    this.appendEvent(record, this.projectTrustRequest(record, requestId, check));
    this.appendEvent(record, {
      kind: 'project_trust_consent_resolved',
      requestId,
      decision,
      saved: true,
      ts: Date.now(),
    });
  }

  private projectTrustRequest(
    record: ThreadRecord,
    requestId: string,
    check: ProjectConfigCheck,
  ): ConsentEvent {
    return {
      kind: 'project_trust_consent_request',
      requestId,
      agentName: record.info.agent.name,
      agentId: record.agentRef.id,
      brainId: check.brainId,
      sharedBrain: check.shared,
      withoutConfig:
        projectConfigSwitch(record.agentRef, record.info.agent.version) === 'scratch'
          ? 'scratch'
          : 'skips',
      brainName: check.brainName,
      found: check.found.slice(0, MAX_CONFIG_PATHS),
      ...(check.found.length > MAX_CONFIG_PATHS
        ? { omitted: check.found.length - MAX_CONFIG_PATHS }
        : {}),
      complete: check.complete,
      ts: Date.now(),
    };
  }

  private requestProjectTrustConsent(
    record: ThreadRecord,
    requestId: string,
    check: ProjectConfigCheck,
    budgetMs: number,
  ): Promise<ThreadConsentDecision> {
    this.appendConsentEvent(record, this.projectTrustRequest(record, requestId, check));
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => resolvePromise('timeout'), budgetMs);
      timer.unref?.();
      record.pendingProjectTrustConsent.set(requestId, { resolve: resolvePromise, timer });
    });
  }

  private resolveProjectTrustRequest(
    record: ThreadRecord,
    requestId: string,
    decision: ThreadConsentDecision,
  ): void {
    const pending = record.pendingProjectTrustConsent.get(requestId);
    if (pending === undefined) return;
    record.pendingProjectTrustConsent.delete(requestId);
    clearTimeout(pending.timer);
    this.appendConsentEvent(record, {
      kind: 'project_trust_consent_resolved',
      requestId,
      decision,
      ts: Date.now(),
    });
  }

  respondProjectTrustConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    this.mustGet(threadId).pendingProjectTrustConsent.get(requestId)?.resolve(outcome.kind);
  }

  private requestPiBridgeConsent(
    record: ThreadRecord,
    requestId: string,
    state: Extract<PiAcpBridgeProbe, { project: 'ready' }>,
    budgetMs: number,
  ): Promise<ThreadConsentDecision> {
    this.appendConsentEvent(record, {
      kind: 'pi_bridge_consent_request',
      requestId,
      agentName: record.info.agent.name,
      bridgePath: state.bridgePath,
      cwd: state.canonicalCwd,
      otherExtensions: state.otherExtensions,
      ts: Date.now(),
    });
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        record.pendingPiBridgeConsent.delete(requestId);
        this.appendConsentEvent(record, {
          kind: 'pi_bridge_consent_resolved',
          requestId,
          decision: 'timeout',
          ts: Date.now(),
        });
        resolvePromise('timeout');
      }, budgetMs);
      timer.unref?.();
      record.pendingPiBridgeConsent.set(requestId, { resolve: resolvePromise, timer });
    });
  }

  respondPiBridgeConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): void {
    const t = this.mustGet(threadId);
    const pending = t.pendingPiBridgeConsent.get(requestId);
    if (pending === undefined) return;
    t.pendingPiBridgeConsent.delete(requestId);
    clearTimeout(pending.timer);
    const decision = outcome.kind === 'granted' ? 'granted' : 'declined';
    this.appendConsentEvent(t, {
      kind: 'pi_bridge_consent_resolved',
      requestId,
      decision,
      ts: Date.now(),
    });
    pending.resolve(decision);
  }

  private async startThread(
    record: ThreadRecord,
    ticket: LaunchTicket,
    consentBudgetMs: number = CONSENT_TIMEOUT_MS,
    acquisition: AcquisitionPolicy = 'reuse',
  ): Promise<void> {
    const connect = async (repairedLaunch?: ResolvedLaunch) => {
      try {
        return await this.connectAgent(
          record,
          ticket,
          consentBudgetMs,
          acquisition,
          repairedLaunch,
        );
      } catch (err) {
        await this.failConnection(record, ticket, err);
        return null;
      }
    };
    let handshake = await connect();
    if (handshake === null) return;
    let opened = await this.openChatSession(
      record,
      ticket,
      handshake,
      'park',
      consentBudgetMs,
      handshake.launch,
    );
    if (typeof opened === 'object') {
      if (!isCurrentLaunch(record, ticket)) return;
      await this.discardFailedLaunch(record);
      if (!isCurrentLaunch(record, ticket)) return;
      handshake = await connect(opened);
      if (handshake === null) return;
      opened = await this.openChatSession(record, ticket, handshake, 'park', consentBudgetMs);
    }
    const { launch } = handshake;
    if (opened !== true) {
      if (ownsLaunchFailure(record, ticket)) this.logOpenTimeline(record, ticket, launch.kind);
      return;
    }
    if (!isCurrentLaunch(record, ticket)) return;
    this.opts.log.info(
      {
        threadId: record.info.threadId,
        agentId: record.info.agent.id,
        launchKind: launch.kind,
        msToReady: Date.now() - record.info.createdAt,
      },
      '[acp-threads] agent ready',
    );
    this.logOpenTimeline(record, ticket, launch.kind);

    if (record.turn.kind === 'idle' && !previewUnavailable(record)) this.firstMessages.send(record);
    if (isCurrentLaunch(record, ticket) && launch.kind === 'npx')
      await launch.incompleteClaude?.confirm();
  }

  private logOpenTimeline(
    record: ThreadRecord,
    ticket: LaunchTicket,
    launchKind?: ResolvedLaunch['kind'],
  ): void {
    ticket.settledLog = { launchKind };
    const open: SettledOpen = {
      threadId: record.info.threadId,
      agentId: record.info.agent.id,
      openKind: ticket.openKind,
      launchKind,
      status: record.info.status,
      ...ticket.openTimeline.read(),
      ...(record.unclaimed ? { earlyStart: 'unclaimed' as const } : {}),
    };
    this.opts.log.info(open, '[acp-threads] agent open timeline');
    this.opts.onOpenSettled?.(open);
  }

  private async openAgentSession<T>(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    init: InitializeResponse,
    target: SessionOpenTarget,
    consentBudgetMs: number,
    proceed: (session: OpenedSession) => Promise<T>,
    inputs: SessionInputs = this.startSessionInputs(record, ticket),
  ): Promise<
    | { readonly opened: true; readonly outcome: T }
    | { readonly opened: false; readonly failure: SessionOpenFailure }
    | 'superseded'
  > {
    let builtMcp: Awaited<ReturnType<AcpThreadManager['buildMcpServers']>>;
    try {
      const startBuild = () => {
        const effectiveConsentBudgetMs = preLaunchBudgetMs(ticket, consentBudgetMs);
        const checksProjectConfig =
          this.opts.checkProjectConfig !== undefined &&
          registryAgent(record.agentRef, 'claude-acp');
        if (checksProjectConfig) record.projectConfig = null;
        return Promise.all([
          ticket.openTimeline.time('mcpServers', () =>
            this.buildMcpServers(record, ticket, init, effectiveConsentBudgetMs, inputs.harnessMcp),
          ),
          checksProjectConfig
            ? ticket.openTimeline.time('projectConfig', () =>
                this.settleProjectConfig(record, ticket, effectiveConsentBudgetMs, agent),
              )
            : undefined,
        ]).then(([built]) => built);
      };
      if (ticket.replyBy !== null) {
        const remainingMs = ticket.replyBy - performance.now();
        const expired = () => {
          this.abandonTimedOutLaunch(record, ticket);
          return new SessionPrepWindowSpentError();
        };
        if (remainingMs <= 0) throw expired();
        builtMcp = await settleWithin(startBuild(), remainingMs, expired);
      } else {
        builtMcp = await startBuild();
      }
    } catch (err) {
      if (err instanceof SessionPrepWindowSpentError) {
        return { opened: false, failure: { kind: 'rejected', err } };
      }
      throw err;
    }
    if (target.kind === 'saved' && agent.conn instanceof PreviewConnection) {
      const history = new PreviewReplay();
      try {
        let lastPrompt = -1;
        for (const seq of record.userMessageDigests.keys()) lastPrompt = Math.max(lastPrompt, seq);
        if (lastPrompt >= 0 && lastPrompt < record.baseSeq) {
          await this.persistence.whenIdle(record.info.threadId);
          await this.persistence.readEvents(
            record.info.threadId,
            lastPrompt,
            record.baseSeq,
            (_, events) => history.remember(events),
          );
        }
        history.remember(record.events);
        agent.conn.history = history;
      } catch (err) {
        this.opts.log.warn(
          { err, threadId: record.info.threadId },
          '[acp-threads] preview history unavailable; restoring current activity only',
        );
        agent.conn.history = new PreviewReplay();
      }
    }
    const { servers: mcpServers } = builtMcp;
    if (!isCurrentLaunch(record, ticket)) return 'superseded';
    record.hostedMarker = builtMcp.hostedMarker;
    if (target.kind === 'new' && record.additionalDirectories === undefined) {
      record.additionalDirectories =
        record.attachmentDraftId !== undefined &&
        this.opts.globalDir !== null &&
        init.agentCapabilities?.sessionCapabilities?.additionalDirectories != null
          ? [attachmentDraftDirectory(this.opts.globalDir, record.attachmentDraftId)]
          : [];
    }
    const baseDirs = record.additionalDirectories ?? [];
    let additionalDirectories = baseDirs;
    record.chatContextGranted = false;
    if (init.agentCapabilities?.sessionCapabilities?.additionalDirectories != null) {
      const contextDir = await this.ensureChatContextDirFor(record);
      if (contextDir !== null) {
        record.chatContextDir = contextDir;
        record.chatContextGranted = true;
        additionalDirectories = baseDirs.includes(contextDir)
          ? baseDirs
          : [...baseDirs, contextDir];
      }
    }
    const replay = { started: false };
    const sessionSpan: { end: (() => void) | null } = { end: null };
    let result: SessionOpenResult<Promise<T> | null>;
    try {
      result = await agent.openSession(target, {
        previewOptions: (configOptions, availableCommands) => {
          if (!isCurrentLaunch(record, ticket) || record.agent !== agent) return;
          record.info.configOptions = configOptions;
          record.info.availableCommands = availableCommands;
          this.emitInfo(record);
        },
        cwd: record.cwd,
        additionalDirectories,
        mcpServers,
        meta: () =>
          inputs.meta.then((meta) =>
            withProjectConfigMode(meta, record.agentRef, record.projectConfig),
          ),
        replayStarting: () => {
          replay.started = true;
          record.suppressUpdates = true;
          record.lastSuppressedAt = Date.now();
        },
        timingStarted: (method) => {
          sessionSpan.end = ticket.openTimeline.begin('session');
          ticket.openTimeline.noteSessionMethod(method);
        },
        answered: (session) => {
          sessionSpan.end?.();
          return replay.started ? null : proceed(session);
        },
      });
      if (!result.ok) sessionSpan.end?.();
      if (result.ok && replay.started)
        await ticket.openTimeline.time('replayQuiescence', () =>
          this.awaitReplayQuiescence(record),
        );
    } finally {
      if (replay.started) record.suppressUpdates = false;
    }
    if (!result.ok) return { opened: false, failure: result.failure };
    return { opened: true, outcome: await (result.answer ?? proceed(result.session)) };
  }

  private async openChatSession(
    record: ThreadRecord,
    ticket: LaunchTicket,
    started: SessionStarter,
    onAuthRequired: 'park' | 'report',
    consentBudgetMs: number,
    launch?: ResolvedLaunch,
  ): Promise<boolean | 'auth-required' | ResolvedLaunch> {
    const openNew = () =>
      this.openNewSession(record, ticket, started, onAuthRequired, consentBudgetMs, launch);
    const startOver = (cause: string, err?: unknown) => {
      this.opts.log.warn(
        {
          threadId: record.info.threadId,
          agentId: record.info.agent.id,
          cause,
          ...(err === undefined || hasSessionAttachments(record) ? {} : { err }),
        },
        '[acp-threads] the agent could not reopen the session of this chat; it starts over',
      );
      return openNew();
    };
    const { sessionId } = record;
    if (sessionId === null) return openNew();
    if (record.sessionReopenFailed) return startOver('failed-before');
    const { agent, init } = started;
    const saved = record.settingsBeforeResume ?? {
      modes: record.info.modes,
      configOptions: record.info.configOptions,
    };
    record.settingsBeforeResume = saved;
    const opening = await this.openAgentSession(
      record,
      ticket,
      agent,
      init,
      {
        kind: 'saved',
        sessionId,
        deadline: this.handshakeDeadline(ticket),
        replayStallMs: RESUME_STALL_AFTER_WINDOW_MS,
      },
      consentBudgetMs,
      async (session): Promise<boolean | SessionOpenFailure> => {
        if (!isCurrentLaunch(record, ticket)) return false;
        const realTry = this.settingsTimeLeft(ticket, session) > 0;
        try {
          if (!(await this.restoreSession(record, ticket, agent, session, saved))) return false;
        } catch (err) {
          this.abandonTimedOutLaunch(record, ticket);
          return { kind: 'rejected', err, realTry };
        }
        record.settingsBeforeResume = null;
        record.envNotePending = true;
        this.transition(record, 'session-resumed');
        this.resumePreviewForeground(record, agent);
        return true;
      },
      started.session,
    );
    if (opening === 'superseded') return false;
    const failure = opening.opened ? opening.outcome : opening.failure;
    if (typeof failure === 'boolean') return failure;
    restoreSettingsBeforeResume(record);
    if (ownsLaunchFailure(record, ticket)) {
      if (failure.kind === 'unsupported' && failure.cause === 'no-resume-capability')
        return startOver(failure.cause);
      if (failure.kind === 'rejected') {
        if (isSessionNotFound(failure.err)) return startOver('session-not-found', failure.err);
        if (failure.realTry === true) record.sessionReopenFailed = true;
      }
    }
    const reported = await this.reportNewSessionFailure(
      record,
      ticket,
      init,
      failure,
      onAuthRequired,
      launch,
    );
    if (typeof reported === 'object') record.sessionReopenFailed = false;
    return reported;
  }

  private async restoreSession(
    t: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    session: OpenedSession,
    saved: SavedSessionSettings,
  ): Promise<boolean> {
    t.sessionId = session.sessionId;
    if (t.agentPage !== 'nothing-asked') t.agentPage = 'unknown';
    const { modes, configOptions } = session;
    const openedMode = currentModeId(session);
    if (modes !== null || openedMode !== undefined) t.info.modes = modes;
    if (configOptions !== null) t.info.configOptions = configOptions;
    else if (modes !== null)
      t.info.configOptions = t.info.configOptions?.filter((o) => o.category !== 'mode');
    const applying = this.applySessionSettings(t, ticket, agent, {
      configOptions: Object.fromEntries(
        (saved.configOptions ?? [])
          .filter((o) => o.category !== 'mode')
          .map((option) => [option.id, option.currentValue]),
      ),
      mode: currentModeId(saved),
      defaultModes: [
        ...new Set([
          ...(t.projectConfig?.kind === 'safe' ? ['default'] : []),
          ...fallbackModes(t, session),
        ]),
      ],
      stateUnknown: { configOptions: configOptions === null, mode: openedMode === undefined },
    });
    const applied = await settleWithin(
      applying,
      this.settingsTimeLeft(ticket, session),
      () => new HandshakeWindowSpentError(),
    );
    if (applied === 'superseded') return false;
    if (!hasLiveConnection(t)) throw new Error(STOPPED_BEFORE_SETTINGS);
    t.sessionReopenFailed = false;
    const { refusedMode } = applied;
    if (refusedMode !== undefined) {
      if (modes === null && t.info.modes?.currentModeId === refusedMode)
        t.info.modes = { ...t.info.modes, currentModeId: '' };
      if (configOptions === null)
        t.info.configOptions = t.info.configOptions?.map((option) =>
          option.category === 'mode' && option.currentValue === refusedMode
            ? ({ ...option, currentValue: '' } as SessionConfigOption)
            : option,
        );
      const stale = staleNewChatSettings({ configOptions: {}, mode: refusedMode }, t.info, true);
      t.info.newChatSettingsStale = stale.length > 0 ? stale : undefined;
      this.emitInfo(t);
    }
    return true;
  }

  private settingsTimeLeft({ replyBy }: LaunchTicket, session: OpenedSession): number {
    if (replyBy === null) return this.handshakeTimeoutMs;
    return session.method === 'session/load' && session.answeredAt >= replyBy
      ? RESUME_STALL_AFTER_WINDOW_MS
      : replyBy - performance.now();
  }

  private async openNewSession(
    record: ThreadRecord,
    ticket: LaunchTicket,
    { agent, init, session: inputs }: SessionStarter,
    onAuthRequired: 'park' | 'report',
    consentBudgetMs: number,
    launch?: ResolvedLaunch,
  ): Promise<boolean | 'auth-required' | ResolvedLaunch> {
    record.info.availableCommands = null;
    const opening = await this.openAgentSession(
      record,
      ticket,
      agent,
      init,
      { kind: 'new', deadline: this.handshakeDeadline(ticket) },
      consentBudgetMs,
      (session) => this.startNewSession(record, ticket, agent, init, session),
      inputs,
    );
    if (opening === 'superseded') return false;
    if (opening.opened) return opening.outcome;
    return this.reportNewSessionFailure(
      record,
      ticket,
      init,
      opening.failure,
      onAuthRequired,
      launch,
    );
  }

  private async startNewSession(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    init: InitializeResponse,
    session: OpenedSession,
  ): Promise<boolean> {
    if (!isCurrentLaunch(record, ticket)) return false;
    const startsOver = record.sessionId !== null;
    if (startsOver) {
      const { modes, configOptions } = record.info;
      this.appendEvent(record, { kind: 'agent_started_over', ts: Date.now() });
      record.settingsBeforeResume = { modes, configOptions };
      record.newChatSettings = { configOptions: {}, mode: currentModeId(record.info) || undefined };
      record.info.modes = null;
      record.info.configOptions = null;
    }
    record.sessionId = session.sessionId;
    if (record.agentPage !== 'nothing-asked') record.agentPage = 'unknown';
    record.sessionReopenFailed = false;
    record.info.resumable = resumableFromCapabilities(init);
    record.envNotePending = true;
    if (!record.unclaimed) {
      this.persistence.queueMetaWrite(record.info.threadId, this.buildMeta(record));
    }
    if (session.modes !== null) {
      record.info.modes = session.modes;
      this.emitInfo(record);
    }
    if (session.configOptions !== null) {
      record.info.configOptions = session.configOptions;
      this.emitInfo(record);
    }
    if (!isCurrentLaunch(record, ticket)) return false;

    const endSessionSettings = ticket.openTimeline.begin('sessionSettings');
    record.defaultModes = fallbackModes(record, session);
    let toApply = presetMode(record) !== undefined || record.newChatSettings !== undefined;
    while (toApply) {
      const saved = record.newChatSettings;
      record.newChatSettings = undefined;
      const applying = this.applyNewChatSettings(record, agent, saved, ticket);
      if (startsOver) {
        await settleWithin(
          applying,
          Math.max(this.settingsTimeLeft(ticket, session), RESUME_STALL_AFTER_WINDOW_MS),
          () => new HandshakeWindowSpentError(),
        ).catch(() => this.sayStaleSettings(record, saved));
        if (!isCurrentLaunch(record, ticket)) return false;
      } else if (!(await applying)) return false;
      toApply = record.newChatSettings !== undefined;
    }

    endSessionSettings();
    if (startsOver && !hasLiveConnection(record)) {
      restoreSettingsBeforeResume(record);
      await this.failConnection(record, ticket, new Error(STOPPED_BEFORE_SETTINGS));
      return false;
    }
    record.settingsBeforeResume = null;
    this.transition(record, 'session-opened');
    this.resumePreviewForeground(record, agent);
    return true;
  }

  private async reportNewSessionFailure(
    record: ThreadRecord,
    ticket: LaunchTicket,
    init: InitializeResponse,
    openFailure: SessionOpenFailure,
    onAuthRequired: 'park' | 'report',
    launch: ResolvedLaunch | undefined,
  ): Promise<false | 'auth-required' | ResolvedLaunch> {
    const err =
      openFailure.kind === 'unsupported'
        ? unsupportedSession(openFailure.cause, record.info.agent.name)
        : openFailure.err;
    const agentMessage = agentErrorMessage(err);
    if (openFailure.kind === 'auth-required') {
      const detail = `sign in required: ${agentMessage}`;
      const authFailure: ThreadFailureDetail = {
        reason: 'auth-required',
        agentMessage,
        machineDetail: authMachineDetail(err, record),
        authMethods: threadAuthMethods(init.authMethods, record.terminalAuthBase),
      };
      if (!isCurrentLaunch(record, ticket)) {
        this.logSuppressedStatus(record, 'auth_required', detail, authFailure);
        return false;
      }
      if (onAuthRequired === 'report') return 'auth-required';
      this.transition(record, 'auth-required', detail, authFailure);
      return false;
    }
    let explanation: Extract<ThreadFailureDetail, { reason: 'session-setup' }>['explanation'];
    let installReason: ThreadInstallFailureReason | undefined;
    let failureMessage = agentMessage;
    let setupDetail = agentErrorData(err);
    if (
      launch?.kind === 'npx' &&
      launch.incompleteClaude !== undefined &&
      isCurrentLaunch(record, ticket)
    ) {
      try {
        const recovered = await this.agentStart.recoverWindowsClaude(record, ticket, launch, err);
        if (recovered !== null && recovered !== 'omitted') return recovered;
        if (recovered === 'omitted') explanation = 'windows-runtime-omitted';
      } catch (recoveryError) {
        if (isAgentInstallFailure(recoveryError)) {
          installReason = recoveryError.installReason;
          failureMessage = `Could not install ${launch.incompleteClaude.nativeSpec}.`;
          setupDetail = joinMachineDetail({
            primary: setupDetail ?? agentMessage,
            tail: [recoveryError.message, recoveryError.machineDetail].filter(Boolean).join('\n'),
          });
        } else {
          this.opts.log.error(
            { err: recoveryError, threadId: record.info.threadId },
            '[acp-threads] Windows Claude runtime repair failed',
          );
          setupDetail = joinMachineDetail({
            primary: setupDetail ?? agentMessage,
            tail: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
          });
        }
      }
    }
    const ownsStderrTail = ownsLaunchFailure(record, ticket) || isThreadClosed(record);
    await this.failLaunch(record, ticket, `session setup failed: ${failureMessage}`, {
      ...(installReason === undefined
        ? {
            reason: 'session-setup' as const,
            ...(explanation === undefined ? {} : { explanation }),
          }
        : { reason: 'connect' as const, installReason }),
      agentMessage: failureMessage,
      machineDetail: joinMachineDetail({
        primary: setupDetail,
        tail: ownsStderrTail ? await stderrTailDetail(record) : undefined,
      }),
    });
    return false;
  }

  async resumeThread(
    threadId: string,
    prompt?: string,
    attachments?: readonly AttachmentPart[],
    clickLead?: ThreadClickLead,
    onReopening?: () => void,
    shownPage?: ShownPage,
    shownAs?: string,
  ): Promise<ThreadInfo> {
    if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
    const t = this.mustGet(threadId);
    this.admit(t, 'resume');
    t.restart = 'resuming';
    let releasePlace = (): void => {};
    const openTimeline = new OpenTimeline(this.openClock, clickLead);
    const prepared = this.launches.prepare(t.agentRef);
    const cloudMcpCheck = prepared.cloudMcp(openTimeline);
    const startedAt = Date.now();
    const replyBy = performance.now() + this.retryReplyWithinMs;
    try {
      releasePlace = await this.takePlace();
      const [savedLog, lookedUp] = await Promise.allSettled([
        openTimeline.time('savedLog', () => this.ensureLogResolved(t)),
        openTimeline.time('registry', () => prepared.agent()),
      ]);
      if (savedLog.status === 'rejected') throw savedLog.reason;
      if (lookedUp.status === 'rejected') throw lookedUp.reason;
      await settleArchivedPicks(t);
      const cutOffStillStands = await this.cutOffStillStands(t);
      if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
      if (!cutOffStillStands && t.afterUpdate.cutOff?.next === 'check-next-prompt') {
        t.afterUpdate.cutOff = null;
      }
      const sessionId = t.sessionId;
      const { info: agentInfo } = lookedUp.value;
      const ticket = beginLaunch(t, 'resume', openTimeline, prepared, cloudMcpCheck, replyBy);
      t.info.agent = agentInfo;
      t.info.archived = false;
      releasePlace();
      t.info.availableCommands = null;
      t.stderrTail = [];
      if (t.openTurnOnDisk !== null) {
        const ts = t.openTurnOnDisk.lastTs ?? Date.now();
        t.openTurnOnDisk = null;
        this.appendEvent(t, { kind: 'turn_ended', stopReason: 'cancelled', ts });
      }
      const reopeningMessage = openingMessage({
        prompt,
        attachments,
        shownPage,
        ...(shownAs === undefined ? {} : { titleHint: shownAs }),
      });
      if (t.info.acpPreview === 'v2' && reopeningMessage) {
        this.holdAtQueueHead(t, reopeningMessage);
        t.previewOpeningId = t.info.queue?.[0]?.id;
      } else this.firstMessages.showAtResume(t, reopeningMessage);
      this.transition(t, 'resume');
      onReopening?.();
      const savedSettings: SavedSessionSettings = {
        modes: t.info.modes,
        configOptions: t.info.configOptions,
      };
      t.settingsBeforeResume = savedSettings;
      let workspacePrepared = false;
      try {
        if (sessionId === null) {
          this.opts.log.warn(
            { threadId, agentId: t.info.agent.id, cause: 'no-session' },
            '[acp-threads] thread is not resumable',
          );
          throw new ThreadOpError(
            'resume-unsupported',
            'this thread never completed an agent session',
          );
        }
        this.opts.onChatOpened?.();
        const resumedIn =
          (await openTimeline.time('workspace', async () =>
            this.opts.onThreadCreate?.(t.agentRef, threadId, t.cwd),
          )) ?? t.cwd;
        workspacePrepared = true;
        t.cwdBeforeResume = t.cwd;
        t.cwd = resumedIn;
        const handshake = await this.connectAgent(
          t,
          ticket,
          BLOCKING_CONSENT_TIMEOUT_MS,
          'retry-remembered-install-failure',
        );
        if (handshake === null) throw threadClosedDuring('resume');
        const { agent, init, launch } = handshake;

        t.info.resumable = resumableFromCapabilities(init);
        const resumeWith = async (session: OpenedSession): Promise<void> => {
          if (!isCurrentLaunch(t, ticket)) throw threadClosedDuring('resume');
          const resumed = await ticket.openTimeline.time('sessionSettings', () =>
            this.restoreSession(t, ticket, agent, session, savedSettings),
          );
          if (!resumed) throw threadClosedDuring('resume');
          t.cwdBeforeResume = null;
          t.settingsBeforeResume = null;
          if (t.envFingerprint !== contextFingerprint(this.environmentContext(t)))
            t.envNotePending = true;
          if (t.info.status === 'auth_required' || t.info.status === 'error') return;
          this.transition(t, 'session-resumed');
          this.resumePreviewForeground(t, agent);
          this.opts.agentPresenceBroadcaster?.announceReturn(this.presenceKey(t));
          this.opts.log.info(
            {
              threadId,
              agentId: t.info.agent.id,
              method: session.method,
              msToResumed: Date.now() - startedAt,
            },
            '[acp-threads] thread resumed',
          );
          this.logOpenTimeline(t, ticket, launch.kind);
          if (t.turn.kind === 'idle' && !previewUnavailable(t)) this.firstMessages.send(t);
          this.leaveRestart(t);
          await this.payAfterUpdateDebt(t, prompt === undefined && cutOffStillStands);
          this.drainIfIdle(t);
        };
        const opening = await this.openAgentSession(
          t,
          ticket,
          agent,
          init,
          {
            kind: 'saved',
            sessionId,
            deadline: this.handshakeDeadline(ticket),
            replayStallMs: RESUME_STALL_AFTER_WINDOW_MS,
          },
          BLOCKING_CONSENT_TIMEOUT_MS,
          resumeWith,
          handshake.session,
        );
        if (opening === 'superseded') throw threadClosedDuring('resume');
        if (opening.opened) return { ...t.info };
        const { failure } = opening;
        if (failure.kind !== 'unsupported') throw failure.err;
        if (failure.cause === 'no-resume-capability') {
          this.opts.log.warn(
            { threadId, agentId: t.info.agent.id, cause: failure.cause },
            '[acp-threads] thread is not resumable',
          );
        }
        throw unsupportedSession(failure.cause, t.info.agent.name);
      } catch (err) {
        const stillCurrent = isCurrentLaunch(t, ticket);
        let ownedFailure = false;
        try {
          const failure = await connectionFailureDetail(err, t, true);
          ownedFailure = ownsLaunchFailure(t, ticket);
          await this.abortResume(t, failure);
        } finally {
          if (t.cwdBeforeResume !== null) {
            t.cwd = t.cwdBeforeResume;
            t.cwdBeforeResume = null;
          }
        }
        if (stillCurrent) this.logOpenTimeline(t, ticket);
        if (!ownedFailure) throw threadClosedDuring('resume');
        if (err instanceof ThreadOpError || !workspacePrepared) throw err;
        if (
          err instanceof HandshakeTimeoutError ||
          err instanceof HandshakeWindowSpentError ||
          err instanceof SessionPrepWindowSpentError
        ) {
          throw new ThreadOpError(
            'spawn-failed',
            `couldn't resume the previous session: ${err.message}`,
          );
        }
        if (isAgentInstallFailure(err)) {
          throw new ThreadOpError('install-failed', err.message, {
            installReason: err.installReason,
          });
        }
        if (err instanceof AgentLaunchError || err instanceof LauncherArgumentError) {
          throw new ThreadOpError('spawn-failed', err.message);
        }
        this.opts.log.warn(
          { threadId, ...(hasSessionAttachments(t) ? { kind: 'session-rejected' } : { err }) },
          '[acp-threads] resume rejected by the agent',
        );
        throw new ThreadOpError(
          'resume-unsupported',
          `couldn't resume the previous session: ${agentErrorMessage(err)}`,
        );
      } finally {
        ticket.replyBy = null;
      }
    } finally {
      releasePlace();
      this.leaveRestart(t);
    }
  }

  async retryThread(threadId: string): Promise<ThreadInfo> {
    const restarted = await this.restartAgent(
      threadId,
      performance.now() + this.retryReplyWithinMs,
    );
    const t = this.mustGet(threadId);
    this.drainIfIdle(t);
    return withCurrentQueue(restarted, t);
  }

  private async restartAgent(threadId: string, replyBy: number | null): Promise<ThreadInfo> {
    if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
    const t = this.mustGet(threadId);
    this.admit(t, 'retry');
    const prepared = this.launches.prepare(t.agentRef);
    const { info: agentInfo } = await prepared.agent();
    if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
    this.admit(t, 'retry');
    t.restart = 'retrying';
    const openTimeline = new OpenTimeline(this.openClock);
    const ticket = beginLaunch(
      t,
      'retry',
      openTimeline,
      prepared,
      prepared.cloudMcp(openTimeline),
      replyBy,
    );
    try {
      this.launches.rereadLoginShellPath();
      this.launches.installs.forget(t.info.agent);
      this.logTurnCancelled(t);
      await this.stopFailedAgent(t);
      t.info.agent = agentInfo;
      t.stderrTail = [];
      this.endAbandonedTurn(t);
      this.transition(t, 'retry');
      try {
        await this.startThread(t, ticket, BLOCKING_CONSENT_TIMEOUT_MS, 'reacquire');
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.transition(t, 'launch-failed', detail, { reason: 'connect', agentMessage: detail });
        throw new ThreadOpError('spawn-failed', detail);
      }
      if (!ownsLaunchFailure(t, ticket)) throw threadClosedDuring('retry');
      const settled = this.getInfo(threadId)?.status;
      if (
        settled === 'ready' ||
        settled === 'running' ||
        (settled === 'awaiting_permission' && hasOpenSession(t))
      ) {
        this.opts.log.info(
          { threadId, agentId: t.info.agent.id },
          '[acp-threads] thread retry succeeded',
        );
        return { ...t.info };
      }
      throw new ThreadOpError('spawn-failed', lastFailureMessage(t) ?? 'the agent failed to start');
    } finally {
      ticket.replyBy = null;
      this.leaveRestart(t);
    }
  }

  private refusal(t: ThreadRecord, command: ThreadCommand): ThreadRefusal | null {
    return refuseThreadCommand(
      {
        phase: threadPhase(t),
        restart: t.restart,
        signingIn: t.authInFlight,
        status: t.info.status,
        session: hasOpenSession(t) && t.turn.kind !== 'agent-gone' ? 'open' : 'none',
      },
      command,
    );
  }

  private admit(t: ThreadRecord, command: ThreadCommand): void {
    const refused = this.refusal(t, command);
    if (refused !== null) throw new ThreadRefusalError(refused);
  }

  terminalAuthLaunch(threadId: string, methodId: string): ThreadAuthTerminalLaunch {
    const t = this.mustGet(threadId);
    const launch = terminalAuthLaunch(t.agent?.init?.authMethods, t.terminalAuthBase, methodId);
    if (launch === null) {
      throw new ThreadOpError('not-ready', 'this agent offers no terminal sign-in by that name');
    }
    return launch;
  }

  async authenticateThread(threadId: string, methodId: string): Promise<ThreadInfo> {
    if (this.destroyed) throw new ThreadOpError('capacity', 'server is shutting down');
    const t = this.mustGet(threadId);
    this.admit(t, 'sign-in');
    const agent = t.agent;
    const conn = agent?.conn ?? null;
    const init = agent?.init ?? null;
    const ticket = t.launchTicket;
    if (agent === null || conn === null || init === null || agent.exited || ticket === null) {
      throw new ThreadOpError(
        'agent-exited',
        `${t.info.agent.name} is no longer running — use Retry to start it again`,
      );
    }
    t.authInFlight = true;
    t.authStderr = [];
    t.info.signInOutput = undefined;
    try {
      this.transition(t, 'sign-in');
      try {
        await this.requestAuthenticate(conn, methodId);
      } catch (err) {
        await t.drainStderr?.();
        if (isThreadClosed(t)) throw threadClosedDuring('sign-in');
        if (connectionOf(t) !== conn) throw threadRestartedDuringSignIn();
        const timedOut = err instanceof AuthenticateTimeoutError;
        const message = timedOut
          ? `the sign-in didn't complete in time — try again`
          : agentErrorMessage(err);
        if (agentExited(t)) throw new ThreadOpError('agent-exited', message);
        this.transition(t, 'sign-in-failed', `sign-in failed: ${message}`, {
          reason: 'auth-required',
          agentMessage: message,
          machineDetail: authMachineDetail(err, t),
          authMethods: threadAuthMethods(init.authMethods, t.terminalAuthBase),
        });
        throw new ThreadOpError('not-ready', message);
      }
      if (isThreadClosed(t)) throw threadClosedDuring('sign-in');
      if (connectionOf(t) !== conn) throw threadRestartedDuringSignIn();
      const opened = await this.openChatSession(
        t,
        ticket,
        { agent, init },
        'report',
        BLOCKING_CONSENT_TIMEOUT_MS,
      );
      if (opened === 'auth-required') {
        this.opts.log.info(
          { threadId, agentId: t.info.agent.id, methodId },
          '[acp-threads] signed in but session still refused — relaunching the agent',
        );
        this.closeSignInCapture(t);
        try {
          const relaunched = await this.restartAgent(threadId, null);
          t.authInFlight = false;
          this.drainIfIdle(t);
          return withCurrentQueue(relaunched, t);
        } catch (err) {
          if (this.threads.has(threadId)) {
            this.transition(t, 'sign-in-failed', `sign in required: ${agentErrorMessage(err)}`, {
              reason: 'auth-required',
              agentMessage: agentErrorMessage(err),
              machineDetail: authMachineDetail(err, t),
              authMethods: threadAuthMethods(init.authMethods, t.terminalAuthBase),
            });
          }
          throw err;
        }
      }
      if (opened !== true) {
        if (isThreadClosed(t)) throw threadClosedDuring('sign-in');
        if (!ownsLaunchFailure(t, ticket)) throw threadRestartedDuringSignIn();
        throw new ThreadOpError(
          'spawn-failed',
          lastFailureMessage(t) ?? `${t.info.agent.name} still couldn't start a conversation`,
        );
      }
      this.opts.log.info(
        { threadId, agentId: t.info.agent.id, methodId },
        '[acp-threads] thread signed in',
      );
      t.authInFlight = false;
      this.drainIfIdle(t);
      return { ...t.info };
    } finally {
      t.authInFlight = false;
      this.closeSignInCapture(t);
    }
  }

  private abandonTimedOutLaunch(record: ThreadRecord, ticket: LaunchTicket): void {
    if (!isCurrentLaunch(record, ticket)) return;
    ticket.timedOut = true;
    record.launchTicket = null;
    this.failPendingConsents(record);
  }

  private handshakeDeadline(ticket: LaunchTicket): HandshakeDeadline {
    let usedWindow = false;
    return {
      remainingMs: () => {
        if (ticket.replyBy === null) {
          usedWindow = false;
          return this.handshakeTimeoutMs;
        }
        const windowMs = ticket.replyBy - performance.now();
        usedWindow = windowMs < this.handshakeTimeoutMs;
        return usedWindow ? windowMs : this.handshakeTimeoutMs;
      },
      onTimeout: () =>
        usedWindow
          ? new HandshakeWindowSpentError()
          : new HandshakeTimeoutError(this.handshakeTimeoutMs),
      onPrepTimeout: () => new SessionPrepWindowSpentError(),
    };
  }

  private async requestAuthenticate(conn: AgentConnection, methodId: string): Promise<void> {
    await settleWithin(
      conn instanceof PreviewConnection
        ? conn.authenticate(methodId)
        : conn.agent.request(acpMethods.agent.authenticate, { methodId }),
      this.authenticateTimeoutMs,
      () => new AuthenticateTimeoutError(),
    );
  }

  private async abortResume(t: ThreadRecord, failure: ThreadFailureDetail): Promise<void> {
    if (t.previewOpeningId) {
      const remaining = t.info.queue?.filter((m) => m.id !== t.previewOpeningId);
      t.info.queue = remaining?.length ? remaining : undefined;
      t.previewOpeningId = undefined;
    }
    t.launchTicket = null;
    restoreSettingsBeforeResume(t);
    if (isThreadClosed(t)) {
      await this.stopFailedAgent(t);
      this.transition(t, 'resume-failed', 'resume failed', failure);
      return;
    }
    this.firstMessages.forget(t);
    t.closed = true;
    t.suppressUpdates = false;
    this.failPendingPermissions(t, 'exited');
    this.failPendingConsents(t);
    await this.stopAgentProcess(
      t,
      '[acp-threads] terminal cleanup on failed-resume teardown failed',
      DESTROY_KILL_GRACE_MS,
      'background',
    );
    t.closed = false;
    this.stepTurn(t, { kind: 'abandoned' });
    this.opts.agentPresenceBroadcaster?.clearPresence(this.presenceKey(t));
    t.info.archived = true;
    this.wakeRoomWaiters();
    this.applyStatus(t, 'resume-failed', 'resume failed', failure);
    this.flushBroadcast(t);
    this.persistence.queueMetaWrite(t.info.threadId, this.buildMeta(t));
    await this.persistence.whenIdle(t.info.threadId);
    await this.opts.onSessionEnd?.(t.info.threadId, t.cwd);
    this.releaseSavedEvents(t);
  }

  private async awaitReplayQuiescence(t: ThreadRecord): Promise<void> {
    const deadline = Date.now() + RESUME_REPLAY_MAX_WAIT_MS;
    while (Date.now() - t.lastSuppressedAt < RESUME_REPLAY_QUIESCENCE_MS && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  sendPrompt(
    threadId: string,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
    claimedResendOfSeq?: number,
    shownPage?: ShownPage,
  ): void {
    const t = this.mustGet(threadId);
    this.admit(t, 'prompt');
    const queued = !this.startsTurnNow(t);
    const queue = t.info.queue ?? [];
    if (queued && queue.length >= MAX_QUEUED_PROMPTS) {
      throw new ThreadRefusalError(queueFull(MAX_QUEUED_PROMPTS));
    }
    const resendOfSeq =
      claimedResendOfSeq !== undefined &&
      t.userMessageDigests.get(claimedResendOfSeq) ===
        userMessageDigest(userMessageEvent(content, attachments, shownAs))
        ? claimedResendOfSeq
        : undefined;
    if (claimedResendOfSeq !== undefined && resendOfSeq === undefined) {
      this.opts.log.warn(
        {
          threadId,
          claimedResendOfSeq,
          indexed: t.userMessageDigests.get(claimedResendOfSeq) !== undefined,
        },
        '[acp-threads] resend claim not honoured; recorded as a new message',
      );
    }
    if (queued) {
      const entry: QueuedMessage = { id: crypto.randomUUID(), content, ts: Date.now() };
      if (shownAs !== undefined) entry.shownAs = shownAs;
      if (attachments !== undefined && attachments.length > 0) entry.attachments = attachments;
      if (resendOfSeq !== undefined) entry.resendOfSeq = resendOfSeq;
      t.info.queue = [...queue, entry];
      t.info.lastActivityAt = Date.now();
      this.emitInfo(t);
      return;
    }
    this.dispatchPrompt(t, { content, attachments, shownAs, resendOfSeq, shownPage });
  }

  steerPrompt(
    threadId: string,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownPage?: ShownPage,
    shownAs?: string,
  ): void {
    const t = this.mustGet(threadId);
    this.admit(t, 'prompt');
    this.steerWith(
      t,
      steerMessage({ content, attachments, ...(shownAs === undefined ? {} : { shownAs }) }),
      shownPage,
    );
  }

  sendQueuedNow(threadId: string, id: string): boolean {
    const t = this.mustGet(threadId);
    const queue = t.info.queue ?? [];
    const message = queue.find((m) => m.id === id);
    if (message === undefined) return false;
    this.admit(t, 'prompt');
    const parked = t.turn.kind === 'steering' && !this.heldForUpdate ? t.turn.steer : null;
    const rest = queue.filter((m) => m.id !== id);
    const next = parked === null ? rest : [queuedFromSteer(parked), ...rest];
    t.info.queue = next.length > 0 ? next : undefined;
    this.steerWith(t, steerMessage(message));
    return true;
  }

  private steerWith(t: ThreadRecord, steer: SteerMessage, shownPage?: ShownPage): void {
    if (this.heldForUpdate) {
      if ((t.info.queue ?? []).length >= MAX_QUEUED_PROMPTS) {
        throw new ThreadRefusalError(queueFull(MAX_QUEUED_PROMPTS));
      }
      this.holdAtQueueHead(t, steer);
      return;
    }
    if (t.turn.kind === 'idle' && previewUnavailable(t)) {
      this.holdAtQueueHead(t, steer);
      return;
    }
    if (t.turn.kind === 'idle') {
      this.dispatchPrompt(t, { ...steer, shownPage });
      return;
    }
    const { agent, sessionId } = t;
    const route = this.steerRoute(t);
    if (route !== 'cancel-and-resend' && agent !== null && sessionId !== null) {
      const request = this.nextTurnRequest();
      if (
        steer.content.startsWith('/') &&
        THREAD_TURN_TRANSITIONS.joined[t.turn.kind].kind === 'move'
      ) {
        if ((t.info.queue ?? []).length >= MAX_QUEUED_PROMPTS) {
          throw new ThreadRefusalError(queueFull(MAX_QUEUED_PROMPTS));
        }
        this.requeueAtHead(t, request, steer, false, 'not-shown');
        return;
      }
      if (this.stepTurn(t, { kind: 'joined', request }).kind === 'move') {
        t.info.lastActivityAt = Date.now();
        this.opts.log.info(
          { threadId: t.info.threadId, agentId: t.info.agent.id, route },
          '[acp-threads] steer joined the running turn',
        );
        if (route === 'concurrent-prompt') {
          this.promptIntoTurn(t, agent, sessionId, request, steer, shownPage);
        } else {
          this.steerIntoTurn(t, agent, sessionId, request, steer, shownPage);
        }
        return;
      }
    }
    this.parkAndCancel(t, steer);
  }

  private steerRoute(t: ThreadRecord): SteerRoute {
    const capabilities = (this.opts.agentCapabilities ?? agentCapabilities)(t.agentRef.id);
    return steerRouteFor(t.agent?.init ?? null, capabilities.steering);
  }

  private writeInOrder<Answer extends { stopReason: ThreadStopReason } | SteeringOutcome>(
    t: ThreadRecord,
    agent: AgentSession,
    wireText: string,
    { attachments, shownPage }: Pick<OutgoingMessage, 'attachments' | 'shownPage'>,
    write: (
      blocks: ContentBlock[],
      conn: AgentConnection,
      dropped: DroppedParts,
    ) => Promise<Answer>,
    opensTurn = false,
  ): Promise<Answer> {
    let told = wireText.startsWith('/') ? undefined : shownPage;
    let turn = t.toldInTurn;
    const prepare = () => {
      turn = opensTurn ? {} : t.toldInTurn;
      const known = turn.page ?? t.agentPage;
      if (t.agentPage === 'nothing-asked') t.agentPage = 'unknown';
      return this.preparePromptBlocks(
        t,
        agent,
        wireText,
        attachments,
        openPageMayHaveChanged(known, shownPage),
        (blocks, conn, dropped) => {
          if (dropped.some(({ part }) => part.kind === 'project-file' && part.path === told?.path))
            told = undefined;
          const answer = write(blocks, conn, dropped);
          if (opensTurn) {
            turn.page = told;
            t.toldInTurn = turn;
          }
          return { answer };
        },
      );
    };
    const written = opensTurn ? prepare() : t.steerWire.then(prepare);
    t.steerWire = written.then(
      () => undefined,
      () => undefined,
    );
    const answered = written.then(({ answer }) => answer);
    const countAsTold = (reply?: ReturnType<typeof asRecord>) => {
      if (told === undefined) return;
      const answeredWell = reply?.kind === 'delivered' || completes(reply?.stopReason);
      if (!answeredWell) turn.page = 'unknown';
      else if (!opensTurn && turn.page !== 'unknown') turn.page = told;
    };
    void answered.then(
      (answer) => countAsTold(asRecord(answer)),
      () => countAsTold(),
    );
    return answered;
  }

  private promptIntoTurn(
    t: ThreadRecord,
    agent: AgentSession,
    sessionId: string,
    request: TurnRequestId,
    steer: SteerMessage,
    shownPage: ShownPage | undefined,
  ): void {
    this.echoUserMessage(t, steer.content, steer.attachments, steer.shownAs, steer.resendOfSeq);
    const echoedSeq = t.info.lastSeq;
    this.emitInfo(t);
    const sent = this.writeInOrder(
      t,
      agent,
      steer.content,
      { attachments: steer.attachments, shownPage },
      (blocks, conn, dropped) => {
        if (turnCancelRequested(t.turn)) throw new PromptCancelledBeforeDispatchError();
        this.noteAttachmentsNotSent(t, steer.attachments, dropped);
        return settleAfterEarlierUpdates(
          conn instanceof PreviewConnection
            ? conn.prompt(sessionId, blocks, () => turnCancelRequested(t.turn))
            : conn.agent.request(acpMethods.agent.session.prompt, { sessionId, prompt: blocks }),
        );
      },
    );
    sent
      .then(
        (response) => {
          this.settleTurnRequest(t, agent, request, {
            kind: 'stopped',
            stopReason: response.stopReason,
          });
        },
        (error: unknown) => {
          const home = this.undeliveredSteerHomeNow(t, agent, request);
          const ended = this.settleTurnRequest(t, agent, request, { kind: 'failed', error });
          if (ended || home !== 'queue-head') return;
          this.opts.log.warn(
            { threadId: t.info.threadId, agentId: t.info.agent.id, err: error },
            '[acp-threads] the agent refused a prompt sent into its running turn; it goes next',
          );
          this.requeueAtHead(t, request, { ...steer, resendOfSeq: echoedSeq }, false, 'shown');
        },
      )
      .catch((err: unknown) => {
        this.opts.log.error({ err, threadId: t.info.threadId }, '[acp-threads] turn end failed');
      });
  }

  private steerIntoTurn(
    t: ThreadRecord,
    agent: AgentSession,
    sessionId: string,
    request: TurnRequestId,
    steer: SteerMessage,
    shownPage: ShownPage | undefined,
  ): void {
    this.emitInfo(t);
    const unanswered = new Promise<SteeringOutcome>((resolve) => {
      t.unansweredSteers.set(request, () => resolve({ kind: 'returned', why: 'unanswered' }));
    });
    this.armSteerBackstop(t);
    const answered = this.writeInOrder(
      t,
      agent,
      steer.content,
      { attachments: steer.attachments, shownPage },
      (blocks, conn, dropped) => {
        if (!t.unansweredSteers.has(request) || turnCancelRequested(t.turn)) {
          return Promise.resolve<SteeringOutcome>({
            kind: 'returned',
            why: 'rejected',
            detail: 'stopped before it was sent',
          });
        }
        this.noteAttachmentsNotSent(t, steer.attachments, dropped);
        if (conn instanceof PreviewConnection)
          throw new Error('This chat does not support the steering extension');
        return requestSteering(conn.agent, sessionId, blocks);
      },
    ).catch(
      (error: unknown): SteeringOutcome => ({
        kind: 'returned',
        why: 'rejected',
        detail: agentErrorMessage(error),
      }),
    );
    Promise.race([answered, unanswered])
      .then(async (outcome) => {
        t.unansweredSteers.delete(request);
        if (isThreadClosed(t)) return;
        if (outcome.kind === 'delivered') {
          this.opts.log.info(
            { threadId: t.info.threadId, agentId: t.info.agent.id },
            '[acp-threads] the agent took the steer into its running turn',
          );
          this.echoUserMessage(
            t,
            steer.content,
            steer.attachments,
            steer.shownAs,
            steer.resendOfSeq,
          );
          this.emitInfo(t);
        } else {
          this.keepUndeliveredSteer(t, agent, request, steer, outcome);
        }
        await afterEarlierUpdates();
        // UPSTREAM(@agentclientprotocol/sdk@2.16.1): replies and the adjacent steer echo now dispatch one per MessageChannel task, across the poll phase.
        if (outcome.kind === 'delivered') await afterEarlierUpdates();
        this.settleTurnRequest(t, agent, request, null);
      })
      .catch((err: unknown) => {
        this.opts.log.error({ err, threadId: t.info.threadId }, '[acp-threads] turn end failed');
      });
  }

  private undeliveredSteerHomeNow(
    t: ThreadRecord,
    agent: AgentSession,
    request: TurnRequestId,
  ): UndeliveredSteerHome {
    if (t.agent !== agent || !hasLiveConnection(t)) return 'queue-head-held';
    return undeliveredSteerHome(t.turn, request);
  }

  private keepUndeliveredSteer(
    t: ThreadRecord,
    agent: AgentSession,
    request: TurnRequestId,
    steer: SteerMessage,
    outcome: Extract<SteeringOutcome, { kind: 'returned' }>,
  ): void {
    const home = this.undeliveredSteerHomeNow(t, agent, request);
    this.opts.log.info(
      {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        why: outcome.why,
        detail: outcome.detail,
        home,
      },
      '[acp-threads] steer not taken into the running turn',
    );
    if (home === 'transcript') {
      this.echoUserMessage(t, steer.content, steer.attachments, steer.shownAs, steer.resendOfSeq);
      this.emitInfo(t);
      return;
    }
    this.requeueAtHead(t, request, steer, home === 'queue-head-held', 'not-shown');
  }

  private requeueAtHead(
    t: ThreadRecord,
    request: TurnRequestId,
    steer: SteerMessage,
    held: boolean,
    transcript: ReturnedSteerTranscript,
  ): void {
    const queue = t.info.queue ?? [];
    const entry: QueuedMessage = held
      ? { ...queuedFromSteer(steer), held: true }
      : queuedFromSteer(steer);
    const firstNotReturned = queue.findIndex((m) => !t.returnedSteers.has(m.id));
    const returnedEnd = firstNotReturned === -1 ? queue.length : firstNotReturned;
    const queued = new Set(queue.map((m) => m.id));
    const firstSentLater = queue
      .slice(0, returnedEnd)
      .findIndex((m) => (t.returnedSteers.get(m.id)?.request ?? request) > request);
    const at = firstSentLater === -1 ? returnedEnd : firstSentLater;
    t.info.queue = [...queue.slice(0, at), entry, ...queue.slice(at)];
    t.returnedSteers = new Map([
      ...[...t.returnedSteers].filter(([id]) => queued.has(id)),
      [entry.id, { request, transcript }],
    ]);
    this.emitInfo(t);
  }

  private keepReturnedSteersInTranscript(t: ThreadRecord): void {
    for (const m of t.info.queue ?? []) {
      if (t.returnedSteers.get(m.id)?.transcript !== 'not-shown') continue;
      this.echoUserMessage(t, m.content, m.attachments, m.shownAs, m.resendOfSeq);
    }
  }

  private returnPreviewOpening(t: ThreadRecord): void {
    if (!(t.agent?.conn instanceof PreviewConnection) || !this.firstMessages.holdsBackPrompts(t))
      return;
    this.firstMessages.forget(t);
    t.titleHint = undefined;
    this.appendEvent(t, { kind: 'first_message_unsent', ts: Date.now() });
  }

  private parkAndCancel(t: ThreadRecord, steer: SteerMessage): void {
    if (this.stepTurn(t, { kind: 'steer', steer }).kind === 'refuse') throw noLiveSession();
    t.info.lastActivityAt = Date.now();
    this.emitInfo(t);
    this.returnPreviewOpening(t);
    if (t.previewOpeningId && t.info.queue) {
      t.info.queue = t.info.queue.map((m) =>
        m.id === t.previewOpeningId ? { ...m, held: true } : m,
      );
      this.emitInfo(t);
    }
    this.sendCancel(t, 'steered');
  }

  private nextTurnRequest(): TurnRequestId {
    this.turnRequests += 1;
    return this.turnRequests as TurnRequestId;
  }

  private stepTurn(t: ThreadRecord, event: ThreadTurnEvent): ThreadTurnResult {
    const from = t.turn;
    const { result, next } = stepThreadTurn(from, event);
    if (result.kind !== 'move' && result.kind !== 'end') return result;
    t.turn = next;
    if (from.kind === 'steering' || next.kind === 'steering') {
      t.info.steer = next.kind === 'steering' ? next.steer : undefined;
    }
    if (from.kind === 'stalled' || next.kind === 'stalled') {
      t.info.stalledSince = next.kind === 'stalled' ? next.silentSince : undefined;
    }
    if (from.kind === 'steering') this.disarmSteerTimer(t);
    if (from.kind === 'running' && next.kind !== 'running') this.disarmStallTimer(t);
    if (next.kind === 'steering') this.armSteerTimer(t);
    else this.armSteerBackstop(t);
    if (next.kind === 'running' && from.kind !== 'running') this.armStallTimer(t);
    if (next.kind === 'idle') this.settleToolCalls(t);
    else if (t.resumedTurn !== null) this.armResumedQuiet(t);
    if (next.kind !== from.kind) {
      const now = Date.now();
      reportAcpTransition(this.opts.log, 'turn', {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        trigger: event.kind,
        from: from.kind,
        to: next.kind,
        durationMs: now - t.turnSince,
      });
      t.turnSince = now;
    }
    return result;
  }

  private armSteerTimer(t: ThreadRecord): void {
    this.disarmSteerTimer(t);
    const timer = setTimeout(() => this.steerTimerFired(t), this.steerStallMs);
    timer.unref?.();
    t.steerStallTimer = timer;
  }

  private onlySteersHoldTurn(t: ThreadRecord): boolean {
    if (t.turn.kind === 'idle') return false;
    for (const request of t.turn.open) if (!t.unansweredSteers.has(request)) return false;
    return true;
  }

  private armSteerBackstop(t: ThreadRecord): void {
    if (t.turn.kind === 'steering') return;
    if (!this.onlySteersHoldTurn(t)) this.disarmSteerTimer(t);
    else if (t.steerStallTimer === null) this.armSteerTimer(t);
  }

  private steerTimerFired(t: ThreadRecord): void {
    t.steerStallTimer = null;
    if (t.closed) return;
    this.demoteStalledSteer(t);
    if (!this.onlySteersHoldTurn(t)) return;
    this.opts.log.warn(
      { threadId: t.info.threadId, agentId: t.info.agent.id, steers: t.unansweredSteers.size },
      '[acp-threads] the agent never answered a steer; it goes next',
    );
    const givenUp = [...t.unansweredSteers.values()];
    t.unansweredSteers.clear();
    for (const giveUp of givenUp) giveUp();
  }

  private demoteStalledSteer(t: ThreadRecord): void {
    const from = t.turn;
    if (this.stepTurn(t, { kind: 'steer-stalled' }).kind !== 'move' || from.kind !== 'steering') {
      return;
    }
    t.info.queue = [queuedFromSteer(from.steer), ...(t.info.queue ?? [])];
    this.emitInfo(t);
  }

  private disarmSteerTimer(t: ThreadRecord): void {
    if (t.steerStallTimer === null) return;
    clearTimeout(t.steerStallTimer);
    t.steerStallTimer = null;
  }

  private armStallTimer(t: ThreadRecord, delayMs = this.turnStallMs): void {
    this.disarmStallTimer(t);
    const timer = setTimeout(() => this.checkStall(t), delayMs);
    timer.unref?.();
    t.stallTimer = timer;
  }

  private disarmStallTimer(t: ThreadRecord): void {
    if (t.stallTimer === null) return;
    clearTimeout(t.stallTimer);
    t.stallTimer = null;
  }

  private checkStall(t: ThreadRecord): void {
    t.stallTimer = null;
    if (t.closed || t.turn.kind !== 'running') return;
    if (awaitingPerson(t)) {
      this.armStallTimer(t);
      return;
    }
    const silentMs = Date.now() - t.agentActivityAt;
    if (silentMs < this.turnStallMs) {
      this.armStallTimer(t, this.turnStallMs - silentMs);
      return;
    }
    if (t.resumedTurn !== null) {
      this.opts.log.warn(
        { threadId: t.info.threadId, agentId: t.info.agent.id, silentMs },
        '[acp-threads] resumed work stalled; ending its turn',
      );
      this.endResumedTurn(t);
      if (t.turn.kind !== 'running') return;
    }
    this.stepTurn(t, { kind: 'silent', since: t.agentActivityAt });
    this.opts.log.warn(
      { threadId: t.info.threadId, agentId: t.info.agent.id, silentMs },
      '[acp-threads] turn stalled: no agent activity',
    );
    this.emitInfo(t);
  }

  private resumePreviewForeground(t: ThreadRecord, agent: AgentSession): void {
    if (!(agent.conn instanceof PreviewConnection) || t.turn.kind !== 'idle') return;
    if (awaitingPerson(t) && t.info.status === 'ready') this.transition(t, 'background-question');
    const running = agent.conn.resumeForeground();
    if (!running) return;
    const at = Date.now();
    const request = this.nextTurnRequest();
    t.agentActivityAt = at;
    this.stepTurn(t, { kind: 'started', at, request });
    this.appendEvent(t, { kind: 'turn_started', ts: at, agentInitiated: true });
    this.transition(t, 'turn-started');
    if ([...t.pendingPermissions.values(), ...t.pendingElicitations.values()].some((q) => !q.child))
      this.transition(t, 'permission-requested');
    this.settleWhenAnswered(t, agent, request, running);
  }

  private openResumedTurn(t: ThreadRecord): void {
    const startedAt = Date.now();
    t.agentActivityAt = startedAt;
    const request = this.nextTurnRequest();
    t.resumedTurn = request;
    this.stepTurn(t, { kind: 'started', at: startedAt, request });
    this.appendEvent(t, { kind: 'turn_started', ts: startedAt });
    this.transition(t, 'turn-started');
    this.opts.log.info(
      { threadId: t.info.threadId, agentId: t.info.agent.id },
      '[acp-threads] resumed work started a turn',
    );
  }

  private armResumedQuiet(t: ThreadRecord): void {
    if (t.resumedQuietTimer !== null) clearTimeout(t.resumedQuietTimer);
    const timer = setTimeout(() => this.checkResumedQuiet(t), this.resumedTurnQuietMs);
    timer.unref?.();
    t.resumedQuietTimer = timer;
  }

  private checkResumedQuiet(t: ThreadRecord): void {
    t.resumedQuietTimer = null;
    if (t.closed || t.resumedTurn === null) return;
    const working = t.turn.kind === 'running' || t.turn.kind === 'stalled';
    if (working && (t.openToolCalls.size > 0 || awaitingPerson(t))) {
      this.armResumedQuiet(t);
      return;
    }
    if (working || turnCancelRequested(t.turn)) this.endResumedTurn(t);
  }

  private endResumedTurn(t: ThreadRecord): void {
    const request = t.resumedTurn;
    const agent = t.agent;
    if (request === null || agent === null) return;
    t.resumedTurn = null;
    const reported = t.turn.kind === 'idle' ? null : t.turn.stop;
    const stop: TurnStop | null = turnCancelRequested(t.turn)
      ? { kind: 'stopped', stopReason: 'cancelled' }
      : reported === null
        ? { kind: 'stopped', stopReason: 'end_turn' }
        : null;
    this.settleTurnRequest(t, agent, request, stop);
  }

  private settleToolCalls(t: ThreadRecord): void {
    t.resumedTurn = null;
    if (t.resumedQuietTimer !== null) clearTimeout(t.resumedQuietTimer);
    t.resumedQuietTimer = null;
    const session = toBroadcasterKey(t.agentSessionId);
    for (const toolCallId of t.openToolCalls.keys()) {
      this.opts.agentFileClaims?.release(session, toolCallId);
    }
    t.openToolCalls.clear();
    t.askedDrafts = [];
    for (const update of releaseHeldOutput(t.streamedOutput))
      this.appendEvent(t, { kind: 'session_update', update, ts: Date.now() });
  }

  private trackToolCall(t: ThreadRecord, update: ReportedToolCall): void {
    const id = update.toolCallId;
    const reported = t.openToolCalls.get(id);
    const status = update.status ?? (update.sessionUpdate === 'tool_call' ? 'pending' : undefined);
    if (status === 'completed' || status === 'failed')
      t.askedDrafts = t.askedDrafts.filter(({ toolCallId }) => toolCallId !== id);
    const kind = update.kind ?? reported ?? null;
    this.claimToolCallPaths(t, id, kind, update);
    const open =
      t.turn.kind !== 'idle' &&
      status !== 'completed' &&
      status !== 'failed' &&
      (status !== undefined || reported !== undefined);
    if (open) {
      t.openToolCalls.set(id, kind);
      return;
    }
    t.openToolCalls.delete(id);
    this.opts.agentFileClaims?.release(toBroadcasterKey(t.agentSessionId), id);
  }

  private claimToolCallPaths(
    t: ThreadRecord,
    toolCallId: string,
    kind: ToolKind | null,
    update: ReportedToolCall,
  ): void {
    const claims = this.opts.agentFileClaims;
    const owner = this.opts.presenceOwner;
    if (claims === undefined || owner === undefined) return;
    const paths = [
      ...(kind !== null && WRITING_TOOL_KINDS.has(kind)
        ? (update.locations ?? []).map((location) => location.path)
        : []),
      ...(update.content ?? []).flatMap((item) => (item.type === 'diff' ? [item.path] : [])),
    ];
    if (paths.length === 0) return;
    const key = toBroadcasterKey(t.agentSessionId);
    const credit = {
      principal: key,
      session: key,
      writer: acpWriter(owner, { threadId: t.info.threadId, agentId: t.info.agent.id }),
    };
    for (const path of paths) {
      const rel = this.contentRelPath(t, path);
      if (rel === null) continue;
      claims.claim(rel, toolCallId, credit);
      const documentPath = documentPathOf(rel, this.opts.isExcludedPath);
      if (documentPath !== null) this.setPresence(t, documentPath);
    }
  }

  private contentRelPath(t: ThreadRecord, path: string): string | null {
    const abs = resolve(t.cwd, path);
    const contentDir = this.contentDir;
    if (this.contentRoots?.[0] !== contentDir)
      this.contentRoots = [contentDir, realpathSync(contentDir)];
    for (const root of this.contentRoots) {
      const rel = relativeChildPath(root, abs);
      if (rel !== null) return rel.split(sep).join('/');
    }
    return null;
  }

  private touchTurnActivity(t: ThreadRecord): void {
    const now = Date.now();
    t.agentActivityAt = now;
    t.info.lastActivityAt = now;
    const from = t.turn;
    if (this.stepTurn(t, { kind: 'activity' }).kind !== 'move' || from.kind !== 'stalled') return;
    const stalledForMs = Date.now() - from.silentSince;
    this.opts.log.info(
      { threadId: t.info.threadId, agentId: t.info.agent.id, stalledForMs },
      '[acp-threads] turn resumed after stall',
    );
    this.emitInfo(t);
  }

  private logTurnCancelled(t: ThreadRecord): void {
    if (t.turn.kind !== 'idle') this.logTurnEnded(t, 'cancelled', t.turn);
  }

  private endAbandonedTurn(t: ThreadRecord): void {
    if (t.turn.kind === 'idle') return;
    const before = t.turn;
    this.stepTurn(t, { kind: 'abandoned' });
    this.appendTurnEnd(t, before, 'cancelled');
    this.turnEndedDuringUpdate(t, 'abandoned');
  }

  private logTurnEnded(
    t: ThreadRecord,
    outcome: ThreadStopReason | 'failed',
    turn: ThreadTurnState,
  ): void {
    this.opts.log.info(
      {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        outcome,
        durationMs: turn.kind === 'idle' ? undefined : Date.now() - turn.startedAt,
      },
      '[acp-threads] turn ended',
    );
  }

  editQueued(threadId: string, id: string, content: string): boolean {
    const t = this.mustGet(threadId);
    const queue = t.info.queue ?? [];
    if (!queue.some((m) => m.id === id)) return false;
    t.info.queue = queue.map((m) => {
      if (m.id !== id) return m;
      const { shownAs: _shownBeforeTheEdit, resendOfSeq: _resentBeforeTheEdit, ...edited } = m;
      const held = m.held === true && !t.editHolds.has(id);
      const commentCount = m.attachments?.filter(isCommentRequestAttachment).length ?? 0;
      if (commentCount === 1 && m.attachments !== undefined) {
        const attachments = m.attachments.map((part) =>
          isCommentRequestAttachment(part)
            ? { ...part, request: { ...part.request, body: content } }
            : part,
        );
        return { ...edited, content: '', shownAs: content, attachments, held };
      }
      return { ...edited, content, held };
    });
    t.editHolds.delete(id);
    const returned = t.returnedSteers.get(id);
    if (returned !== undefined) t.returnedSteers.set(id, { ...returned, transcript: 'not-shown' });
    this.emitInfo(t);
    this.drainIfIdle(t);
    return true;
  }

  holdQueued(threadId: string, id: string, held: boolean, pause?: 'edit'): boolean {
    const t = this.mustGet(threadId);
    const queue = t.info.queue ?? [];
    const row = queue.find((m) => m.id === id);
    if (row === undefined) return false;
    if (pause === 'edit' && (held ? row.held === true : !t.editHolds.has(id))) return true;
    if (pause === 'edit' && held) t.editHolds.add(id);
    else t.editHolds.delete(id);
    t.info.queue = queue.map((m) => (m.id === id ? { ...m, held } : m));
    this.emitInfo(t);
    if (!held) this.drainIfIdle(t);
    return true;
  }

  removeQueued(threadId: string, id: string): boolean {
    const t = this.mustGet(threadId);
    const queue = t.info.queue ?? [];
    const next = queue.filter((m) => m.id !== id);
    if (next.length === queue.length) return false;
    t.editHolds.delete(id);
    t.info.queue = next.length > 0 ? next : undefined;
    this.emitInfo(t);
    return true;
  }

  private startsTurnNow(t: ThreadRecord): boolean {
    return (
      t.turn.kind === 'idle' &&
      !previewUnavailable(t) &&
      !this.firstMessages.holdsBackPrompts(t) &&
      !this.heldForUpdate
    );
  }

  private drainIfIdle(t: ThreadRecord): void {
    if (!this.startsTurnNow(t) || this.refusal(t, 'prompt') !== null) return;
    if (!hasLiveConnection(t)) return;
    const next = this.takeNextQueued(t);
    if (next === null) return;
    this.dispatchPrompt(t, next);
  }

  private takeNextQueued(t: ThreadRecord): QueuedMessage | null {
    if (this.heldForUpdate) return null;
    const queue = t.info.queue;
    if (queue === undefined || queue.length === 0) return null;
    const index = queue.findIndex((m) => m.held !== true);
    if (index === -1) return null;
    const next = queue[index];
    if (next?.id === t.previewOpeningId) t.previewOpeningId = undefined;
    const rest = [...queue.slice(0, index), ...queue.slice(index + 1)];
    t.info.queue = rest.length > 0 ? rest : undefined;
    return next ?? null;
  }

  private echoUserMessage(
    t: ThreadRecord,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
    resendOfSeq?: number,
  ): void {
    this.noteUserMessage(t, content, shownAs);
    const event = userMessageEvent(content, attachments, shownAs);
    if (resendOfSeq !== undefined) event.resendOfSeq = resendOfSeq;
    this.appendEvent(t, event);
    t.userMessageDigests.set(t.info.lastSeq, userMessageDigest(event));
  }

  private noteUserMessage(t: ThreadRecord, content: string, shownAs: string | undefined): void {
    t.hadUserMessage = true;
    const hasTitleSource =
      content.trim() !== '' ||
      (shownAs !== undefined && shownAs.trim() !== '') ||
      (t.titleHint !== undefined && t.titleHint.trim() !== '');
    if (t.info.title === t.untitledTitle && hasTitleSource) {
      const source =
        t.titleHint !== undefined && t.titleHint.trim() !== '' ? t.titleHint : (shownAs ?? content);
      t.titleHint = undefined;
      t.info.title = deriveThreadTitle(source, t.info.agent.name);
      this.appendEvent(t, { kind: 'title_changed', title: t.info.title, ts: Date.now() });
      this.emitInfo(t);
    }
  }

  async renameThread(threadId: string, rawTitle: string): Promise<ThreadInfo> {
    const t = this.mustGet(threadId);
    this.admit(t, 'rename');
    let title = clampThreadTitle(rawTitle);
    if (title === '' || title === t.info.title) return { ...t.info };
    await this.ensureLogResolved(t);
    const conn = connectionOf(t);
    if (
      conn instanceof PreviewConnection &&
      t.sessionId &&
      t.agent?.init?.agentCapabilities?.sessionCapabilities?.title
    ) {
      const saved = await settleWithin(
        conn.setTitle(t.sessionId, title),
        this.handshakeTimeoutMs,
        () => new ThreadOpError('not-ready', 'Title change timed out'),
      );
      if (connectionOf(t) !== conn || isThreadClosed(t))
        throw new ThreadOpError('not-ready', 'Chat closed while renaming');
      title = clampThreadTitle(saved.title);
    }
    t.info.title = title;
    this.appendEvent(t, { kind: 'title_changed', title, ts: Date.now() });
    this.flushBroadcast(t);
    this.emitInfo(t);
    await this.persistence.whenIdle(t.info.threadId);
    return { ...t.info };
  }

  private dispatchPrompt(
    t: ThreadRecord,
    message: OutgoingMessage,
    opts: { echo: true; forAssistantOnly?: never } | { echo: false; forAssistantOnly?: boolean } = {
      echo: true,
    },
  ): void {
    if (t.sessionId === null || t.agent === null || !hasOpenSession(t)) {
      throw noLiveSession();
    }
    const sessionId = t.sessionId;
    const agent = t.agent;
    t.afterUpdate.noteSentLast = false;
    this.promptedAgents.add(agent);
    this.opts.onPromptSent?.();
    const { content, attachments } = message;
    const preview = agent.conn instanceof PreviewConnection;
    let admitted = !preview;
    const beforeCheck = t.afterUpdate.cutOff;
    const beforeEnv = t.envNotePending;
    const previousFailures = t.routeFailures;
    const checkFirst =
      opts.forAssistantOnly !== true && !content.startsWith('/') && this.checkBeforeNextPrompt(t);
    if (opts.echo) {
      this.echoUserMessage(t, content, attachments, message.shownAs, message.resendOfSeq);
    }

    const shownAt = opts.echo ? t.info.lastSeq : message.resendOfSeq;
    let wireText = content;
    let skillBlock: ContentBlock | null = null;
    if (t.envNotePending && !content.startsWith('/')) {
      t.envNotePending = false;
      const skill = t.projectSkill;
      const inline = skill !== null && skill.inlineText !== null;
      const context = this.environmentContext(t);
      t.envFingerprint = contextFingerprint(context);
      this.persistence.queueMetaWrite(t.info.threadId, this.buildMeta(t));
      wireText = [...context, content].join('\n\n');
      if (skill !== null) {
        if (skill.inlineText !== null) {
          skillBlock = inlineSkillBlock(
            skill.skillPath,
            skill.inlineText,
            t.info.promptCapabilities,
          );
        }
        this.opts.log.info(
          {
            threadId: t.info.threadId,
            agentId: t.info.agent.id,
            skillPath: skill.skillPath,
            delivery: inline ? 'inline' : 'path',
          },
          '[acp-threads] skill pointer sent',
        );
      }
    }
    if (!content.startsWith('/') && t.routeFailures.length > 0) {
      wireText = `${routeFailureNote(t.routeFailures)}\n\n${wireText}`;
      t.routeFailures = [];
    }
    if (!content.startsWith('/')) {
      const reminder = this.opts.projectSkillReminder?.(t.info.threadId, t.agentRef);
      if (reminder) wireText = `${reminder}\n\n${wireText}`;
    }
    const startedAt = Date.now();
    t.agentActivityAt = startedAt;
    const request = this.nextTurnRequest();
    this.stepTurn(t, { kind: 'started', at: startedAt, request });
    this.appendEvent(t, { kind: 'turn_started', ts: startedAt });
    this.transition(t, 'turn-started');
    this.opts.log.info(
      { threadId: t.info.threadId, agentId: t.info.agent.id },
      '[acp-threads] turn started',
    );

    const sent = this.writeInOrder(
      t,
      agent,
      wireText,
      { attachments, shownPage: message.shownPage },
      (blocks, conn, dropped) => {
        if (turnCancelRequested(t.turn)) throw new PromptCancelledBeforeDispatchError();
        this.noteAttachmentsNotSent(t, attachments, dropped);
        const prompt = [
          ...(checkFirst ? [assistantOnly({ type: 'text', text: AFTER_UPDATE_CHECK_NOTE })] : []),
          ...blocks,
          ...(skillBlock === null ? [] : [skillBlock]),
        ];
        const outgoing = opts.forAssistantOnly === true ? prompt.map(assistantOnly) : prompt;
        return settleAfterEarlierUpdates(
          conn instanceof PreviewConnection
            ? conn.prompt(
                sessionId,
                outgoing,
                () => t.closed || turnCancelRequested(t.turn),
                () => {
                  admitted = true;
                },
              )
            : conn.agent.request(acpMethods.agent.session.prompt, { sessionId, prompt: outgoing }),
        );
      },
      true,
    );
    const guarded = preview
      ? sent.finally(() => {
          if (admitted || t.agent !== agent || isThreadClosed(t)) return;
          if (checkFirst && t.afterUpdate.cutOff === null) t.afterUpdate.cutOff = beforeCheck;
          if (beforeEnv) t.envNotePending = true;
          if (!content.startsWith('/') && previousFailures !== t.routeFailures)
            t.routeFailures = [...previousFailures, ...t.routeFailures].slice(-5);
          if (!opts.forAssistantOnly) {
            const held = queuedFromSteer(steerMessage({ ...message, resendOfSeq: shownAt }));
            t.info.queue = [{ ...held, held: true }, ...(t.info.queue ?? [])];
            this.emitInfo(t);
          }
        })
      : sent;
    this.settleWhenAnswered(t, agent, request, guarded);
  }

  private preparePromptBlocks<Sent>(
    t: ThreadRecord,
    agent: AgentSession,
    wireText: string,
    attachments: readonly AttachmentPart[] | undefined,
    openPageMayHaveChanged: boolean,
    send: (
      blocks: ContentBlock[],
      conn: AgentConnection,
      dropped: DroppedParts,
    ) => Sent | Promise<Sent>,
  ): Promise<Sent> {
    const contentDir = this.contentDir;
    const conversionDeps =
      this.opts.attachmentSources === 'project'
        ? {
            attachmentSources: 'project' as const,
            readDocText: this.opts.readDocText,
          }
        : { attachmentSources: 'embedded' as const };
    const hasContextReadRoute =
      this.opts.globalDir !== null && (t.chatContextGranted || this.opts.hostFileAccess !== false);
    const writeContextFile = !hasContextReadRoute
      ? undefined
      : async (content: string) => {
          if (t.closed || t.agent !== agent) throw noLiveSession();
          const hadContextDir = t.chatContextDir;
          const dir =
            t.chatContextGranted &&
            hadContextDir !== undefined &&
            this.opts.hostFileAccess === false
              ? await ensureExistingChatContextDir(hadContextDir)
              : await this.ensureChatContextDirFor(t);
          if (dir === null) throw new Error('Chat context directory unavailable');
          if (t.closed || t.agent !== agent) throw noLiveSession();
          if (t.chatContextDir !== dir) {
            t.chatContextDir = dir;
            void this.persistence.writeMeta(t.info.threadId, this.buildMeta(t));
          }
          return writeChatContextFile(dir, content);
        };
    return buildPromptBlocks(
      wireText,
      attachments,
      t.info.promptCapabilities,
      (requested) => this.confinePath(requested, contentDir),
      {
        ...conversionDeps,
        contentDir,
        sessionCwd: t.cwd,
        openPageMayHaveChanged,
        ...(writeContextFile === undefined ? {} : { writeContextFile }),
      },
    ).then((built) => {
      if (t.closed || t.agent !== agent) throw noLiveSession();
      const conn = connectionOf(t);
      if (t.sessionId === null || conn === null) {
        throw noLiveSession();
      }
      return send([...built.blocks], conn, built.dropped);
    });
  }

  private noteAttachmentsNotSent(
    t: ThreadRecord,
    attachments: readonly AttachmentPart[] | undefined,
    dropped: DroppedParts,
  ): void {
    if (dropped.length > 0) {
      this.opts.log.warn(
        {
          threadId: t.info.threadId,
          dropped: dropped.map((d) => ({ kind: d.part.kind, reason: d.reason })),
        },
        '[acp-threads] dropped attachment parts before session/prompt',
      );
      const dropTs = Date.now();
      for (const { part, reason, refusedPath } of dropped) {
        this.appendEvent(t, {
          kind: 'attachment_dropped',
          ...(refusedPath === undefined ? {} : { refusedPath }),
          attachmentKind: part.kind,
          reason,
          ts: dropTs,
        });
      }
    }
    if (t.info.promptCapabilities?.image === true) return;
    const refused = new Set(dropped.map(({ part }) => part));
    for (const part of attachments ?? []) {
      if (refused.has(part)) continue;
      if (
        (part.kind === 'image' && part.path !== undefined) ||
        (part.kind === 'path' && part.attachmentKind === 'image')
      ) {
        this.opts.log.info(
          { kind: 'image-path-only', attachmentKind: part.kind },
          '[acp-threads] inline image omitted',
        );
        this.appendEvent(t, {
          kind: 'attachment_dropped',
          attachmentKind: part.kind,
          reason: 'image-path-only',
          ts: Date.now(),
        });
      }
    }
  }

  private settleWhenAnswered(
    t: ThreadRecord,
    agent: AgentSession,
    request: TurnRequestId,
    sent: Promise<{ stopReason: ThreadStopReason }>,
  ): void {
    sent
      .then(
        (response) =>
          this.settleTurnRequest(t, agent, request, {
            kind: 'stopped',
            stopReason: response.stopReason,
          }),
        (error: unknown) => this.settleTurnRequest(t, agent, request, { kind: 'failed', error }),
      )
      .catch((err: unknown) => {
        this.opts.log.error({ err, threadId: t.info.threadId }, '[acp-threads] turn end failed');
      });
  }

  private settleTurnRequest(
    t: ThreadRecord,
    agent: AgentSession,
    request: TurnRequestId,
    stop: TurnStop | null,
  ): boolean {
    if (t.agent !== agent || isThreadClosed(t)) return false;
    const before = t.turn;
    const result = this.stepTurn(t, { kind: 'settled', request, stop });
    if (result.kind !== 'end') return false;
    const ended = result.stop;
    this.logTurnEnded(
      t,
      ended.kind === 'stopped'
        ? ended.stopReason
        : turnCancelRequested(before)
          ? 'cancelled'
          : 'failed',
      before,
    );
    this.finishTurn(t, agent, before, ended);
    return true;
  }

  private appendTurnEnd(
    t: ThreadRecord,
    before: ThreadTurnState,
    stopReason: ThreadStopReason,
  ): void {
    this.appendEvent(t, {
      kind: 'turn_ended',
      stopReason,
      ...(t.agent?.conn instanceof PreviewConnection && awaitingPerson(t)
        ? { pendingDecisions: true as const }
        : {}),
      ...(stopReason === 'cancelled' && turnStoppedUnwatched(before)
        ? { unwatchedMs: this.unwatchedTurnCancelMs }
        : {}),
      ts: Date.now(),
    });
  }

  private finishTurn(
    t: ThreadRecord,
    agent: AgentSession,
    before: ThreadTurnState,
    stop: TurnStop,
  ): void {
    const stopReason = stop.kind === 'stopped' ? stop.stopReason : 'cancelled';
    const { page } = t.toldInTurn;
    if (completes(stopReason) && page !== undefined && page !== 'unknown') t.agentPage = page;
    t.toldInTurn = {};
    this.appendTurnEnd(t, before, stopReason);
    this.turnEndedDuringUpdate(t, stopReason === 'cancelled' ? 'cancelled' : 'finished');
    const live = hasOpenSession(t);
    if (
      live &&
      agent.conn instanceof PreviewConnection &&
      stop.kind === 'failed' &&
      (!turnCancelRequested(before) || isAuthRequiredError(stop.error))
    ) {
      this.returnPreviewOpening(t);
      this.holdUnsentInput(t);
      if (before.kind === 'steering')
        t.info.queue = [{ ...queuedFromSteer(before.steer), held: true }, ...(t.info.queue ?? [])];
      void this.reportPromptFailure(t, agent, stop.error);
      return;
    }
    if (live && agent.conn instanceof PreviewConnection) {
      this.resumePreviewForeground(t, agent);
      if (agent.conn.visibilityLost) {
        if (before.kind === 'steering') this.holdAtQueueHead(t, before.steer);
        this.transition(t, 'turn-ended');
        return;
      }
      if (t.turn.kind !== 'idle') {
        if (before.kind === 'steering') {
          t.info.queue = [queuedFromSteer(before.steer), ...(t.info.queue ?? [])];
          this.emitInfo(t);
        }
        return;
      }
      if (awaitingPerson(t)) {
        if (before.kind === 'steering') this.holdAtQueueHead(t, before.steer);
        this.transition(t, 'permission-requested');
        return;
      }
      if (this.firstMessages.holdsBackPrompts(t)) {
        this.transition(t, 'turn-ended');
        this.firstMessages.send(t);
        return;
      }
    }
    if (before.kind === 'steering') {
      if (this.heldForUpdate) {
        this.holdAtQueueHead(t, before.steer);
      } else if (live) {
        this.dispatchPrompt(t, before.steer);
        return;
      } else {
        t.info.queue = [{ ...queuedFromSteer(before.steer), held: true }, ...(t.info.queue ?? [])];
        this.emitInfo(t);
      }
    }
    if (stop.kind === 'stopped') {
      const next = live ? this.takeNextQueued(t) : null;
      if (next !== null) this.dispatchPrompt(t, next);
      else this.transition(t, 'turn-ended');
      return;
    }
    if (turnCancelRequested(before)) {
      this.transition(t, 'turn-ended');
      this.drainIfIdle(t);
      return;
    }
    this.reportPromptFailure(t, agent, stop.error).catch((err: unknown) => {
      this.opts.log.error(
        { err, threadId: t.info.threadId },
        '[acp-threads] prompt diagnostics failed',
      );
    });
  }

  private async reportPromptFailure(
    t: ThreadRecord,
    agent: AgentSession,
    err: unknown,
  ): Promise<void> {
    if (isAuthRequiredError(err)) {
      this.transition(t, 'auth-required', `sign in required: ${agentErrorMessage(err)}`, {
        reason: 'auth-required',
        agentMessage: agentErrorMessage(err),
        machineDetail: authMachineDetail(err, t),
        authMethods: threadAuthMethods(t.agent?.init?.authMethods, t.terminalAuthBase),
      });
      return;
    }
    const tail = await stderrTailDetail(t);
    const detail = `prompt failed: ${agentErrorMessage(err)}`;
    const failure: ThreadFailureDetail = {
      reason: 'prompt',
      agentMessage: agentErrorMessage(err),
      machineDetail: joinMachineDetail({
        primary: agentErrorData(err),
        tail,
      }),
    };
    if (t.agent !== agent) {
      this.logSuppressedStatus(t, 'error', detail, failure);
      return;
    }
    this.transition(t, 'prompt-failed', detail, failure);
  }

  cancel(threadId: string): void {
    this.stopTurn(this.mustGet(threadId), { kind: 'stop' });
  }

  private stopTurn(
    t: ThreadRecord,
    event: Extract<ThreadTurnEvent, { kind: 'stop' | 'unwatched' }>,
  ): void {
    const shown =
      t.info.queue !== undefined || t.turn.kind === 'steering' || t.turn.kind === 'stalled';
    if (event.kind === 'stop') this.userStoppedDuringUpdate(t);
    this.returnPreviewOpening(t);
    this.holdUnsentInput(t);
    this.stepTurn(t, event);
    if (shown) this.emitInfo(t);
    this.sendCancel(t, 'cancelled');
  }

  private holdUnsentInput(t: ThreadRecord): void {
    const parked = t.turn.kind === 'steering' ? [queuedFromSteer(t.turn.steer)] : [];
    const queue = [...parked, ...(t.info.queue ?? [])].map((m) => ({ ...m, held: true }));
    t.info.queue = queue.length > 0 ? queue : undefined;
    t.editHolds.clear();
  }

  private sendCancel(t: ThreadRecord, reason: 'cancelled' | 'steered'): void {
    const conn = connectionOf(t);
    if (conn === null || t.sessionId === null) return;
    t.cancelsSent += 1;
    if (!(conn instanceof PreviewConnection)) {
      this.failPendingPermissions(t, reason);
      this.restoreRunningAfterPermission(t);
    }
    const cancelling =
      conn instanceof PreviewConnection
        ? conn.cancel(t.sessionId)
        : conn.agent.notify(acpMethods.agent.session.cancel, { sessionId: t.sessionId });
    cancelling.catch((err: unknown) => {
      this.opts.log.debug(
        { err, threadId: t.info.threadId },
        '[acp-threads] cancel notification never reached the agent',
      );
    });
  }

  setMode(threadId: string, modeId: string): Promise<boolean> {
    const t = this.mustGet(threadId);
    this.admit(t, 'configure');
    if (t.info.archived === true) {
      const modes = t.info.modes;
      if (modes == null || !modes.availableModes.some((m) => m.id === modeId)) {
        throw new ThreadOpError('not-ready', `no such mode: ${modeId}`);
      }
      return this.saveArchivedChoice(t, (info) => ({
        modes: info.modes == null ? info.modes : { ...info.modes, currentModeId: modeId },
      })).then(() => true);
    }
    const agent = t.agent;
    if (agent === null || agent.sessionId === null) throw noLiveSession();
    return agent
      .setMode(modeId)
      .then(() => {
        clearStale(t.info, (item) => item.kind === 'mode');
        if (t.info.modes) {
          t.info.modes = { ...t.info.modes, currentModeId: modeId };
          this.emitInfo(t);
        }
        return true;
      })
      .catch((err) => {
        this.opts.log.warn({ err, threadId }, '[acp-threads] set_mode failed');
        if (err instanceof RequestError) throw refusedByAgent(err);
        return false;
      });
  }

  setConfigOption(threadId: string, configId: string, value: string | boolean): Promise<boolean> {
    const t = this.mustGet(threadId);
    this.admit(t, 'configure');
    if (t.info.archived === true) {
      const option = (t.info.configOptions ?? []).find((o) => o.id === configId);
      if (option === undefined) {
        throw new ThreadOpError('not-ready', `no such config option: ${configId}`);
      }
      if (!initialConfigValueValid(option, value)) {
        throw new ThreadOpError('not-ready', `invalid value for ${configId}`);
      }
      return this.saveArchivedChoice(t, (info) => ({
        modes: modesAfterPick(info, configId, value),
        configOptions: (info.configOptions ?? []).map((o) =>
          o.id === configId ? ({ ...o, currentValue: value } as SessionConfigOption) : o,
        ),
      })).then(() => true);
    }
    const agent = t.agent;
    if (agent === null || agent.sessionId === null) throw noLiveSession();
    return agent
      .setConfigOption(configId, value)
      .then((response: SetSessionConfigOptionResponse) => {
        t.info.configOptions = response.configOptions;
        const applied = response.configOptions.find(
          (option) => option.id === configId && option.currentValue === value,
        );
        if (applied !== undefined) {
          t.info.modes = modesAfterPick(t.info, configId, value);
          clearStale(t.info, (item) =>
            item.kind === 'mode'
              ? applied.category === 'mode'
              : item.kind === 'config-option' && item.optionId === configId,
          );
        }
        this.emitInfo(t);
        return applied !== undefined;
      })
      .catch((err) => {
        this.opts.log.warn({ err, threadId, configId }, '[acp-threads] set_config_option failed');
        this.emitInfo(t);
        if (err instanceof RequestError) throw refusedByAgent(err);
        return false;
      });
  }

  private async applyNewChatSettings(
    record: ThreadRecord,
    agent: AgentSession,
    saved: ResolvedNewChatSettings | undefined,
    ticket: LaunchTicket | null = record.launchTicket,
  ): Promise<boolean> {
    if (ticket === null) return false;
    const modeOption = record.info.configOptions?.find((option) => option.category === 'mode');
    if (
      modeOption &&
      saved?.mode !== undefined &&
      saved.configOptions[modeOption.id] === saved.mode
    ) {
      const { [modeOption.id]: _mode, ...configOptions } = saved.configOptions;
      saved = { ...saved, configOptions };
    }
    const settings = {
      configOptions: saved?.configOptions ?? {},
      mode: saved?.mode,
      defaultModes: record.defaultModes,
    };
    if ((await this.applySessionSettings(record, ticket, agent, settings)) === 'superseded')
      return false;
    this.sayStaleSettings(record, saved);
    return true;
  }

  private sayStaleSettings(record: ThreadRecord, saved: ResolvedNewChatSettings | undefined): void {
    if (saved === undefined) return;
    const { agentRef, info } = record;
    const configOptions = withModelAsListed(
      agentRef,
      info.configOptions ?? [],
      saved.configOptions,
    );
    const stale = staleNewChatSettings(
      { ...saved, configOptions },
      info,
      info.contextWindow !== undefined,
    );
    if (stale.length === 0 && record.info.newChatSettingsStale === undefined) return;
    record.info.newChatSettingsStale = stale.length > 0 ? stale : undefined;
    this.emitInfo(record);
  }

  private async applySessionSettings(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    { configOptions, mode, defaultModes = [], stateUnknown }: SessionSettings,
  ): Promise<{ readonly refusedMode?: string } | 'superseded'> {
    if (mode === undefined || (mode !== '' && !offersMode(record.info, mode))) {
      await this.applyDefaultMode(record, ticket, agent, defaultModes);
      if (!isCurrentLaunch(record, ticket)) return 'superseded';
    }
    if (Object.keys(configOptions).length > 0) {
      await this.applyInitialConfig(
        record,
        ticket,
        agent,
        withModelAsListed(record.agentRef, record.info.configOptions ?? [], configOptions),
        stateUnknown?.configOptions,
      );
      if (!isCurrentLaunch(record, ticket)) return 'superseded';
    }
    if (!mode) return {};
    const answer = await this.applyInitialMode(record, ticket, agent, mode, stateUnknown?.mode);
    if (answer === 'refused' && isCurrentLaunch(record, ticket))
      await this.applyDefaultMode(
        record,
        ticket,
        agent,
        defaultModes.filter((id) => id !== mode),
        stateUnknown?.mode,
      );
    if (!isCurrentLaunch(record, ticket)) return 'superseded';
    return { refusedMode: answer === undefined ? undefined : mode };
  }

  private async applyDefaultMode(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    defaultModes: readonly string[],
    sessionStateUnknown = false,
  ): Promise<void> {
    for (const mode of defaultModes) {
      const answer = await this.applyInitialMode(
        record,
        ticket,
        agent,
        mode,
        sessionStateUnknown,
        true,
      );
      if (answer === undefined || !isCurrentLaunch(record, ticket)) return;
    }
  }

  private async applyInitialConfig(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    config: Readonly<Record<string, string | boolean>>,
    sessionStateUnknown = false,
  ): Promise<void> {
    let applied = false;
    const rejected = new Set<string>();
    const findOption = (id: string) => (record.info.configOptions ?? []).find((o) => o.id === id);
    const passLimit = Object.keys(config).length + 1;
    let pending = Object.entries(config);
    for (let pass = 0; pending.length > 0 && pass < passLimit; pass += 1) {
      const isModel = (id: string): boolean => findOption(id)?.category === 'model';
      let changed = false;
      const ordered = [...pending].sort(([a], [b]) => Number(isModel(b)) - Number(isModel(a)));
      for (const [configId, value] of ordered) {
        const option = findOption(configId);
        if (option === undefined) continue;
        if ((!sessionStateUnknown || pass > 0) && option.currentValue === value) continue;
        if (!initialConfigValueValid(option, value)) continue;
        try {
          const response = await agent.setConfigOption(configId, value);
          if (!isCurrentLaunch(record, ticket)) return;
          record.info.configOptions = response.configOptions;
          rejected.delete(configId);
          applied = true;
          changed = true;
        } catch (err) {
          rejected.add(configId);
          this.opts.log.info(
            { err, threadId: record.info.threadId, configId, pass },
            '[acp-threads] initial config apply attempt failed',
          );
        }
        if (!isCurrentLaunch(record, ticket)) return;
      }
      if (!changed) break;
      pending = Object.entries(config).filter(
        ([configId, value]) => findOption(configId)?.currentValue !== value,
      );
    }
    if (rejected.size > 0) {
      this.opts.log.warn(
        {
          threadId: record.info.threadId,
          rejectedConfigIds: [...rejected],
          sessionStateUnknown,
        },
        '[acp-threads] some remembered config options could not be applied to the new session',
      );
    }
    const missingConfigIds: string[] = [];
    const unmatchedConfigIds: string[] = [];
    for (const [configId, value] of Object.entries(config)) {
      if (rejected.has(configId)) continue;
      const option = findOption(configId);
      if (option === undefined) missingConfigIds.push(configId);
      else if (option.currentValue !== value) unmatchedConfigIds.push(configId);
    }
    if (missingConfigIds.length > 0 || unmatchedConfigIds.length > 0) {
      this.opts.log.info(
        {
          threadId: record.info.threadId,
          missingConfigIds,
          unmatchedConfigIds,
          sessionStateUnknown,
        },
        '[acp-threads] some remembered config options did not come back in the new session',
      );
    }
    if (applied) this.emitInfo(record);
  }

  private async applyInitialMode(
    record: ThreadRecord,
    ticket: LaunchTicket,
    agent: AgentSession,
    modeId: string,
    sessionStateUnknown = false,
    defaulted = false,
  ): Promise<'refused' | 'not-offered' | undefined> {
    const modes = record.info.modes;
    const option = (record.info.configOptions ?? []).find(
      (o) => o.category === 'mode' && initialConfigValueValid(o, modeId),
    );
    if (modes?.availableModes.some((m) => m.id === modeId)) {
      try {
        if (sessionStateUnknown || modes.currentModeId !== modeId) await agent.setMode(modeId);
        if (!isCurrentLaunch(record, ticket)) return;
        record.info.modes = { ...modes, currentModeId: modeId };
        if (option?.type === 'select' && option.currentValue !== modeId)
          record.info.configOptions = record.info.configOptions?.map((o) =>
            o === option ? { ...option, currentValue: modeId } : o,
          );
        this.emitInfo(record);
        return;
      } catch (err) {
        this.opts.log.warn(
          { err, threadId: record.info.threadId, modeId, method: 'set_mode' },
          '[acp-threads] initial mode apply failed',
        );
        if (option === undefined || !isCurrentLaunch(record, ticket)) return 'refused';
      }
    }
    if (option === undefined) {
      if (defaulted)
        this.opts.log.warn(
          {
            threadId: record.info.threadId,
            agentId: record.agentRef.id,
            modeId,
            offered: offeredModeIds(record),
          },
          '[acp-threads] default mode not offered by the agent',
        );
      return 'not-offered';
    }
    try {
      if (sessionStateUnknown || option.currentValue !== modeId) {
        const response = await agent.setConfigOption(option.id, modeId);
        if (!isCurrentLaunch(record, ticket)) return;
        record.info.configOptions = response.configOptions;
      }
      record.info.modes = modesAfterPick(record.info, option.id, modeId);
      this.emitInfo(record);
    } catch (err) {
      this.opts.log.warn(
        { err, threadId: record.info.threadId, modeId, method: 'set_config_option' },
        '[acp-threads] initial mode apply failed',
      );
      return 'refused';
    }
  }

  respondPermission(
    threadId: string,
    requestId: string,
    outcome: { kind: 'selected'; optionId: string } | { kind: 'cancelled' },
  ): void {
    const t = this.mustGet(threadId);
    const pending = t.pendingPermissions.get(requestId);
    if (pending === undefined) return;
    t.pendingPermissions.delete(requestId);
    clearTimeout(pending.timer);
    this.touchTurnActivity(t);
    if (outcome.kind === 'selected' && pending.offeredOptionIds.has(outcome.optionId)) {
      pending.resolve({ outcome: { outcome: 'selected', optionId: outcome.optionId } });
      this.appendEvent(t, {
        kind: 'permission_resolved',
        requestId,
        optionId: outcome.optionId,
        auto: false,
        ts: Date.now(),
      });
    } else {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.appendEvent(t, {
        kind: 'permission_resolved',
        requestId,
        optionId: null,
        auto: false,
        reason: 'cancelled',
        ts: Date.now(),
      });
    }
    this.restoreRunningAfterPermission(t);
  }

  respondElicitation(threadId: string, requestId: string, outcome: ElicitationOutcome): void {
    const t = this.mustGet(threadId);
    const pending = t.pendingElicitations.get(requestId);
    if (pending === undefined) return;
    t.pendingElicitations.delete(requestId);
    clearTimeout(pending.timer);
    this.touchTurnActivity(t);
    const content =
      outcome.action === 'accept'
        ? acceptedElicitationContent(pending.fields, outcome.content)
        : null;
    if (content !== null) {
      pending.resolve({ action: 'accept', content });
      this.appendEvent(t, {
        kind: 'elicitation_resolved',
        requestId,
        action: 'accept',
        content,
        auto: false,
        ts: Date.now(),
      });
    } else {
      const action = outcome.action === 'decline' ? 'decline' : 'cancel';
      pending.resolve({ action });
      this.appendEvent(t, {
        kind: 'elicitation_resolved',
        requestId,
        action,
        auto: false,
        ts: Date.now(),
      });
    }
    this.restoreRunningAfterPermission(t);
  }

  private restoreRunningAfterPermission(t: ThreadRecord): void {
    if (t.resumedTurn !== null) this.armResumedQuiet(t);
    if (t.agent?.conn instanceof PreviewConnection) t.agent.conn.decisionChanged();
    if (
      !awaitingPerson(t) &&
      t.turn.kind === 'idle' &&
      t.agent?.conn instanceof PreviewConnection &&
      t.info.status === 'awaiting_permission' &&
      !t.closed
    ) {
      this.transition(t, 'turn-ended');
      if (t.agent) this.resumePreviewForeground(t, t.agent);
      if (t.turn.kind === 'idle') this.resumePreviewInput(t);
    } else if (
      t.turn.kind !== 'idle' &&
      !(
        t.agent?.conn instanceof PreviewConnection &&
        t.agent.conn.requiresAction &&
        awaitingPerson(t)
      ) &&
      ![...t.pendingPermissions.values(), ...t.pendingElicitations.values()].some(
        (question) => !question.child,
      )
    ) {
      this.transition(t, 'permission-settled');
    }
  }

  async closeThread(
    threadId: string,
    opts?: { killGraceMs?: number; byUser?: true },
  ): Promise<void> {
    const t = this.threads.get(threadId);
    if (t === undefined || t.info.archived === true || t.closed) return;
    t.closed = true;
    const close = this.archiveOrDiscard(
      t,
      opts?.killGraceMs ?? KILL_GRACE_MS,
      opts?.byUser === true,
    );
    this.closes.set(threadId, close);
    try {
      await close;
    } finally {
      this.closes.delete(threadId);
    }
  }

  private async archiveOrDiscard(
    t: ThreadRecord,
    killGraceMs: number,
    byUser: boolean,
  ): Promise<void> {
    const threadId = t.info.threadId;
    if (byUser) this.userClosedDuringUpdate(t);
    else if (this.heldForUpdate) this.firstMessages.send(t);
    t.launchTicket = null;
    this.failPendingPermissions(t, 'closed');
    this.failPendingConsents(t);
    if (byUser && t.agent?.conn instanceof PreviewConnection)
      await t.agent.conn
        .closeSession()
        .catch((err: unknown) =>
          this.opts.log.warn({ err, threadId }, '[acp-threads] closing preview session failed'),
        );
    this.logTurnCancelled(t);
    await this.stopAgentProcess(
      t,
      '[acp-threads] terminal cleanup on thread close failed',
      killGraceMs,
    );
    this.opts.agentPresenceBroadcaster?.clearPresence(this.presenceKey(t));
    await this.opts.sessionManager?.closeAllForAgent(this.documentSessionKey(t)).catch((err) => {
      this.opts.log.warn({ err, threadId }, '[acp-threads] session cleanup failed');
    });
    const failedStart = t.info.status === 'error' || t.info.status === 'auth_required';
    if (byUser) this.keepHeldWorkAsDraft(t);
    else this.saveQueueForAfterUpdate(t);
    if (!t.hadUserMessage && !failedStart && !keepsAfterUpdate(t)) {
      if ((await this.forgetThread(t)) === 'deleted') {
        this.opts.log.info({ threadId }, '[acp-threads] empty thread discarded on close');
      }
      return;
    }
    this.endAbandonedTurn(t);
    restoreSettingsBeforeResume(t);
    t.info.archived = true;
    this.wakeRoomWaiters();
    this.applyStatus(t, 'closed', 'thread closed');
    this.flushBroadcast(t);
    this.persistence.queueMetaWrite(threadId, this.buildMeta(t));
    await this.persistence.whenIdle(threadId);
    this.opts.log.info({ threadId }, '[acp-threads] thread archived');
    try {
      await this.opts.onSessionEnd?.(threadId, t.cwd);
    } finally {
      this.releaseSavedEvents(t);
      t.pendingBroadcast = [];
      t.closed = false;
    }
  }

  async deleteThread(threadId: string): Promise<void> {
    const t = this.mustGet(threadId);
    this.admit(t, 'delete');
    this.closes.delete(threadId);
    const watching = [...t.subscribers];
    const savedFiles = this.removeFromRosterAndDisk(t).then((savedLog) => {
      if (savedLog === 'deleted') return;
      this.threads.set(threadId, t);
      for (const sink of watching) t.subscribers.add(sink);
      this.emitInfo(t);
      throw new ThreadOpError('not-ready', "This chat's saved data could not be removed.");
    });
    const cleanedUp = savedFiles.then(async () => {
      if (t.chatContextDir !== undefined || this.opts.globalDir !== null) {
        await removeChatContextDir(this.opts.globalDir ?? '', threadId, t.chatContextDir).catch(
          (err: unknown) => {
            this.opts.log.warn(
              { err, threadId, dir: t.chatContextDir },
              '[acp-threads] failed to remove chat context dir',
            );
          },
        );
      }
      await this.opts.onSessionEnd?.(threadId, t.cwd);
    });
    const cleanup = Promise.allSettled([cleanedUp]).then(([outcome]) => outcome);
    const filesRemoved = cleanup.then(() =>
      savedFiles.then(
        () => true,
        () => false,
      ),
    );
    this.deletes.set(threadId, filesRemoved);
    try {
      const cleanupOutcome = await cleanup;
      if (await filesRemoved) {
        this.opts.log.info({ threadId }, '[acp-threads] thread deleted');
      }
      if (cleanupOutcome.status === 'rejected') throw cleanupOutcome.reason;
    } finally {
      this.deletes.delete(threadId);
    }
  }

  private async forgetThread(t: ThreadRecord): Promise<ThreadSavedLogStateKind> {
    const savedLog = await this.removeFromRosterAndDisk(t);
    await this.opts.onSessionEnd?.(t.info.threadId, t.cwd);
    return savedLog;
  }

  private async removeFromRosterAndDisk(t: ThreadRecord): Promise<ThreadSavedLogStateKind> {
    const threadId = t.info.threadId;
    this.threads.delete(threadId);
    this.wakeRoomWaiters();
    this.threadsChanged();
    t.subscribers.clear();
    if (t.flushTimer !== null) {
      clearTimeout(t.flushTimer);
      t.flushTimer = null;
    }
    this.stepTurn(t, { kind: 'abandoned' });
    this.forgetUpdateStop(t, 'removed');
    const savedLog = await this.persistence.delete(threadId);
    if (savedLog !== 'deleted') {
      this.opts.log.error(
        { threadId, savedLog },
        '[acp-threads] the saved data of a chat could not be removed',
      );
    }
    return savedLog;
  }

  private releaseSavedEvents(t: ThreadRecord): void {
    if (this.persistence.savedLogState(t.info.threadId).kind !== 'open') return;
    t.baseSeq = t.info.lastSeq + 1;
    t.events = [];
  }

  private markSavedLogBroken(threadId: string, failure: ThreadSavedLogFailure): void {
    const t = this.threads.get(threadId);
    if (t === undefined) return;
    t.info.savedLog = { state: 'not-saving', reason: failure.reason, since: failure.since };
    this.emitInfo(t);
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
    this.stopWatchingUpdateHold();
    this.stopWatchingNewVersions?.();
    clearInterval(this.reapTimer);
    this.wakeRoomWaiters();
    await Promise.allSettled([
      this.early.shutdown(),
      ...this.closes.values(),
      ...[...this.threads.keys()].map((id) =>
        this.closeThread(id, { killGraceMs: this.killGraceAtShutdown(id) }),
      ),
      this.launchWarmupStopped(),
    ]);
    await this.persistence.whenAllIdle();
  }

  private killGraceAtShutdown(threadId: string): number {
    const ignoredCancel = this.threads.get(threadId)?.updateStop.kind === 'cancel-unanswered';
    return ignoredCancel ? 0 : DESTROY_KILL_GRACE_MS;
  }

  private async launchWarmupStopped(): Promise<void> {
    const warmup = Promise.all([this.launchWarmup, claudeCliWarmUpsSettled()]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LAUNCH_WARMUP_STOP_GRACE_MS);
      timer.unref?.();
    });
    await Promise.race([warmup, grace]);
    clearTimeout(timer);
  }

  private async handlePermissionRequest(
    record: ThreadRecord,
    agent: AgentSession,
    toolCall: ToolCallUpdate,
    options: PermissionOption[],
    requestMeta?: unknown,
    signal?: AbortSignal,
    child = false,
  ): Promise<RequestPermissionResponse> {
    this.touchTurnActivity(record);
    if (signal?.aborted || (!signal && turnCancelRequested(record.turn)))
      return { outcome: { outcome: 'cancelled' } };
    const cancelsBefore = record.cancelsSent;
    const evidence = mergeToolCallEvidence(
      await reportedToolCall(record, agent, toolCall, requestMeta, this.opts.log),
      toolCall,
    );
    if (
      !ownsLiveChat(record, agent) ||
      record.closed ||
      signal?.aborted ||
      (!signal && record.cancelsSent !== cancelsBefore)
    )
      return { outcome: { outcome: 'cancelled' } };
    const presented: ToolCallUpdate = {
      ...toolCall,
      ...(toolCall.title == null && evidence.title != null ? { title: evidence.title } : {}),
      ...(toolCall.rawInput === undefined && evidence.rawInput !== undefined
        ? { rawInput: evidence.rawInput }
        : {}),
    };
    record.askedDrafts = [...record.askedDrafts, ...draftsIn(toolCall)];
    const requestId = crypto.randomUUID();
    this.appendEvent(record, {
      kind: 'permission_request',
      requestId,
      toolCall: presented,
      options,
      ts: Date.now(),
    });
    if (!child && record.turn.kind !== 'idle') this.transition(record, 'permission-requested');
    else if (signal && record.turn.kind === 'idle') this.transition(record, 'background-question');
    return new Promise<RequestPermissionResponse>((resolvePromise) => {
      const abort = () => finish('cancelled');
      const finish = (reason: 'cancelled' | 'timeout') => {
        if (!record.pendingPermissions.delete(requestId)) return;
        clearTimeout(timer);
        this.appendEvent(record, {
          kind: 'permission_resolved',
          requestId,
          optionId: null,
          auto: true,
          reason,
          ts: Date.now(),
        });
        this.restoreRunningAfterPermission(record);
        resolvePromise({ outcome: { outcome: 'cancelled' } });
      };
      const timer = setTimeout(() => finish('timeout'), this.permissionTimeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      timer.unref?.();
      record.pendingPermissions.set(requestId, {
        child,
        timer,
        offeredOptionIds: new Set(options.map((o) => o.optionId)),
        toolCallId: toolCall.toolCallId,
        resolve: (response) => {
          signal?.removeEventListener('abort', abort);
          resolvePromise(response);
        },
      });
      this.cutOffIfQuiet(record);
    });
  }

  private handleElicitationRequest(
    record: ThreadRecord,
    agent: AgentSession,
    request: CreateElicitationRequest,
    signal?: AbortSignal,
    child = false,
  ): Promise<CreateElicitationResponse> {
    this.touchTurnActivity(record);
    if (
      !ownsLiveChat(record, agent) ||
      record.closed ||
      signal?.aborted ||
      (!signal && turnCancelRequested(record.turn))
    )
      return Promise.resolve({ action: 'cancel' });
    const fields =
      request.mode === 'form' && 'requestedSchema' in request
        ? normalizeElicitationSchema(request.requestedSchema)
        : null;
    if (fields === null) {
      this.opts.log.warn(
        { threadId: record.info.threadId, mode: request.mode },
        '[acp-threads] agent form question cannot be shown',
      );
      return Promise.reject(
        RequestError.invalidParams(undefined, 'this client cannot show the requested form'),
      );
    }
    const requestId = crypto.randomUUID();
    this.appendEvent(record, {
      kind: 'elicitation_request',
      requestId,
      message: request.message,
      fields,
      ts: Date.now(),
    });
    if (!child && record.turn.kind !== 'idle') this.transition(record, 'permission-requested');
    else if (signal && record.turn.kind === 'idle') this.transition(record, 'background-question');
    return new Promise<CreateElicitationResponse>((resolvePromise) => {
      const abort = () => finish('cancelled');
      const finish = (reason: 'cancelled' | 'timeout') => {
        if (!record.pendingElicitations.delete(requestId)) return;
        clearTimeout(timer);
        this.appendEvent(record, {
          kind: 'elicitation_resolved',
          requestId,
          action: 'cancel',
          auto: true,
          reason,
          ts: Date.now(),
        });
        this.restoreRunningAfterPermission(record);
        resolvePromise({ action: 'cancel' });
      };
      const timer = setTimeout(() => finish('timeout'), this.permissionTimeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      timer.unref?.();
      record.pendingElicitations.set(requestId, {
        child,
        timer,
        fields,
        toolCallId:
          'toolCallId' in request && typeof request.toolCallId === 'string'
            ? request.toolCallId
            : null,
        resolve: (response) => {
          signal?.removeEventListener('abort', abort);
          resolvePromise(response);
        },
      });
      this.cutOffIfQuiet(record);
    });
  }

  private handleSessionUpdate(record: ThreadRecord, notification: SessionNotification): void {
    const update: SessionUpdate = notification.update;
    if (!record.suppressUpdates && AGENT_WORK_UPDATES.has(update.sessionUpdate)) {
      if (
        record.turn.kind === 'idle' &&
        record.info.status === 'ready' &&
        !isThreadClosed(record) &&
        record.agent !== null &&
        !(record.agent.conn instanceof PreviewConnection) &&
        this.promptedAgents.has(record.agent)
      )
        this.openResumedTurn(record);
      else if (record.resumedTurn !== null) this.armResumedQuiet(record);
    }
    this.touchTurnActivity(record);
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      rememberReportedToolCall(record, update);
      if (!record.suppressUpdates) this.trackToolCall(record, update);
      const open = record.turn.kind === 'idle' ? null : toolCallOpenAfter(update);
      if (open === true) record.toolCallsOpenForUpdate.add(update.toolCallId);
      else if (open === false) record.toolCallsOpenForUpdate.delete(update.toolCallId);
      this.cutOffIfQuiet(record);
    }
    if (
      (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') &&
      openKnowledgeServerTool(acpReportedToolIdentity(record.info.agent.id, update)) !== null
    )
      rememberOpenKnowledgeToolCall(record, update.toolCallId);
    if (
      update.sessionUpdate === 'tool_call_update' &&
      update.status === 'failed' &&
      record.openKnowledgeToolCalls.has(update.toolCallId)
    ) {
      const failure = routeFailure(update);
      if (failure !== undefined) {
        const others = record.routeFailures.filter((f) => f.code !== failure.code);
        const mayHaveApplied =
          failure.mayHaveApplied ||
          record.routeFailures.some((f) => f.code === failure.code && f.mayHaveApplied);
        record.routeFailures = [...others, { code: failure.code, mayHaveApplied }].slice(-5);
      }
    }
    if (update.sessionUpdate === 'current_mode_update' && record.info.modes) {
      record.info.modes = { ...record.info.modes, currentModeId: update.currentModeId };
      this.emitInfo(record);
    }
    if (update.sessionUpdate === 'config_option_update') {
      record.info.configOptions = update.configOptions;
      this.emitInfo(record);
    }
    if (update.sessionUpdate === 'available_commands_update') {
      record.info.availableCommands = update.availableCommands;
      this.emitInfo(record);
    }
    if (record.suppressUpdates) {
      record.lastSuppressedAt = Date.now();
      return;
    }
    if (update.sessionUpdate === 'notice') {
      this.flushBroadcast(record);
      const frame: ThreadServerFrame = {
        op: 'notice',
        threadId: record.info.threadId,
        severity: update.severity,
        text: [update.title, update.description].filter(Boolean).join('\n\n').slice(0, 8192),
      };
      for (const sink of record.subscribers) {
        try {
          sink(frame);
        } catch {}
      }
      return;
    }
    const kept = limitStreamedOutput(boundSessionUpdateForLog(update), record.streamedOutput);
    if (kept !== null)
      this.appendEvent(record, {
        kind: 'session_update',
        update: kept,
        ts: Date.now(),
        ...(record.agent?.conn instanceof PreviewConnection ? { preview: true as const } : {}),
      });
  }

  private async handleFsRead(
    brainOptions: AcpThreadManagerCommonOptions & AcpBrainThreadManagerOptions,
    threadId: string,
    requestedPath: string,
    line: number | null,
    limit: number | null,
  ): Promise<{ content: string }> {
    const record = this.threads.get(threadId);
    const contextRead =
      record?.chatContextDir === undefined && this.opts.globalDir === null
        ? null
        : await resolveChatContextRead(
            this.opts.globalDir ?? '',
            threadId,
            requestedPath,
            record?.chatContextDir,
          );
    let content: string;
    if (contextRead?.kind === 'found') {
      content = await readFile(contextRead.path, 'utf8');
    } else if (contextRead?.kind === 'missing') {
      throw RequestError.resourceNotFound(requestedPath);
    } else {
      const target = await this.confinePath(requestedPath);
      if (target.documentPath !== null && brainOptions.readDocText !== undefined) {
        const text = await brainOptions.readDocText(target.documentPath);
        content = text ?? (await this.readConfinedFileOrMiss(target.abs, requestedPath));
      } else {
        content = await readFile(target.abs, 'utf8');
      }
    }
    if (line !== null || limit !== null) {
      const lines = content.split('\n');
      const start = Math.max((line ?? 1) - 1, 0);
      const end = limit !== null ? start + limit : lines.length;
      content = lines.slice(start, end).join('\n');
    }
    return { content };
  }

  private async handleFsWrite(
    brainOptions: AcpThreadManagerCommonOptions & AcpBrainThreadManagerOptions,
    record: ThreadRecord,
    requestedPath: string,
    content: string,
  ): Promise<WriteTextFileResponse> {
    this.touchTurnActivity(record);
    const { writeAdmission } = brainOptions;
    const { askedDrafts } = record;
    const write = () =>
      this.writeAgentFile(brainOptions, record, requestedPath, content, askedDrafts);
    if (writeAdmission === undefined) return write();
    try {
      return await writeAdmission.admit(write, {});
    } catch (error) {
      if (error instanceof BrainOpenRefusal) throw acpWriteFailure(error, requestedPath);
      throw error;
    }
  }

  private async pageBehind(
    { cwd }: ThreadRecord,
    askedDrafts: readonly AskedDraft[],
    rel: string,
    content: string,
  ): Promise<string | undefined> {
    for (const { path, madeFrom, markdown } of askedDrafts.toReversed()) {
      if (asDrafted(markdown) !== asDrafted(content)) continue;
      const asked = await this.confinePath(resolve(cwd, path)).catch(() => undefined);
      if (asked?.rel === rel) return madeFrom;
    }
    return undefined;
  }

  private async writeAgentFile(
    brainOptions: AcpThreadManagerCommonOptions & AcpBrainThreadManagerOptions,
    record: ThreadRecord,
    requestedPath: string,
    content: string,
    askedDrafts: readonly AskedDraft[],
  ): Promise<WriteTextFileResponse> {
    const target = await this.confinePath(requestedPath);
    if (this.opts.presenceOwner !== undefined)
      this.opts.sessionManager?.linkPresence(
        this.presenceKey(record),
        this.documentSessionKey(record),
      );
    if (target.documentPath !== null && brainOptions.localApi !== undefined) {
      const result = await writeDocumentThroughRoute(brainOptions.localApi, {
        documentPath: target.documentPath,
        file: target.rel,
        markdown: content,
        agentId: record.agentSessionId,
        agentName: record.info.agent.name,
        clientName: record.info.agent.id,
        threadId: record.info.threadId,
      });
      this.setPresence(record, target.documentPath);
      return result;
    }
    const markdown = isSupportedDocFile(target.rel);
    if (target.documentPath !== null && (markdown || brainOptions.writeDocument !== undefined)) {
      try {
        const madeFrom = await this.pageBehind(record, askedDrafts, target.rel, content);
        const documentPath = markdown
          ? ((await brainOptions.createMissingDocument?.(target.documentPath, {
              actor: `agent-${record.info.agent.id}`,
              session: record.agentSessionId,
              threadId: record.info.threadId,
              agentId: record.info.agent.id,
            })) ?? target.documentPath)
          : target.documentPath;
        if (brainOptions.writeDocument !== undefined) {
          const result = await brainOptions.writeDocument({
            documentPath,
            file: target.rel,
            markdown: content,
            ...(madeFrom !== undefined && { madeFrom }),
            agentId: record.agentSessionId,
            agentName: record.info.agent.name,
            clientName: record.info.agent.id,
            threadId: record.info.threadId,
          });
          this.setPresence(record, documentPath);
          return result;
        }
        await this.writeDocumentInSession(
          brainOptions,
          record,
          documentPath,
          target.rel,
          content,
          madeFrom,
        );
        this.setPresence(record, documentPath);
      } catch (error) {
        throw acpWriteFailure(error, target.rel);
      }
      return {};
    }
    if (this.opts.isIgnoredPath(target.rel)) {
      throw new Error(`path is excluded from the brain content scope: ${requestedPath}`);
    }
    await tracedMkdir(dirname(target.abs), { recursive: true });
    await tracedWriteFile(target.abs, content);
    return {};
  }

  private async writeDocumentInSession(
    brainOptions: AcpThreadManagerCommonOptions & AcpBrainThreadManagerOptions,
    record: ThreadRecord,
    documentPath: string,
    rel: string,
    content: string,
    madeFrom: string | undefined,
  ): Promise<void> {
    if (brainOptions.sessionManager === undefined) {
      throw new Error('This brain does not accept host file writes; edit it through MCP.');
    }
    await brainOptions.sessionManager.withSessions(async (getSession) => {
      const session = await getSession(documentPath, record.agentSessionId, {
        displayName: record.info.agent.name,
        colorSeed: record.agentSessionId,
        clientName: record.info.agent.id,
      });
      const embedResolver =
        brainOptions.resolveEmbed !== undefined
          ? { resolveEmbed: brainOptions.resolveEmbed, sourcePath: rel }
          : undefined;
      const suppliedWriterId = sessionWriterId(session);
      try {
        session.dc.document.transact(() => {
          const beforeBlocks = snapshotBlocks(session.dc.document);
          const page = session.dc.document.getText('source').toString();
          applyAgentMarkdownWrite(
            session.dc.document,
            madeFrom === undefined
              ? content
              : joinedWithPage(madeFrom, { markdown: content, file: rel }, page),
            'replace',
            embedResolver,
            undefined,
            agentWriteLossDetect(session),
            suppliedWriterId,
          );
          const changedBlocks =
            changedBlockRange(beforeBlocks, snapshotBlocks(session.dc.document)) ?? undefined;
          publishAgentFlash(session.dc.document, {
            agentId: record.agentSessionId,
            timestamp: Date.now(),
            type: 'insert',
            description: `Added (${record.info.agent.name}): ${content.slice(0, 50)}`,
            ...(changedBlocks !== undefined ? { changedBlocks } : {}),
          });
        }, session.origin);
      } catch (error) {
        if (error instanceof ConcurrentOverwriteRefusedError) {
          logConcurrentOverwriteRefusal(error, 'acp-fs-write');
          throw new RequestError(
            CONCURRENT_OVERWRITE_REFUSED_CODE,
            CONCURRENT_OVERWRITE_REFUSED_DETAIL,
            {
              type: CONCURRENT_OVERWRITE_REFUSED_TYPE,
              file: error.file,
              retryable: true,
              retryAfterSeconds: CONCURRENT_OVERWRITE_RETRY_AFTER_SECONDS,
              ...REFUSAL_OUTCOMES['urn:openknowledge:error:concurrent-overwrite-refused'],
            },
          );
        }
        throw error;
      }
    });
  }

  private async readConfinedFileOrMiss(abs: string, requestedPath: string): Promise<string> {
    try {
      return await readFile(abs, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw RequestError.resourceNotFound(requestedPath);
      }
      throw err;
    }
  }

  private confinePath(
    requestedPath: string,
    contentDir = this.contentDir,
  ): Promise<{ abs: string; rel: string; documentPath: DocumentPath | null }> {
    if (this.opts.attachmentSources === 'embedded') {
      return confinePathToContentDir(contentDir, requestedPath).then((target) => ({
        ...target,
        documentPath: null,
      }));
    }
    return confineToContentDir(contentDir, requestedPath, this.opts.isExcludedPath);
  }

  private mustGet(threadId: string): ThreadRecord {
    const t = this.threads.get(threadId);
    if (t === undefined) throw new ThreadOpError('unknown-thread', `no thread '${threadId}'`);
    return t;
  }

  private appendEvent(t: ThreadRecord, event: ThreadEvent): void {
    const pending = t.pendingBroadcast;
    if (pending.length > 0 && coalesceChunkInto(pending[pending.length - 1], event, t.info.agent)) {
      return;
    }
    const seq = t.baseSeq + t.events.length;
    t.events.push(event);
    t.info.lastSeq = seq;
    if (t.events.length > EVENT_LOG_LIMIT) {
      const drop = t.events.length - EVENT_LOG_LIMIT;
      t.events.splice(0, drop);
      t.baseSeq += drop;
    }
    if (t.pendingBroadcast.length === 0) t.pendingBroadcastFromSeq = seq;
    t.pendingBroadcast.push(event);
    if (t.flushTimer === null) {
      t.flushTimer = setTimeout(() => this.flushBroadcast(t), EVENT_FLUSH_MS);
      t.flushTimer.unref?.();
    }
  }

  private flushBroadcast(t: ThreadRecord): void {
    if (t.flushTimer !== null) {
      clearTimeout(t.flushTimer);
      t.flushTimer = null;
    }
    if (t.pendingBroadcast.length === 0) return;
    if (t.unclaimed) {
      t.pendingBroadcast = [];
      return;
    }
    const frame: ThreadServerFrame = {
      op: 'events',
      threadId: t.info.threadId,
      fromSeq: t.pendingBroadcastFromSeq,
      events: t.pendingBroadcast,
    };
    this.persistence.appendEvents(t.info.threadId, t.pendingBroadcast);
    t.pendingBroadcast = [];
    for (const sink of t.subscribers) {
      try {
        sink(frame);
      } catch {}
    }
  }

  private transition(
    t: ThreadRecord,
    trigger: AcpThreadStatusTrigger,
    detail?: string,
    failure?: ThreadFailureDetail,
  ): boolean {
    if (isThreadClosed(t)) {
      this.logSuppressedStatus(t, ACP_THREAD_STATUS_RULES[trigger].to, detail, failure);
      return false;
    }
    return this.applyStatus(t, trigger, detail, failure);
  }

  private logSuppressedStatus(
    t: ThreadRecord,
    status: ThreadStatus,
    detail: string | undefined,
    failure: ThreadFailureDetail | undefined,
    kept?: { readonly trigger: AcpThreadStatusTrigger; readonly from: ThreadStatus },
  ): void {
    const log =
      status === 'error' || status === 'auth_required' ? this.opts.log.warn : this.opts.log.info;
    log.call(
      this.opts.log,
      {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        status,
        ...(kept === undefined ? {} : { trigger: kept.trigger, from: kept.from }),
        suppressed: true,
        detail: sessionDiagnosticForLog(
          t,
          detail === undefined ? undefined : redactDiagnostic(detail),
        ),
        reason: failure?.reason,
        installReason: failure?.installReason,
        machineDetail: sessionDiagnosticForLog(
          t,
          failure?.machineDetail === undefined
            ? undefined
            : redactDiagnostic(failure.machineDetail),
        ),
      },
      suppressedStatusMessage({
        kept: kept !== undefined,
        closed: isThreadClosed(t),
        reason: failure?.reason,
      }),
    );
  }

  private applyStatus(
    t: ThreadRecord,
    trigger: AcpThreadStatusTrigger,
    detail?: string,
    failure?: ThreadFailureDetail,
  ): boolean {
    const from = t.info.status;
    if (
      t.turn.kind === 'idle' &&
      (trigger === 'retry' || ACP_THREAD_STATUS_RULES[trigger].to === 'exited')
    )
      this.settleToolCalls(t);
    const step = stepAcpThreadStatus(from, trigger);
    if (step.kind === 'stay') {
      if (failure !== undefined) {
        this.logSuppressedStatus(t, ACP_THREAD_STATUS_RULES[trigger].to, detail, failure, {
          trigger,
          from,
        });
      }
      return false;
    }
    const status = step.to;
    if (t.unclaimed && FIRST_MESSAGE_DROPPING_STATUSES.has(status)) {
      this.giveUpEarlyStart(t, status);
      return false;
    }
    if (status !== from) {
      const now = Date.now();
      reportAcpTransition(this.opts.log, 'thread_status', {
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        trigger,
        from,
        to: status,
        ...(failure === undefined ? {} : { reason: failure.reason }),
        durationMs: now - t.statusSince,
      });
      t.statusSince = now;
    }
    if (trigger === 'closed') {
      this.keepReturnedSteersInTranscript(t);
      t.info.queue = undefined;
      t.editHolds.clear();
    } else if ((status === 'exited' || status === 'error') && !this.heldForUpdate) {
      if (t.afterUpdate.noteSentLast) {
        this.keepReturnedSteersInTranscript(t);
        this.handBackQueueAfterNote(t);
        t.info.queue = undefined;
      } else {
        this.holdUnsentInput(t);
      }
    }
    if (status === 'exited' || status === 'error') {
      this.stepTurn(t, { kind: 'agent-lost' });
      if (t.resumedTurn !== null) {
        this.logTurnCancelled(t);
        this.endAbandonedTurn(t);
      }
    }
    if (this.updateStopping === null) this.firstMessages.statusChanged(t, status);
    t.info.status = status;
    t.info.lastActivityAt = Date.now();
    if (status === 'error' || status === 'auth_required') {
      this.opts.log.warn(
        {
          threadId: t.info.threadId,
          agentId: t.info.agent.id,
          status,
          detail: sessionDiagnosticForLog(t, detail),
          reason: failure?.reason,
          installReason: failure?.installReason,
          machineDetail: sessionDiagnosticForLog(t, failure?.machineDetail),
        },
        '[acp-threads] thread failure status',
      );
    }
    if (status === 'error' && failure !== undefined && isAcpLaunchFailureReason(failure.reason)) {
      void recordAcpLaunchFailure(this.opts.localDir, {
        at: new Date(),
        threadId: t.info.threadId,
        agentId: t.info.agent.id,
        agentSource: t.info.agent.source,
        reason: failure.reason,
        installReason: failure.installReason,
        detail: sessionDiagnosticForLog(t, detail),
        machineDetail: sessionDiagnosticForLog(t, failure.machineDetail),
      }).catch((err: unknown) => {
        this.opts.log.warn(
          { err, threadId: t.info.threadId },
          '[acp-threads] launch failure log write failed',
        );
      });
    }
    this.appendEvent(t, {
      kind: 'status',
      status,
      detail,
      ...(failure !== undefined ? { failure } : {}),
      ts: Date.now(),
    });
    this.emitInfo(t);
    return true;
  }

  private async failConnection(
    record: ThreadRecord,
    ticket: LaunchTicket,
    err: unknown,
  ): Promise<void> {
    const failure = await connectionFailureDetail(
      err,
      record,
      ownsLaunchFailure(record, ticket) || isThreadClosed(record),
    );
    const stillCurrent = ownsLaunchFailure(record, ticket);
    await this.failLaunch(record, ticket, failure.agentMessage, failure);
    if (stillCurrent) this.logOpenTimeline(record, ticket);
  }

  private async failLaunch(
    record: ThreadRecord,
    ticket: LaunchTicket,
    message: string | undefined,
    failure: ThreadFailureDetail,
  ): Promise<void> {
    if (!ownsLaunchFailure(record, ticket)) {
      this.logSuppressedStatus(record, 'error', message, failure);
      return;
    }
    this.failPendingConsents(record);
    this.transition(record, 'launch-failed', message, failure);
    if (ownsLaunchFailure(record, ticket)) await this.stopFailedAgent(record);
  }

  private leaveRestart(t: ThreadRecord): void {
    if (t.restart === 'idle') return;
    t.restart = 'idle';
    if (this.threads.has(t.info.threadId)) this.threadsChanged();
  }

  private async stopFailedAgent(t: ThreadRecord): Promise<void> {
    this.failPendingPermissions(t, 'exited');
    this.failPendingConsents(t);
    await this.stopAgentProcess(
      t,
      '[acp-threads] terminal cleanup on failed-agent teardown failed',
    );
  }

  private saveArchivedChoice(
    t: ThreadRecord,
    pick: (info: ThreadInfo) => Partial<ThreadInfo>,
  ): Promise<void> {
    const saving = t.archivedPicks.then(async () => {
      const chosen = { ...t.info, ...pick(t.info) };
      const saved = await this.persistence.writeMeta(t.info.threadId, this.buildMeta(t, chosen));
      if (!saved) {
        throw new ThreadOpError('not-ready', "This chat's settings could not be saved.");
      }
      Object.assign(t.info, pick(t.info));
      this.emitInfo(t);
    });
    t.archivedPicks = saving.catch(() => {});
    return saving;
  }

  private emitInfo(t: ThreadRecord): void {
    if (t.unclaimed) return;
    t.info.heldForUpdate = this.heldForUpdateShownOn(t) ? true : undefined;
    if (!this.heldForUpdate && this.afterUpdateOf(t) === undefined) t.afterUpdate.owed = false;
    this.persistence.queueMetaWrite(t.info.threadId, this.buildMeta(t));
    this.broadcastInfo(t);
    this.threadsChanged();
  }

  private threadsChanged(): void {
    try {
      this.opts.onThreadsChanged?.();
    } catch (err) {
      this.opts.log.warn({ err }, '[acp-threads] a thread-change listener failed');
    }
  }

  private broadcastInfo(t: ThreadRecord): void {
    for (const sink of t.subscribers) {
      try {
        sink({ op: 'info', info: { ...t.info } });
      } catch {}
    }
  }

  private closeSignInCapture(t: ThreadRecord): void {
    t.authStderr = null;
    if (t.info.signInOutput !== undefined) {
      t.info.signInOutput = undefined;
      this.broadcastInfo(t);
    }
  }

  private buildMeta(t: ThreadRecord, current: ThreadInfo = t.info): PersistedThreadMeta {
    const {
      acpPreviewAvailable: _acpPreviewAvailable,
      acpPreviewDefault: _acpPreviewDefault,
      queue: _queue,
      steer: _steer,
      steerMode: _steerMode,
      signInOutput: _signInOutput,
      stalledSince: _stalledSince,
      newChatSettingsStale: _newChatSettingsStale,
      heldForUpdate: _heldForUpdate,
      heldAfterUpdate: _heldAfterUpdate,
      savedLog,
      ...info
    } = current;
    const afterUpdate = this.afterUpdateOf(t);
    return {
      ...(savedLog === undefined
        ? {}
        : { savedLogFailure: { reason: savedLog.reason, since: savedLog.since } }),
      version: 1,
      info: { ...info, ...t.settingsBeforeResume },
      sessionId: t.sessionId,
      cwd: t.cwdBeforeResume ?? t.cwd,
      ...(this.opts.threadOwner === undefined ? {} : { owner: this.opts.threadOwner }),
      agentRef: t.agentRef,
      documentPath: t.documentPath,
      additionalDirectories: t.additionalDirectories,
      ...(t.chatContextDir === undefined ? {} : { chatContextDir: t.chatContextDir }),
      envFingerprint: t.envFingerprint,
      untitledTitle: t.untitledTitle,
      ...(t.cloudAccountId === undefined ? {} : { cloudAccountId: t.cloudAccountId }),
      ...(afterUpdate === undefined ? {} : { afterUpdate }),
    };
  }

  private environmentContext(t: ThreadRecord): string[] {
    const skill = t.projectSkill;
    return [
      buildEnvironmentNote(
        skill === null ? null : { skillPath: skill.skillPath, inline: skill.inlineText !== null },
      ),
      t.cloudMcp === null
        ? this.opts.environmentNote?.(
            t.info.threadId,
            t.agentRef.id,
            preferredRoute(t),
            t.hostedMarker,
          )
        : (this.opts.cloudDivergenceNote ??
          'Use the OpenKnowledge Cloud MCP for Cloud brains and the local OpenKnowledge MCP for local brains. The bundled OpenKnowledge command line is outdated for Cloud brains.'),
    ].filter((part): part is string => part !== undefined);
  }

  private failPendingPermissions(t: ThreadRecord, reason: PermissionTeardownReason): void {
    for (const [requestId, pending] of t.pendingPermissions) {
      clearTimeout(pending.timer);
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.appendEvent(t, {
        kind: 'permission_resolved',
        requestId,
        optionId: null,
        auto: true,
        reason,
        ts: Date.now(),
      });
    }
    t.pendingPermissions.clear();
    for (const [requestId, pending] of t.pendingElicitations) {
      clearTimeout(pending.timer);
      pending.resolve({ action: 'cancel' });
      this.appendEvent(t, {
        kind: 'elicitation_resolved',
        requestId,
        action: 'cancel',
        auto: true,
        reason,
        ts: Date.now(),
      });
    }
    t.pendingElicitations.clear();
  }

  private failPendingConsents(t: ThreadRecord): void {
    const consents = [
      [t.pendingRuntimeConsent, 'runtime_consent_resolved'],
      [t.pendingPiBridgeConsent, 'pi_bridge_consent_resolved'],
      [t.pendingProjectTrustConsent, 'project_trust_consent_resolved'],
      [t.pendingBinaryConsent, 'binary_consent_resolved'],
    ] as const;
    for (const [map, kind] of consents) {
      for (const [requestId, pending] of map) {
        clearTimeout(pending.timer);
        pending.resolve('closed');
        this.appendConsentEvent(t, { kind, requestId, decision: 'closed', ts: Date.now() });
      }
      map.clear();
    }
  }

  private documentSessionKey(t: ThreadRecord): string {
    const sessionsKeyedByWriter =
      this.opts.localApi !== undefined || this.opts.writeDocument !== undefined;
    return sessionsKeyedByWriter ? toBroadcasterKey(t.agentSessionId) : t.agentSessionId;
  }

  private presenceKey(t: ThreadRecord): string {
    const owner = this.opts.presenceOwner;
    if (owner === undefined) return toBroadcasterKey(t.agentSessionId);
    return writerPresenceKey(
      acpWriter(owner, { threadId: t.info.threadId, agentId: t.info.agent.id }),
    );
  }

  private setPresence(t: ThreadRecord, currentDoc: string): void {
    const broadcaster = this.opts.agentPresenceBroadcaster;
    if (broadcaster === undefined || broadcaster === null) return;
    try {
      const { id, name } = t.info.agent;
      const listedName = displayNameFromClientName(id);
      const key = this.presenceKey(t);
      const owner = this.opts.presenceOwner;
      broadcaster.setPresence(key, {
        displayName: listedName === id ? name : listedName,
        ...presenceMarkOf(id),
        currentDoc,
        mode: 'writing',
        ts: Date.now(),
        docTs: Date.now(),
        ...(owner === undefined ? {} : { principalId: owner, threadId: t.info.threadId }),
      });
    } catch (err) {
      this.opts.log.warn({ err }, '[acp-threads] presence update failed');
    }
  }

  private reapIdleThreads(): void {
    this.forgetExpiredSubmissions();
    const now = Date.now();
    const cutoff = now - this.idleReapMs;
    for (const t of this.threads.values()) {
      if (t.info.archived === true) continue;
      if (t.subscribers.size === 0 && t.turn.kind === 'idle' && t.info.lastActivityAt < cutoff) {
        this.opts.log.info({ threadId: t.info.threadId }, '[acp-threads] reaping idle thread');
        this.closeThread(t.info.threadId).catch((err: unknown) => {
          this.opts.log.error({ err, threadId: t.info.threadId }, '[acp-threads] reap failed');
        });
        continue;
      }
      if (t.turn.kind === 'idle' || t.unwatchedSince === null) continue;
      const unwatchedFor = now - t.unwatchedSince;
      if (unwatchedFor >= this.unwatchedTurnKillMs) {
        this.opts.log.warn(
          { threadId: t.info.threadId, unwatchedFor },
          '[acp-threads] force-closing unwatched turn that ignored cancel',
        );
        this.stepTurn(t, { kind: 'unwatched' });
        this.closeThread(t.info.threadId).catch((err: unknown) => {
          this.opts.log.error(
            { err, threadId: t.info.threadId },
            '[acp-threads] force-close failed',
          );
        });
      } else if (
        unwatchedFor >= this.unwatchedTurnCancelMs &&
        THREAD_TURN_TRANSITIONS.unwatched[t.turn.kind].kind === 'move'
      ) {
        this.opts.log.warn(
          { threadId: t.info.threadId, unwatchedFor },
          '[acp-threads] cancelling turn running with zero subscribers',
        );
        this.stopTurn(t, { kind: 'unwatched' });
      }
    }
  }
}

export async function confineToContentDir(
  contentDir: string,
  requestedPath: string,
  isExcludedPath: (relPosix: string) => boolean,
): Promise<{ abs: string; rel: string; documentPath: DocumentPath | null }> {
  const { abs, rel: relPosix } = await confinePathToContentDir(contentDir, requestedPath);
  return { abs, rel: relPosix, documentPath: documentPathOf(relPosix, isExcludedPath) };
}

function documentPathOf(
  relPosix: string,
  isExcludedPath: (relPosix: string) => boolean,
): DocumentPath | null {
  const namesDocument =
    isSupportedDocFile(relPosix) ||
    isMermaidDoc(relPosix) ||
    isExcalidrawDoc(relPosix) ||
    isEditableTextDoc(relPosix);
  return namesDocument && !isExcludedPath(relPosix) ? storedDocumentPath(relPosix) : null;
}

export async function confinePathToContentDir(
  contentDir: string,
  requestedPath: string,
): Promise<{ abs: string; rel: string }> {
  const contentRoot = await realpath(contentDir);
  const abs = normalize(
    isAbsolute(requestedPath) ? requestedPath : resolve(contentRoot, requestedPath),
  );
  let existing = abs;
  let suffix = '';
  for (;;) {
    try {
      const real = await realpath(existing);
      const resolved = suffix === '' ? real : join(real, suffix);
      const rel = relative(contentRoot, resolved);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`path escapes the content directory: ${requestedPath}`);
      }
      const relPosix = rel.split(sep).join('/');
      return { abs: resolved, rel: relPosix };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = dirname(existing);
      if (parent === existing) throw err;
      suffix =
        suffix === ''
          ? abs.slice(parent.length + 1)
          : join(existing.slice(parent.length + 1), suffix);
      existing = parent;
    }
  }
}

function attachmentDraftDirectory(globalDir: string, draftId: string): string {
  return join(openKnowledgeUploadsDir(globalDir), draftId);
}

function rehydratedGrant(meta: PersistedThreadMeta, globalDir: string | null): string[] {
  const stored = meta.additionalDirectories ?? [];
  const draftId = meta.info.attachmentDraftId;
  if (stored.length === 0 || draftId === undefined || globalDir === null) return stored;
  const current = attachmentDraftDirectory(globalDir, draftId);
  return stored.includes(current) ? stored : [...stored, current];
}

export function savedThreadInfo(meta: PersistedThreadMeta): ThreadInfo {
  const { agent } = meta.info;
  const heldAfterUpdate = restoredAfterUpdate(meta.afterUpdate).restored.length;
  return {
    ...meta.info,
    ...(agent?.source === 'registry'
      ? { agent: { ...agent, name: acpRegistryAgentName(agent.id, agent.name) } }
      : {}),
    status: meta.info.status === 'error' ? 'error' : 'exited',
    archived: true,
    resumable: meta.info.resumable === false ? false : meta.sessionId !== null,
    queue: undefined,
    steer: undefined,
    signInOutput: undefined,
    newChatSettingsStale: undefined,
    heldForUpdate: undefined,
    heldAfterUpdate: heldAfterUpdate > 0 ? heldAfterUpdate : undefined,
    savedLog:
      meta.savedLogFailure === undefined
        ? undefined
        : {
            state: 'incomplete',
            reason: meta.savedLogFailure.reason,
            since: meta.savedLogFailure.since,
          },
  };
}

function rehydratedRecord(meta: PersistedThreadMeta, globalDir: string | null): ThreadRecord {
  const afterUpdate = restoredAfterUpdate(meta.afterUpdate);
  const additionalDirectories = rehydratedGrant(meta, globalDir);
  return {
    unclaimed: false,
    info: savedThreadInfo(meta),
    documentPath: meta.documentPath,
    agentRef: meta.agentRef,
    attachmentDraftId: meta.info.attachmentDraftId,
    cwd: meta.cwd,
    additionalDirectories,
    ...(meta.chatContextDir === undefined ? {} : { chatContextDir: meta.chatContextDir }),
    chatContextGranted: false,
    agent: null,
    terminalAuthBase: null,
    sessionId: meta.sessionId,
    sessionReopenFailed: false,
    agentSessionId: threadAgentSessionId(meta.info.threadId),
    events: [],
    baseSeq: meta.info.lastSeq + 1,
    userMessageDigests: new Map(),
    logResolved: false,
    logResolution: null,
    archivedPicks: Promise.resolve(),
    agentStopping: Promise.resolve(),
    openTurnOnDisk: null,
    restart: 'idle',
    cwdBeforeResume: null,
    configChangeSeen: null,
    settingsBeforeResume: null,
    authInFlight: false,
    launchTicket: null,
    suppressUpdates: false,
    lastSuppressedAt: 0,
    subscribers: new Set(),
    pendingPermissions: new Map(),
    pendingElicitations: new Map(),
    reportedToolCalls: new Map(),
    toolCallReportWaiters: new Map(),
    cancelsSent: 0,
    pendingRuntimeConsent: new Map(),
    pendingBinaryConsent: new Map(),
    pendingPiBridgeConsent: new Map(),
    pendingProjectTrustConsent: new Map(),
    projectConfig: null,
    piBridgeDeclined: false,
    lastPiBridgeStatus: null,
    stderrTail: [],
    drainStderr: null,
    authStderr: null,
    turn: THREAD_TURN_IDLE,
    turnSince: Date.now(),
    steerStallTimer: null,
    steerWire: Promise.resolve(),
    unansweredSteers: new Map(),
    returnedSteers: new Map(),
    editHolds: new Set(),
    stallTimer: null,
    resumedTurn: null,
    resumedQuietTimer: null,
    openToolCalls: new Map(),
    askedDrafts: [],
    streamedOutput: new Map(),
    agentActivityAt: Date.now(),
    unwatchedSince: null,
    pendingBroadcast: [],
    pendingBroadcastFromSeq: 0,
    flushTimer: null,
    closed: false,
    statusSince: meta.info.lastActivityAt,
    hadUserMessage: true,
    agentPage: 'unknown',
    toldInTurn: {},
    untitledTitle:
      typeof meta.untitledTitle === 'string' ? meta.untitledTitle : meta.info.agent?.name,
    hostedMarker: 'none',
    envNotePending: false,
    envFingerprint: typeof meta.envFingerprint === 'string' ? meta.envFingerprint : null,
    ...(typeof meta.cloudAccountId === 'string' ? { cloudAccountId: meta.cloudAccountId } : {}),
    routeFailures: [],
    openKnowledgeToolCalls: new Set(),
    projectSkill: null,
    cloudMcp: null,
    agentCli: undefined,
    afterUpdate,
    toolCallsOpenForUpdate: new Set(),
    updateStop: NO_UPDATE_STOP,
    updateStopSince: Date.now(),
  };
}

interface RouteFailure {
  readonly code: string;
  readonly mayHaveApplied: boolean;
}

const OPEN_KNOWLEDGE_TOOL_CALL_LIMIT = 200;

function rememberOpenKnowledgeToolCall(record: ThreadRecord, toolCallId: string): void {
  record.openKnowledgeToolCalls.add(toolCallId);
  if (record.openKnowledgeToolCalls.size > OPEN_KNOWLEDGE_TOOL_CALL_LIMIT) {
    const oldest = record.openKnowledgeToolCalls.values().next().value;
    if (oldest !== undefined) record.openKnowledgeToolCalls.delete(oldest);
  }
}

function structuredErrors(
  value: unknown,
  depth = 0,
): { code: string; retryable?: boolean; appliedNothing?: true }[] {
  if (depth > 6 || value === null || value === undefined) return [];
  if (typeof value === 'string') {
    const start = value.indexOf('{');
    const end = value.lastIndexOf('}');
    if (start === -1 || end <= start) return [];
    try {
      return structuredErrors(JSON.parse(value.slice(start, end + 1)), depth + 1);
    } catch {
      return [];
    }
  }
  if (Array.isArray(value)) return value.flatMap((item) => structuredErrors(item, depth + 1));
  if (typeof value !== 'object') return [];
  const { error } = value as {
    error?: { code?: unknown; retryable?: unknown; data?: { appliedNothing?: unknown } };
  };
  const own =
    error !== null && typeof error === 'object' && typeof error.code === 'string'
      ? [
          {
            code: error.code,
            ...(typeof error.retryable === 'boolean' ? { retryable: error.retryable } : {}),
            ...(error.data?.appliedNothing === true ? { appliedNothing: true as const } : {}),
          },
        ]
      : [];
  return [
    ...own,
    ...Object.entries(value)
      .filter(([key]) => key !== 'error')
      .flatMap(([, nested]) => structuredErrors(nested, depth + 1)),
  ];
}

function routeFailure(update: {
  rawOutput?: unknown;
  content?: unknown;
}): RouteFailure | undefined {
  for (const error of structuredErrors([update.rawOutput ?? null, update.content ?? null])) {
    const category = agentAccessCategory(error.code);
    if (
      category === 'uncertain-write' ||
      (category === 'unavailable' &&
        error.retryable === false &&
        error.appliedNothing !== true &&
        !agentAccessNothingSent(error.code))
    )
      return { code: error.code, mayHaveApplied: true };
    if (category === 'update-required' || category === 'unavailable')
      return { code: error.code, mayHaveApplied: false };
  }
  return undefined;
}

function routeFailureNote(failures: readonly RouteFailure[]): string {
  const uncertain = failures.filter((failure) => failure.mayHaveApplied).map((f) => f.code);
  const unusable = failures.filter((failure) => !failure.mayHaveApplied).map((f) => f.code);
  const notes: string[] = [];
  if (uncertain.length > 0)
    notes.push(
      `An earlier OpenKnowledge call in this chat failed with ${uncertain.join(', ')} after it may already have changed the brain. Read the target's current state before any further write, and do not repeat that change over another route.`,
    );
  if (unusable.length > 0)
    notes.push(
      `An earlier OpenKnowledge call in this chat failed with ${unusable.join(', ')}, so that route is not usable right now. Do not retry it for the same step: use the other available OpenKnowledge route (the CLI or the MCP connection) for the same brain, or tell the user the update or start step the error named.`,
    );
  return `${notes.join(' ')} Do not switch brains or accounts because of it.`;
}

function contextFingerprint(context: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify(context)).digest('hex');
}

function modesAfterPick(
  info: Pick<ThreadInfo, 'modes' | 'configOptions'>,
  configId: string,
  value: string | boolean,
): ThreadInfo['modes'] {
  const { modes } = info;
  const option = (info.configOptions ?? []).find((o) => o.id === configId);
  const picked = modes?.availableModes.find((mode) => mode.id === value);
  if (modes == null || option?.category !== 'mode' || picked === undefined) return modes;
  return { ...modes, currentModeId: picked.id };
}

function offersMode(info: Pick<ThreadInfo, 'modes' | 'configOptions'>, modeId: string): boolean {
  if (info.modes?.availableModes.some((m) => m.id === modeId) === true) return true;
  return (info.configOptions ?? []).some(
    (o) => o.category === 'mode' && initialConfigValueValid(o, modeId),
  );
}

function currentModeId(info: Pick<ThreadInfo, 'modes' | 'configOptions'>): string | undefined {
  if (info.modes != null) return info.modes.currentModeId;
  const option = (info.configOptions ?? []).find((o) => o.category === 'mode');
  return option?.type === 'select' ? option.currentValue : undefined;
}

function presetMode(
  record: Pick<ThreadRecord, 'agentCli' | 'agentRef' | 'projectConfig'>,
): string | undefined {
  if (record.projectConfig?.kind === 'safe' && registryAgent(record.agentRef, 'claude-acp'))
    return 'default';
  return record.agentCli === undefined ? undefined : BRAIN_CLI_DEFAULT_MODES[record.agentRef.id];
}

function fallbackModes(
  record: Parameters<typeof presetMode>[0],
  opened: Pick<ThreadInfo, 'modes' | 'configOptions'>,
): readonly string[] {
  return [presetMode(record), currentModeId(opened)].filter((mode) => mode !== undefined);
}

function offeredModeIds(record: ThreadRecord): string[] {
  const ids = (record.info.modes?.availableModes ?? []).map((m) => m.id);
  for (const option of record.info.configOptions ?? []) {
    if (option.category !== 'mode') continue;
    ids.push(...selectOptionValues(option));
  }
  return [...new Set(ids)];
}

function selectOptionValues(option: SessionConfigOption): string[] {
  if (option.type !== 'select') return [];
  return option.options.flatMap((entry) =>
    'value' in entry ? [entry.value] : entry.options.map((o) => o.value),
  );
}

function initialConfigValueValid(option: SessionConfigOption, value: string | boolean): boolean {
  if (typeof value === 'boolean') return option.type === 'boolean';
  return selectOptionValues(option).includes(value);
}

function declinedRuntimeHint(runtimeKind: ManagedRuntimeKind): string {
  const d = describeRuntime(runtimeKind);
  const installUrl =
    runtimeKind === 'node'
      ? 'https://nodejs.org'
      : 'https://docs.astral.sh/uv/getting-started/installation/';
  return `This agent needs \`${d.provides}\`, which isn't installed. OpenKnowledge can download a private copy of ${d.displayName} for you, or install ${d.displayName} yourself (${installUrl}) and it'll be used automatically.`;
}

function expiredRuntimeHint(runtimeKind: ManagedRuntimeKind): string {
  const d = describeRuntime(runtimeKind);
  const installUrl =
    runtimeKind === 'node'
      ? 'https://nodejs.org'
      : 'https://docs.astral.sh/uv/getting-started/installation/';
  return `This agent needs \`${d.provides}\`, which isn't installed. The offer to download a private copy of ${d.displayName} expired before it was answered — start the agent again to get it back, or install ${d.displayName} yourself (${installUrl}) and it'll be used automatically.`;
}

const ONE_LINE_SENTENCE = /^(?=[^\s[]+ )[^\r\n{}<>]{1,300}$/;

function reasonBesideInternalError(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return data;
  if ('details' in data) return data.details;
  return 'message' in data ? data.message : undefined;
}

function agentErrorMessage(err: unknown): string {
  if (err instanceof RequestError && err.message === 'Internal error') {
    const reason = reasonBesideInternalError(err.data);
    if (typeof reason === 'string' && ONE_LINE_SENTENCE.test(reason))
      return redactDiagnostic(reason);
  }
  return err instanceof Error ? err.message : String(err);
}

function agentErrorData(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const data = (err as { data?: unknown }).data;
  if (data === undefined || data === null) return undefined;
  try {
    return redactDiagnostic(JSON.stringify(data)).slice(0, 300);
  } catch {
    return undefined;
  }
}

function lastFailureMessage(t: ThreadRecord): string | undefined {
  for (let i = t.events.length - 1; i >= 0; i -= 1) {
    const event = t.events[i];
    if (event === undefined || event.kind !== 'status') continue;
    if (event.status !== 'error' && event.status !== 'auth_required') continue;
    return event.detail ?? event.failure?.agentMessage;
  }
  return undefined;
}

type UserMessageEvent = Extract<ThreadEvent, { kind: 'user_message' }>;

function userMessageEvent(
  content: string,
  attachments: readonly AttachmentPart[] | undefined,
  shownAs: string | undefined,
): UserMessageEvent {
  const event: UserMessageEvent = { kind: 'user_message', content, ts: Date.now() };
  if (shownAs !== undefined && shownAs !== content) event.shownAs = shownAs;
  if (attachments !== undefined && attachments.length > 0) event.attachments = attachments;
  return event;
}

async function connectionFailureDetail(
  err: unknown,
  record: ThreadRecord,
  ownsStderrTail: boolean,
): Promise<ThreadFailureDetail> {
  const detail =
    err instanceof AgentLaunchError ||
    err instanceof LauncherArgumentError ||
    err instanceof ThreadOpError
      ? err.message
      : String(err);
  const installReason =
    err instanceof AgentLaunchError || err instanceof ThreadOpError ? err.installReason : undefined;
  return {
    reason: 'connect',
    ...(installReason === undefined ? {} : { installReason }),
    agentMessage: detail,
    machineDetail: joinMachineDetail({
      primary: err instanceof AgentLaunchError ? err.machineDetail : undefined,
      tail: ownsStderrTail ? await stderrTailDetail(record) : undefined,
    }),
  };
}

type OutgoingMessage = Pick<SteerMessage, 'content' | 'attachments' | 'shownAs' | 'resendOfSeq'> & {
  readonly shownPage?: ShownPage;
};

type AgentPage = 'nothing-asked' | 'unknown' | ShownPage;

function completes(stopReason: unknown): boolean {
  return (
    stopReason === 'end_turn' || stopReason === 'max_tokens' || stopReason === 'max_turn_requests'
  );
}

function openPageMayHaveChanged(agentPage: AgentPage, shown: ShownPage | undefined): boolean {
  if (agentPage === 'nothing-asked') return false;
  return (
    agentPage === 'unknown' || agentPage.path !== shown?.path || agentPage.version !== shown.version
  );
}

function openingMessage({
  shownPage,
  ...launch
}: Parameters<typeof launchFirstMessage>[0] & {
  readonly shownPage?: ShownPage;
}): OpeningMessage | null {
  const message = launchFirstMessage(launch);
  return message === null || shownPage === undefined ? message : { ...message, shownPage };
}

type ReturnedSteerTranscript = 'shown' | 'not-shown';

interface ReturnedSteer {
  request: TurnRequestId;
  transcript: ReturnedSteerTranscript;
}

function steerMessage(message: OutgoingMessage): SteerMessage {
  const steer: SteerMessage = { content: message.content, ts: Date.now() };
  if (message.shownAs !== undefined) steer.shownAs = message.shownAs;
  if (message.attachments !== undefined && message.attachments.length > 0) {
    steer.attachments = message.attachments;
  }
  if (message.resendOfSeq !== undefined) steer.resendOfSeq = message.resendOfSeq;
  return steer;
}

function queuedFromSteer(steer: SteerMessage): QueuedMessage {
  const demoted: QueuedMessage = { id: crypto.randomUUID(), content: steer.content, ts: steer.ts };
  if (steer.shownAs !== undefined) demoted.shownAs = steer.shownAs;
  if (steer.attachments !== undefined && steer.attachments.length > 0) {
    demoted.attachments = steer.attachments;
  }
  if (steer.resendOfSeq !== undefined) demoted.resendOfSeq = steer.resendOfSeq;
  return demoted;
}

function threadPhase(t: ThreadRecord): ThreadPhase {
  const archived = t.info.archived === true;
  if (t.closed) return archived ? 'archiving' : 'closing';
  return archived ? 'archived' : 'live';
}

function isThreadClosed(t: ThreadRecord): boolean {
  return threadPhase(t) !== 'live';
}

async function settleArchivedPicks(t: ThreadRecord): Promise<void> {
  let pending: Promise<void>;
  do {
    pending = t.archivedPicks;
    await pending;
  } while (pending !== t.archivedPicks);
}

function restoreSettingsBeforeResume(t: ThreadRecord): void {
  if (t.settingsBeforeResume === null) return;
  Object.assign(t.info, t.settingsBeforeResume);
  t.settingsBeforeResume = null;
}

function beginLaunch(
  t: ThreadRecord,
  openKind: OpenKind,
  openTimeline: OpenTimeline,
  prepared: LaunchTicket['prepared'],
  cloudMcpCheck: LaunchTicket['cloudMcpCheck'],
  replyBy: number | null = null,
): LaunchTicket {
  const ticket: LaunchTicket = {
    openKind,
    openTimeline,
    settledLog: null,
    prepared,
    cloudMcpCheck,
    harnessMcp: null,
    replyBy,
    installing: false,
    timedOut: false,
  };
  t.launchTicket = ticket;
  return ticket;
}

function suppressedStatusMessage(suppression: {
  readonly kept: boolean;
  readonly closed: boolean;
  readonly reason: ThreadFailureDetail['reason'] | undefined;
}): string {
  if (suppression.kept) {
    return '[acp-threads] status kept: the trigger does not move a thread from its status';
  }
  if (suppression.closed) return '[acp-threads] status suppressed after thread close';
  if (suppression.reason === 'prompt') {
    return '[acp-threads] status suppressed for a prompt whose agent session left the chat';
  }
  return '[acp-threads] status suppressed for a superseded launch';
}

function connectionOf(t: ThreadRecord): AgentConnection | null {
  return t.agent?.conn ?? null;
}

function isSessionNotFound(err: unknown): boolean {
  return err instanceof RequestError && err.code === SESSION_NOT_FOUND;
}

function hasLiveConnection(t: ThreadRecord): boolean {
  const conn = connectionOf(t);
  return conn !== null && !conn.signal.aborted;
}

function previewUnavailable(t: ThreadRecord): boolean {
  return (
    t.agent?.conn instanceof PreviewConnection && (t.agent.conn.visibilityLost || awaitingPerson(t))
  );
}

function hasOpenSession(t: ThreadRecord): boolean {
  return t.agent !== null && t.agent.sessionId !== null && hasLiveConnection(t);
}

function withCurrentQueue(answer: ThreadInfo, t: ThreadRecord): ThreadInfo {
  const { queue: _queueWhenRestarted, ...rest } = answer;
  return t.info.queue === undefined ? rest : { ...rest, queue: t.info.queue };
}

function unsupportedSession(cause: SessionUnsupportedCause, agentName: string): ThreadOpError {
  switch (cause) {
    case 'additional-directories':
      return new ThreadOpError(
        'resume-unsupported',
        'This agent no longer supports additional attachment directories.',
      );
    case 'no-resume-capability':
      return new ThreadOpError(
        'resume-unsupported',
        `${agentName} doesn't support resuming previous sessions`,
      );
  }
}

function ownsLiveChat(t: ThreadRecord, agent: AgentSession): boolean {
  return t.agent === agent && !agent.exited;
}

function agentExited(t: ThreadRecord): boolean {
  return t.agent === null || t.agent.exited;
}

function isCurrentLaunch(t: ThreadRecord, ticket: LaunchTicket): boolean {
  return t.launchTicket === ticket;
}

function ownsLaunchFailure(t: ThreadRecord, ticket: LaunchTicket): boolean {
  return (
    t.launchTicket === ticket || (ticket.timedOut && t.launchTicket === null && !isThreadClosed(t))
  );
}

async function stderrTailDetail(t: ThreadRecord): Promise<string | undefined> {
  const lines = t.stderrTail;
  await t.drainStderr?.();
  const tail = redactDiagnostic(lines.join('\n')).slice(-ACQUISITION_DETAIL_MAX_CHARS);
  return tail === '' ? undefined : tail;
}

function joinMachineDetail({
  primary,
  tail,
}: {
  primary: string | undefined;
  tail: string | undefined;
}): string | undefined {
  if (!primary) return tail?.slice(-ACQUISITION_DETAIL_MAX_CHARS) || undefined;
  if (!tail) return primary.slice(0, ACQUISITION_DETAIL_MAX_CHARS);
  const tailFloor = Math.min(tail.length, 1024);
  const primaryBudget = ACQUISITION_DETAIL_MAX_CHARS - tailFloor - 1;
  const headline =
    primary.length > primaryBudget ? `${primary.slice(0, primaryBudget - 1)}…` : primary;
  const remaining = ACQUISITION_DETAIL_MAX_CHARS - headline.length - 1;
  return `${headline}\n${tail.slice(-remaining)}`;
}

function authMachineDetail(err: unknown, t: ThreadRecord): string | undefined {
  const duringSignIn = t.authStderr === null ? undefined : t.authStderr.join('\n');
  return joinMachineDetail({ primary: agentErrorData(err), tail: duringSignIn });
}

function resumableFromCapabilities(init: InitializeResponse): boolean {
  return savedSessionMethod(init) !== null;
}

const AGENT_WORK_UPDATES: ReadonlySet<SessionUpdate['sessionUpdate']> = new Set([
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
]);

const WRITING_TOOL_KINDS: ReadonlySet<ToolKind> = new Set(['edit', 'delete', 'move']);

type ReportedToolCall = Extract<SessionUpdate, { sessionUpdate: 'tool_call' | 'tool_call_update' }>;

const REPORTED_TOOL_CALL_LIMIT = 256;

function draftsIn({ toolCallId, content }: ToolCallUpdate): AskedDraft[] {
  return (content ?? []).flatMap((item) =>
    item.type === 'diff'
      ? [
          {
            toolCallId,
            path: item.path,
            madeFrom: item.oldText ?? undefined,
            markdown: item.newText,
          },
        ]
      : [],
  );
}

const asDrafted = (text: string) => text.replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');

const REPORTED_TOOL_CALL_WAIT_MS = 1_000;

function mergeToolCallEvidence(
  reported: ToolCallEvidence | undefined,
  current: ToolCallEvidence,
): ToolCallEvidence {
  const reportedMeta = asRecord(reported?._meta);
  const currentMeta = asRecord(current._meta);
  return {
    title: current.title ?? reported?.title ?? null,
    rawInput: current.rawInput ?? reported?.rawInput,
    ...(reportedMeta !== null || currentMeta !== null
      ? { _meta: { ...reportedMeta, ...currentMeta } }
      : {}),
  };
}

function rememberReportedToolCall(
  record: ThreadRecord,
  update: ToolCallEvidence & { readonly toolCallId: string },
): void {
  const merged = mergeToolCallEvidence(record.reportedToolCalls.get(update.toolCallId), update);
  record.reportedToolCalls.delete(update.toolCallId);
  record.reportedToolCalls.set(update.toolCallId, merged);
  if (record.reportedToolCalls.size > REPORTED_TOOL_CALL_LIMIT) {
    const oldest = record.reportedToolCalls.keys().next().value;
    if (oldest !== undefined) record.reportedToolCalls.delete(oldest);
  }
  const waiters = record.toolCallReportWaiters.get(update.toolCallId);
  if (waiters === undefined) return;
  record.toolCallReportWaiters.delete(update.toolCallId);
  for (const wake of waiters) wake();
}

async function reportedToolCall(
  record: ThreadRecord,
  agent: AgentSession,
  toolCall: ToolCallUpdate,
  requestMeta: unknown,
  log: PinoLogger,
): Promise<ToolCallEvidence | undefined> {
  const id = toolCall.toolCallId;
  const known = record.reportedToolCalls.get(id);
  if (known !== undefined) return known;
  if (!isCodexMcpApproval(record.info.agent.id, toolCall, requestMeta)) return known;
  await new Promise<void>((resolve) => {
    const waiters = record.toolCallReportWaiters.get(id) ?? [];
    const wake = () => {
      clearTimeout(timer);
      const remaining = (record.toolCallReportWaiters.get(id) ?? []).filter((w) => w !== wake);
      if (remaining.length > 0) record.toolCallReportWaiters.set(id, remaining);
      else record.toolCallReportWaiters.delete(id);
      resolve();
    };
    const timer = setTimeout(() => {
      if (ownsLiveChat(record, agent)) {
        log.warn(
          { threadId: record.info.threadId, toolCallId: id },
          '[acp-threads] no tool call report arrived for a permission request; deciding it without the reported tool',
        );
      }
      wake();
    }, REPORTED_TOOL_CALL_WAIT_MS);
    timer.unref?.();
    waiters.push(wake);
    record.toolCallReportWaiters.set(id, waiters);
  });
  return record.reportedToolCalls.get(id);
}

function hasSessionAttachments(thread: ThreadRecord): boolean {
  return (
    thread.attachmentDraftId !== undefined ||
    (thread.additionalDirectories?.length ?? 0) > 0 ||
    thread.chatContextDir !== undefined
  );
}

function sessionDiagnosticForLog(
  thread: ThreadRecord,
  detail: string | undefined,
): string | undefined {
  return hasSessionAttachments(thread) ? undefined : detail;
}

function clearStale(
  info: ThreadInfo,
  matches: (item: NonNullable<ThreadInfo['newChatSettingsStale']>[number]) => boolean,
): void {
  if (info.newChatSettingsStale === undefined) return;
  const remaining = info.newChatSettingsStale.filter((item) => !matches(item));
  info.newChatSettingsStale = remaining.length === 0 ? undefined : remaining;
}

function assistantOnly(block: ContentBlock): ContentBlock {
  return { ...block, annotations: { ...block.annotations, audience: ['assistant'] } };
}
