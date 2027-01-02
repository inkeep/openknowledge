import { isCodexLegacyWarningUpdate } from '@inkeep/openknowledge-core/acp/codex-legacy-notice';
import {
  LARGEST_CONTEXT_WINDOW,
  type ResolvedNewChatSettings,
} from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type {
  AttachmentPart,
  ElicitationOutcome,
  QueuedMessage,
  ThreadAttachmentCapabilities,
  ThreadAuthTerminalLaunch,
  ThreadClientFrame,
  ThreadErrorCode,
  ThreadEvent,
  ThreadInfo,
  ThreadInstallFailureReason,
  ThreadRefusalReason,
  ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  firstMessageState,
  isThreadInstallFailureReason,
  isThreadRefusalReason,
  THREAD_DOCUMENT_PATH,
  THREAD_REOPEN_OP_TIMEOUT_MS,
  threadTabState,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  accountKey,
  brainKey,
  type CloudAccountRef,
  homeKey,
  identityOf,
} from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { t } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import type { AgentChatHost } from '@/comments/open-agent-chat';
import { rememberChatValues } from '@/lib/acp/agent-chat-values';
import {
  agentCommandsScope,
  rememberAnnouncedCommands,
  type ThreadInfoUpdate,
  usesNewChatDefault,
} from '@/lib/acp/agent-commands';
import { shownHome, subscribeWindowReportTaken } from '@/lib/acp/agent-host';
import { rememberAgentOffer } from '@/lib/acp/agent-offers';
import { type ChatEntryPoint, chatOpenTimings, clickLeadAt } from '@/lib/acp/chat-open-timing';
import { announceHeldChatsReleased, answerWhichChatsAreHeld } from '@/lib/acp/held-chats';
import { appliedWindowView, subscribeAppliedWindowView } from '@/lib/applied-window-report';
import {
  brainScopeLeaving,
  getBrainScopeLeaveCount,
  getBrainScopeSignal,
  getShownBrain,
  type LocalPageServer,
  type ShownBrain,
  useShownBrain,
} from '@/lib/brain-scope';
import type { BrowserStorageScope } from '@/lib/browser-storage/web-storage';
import { nameLocalBrainSocket } from '@/lib/local-brain-request';
import { hasAccountSessionEnded, subscribeAccountSession } from '@/lib/page-account';
import { usePinnedPlace } from '@/lib/pinned-place';
import { accountWhoseSessionEnds } from '@/lib/storage-scope';
import { toast } from '@/lib/toast';
import { AgentSessionSignalTracker, agentSessionStoppedWaiting } from './agent-session-signals';
import { type ChatAttachmentChannel, chatAttachmentChannel } from './chat-attachment-channel';
import {
  type NewChatSettingsRead,
  newChatSettingsFor,
  newChatSettingsToSend,
} from './held-new-chat-settings';
import { type ChatAgentRef, NewChatDraft } from './new-chat-draft';
import { shownPageAt } from './page-on-screen';
import {
  type PendingAnswers,
  type PendingRequestKind,
  PendingRequests,
  type RequestEnding,
  type RequestRefusal,
} from './pending-requests';
import { unsentFilesOwner } from './restage-attachments';
import { attachmentPathLines } from './thread-attachment-paths';
import {
  type ThreadChannelEvent,
  type ThreadConnectionStatus,
  threadConnectionStatus,
} from './thread-channel-machine';
import { hasThreadDraft } from './thread-draft-staging';
import {
  forgetStoredThreadDraft,
  type ThreadDraftPlace,
  threadDraftPlace,
} from './thread-draft-storage';
import { type ThreadRenderModel, ThreadRenderModelBuilder } from './thread-event-model';
import { threadChannelRunner } from './thread-machine';
import { threadChannelTelemetry } from './thread-machine-telemetry';
import { dropFirstMessage, isFirstMessageHeld } from './unsent-first-message';
import { createWritingPace } from './writing-pace';

interface OpenThreadTab extends ThreadInfo {
  readonly recoveredFrom?: string;
  readonly cameWithItsPlace?: true;
}

export interface ThreadState {
  readonly info: ThreadInfo;
  readonly events: readonly ThreadEvent[];
  readonly lastSeq: number;
  readonly replayThroughSeq: number;
  readonly hasReply?: boolean;
  readonly liveNotices?: readonly Extract<ThreadServerFrame, { op: 'notice' }>[];
  readonly detachedDraft?: true;
  readonly recoveredFrom?: string;
}

function invalidCreatedThreadInfoField(value: unknown): string | null {
  if (typeof value !== 'object' || value === null) return 'info';
  const info = value as Partial<ThreadInfo>;
  if (typeof info.threadId !== 'string' || info.threadId.length === 0) return 'threadId';
  const agent = info.agent;
  if (typeof agent !== 'object' || agent === null) return 'agent';
  if (typeof agent.id !== 'string') return 'agent.id';
  if (typeof agent.name !== 'string') return 'agent.name';
  if (agent.source !== 'custom' && agent.source !== 'registry') return 'agent.source';
  if (typeof info.title !== 'string') return 'title';
  if (typeof info.status !== 'string') return 'status';
  if (typeof info.createdAt !== 'number') return 'createdAt';
  if (typeof info.lastActivityAt !== 'number') return 'lastActivityAt';
  if (typeof info.lastSeq !== 'number') return 'lastSeq';
  return null;
}

function createdThreadIdOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('threadId' in value)) return null;
  return typeof value.threadId === 'string' ? value.threadId : null;
}

const SEQ_GAP_EVENT: ThreadEvent = Object.freeze({
  kind: 'agent_stderr',
  line: '[missing log entry]',
  ts: 0,
});

export function isMissingLogEntry(event: ThreadEvent): boolean {
  return event === SEQ_GAP_EVENT;
}

const CREATE_TIMEOUT_MS = 30_000;
const RESUME_TIMEOUT_MS = THREAD_REOPEN_OP_TIMEOUT_MS;
const RETRY_TIMEOUT_MS = THREAD_REOPEN_OP_TIMEOUT_MS;
const AUTHENTICATE_TIMEOUT_MS = 5 * 60 * 1000 + 30_000;
const CHANNEL_WAIT_MS = 8_000;
const CREATE_REPEAT_MAX_AGE_MS = 5 * 60_000;
const ARCHIVE_TIMEOUT_MS = 15_000;
const QUEUE_EDIT_TIMEOUT_MS = 10_000;
const HELD_TAKE_TIMEOUT_MS = 10_000;
const CONFIGURE_TIMEOUT_MS = 60_000;
const SUBSCRIBE_REPEAT_DELAY_MS = 1_000;

type ErrorFrame = Extract<ThreadServerFrame, { op: 'error' }>;

function refusalReason(frame: ErrorFrame): ThreadRefusalReason | null {
  return frame.code === 'not-ready' && isThreadRefusalReason(frame.reason) ? frame.reason : null;
}

function installFailureReason(frame: ErrorFrame): ThreadInstallFailureReason | null {
  return frame.code === 'install-failed' && isThreadInstallFailureReason(frame.installReason)
    ? frame.installReason
    : null;
}

export function threadInstallFailureOf(err: unknown): ThreadInstallFailureReason | null {
  return err instanceof ThreadCreateError ||
    err instanceof ThreadResumeError ||
    err instanceof ThreadRetryError ||
    err instanceof ThreadAuthenticateError
    ? err.installReason
    : null;
}

export function threadRefusalOf(err: unknown): ThreadRefusalReason | null {
  return err instanceof ThreadResumeError ||
    err instanceof ThreadRetryError ||
    err instanceof ThreadAuthenticateError
    ? err.reason
    : null;
}

export class ThreadCreateError extends Error {
  readonly code: ThreadErrorCode;
  readonly installReason: ThreadInstallFailureReason | null;
  readonly tooLarge: boolean;
  readonly correlated: boolean;
  constructor(
    code: ThreadErrorCode,
    message: string,
    installReason: ThreadInstallFailureReason | null = null,
    tooLarge = false,
    correlated = true,
  ) {
    super(message);
    this.name = 'ThreadCreateError';
    this.code = code;
    this.installReason = installReason;
    this.tooLarge = tooLarge;
    this.correlated = correlated;
  }
}

export class ThreadResumeError extends Error {
  readonly code: ThreadErrorCode | 'timeout';
  readonly reason: ThreadRefusalReason | null;
  readonly installReason: ThreadInstallFailureReason | null;
  constructor(
    code: ThreadErrorCode | 'timeout',
    message: string,
    reason: ThreadRefusalReason | null = null,
    installReason: ThreadInstallFailureReason | null = null,
  ) {
    super(message);
    this.name = 'ThreadResumeError';
    this.code = code;
    this.reason = reason;
    this.installReason = installReason;
  }
}

export class ThreadRetryError extends Error {
  readonly code: ThreadErrorCode | 'timeout';
  readonly reason: ThreadRefusalReason | null;
  readonly installReason: ThreadInstallFailureReason | null;
  constructor(
    code: ThreadErrorCode | 'timeout',
    message: string,
    reason: ThreadRefusalReason | null = null,
    installReason: ThreadInstallFailureReason | null = null,
  ) {
    super(message);
    this.name = 'ThreadRetryError';
    this.code = code;
    this.reason = reason;
    this.installReason = installReason;
  }
}

class ThreadAuthenticateError extends Error {
  readonly code: ThreadErrorCode | 'timeout';
  readonly reason: ThreadRefusalReason | null;
  readonly installReason: ThreadInstallFailureReason | null;
  constructor(
    code: ThreadErrorCode | 'timeout',
    message: string,
    reason: ThreadRefusalReason | null = null,
    installReason: ThreadInstallFailureReason | null = null,
  ) {
    super(message);
    this.name = 'ThreadAuthenticateError';
    this.code = code;
    this.reason = reason;
    this.installReason = installReason;
  }
}

export type ThreadCancelOutcome = 'sent' | 'channel-unavailable';

export type PromptReceipt =
  | { readonly kind: 'accepted' }
  | ({ readonly kind: 'refused'; readonly message: string; readonly tooLarge?: true } & (
      | { readonly code: 'not-ready'; readonly reason: ThreadRefusalReason | null }
      | { readonly code: Exclude<ThreadErrorCode, 'not-ready'>; readonly reason: null }
    ))
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'not-sent' };

export type ThreadChannelUnavailableCode = 'channel-unavailable' | 'channel-dropped';

export class ThreadChannelUnavailableError extends Error {
  readonly code: ThreadChannelUnavailableCode;
  constructor(code: ThreadChannelUnavailableCode = 'channel-unavailable') {
    super(
      code === 'channel-dropped'
        ? 'agent-thread channel closed before the answer arrived'
        : 'agent-thread channel is not connected',
    );
    this.name = 'ThreadChannelUnavailableError';
    this.code = code;
  }
}

const DRAFT_REQUESTS: readonly PendingRequestKind[] = ['create', 'resume', 'message'];
const TURN_REQUESTS: readonly PendingRequestKind[] = ['create', 'resume', 'retry', 'message'];

interface RequestFailures {
  readonly refused: (refusal: RequestRefusal) => Error;
  readonly malformed: (detail: string) => Error;
  readonly timeout: () => Error;
}

function unreadableAnswer(detail: string): Error {
  return new Error(`unreadable answer: ${detail}`);
}

function settle<Answer, Value>(
  resolve: (value: Value) => void,
  reject: (err: Error) => void,
  ending: RequestEnding<Answer>,
  answered: (answer: Answer) => Value,
  failures: RequestFailures,
): void {
  switch (ending.kind) {
    case 'answered':
      resolve(answered(ending.answer));
      return;
    case 'refused':
      reject(failures.refused(ending));
      return;
    case 'malformed':
      reject(failures.malformed(ending.detail));
      return;
    case 'timeout':
      reject(failures.timeout());
      return;
    case 'channel-dropped':
      reject(new ThreadChannelUnavailableError('channel-dropped'));
      return;
    case 'channel-stopped':
      reject(new ThreadChannelUnavailableError());
      return;
    default:
      ending satisfies never;
  }
}

function messageReceipt(ending: RequestEnding<PendingAnswers['message']>): PromptReceipt {
  switch (ending.kind) {
    case 'answered':
      return { kind: 'accepted' };
    case 'refused':
      return ending.code === 'not-ready'
        ? { kind: 'refused', code: ending.code, reason: ending.reason, message: ending.message }
        : {
            kind: 'refused',
            code: ending.code,
            reason: null,
            message: ending.message,
            ...(ending.tooLarge === true ? { tooLarge: true } : {}),
          };
    case 'malformed':
    case 'timeout':
    case 'channel-dropped':
    case 'channel-stopped':
      return { kind: 'unconfirmed' };
    default:
      return ending satisfies never;
  }
}

export class ThreadAttachmentsUnavailableError extends Error {
  constructor() {
    super('chat attachments are unavailable');
    this.name = 'ThreadAttachmentsUnavailableError';
  }
}

export class ThreadLaunchAbandonedError extends Error {
  constructor() {
    super('the chat launch was no longer wanted before it was sent');
    this.name = 'ThreadLaunchAbandonedError';
  }
}

type AttachmentBridge = ChatAttachmentChannel;

interface FolderHold {
  readonly draftId: string | undefined;
  readonly deliveryId: string | undefined;
  readonly refused: boolean;
}

interface CreateInputs {
  readonly attachmentDraftId: string | undefined;
  readonly deliveryId: string | undefined;
  readonly newChatSettings: ResolvedNewChatSettings | undefined;
}

function holdFolder(
  bridge: AttachmentBridge | undefined,
  draftId: string | undefined,
): FolderHold | Promise<FolderHold> {
  if (bridge === undefined || draftId === undefined)
    return { draftId, deliveryId: undefined, refused: false };
  const deliveryId = crypto.randomUUID();
  return bridge
    .dispatch({ kind: 'retain', draftId, deliveryId })
    .catch(() => null)
    .then((retained) => {
      if (retained?.ok === true) return { draftId, deliveryId, refused: false };
      console.warn('[chat-attachments] thread folder unavailable', {
        kind: retained?.ok === false ? retained.reason : 'unavailable',
      });
      return { draftId: undefined, deliveryId: undefined, refused: true };
    });
}

async function releaseFolderHold(
  bridge: AttachmentBridge | undefined,
  { draftId, deliveryId }: Pick<FolderHold, 'draftId' | 'deliveryId'>,
): Promise<void> {
  if (bridge === undefined || draftId === undefined || deliveryId === undefined) return;
  try {
    const released = await bridge.dispatch({ kind: 'release', draftId, deliveryId });
    if (!released.ok) console.warn('[chat-attachments] release unavailable');
  } catch {
    console.warn('[chat-attachments] release unavailable');
  }
}

function createInputsFrom(
  hold: FolderHold,
  settings: ResolvedNewChatSettings | undefined,
  chosenFolder: boolean,
): CreateInputs {
  if (hold.refused && chosenFolder) throw new ThreadAttachmentsUnavailableError();
  return {
    attachmentDraftId: hold.draftId,
    deliveryId: hold.deliveryId,
    newChatSettings: newChatSettingsToSend(settings),
  };
}

export type QueuedEditOutcome = 'applied' | 'already-sent' | 'unconfirmed';

export type RenameOutcome =
  | { readonly kind: 'confirmed'; readonly title: string }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'unknown' };

export type ThreadListStatus = 'loading' | 'loaded' | 'unreachable';

type ArrivalHold = 'arrival' | 'possible-arrival';

type PendingDraftTab = 'preparing' | ArrivalHold;

export class AgentThreadClient {
  private readonly commandsScope: BrowserStorageScope | undefined;
  readonly host: AgentChatHost | undefined;
  private readonly draftsBrain: ShownBrain | null | undefined;

  constructor(
    commandsScope?: BrowserStorageScope,
    host?: AgentChatHost,
    draftsBrain?: ShownBrain | null,
  ) {
    this.commandsScope = commandsScope;
    this.host = host;
    this.draftsBrain = draftsBrain;
  }

  private draftPlaceOf(threadId: string): ThreadDraftPlace | null {
    return threadDraftPlace(
      threadId,
      this.draftsBrain === undefined ? getShownBrain() : this.draftsBrain,
    );
  }

  attachmentChannel(): ChatAttachmentChannel | undefined {
    return chatAttachmentChannel(this.steppedAside ? this.host : undefined);
  }

  readonly newChat: NewChatDraft = new NewChatDraft({
    takesIntents: async () => {
      this.connectNow();
      await this.waitForOpen(CHANNEL_WAIT_MS);
      await this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS);
      return this.attachmentCapabilities()?.earlyStart === true;
    },
    isReady: () => this.handshakeReady(),
    send: (frame) => this.send(frame),
  });
  private url: string | null = null;
  private background = false;
  private steppedAside = false;
  private displayedAside: string | null = null;
  private replacement: 'pending' | 'unavailable' | null = null;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private threads = new Map<string, ThreadState>();
  private listeners = new Set<() => void>();
  private readonly channelTelemetry = threadChannelTelemetry();
  private readonly channel = threadChannelRunner(this.channelTelemetry);
  private readonly pending = new PendingRequests({
    onEnded: (record) => {
      this.channelTelemetry.requestEnded(record);
      if (record.ending === 'timeout' && TURN_REQUESTS.includes(record.request))
        this.draftRepliesAmbiguous = true;
      if (
        record.ending === 'timeout' &&
        this.background &&
        TURN_REQUESTS.includes(record.request) &&
        !this.hasUnfinishedWork()
      )
        this.send({ op: 'list' });
    },
  });
  private openedArchived = new Set<string>();
  private pickedChats: Set<string> | null = null;
  private readonly chatsShownWithTheirPlace = new Set<string>();
  private readonly dismissedDuringCreate = new Set<Set<string>>();
  private readonly subscribedOnSocket = new Set<string>();
  private readonly unansweredSubscribes = new Set<string>();
  private readonly subscribeRepeats = new Map<string, ReturnType<typeof setTimeout> | 'sent'>();
  private readonly archivedReplayOnSocket = new Set<string>();
  private readonly closedOnSocket = new Set<string>();
  private deletedThreadIds: ReadonlySet<string> = new Set();
  private readonly pendingDeletes = new Map<
    string,
    {
      readonly draftPlace: ThreadDraftPlace | null;
      readonly state: ThreadState | undefined;
      readonly callerReports: boolean;
    }
  >();
  private readonly pendingDraftTabs = new Map<string, PendingDraftTab>();
  private readonly abandonedReplacements = new Set<string>();
  private readonly repeatedReplacements = new Map<(info: ThreadInfo) => boolean, ArrivalHold>();
  private lastViewedByThread = new Map<string, number>();
  private reqCounter = 0;
  private version = 0;
  private initialRosterIds: ReadonlySet<string> | null = null;
  private returning = false;
  private rosterCount = 0;
  private latestSendId: string | undefined;
  private draftRepliesAmbiguous = false;
  private unkeyedErrors = 0;
  private readonly namedReceipts = new Set<Promise<PromptReceipt>>();
  private readonly messagesByThread = new Map<string, Promise<void>>();
  private readonly retriesByThread = new Map<string, Promise<void>>();
  private renameTail: Promise<void> = Promise.resolve();
  private sentRename: {
    readonly threadId: string;
    readonly read: (frame: ThreadServerFrame) => void;
    readonly lost: () => void;
  } | null = null;
  private departures = 0;

  markThreadViewed = (threadId: string): void => {
    const state = this.threads.get(threadId);
    if (state === undefined) return;
    if (state.info.status !== 'ready') return;
    const at = state.info.lastActivityAt;
    if (this.lastViewedByThread.get(threadId) === at) return;
    this.lastViewedByThread.set(threadId, at);
    this.bump();
  };

  getThreadUnread = (threadId: string): boolean => {
    const state = this.threads.get(threadId);
    if (state === undefined) return false;
    if (state.info.status !== 'ready') return false;
    const seen = this.lastViewedByThread.get(threadId);
    if (seen === undefined) return false;
    return state.info.lastActivityAt > seen;
  };

  signalIntent(agent: ChatAgentRef): Promise<void> {
    return this.newChat.signal(agent);
  }

  withdrawIntent(): void {
    this.newChat.withdraw();
  }

  stepAside(): void {
    this.withdrawIntent();
    this.steppedAside = true;
  }

  displayAside(threadId: string | null): void {
    this.displayedAside = threadId;
  }

  private toastsAbout(threadId: string | undefined): boolean {
    if (!this.steppedAside && servesTheShownPlace(this)) return true;
    if (this.displayedAside === null) return false;
    return threadId === undefined || threadId === this.displayedAside;
  }

  keepWhileUnfinished(): void {
    this.stepAside();
    this.background = true;
    this.departures += 1;
    for (const id of this.openedArchived) {
      if (this.threads.get(id)?.info.archived === true) this.closeThread(id);
    }
    if (this.replacement !== null || !this.hasUnfinishedWork()) this.setUrl(null);
  }

  private hasUnfinishedWork(): boolean {
    if (this.pending.hasWaiting(TURN_REQUESTS)) return true;
    return this.getThreads().some((info) => {
      const state = threadTabState(info);
      return state === 'working' || state === 'needs-you';
    });
  }

  retireEndpoint(): void {
    if (this.background) {
      this.setUrl(null);
      return;
    }
    if (this.url === null) return;
    this.url = null;
    this.replacement = 'pending';
    this.teardownSocket();
  }

  showAt(url: string | null): void {
    if (this.replacement !== null && this.url === null) {
      this.background = false;
      this.steppedAside = false;
      if (url === null) {
        this.replacement = 'unavailable';
        this.bump();
        return;
      }
      this.replacement = 'pending';
      this.url = url;
      this.connect();
      return;
    }
    const sameAddress = url !== null && url === this.url;
    const returning = this.background && sameAddress;
    const rejoining = this.steppedAside && !this.background && sameAddress;
    this.background = false;
    this.steppedAside = false;
    this.setUrl(url);
    if (rejoining) this.send({ op: 'list' });
    this.returning = returning || this.returning;
    if (returning) {
      for (const [threadId, state] of this.threads) {
        this.threads.set(threadId, {
          ...state,
          replayThroughSeq: Number.POSITIVE_INFINITY,
        });
      }
      this.initialRosterIds = new Set(this.getOpenTabs().map((info) => info.threadId));
      this.bump();
      this.send({ op: 'list' });
    }
  }

  setUrl(url: string | null): void {
    if (url === this.url && !(url === null && this.replacement !== null)) return;
    this.replacement = null;
    this.returning = false;
    this.lastCommentRequestsSupport = false;
    this.teardownSocket();
    this.url = url;
    this.initialRosterIds = null;
    this.threads.clear();
    this.modelBuilders.clear();
    this.signalTrackers.clear();
    this.openedArchived.clear();
    this.pendingDraftTabs.clear();
    this.pendingAssociations.clear();
    this.associationTail = Promise.resolve();
    this.bump();
    this.writingPace = this.startWritingPace();
    if (url !== null) this.connect();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private readonly startedMs = Date.now();
  private lastStopAt = 0;
  private lastCommentRequestsSupport = false;
  getLastStopAt = (): number => this.lastStopAt;

  getDeliversOpenFile = (): boolean => this.attachmentCapabilities()?.projectFiles === true;

  getSupportsCommentRequests = (): boolean =>
    this.attachmentCapabilities()?.commentRequests ?? this.lastCommentRequestsSupport;

  private attachmentCapabilities(): ThreadAttachmentCapabilities | null {
    const channel = this.channel.snapshot();
    return channel.kind === 'ready' ? channel.capabilities : null;
  }

  private handshakeReady(): boolean {
    return this.channel.snapshot().kind === 'ready';
  }

  private channelEvent(event: ThreadChannelEvent): void {
    const before = this.channel.snapshot();
    this.channel.send(event);
    const after = this.channel.snapshot();
    if (after.kind === 'ready') {
      this.lastCommentRequestsSupport = after.capabilities?.commentRequests === true;
    }
    if (after === before) return;
    if (after.kind !== 'ready') this.newChat.channelClosed();
    else if (before.kind !== 'ready') this.newChat.channelReady();
    this.bump();
  }

  private threadsSnapshot: ThreadInfo[] = [];
  private threadsSnapshotVersion = -1;
  getThreads = (): ThreadInfo[] => {
    if (this.threadsSnapshotVersion !== this.version) {
      this.threadsSnapshot = [...this.threads.values()]
        .filter((t) => {
          const held = this.pendingDraftTabs.get(t.info.threadId);
          return held === undefined || held === 'possible-arrival';
        })
        .map((t) => t.info)
        .sort((a, b) => a.createdAt - b.createdAt);
      this.threadsSnapshotVersion = this.version;
    }
    return this.threadsSnapshot;
  };

  private openTabsSnapshot: OpenThreadTab[] = [];
  private openTabsSnapshotVersion = -1;
  getOpenTabs = (): OpenThreadTab[] => {
    if (this.openTabsSnapshotVersion !== this.version) {
      this.openTabsSnapshot = [...this.threads.values()]
        .filter((t) => !this.pendingDraftTabs.has(t.info.threadId))
        .map(({ info, recoveredFrom }) =>
          recoveredFrom === undefined ? info : { ...info, recoveredFrom },
        )
        .map((info) =>
          this.chatsShownWithTheirPlace.has(info.threadId)
            ? { ...info, cameWithItsPlace: true as const }
            : info,
        )
        .filter((info) => info.archived !== true || this.openedArchived.has(info.threadId))
        .filter((info) => this.pickedChats?.has(info.threadId) ?? true)
        .sort((a, b) => a.createdAt - b.createdAt);
      this.openTabsSnapshotVersion = this.version;
    }
    return this.openTabsSnapshot;
  };

  showOnlyPickedChats(picked: Iterable<string>): void {
    this.pickedChats = new Set(picked);
    this.bump();
  }

  showEveryOpenChat(): void {
    if (this.pickedChats === null) return;
    const picked = this.pickedChats;
    this.pickedChats = null;
    for (const threadId of this.threads.keys())
      if (!picked.has(threadId)) this.chatsShownWithTheirPlace.add(threadId);
    this.bump();
  }

  forgetPickedChats(): void {
    this.pickedChats = null;
    this.chatsShownWithTheirPlace.clear();
    this.bump();
  }

  private pick(threadId: string): void {
    if (this.pickedChats === null || this.pickedChats.has(threadId)) return;
    this.pickedChats.add(threadId);
    this.bump();
  }

  getThread = (threadId: string): ThreadState | null => this.threads.get(threadId) ?? null;

  getDeletedThreadIds = (): ReadonlySet<string> => this.deletedThreadIds;

  getInitialRosterThreadIds = (): ReadonlySet<string> | null => this.initialRosterIds;

  getListStatus = (): ThreadListStatus => {
    if (this.initialRosterIds !== null) return 'loaded';
    const channel = this.channel.snapshot();
    return 'failures' in channel && channel.failures > 0 ? 'unreachable' : 'loading';
  };

  private readonly modelBuilders = new Map<string, ThreadRenderModelBuilder>();
  getThreadModel = (threadId: string): ThreadRenderModel | null => {
    const state = this.threads.get(threadId);
    if (state === undefined) return null;
    let builder = this.modelBuilders.get(threadId);
    if (builder === undefined) {
      builder = new ThreadRenderModelBuilder(state.info.agent);
      this.modelBuilders.set(threadId, builder);
    }
    return builder.sync(state.events);
  };

  private readonly signalTrackers = new Map<string, AgentSessionSignalTracker>();
  getThreadStoppedWaiting = (threadId: string): boolean => {
    const state = this.threads.get(threadId);
    if (state === undefined || state.info.archived === true) return false;
    let tracker = this.signalTrackers.get(threadId);
    if (tracker === undefined) {
      tracker = new AgentSessionSignalTracker();
      this.signalTrackers.set(threadId, tracker);
    }
    return agentSessionStoppedWaiting(tracker.sync(state.events));
  };

  getConnectionStatus = (): ThreadConnectionStatus =>
    this.replacement === 'unavailable'
      ? 'closed'
      : this.replacement === 'pending' && this.url === null
        ? 'connecting'
        : threadConnectionStatus(this.channel.snapshot());

  getConnectionGeneration = (): number => this.channel.snapshot().generation;

  getRosterCount = (): number => this.rosterCount;

  getThreadScope = (): string | null => this.url;

  private readonly pendingAssociations = new Map<string, ThreadInfo>();
  private associationTail: Promise<void> = Promise.resolve();

  private async associateAttachments(
    info: ThreadInfo,
    draftId: string,
    restoring = false,
  ): Promise<boolean> {
    const bridge = this.attachmentChannel();
    if (bridge === undefined) return true;
    if (this.background) {
      if (!restoring) this.pendingAssociations.set(draftId, info);
      return false;
    }
    const scope = this.url;
    try {
      const result = await bridge.dispatch({ kind: 'associate', draftId, threadId: info.threadId });
      if (scope !== this.url) return false;
      if (result.ok) {
        this.pendingAssociations.delete(draftId);
        return true;
      }
      if (restoring && !this.pendingAssociations.has(draftId) && result.reason !== 'storage-failed')
        return false;
    } catch {}
    if (scope !== this.url) return false;
    this.pendingAssociations.set(draftId, info);
    console.warn('[chat-attachments] association unavailable');
    return false;
  }

  private createInputs(
    bridge: AttachmentBridge | undefined,
    folder: string | undefined | Promise<string | undefined>,
    settings: NewChatSettingsRead,
    chosenFolder: boolean,
  ): CreateInputs | Promise<CreateInputs> {
    const handshake = this.handshakeReady() ? null : this.waitForHandshake();
    const hold =
      folder instanceof Promise
        ? folder.then((draftId) => holdFolder(bridge, draftId))
        : holdFolder(bridge, folder);
    if (handshake === null && !(hold instanceof Promise) && !(settings instanceof Promise))
      return createInputsFrom(hold, settings, chosenFolder);
    return (async () => {
      try {
        await handshake;
        const held = await hold;
        const read = await settings;
        if (!this.handshakeReady()) {
          this.connectNow();
          await this.waitForHandshake();
        }
        return createInputsFrom(held, read, chosenFolder);
      } catch (error) {
        void Promise.resolve(hold).then((held) => releaseFolderHold(bridge, held));
        throw error;
      }
    })();
  }

  private waitForHandshake(): Promise<void> {
    return this.waitForOpen(CHANNEL_WAIT_MS).then(() =>
      this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS),
    );
  }

  createDraftReplacement(
    source: ThreadInfo,
    attachmentDraftId: string | undefined,
    stillWanted: () => boolean,
    scope: AbortSignal,
  ): Promise<ThreadInfo> {
    const { agent, commentThreadId, configOptions, modes } = source;
    const mode = modes?.currentModeId;
    const largest = source.contextWindow !== undefined;
    const settings: ResolvedNewChatSettings | undefined =
      configOptions == null && !mode && !largest
        ? undefined
        : {
            configOptions: Object.fromEntries(
              (configOptions ?? []).map((option) => [option.id, option.currentValue]),
            ),
            ...(mode ? { mode } : {}),
            ...(largest ? { contextWindow: LARGEST_CONTEXT_WINDOW } : {}),
          };
    return this.createThread(
      {
        agent: { source: agent.source, id: agent.id },
        ...(source.acpPreview ? { acpPreview: true as const } : {}),
        attachmentDraftId,
        commentThreadId,
        newChatSettings: settings,
      },
      (created) => {
        this.pendingDraftTabs.set(created.threadId, 'preparing');
        if (!stillWanted()) this.closeThread(created.threadId);
      },
      { stillWanted, repeatSignal: scope, entryPoint: 'thread-view', holdArrivals: true },
    );
  }

  isUsableReplacement(threadId: string): boolean {
    const state = this.threads.get(threadId);
    return (
      state !== undefined &&
      state.info.archived !== true &&
      !this.abandonedReplacements.has(threadId)
    );
  }

  replaceDraftTab(source: ThreadInfo, created: ThreadInfo): void {
    const replacement = this.threads.get(created.threadId);
    if (replacement === undefined) return;
    this.threads.set(created.threadId, { ...replacement, recoveredFrom: source.threadId });
    this.pendingDraftTabs.delete(created.threadId);
    this.closeThread(source.threadId);
  }

  abandonDraftReplacement(threadId: string): void {
    const state = this.threads.get(threadId);
    this.pendingDraftTabs.delete(threadId);
    if (state?.info.archived !== true) this.abandonedReplacements.add(threadId);
    if (state !== undefined) this.closeThread(threadId);
  }

  private repeatedReplacementHold(info: ThreadInfo): ArrivalHold | undefined {
    let hold: ArrivalHold | undefined;
    for (const [matches, kind] of this.repeatedReplacements) {
      if (!matches(info)) continue;
      if (kind === 'arrival') return kind;
      hold = kind;
    }
    return hold;
  }

  private releaseRepeatedReplacement(matches: (info: ThreadInfo) => boolean): void {
    this.repeatedReplacements.delete(matches);
    let released = false;
    for (const [threadId, kind] of this.pendingDraftTabs) {
      const state = this.threads.get(threadId);
      if (
        kind === 'preparing' ||
        (state !== undefined && this.repeatedReplacementHold(state.info) !== undefined)
      )
        continue;
      this.pendingDraftTabs.delete(threadId);
      released = true;
    }
    if (released) this.bump();
  }

  async createThread(
    params: {
      acpPreview?: true;
      agent: { source: 'registry' | 'custom'; id: string };
      prompt?: string;
      attachments?: readonly AttachmentPart[];
      attachmentDraftId?: string;
      documentPath?: string;
      commentThreadId?: string;
      titleHint?: string;
      newChatSettings?: ResolvedNewChatSettings;
    },
    onCreated?: (info: ThreadInfo) => void,
    options: {
      readonly stillWanted?: () => boolean;
      readonly repeatSignal?: AbortSignal;
      readonly clickedAt?: number;
      readonly entryPoint?: ChatEntryPoint;
      readonly holdArrivals?: boolean;
      readonly waitsForConnection?: boolean;
      readonly claim?: () => boolean;
      readonly onClosedWhileStarting?: () => void;
    } = {},
  ): Promise<ThreadInfo> {
    const requestedAt = performance.now();
    const { clickedAt, entryPoint } = options;
    const bridge = this.attachmentChannel();
    const folder = this.newChat.folderForCreate(params.agent, params.attachmentDraftId);
    this.connectNow();
    const inputs = this.createInputs(
      bridge,
      folder,
      params.newChatSettings ?? newChatSettingsFor(params.agent.id),
      params.attachmentDraftId !== undefined,
    );
    const { attachmentDraftId, deliveryId, newChatSettings } =
      inputs instanceof Promise ? await inputs : inputs;
    const releaseDelivery = (): Promise<void> =>
      releaseFolderHold(bridge, { draftId: attachmentDraftId, deliveryId });
    const wanted = options.stillWanted?.() !== false;
    const ready = this.handshakeReady();
    if (!wanted || !ready || options.claim?.() === false) {
      await releaseDelivery();
      throw wanted && !ready
        ? new ThreadChannelUnavailableError()
        : new ThreadLaunchAbandonedError();
    }
    const submissionId = crypto.randomUUID();
    const capabilities = this.attachmentCapabilities();
    const sentAt = performance.now();
    const firstSend = {
      url: this.url,
      submissionScope:
        capabilities?.repeatRefusedAfterDelete === true ? capabilities.submissionScope : undefined,
      sentAt,
      sentWallMs: Date.now(),
    };
    const dismissed = new Set<string>();
    this.dismissedDuringCreate.add(dismissed);
    let dispatched = false;
    const sendCreate = (): Promise<ThreadInfo> => {
      this.reqCounter += 1;
      const reqId = `create-${this.reqCounter}`;
      const created = new Promise<ThreadInfo>((resolve, reject) => {
        this.pending.open(
          'create',
          { reqId, threadId: null, timeoutMs: CREATE_TIMEOUT_MS },
          (ending) =>
            settle(
              resolve,
              reject,
              ending,
              (info) => {
                chatOpenTimings.track(info.threadId, {
                  agentId: params.agent.id,
                  entryPoint,
                  clickedAt,
                  requestedAt,
                  sentAt,
                });
                try {
                  onCreated?.(info);
                } catch (error) {
                  console.error(
                    '[agent-threads] created-thread callback failed for',
                    info.threadId,
                    error,
                  );
                }
                return info;
              },
              {
                refused: (refusal) =>
                  new ThreadCreateError(
                    refusal.code,
                    refusal.message,
                    refusal.installReason,
                    refusal.tooLarge === true,
                    refusal.uncorrelated !== true,
                  ),
                malformed: (detail) => new Error(`invalid created thread info: ${detail}`),
                timeout: () => new Error('thread creation timed out'),
              },
            ),
        );
      });
      const { documentPath, ...request } = params;
      const sent = this.send({
        op: 'create',
        reqId,
        submissionId,
        ...(clickedAt === undefined
          ? {}
          : { clickLead: clickLeadAt({ clickedAt, requestedAt, sentAt: performance.now() }) }),
        ...request,
        [THREAD_DOCUMENT_PATH]: documentPath,
        ...(attachmentDraftId === undefined ? {} : { attachmentDraftId }),
        newChatSettings,
      });
      dispatched ||= sent;
      return created;
    };
    let refused = false;
    try {
      const info = await sendCreate().catch(async (error: unknown) => {
        const dropped =
          error instanceof ThreadChannelUnavailableError && error.code === 'channel-dropped';
        if (!dropped) throw error;
        const replacement = (listed: ThreadInfo): boolean =>
          listed.agent.id === params.agent.id &&
          listed.agent.source === params.agent.source &&
          listed.commentThreadId === params.commentThreadId &&
          listed.attachmentDraftId === attachmentDraftId;
        if (options.holdArrivals === true)
          this.repeatedReplacements.set(
            replacement,
            attachmentDraftId === undefined ? 'possible-arrival' : 'arrival',
          );
        try {
          if (!(await this.canRepeatCreate(firstSend, options))) throw error;
          const sentBefore = this.latestSendId;
          const repeated = sendCreate();
          if (this.latestSendId !== sentBefore) this.takeNoGuessedRefusalForLatestSend();
          return await repeated.catch((unanswered: unknown) => {
            if (unanswered instanceof ThreadCreateError && unanswered.correlated) {
              if (unanswered.code === 'unknown-thread') this.send({ op: 'list' });
              throw unanswered;
            }
            console.warn('[agent-threads] repeated create has no answer from the host', {
              kind: repeatWithNoAnswerKind(unanswered),
            });
            throw error;
          });
        } finally {
          if (options.holdArrivals === true) this.releaseRepeatedReplacement(replacement);
        }
      });
      if (info.archived === true && !dismissed.has(info.threadId)) {
        if (this.hostOmitsHistoryOf(info.threadId)) {
          this.openArchivedThread(info.threadId);
        } else {
          this.openedArchived.add(info.threadId);
          this.bump();
        }
      }
      if (bridge !== undefined && attachmentDraftId !== undefined) {
        await this.associateAttachments(info, attachmentDraftId);
      }
      if (dismissed.has(info.threadId)) options.onClosedWhileStarting?.();
      return info;
    } catch (error) {
      refused = error instanceof ThreadCreateError;
      if (!dispatched && error instanceof ThreadCreateError && !error.correlated)
        throw new ThreadCreateError(error.code, error.message, error.installReason, error.tooLarge);
      if (
        dispatched &&
        error instanceof ThreadChannelUnavailableError &&
        error.code === 'channel-unavailable'
      )
        throw new ThreadChannelUnavailableError('channel-dropped');
      throw error;
    } finally {
      this.dismissedDuringCreate.delete(dismissed);
      if (!dispatched || refused) await releaseDelivery();
    }
  }

  private forgetSocketState(): void {
    this.latestSendId = undefined;
    this.draftRepliesAmbiguous = false;
    this.sentRename?.lost();
    this.subscribedOnSocket.clear();
    this.unansweredSubscribes.clear();
    for (const threadId of this.subscribeRepeats.keys()) this.forgetSubscribeRepeat(threadId);
    this.archivedReplayOnSocket.clear();
    this.closedOnSocket.clear();
  }

  private takeNoGuessedRefusalForLatestSend(): void {
    this.latestSendId = undefined;
  }

  private hostOmitsHistoryOf(threadId: string): boolean {
    return this.subscribedOnSocket.has(threadId) && !this.archivedReplayOnSocket.has(threadId);
  }

  private async canRepeatCreate(
    first: {
      readonly url: string | null;
      readonly submissionScope: string | undefined;
      readonly sentAt: number;
      readonly sentWallMs: number;
    },
    intent: {
      readonly stillWanted?: () => boolean;
      readonly repeatSignal?: AbortSignal;
      readonly waitsForConnection?: boolean;
    },
  ): Promise<boolean> {
    if (first.submissionScope === undefined) return false;
    this.connectNow();
    const waitMs = intent.waitsForConnection ? undefined : CHANNEL_WAIT_MS;
    try {
      await this.waitForOpen(waitMs, intent.repeatSignal);
      await this.waitUntil(() => this.handshakeReady(), waitMs, intent.repeatSignal);
    } catch {
      return false;
    }
    const ageMs = Math.max(Date.now() - first.sentWallMs, performance.now() - first.sentAt);
    return (
      this.url === first.url &&
      this.attachmentCapabilities()?.submissionScope === first.submissionScope &&
      !this.background &&
      servesTheShownPlace(this) &&
      intent.stillWanted?.() !== false &&
      intent.repeatSignal?.aborted !== true &&
      ageMs <= CREATE_REPEAT_MAX_AGE_MS
    );
  }

  async listThreads(): Promise<ThreadInfo[]> {
    this.connectNow();
    await this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS);
    return this.getThreads();
  }

  async refreshThreads(): Promise<ThreadInfo[]> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    const before = this.rosterCount;
    this.send({ op: 'list' });
    await this.waitUntil(() => this.rosterCount > before, CHANNEL_WAIT_MS);
    return this.getThreads();
  }

  prompt(threadId: string, content: string, attachments?: readonly AttachmentPart[]): void {
    const trimmed = content.trim();
    const hasAttachments = attachments !== undefined && attachments.length > 0;
    if (trimmed === '' && !hasAttachments) return;
    this.reqCounter += 1;
    this.send({
      op: 'prompt',
      threadId,
      reqId: `prompt-${this.reqCounter}`,
      content: trimmed,
      ...(hasAttachments ? { attachments } : {}),
    });
  }

  promptAndConfirm(
    threadId: string,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
    resendOfSeq?: number,
    claim?: () => boolean,
  ): Promise<PromptReceipt> {
    return this.confirmMessage(
      'prompt',
      threadId,
      content,
      attachments,
      shownAs,
      resendOfSeq,
      claim,
    );
  }

  steerAndConfirm(
    threadId: string,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
  ): Promise<PromptReceipt> {
    return this.confirmMessage('steer', threadId, content, attachments, shownAs);
  }

  private confirmMessage(
    op: 'prompt' | 'steer',
    threadId: string,
    content: string,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
    resendOfSeq?: number,
    claim?: () => boolean,
  ): Promise<PromptReceipt> {
    return this.queueTurn<PromptReceipt>(
      'message',
      threadId,
      (stillHere) =>
        this.messageAndConfirm(
          op,
          threadId,
          content,
          stillHere,
          attachments,
          shownAs,
          resendOfSeq,
          claim,
        ),
      () => ({ kind: 'not-sent' }),
    );
  }

  private queueTurn<Result>(
    kind: 'message' | 'retry',
    threadId: string,
    dispatch: (stillHere: () => boolean) => Promise<Result>,
    cancelled: () => Result | Promise<Result>,
  ): Promise<Result> {
    const followsShownBrain = !heldClients.has(this);
    if (followsShownBrain && brainScopeLeaving()) return Promise.resolve(cancelled());
    const scope = this.url;
    const departures = this.departures;
    const brainSignal = getBrainScopeSignal();
    const leaves = getBrainScopeLeaveCount();
    const generation =
      this.attachmentCapabilities()?.sendAcknowledgements === true
        ? this.getConnectionGeneration()
        : null;
    const stillHere = (): boolean =>
      scope === this.url &&
      departures === this.departures &&
      (generation === null ||
        (generation === this.getConnectionGeneration() &&
          this.attachmentCapabilities()?.sendAcknowledgements === true)) &&
      (!followsShownBrain ||
        (!brainSignal.aborted && leaves === getBrainScopeLeaveCount() && !brainScopeLeaving()));
    const queue = kind === 'message' ? this.messagesByThread : this.retriesByThread;
    const serial = kind === 'message' && generation === null;
    let before: Promise<unknown> = this.messagesByThread.get(threadId) ?? Promise.resolve();
    if (kind === 'message') {
      const retry = this.retriesByThread.get(threadId);
      if (serial) before = Promise.all([...this.messagesByThread.values(), retry]);
      else if (retry !== undefined) before = Promise.all([before, retry]);
    }
    const pending = before.then(() => (stillHere() ? dispatch(stillHere) : cancelled()));
    const release = (): void => {
      if (queue.get(threadId) === settled) queue.delete(threadId);
    };
    const settled = pending.then(release, release);
    queue.set(threadId, settled);
    return pending;
  }

  private async messageAndConfirm(
    op: 'prompt' | 'steer',
    threadId: string,
    content: string,
    stillHere: () => boolean,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
    resendOfSeq?: number,
    claim?: () => boolean,
  ): Promise<PromptReceipt> {
    this.connectNow();
    try {
      await this.waitForOpen(CHANNEL_WAIT_MS);
      await this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS);
    } catch {
      return { kind: 'not-sent' };
    }
    const generation = this.getConnectionGeneration();
    while (
      this.attachmentCapabilities()?.sendAcknowledgements !== true &&
      this.namedReceipts.size > 0
    ) {
      await Promise.all(this.namedReceipts);
    }
    if (!stillHere() || generation !== this.getConnectionGeneration() || !this.handshakeReady())
      return { kind: 'not-sent' };
    if (claim?.() === false) return { kind: 'not-sent' };
    this.reqCounter += 1;
    const reqId = `${op}-${this.reqCounter}`;
    const hasAttachments = attachments !== undefined && attachments.length > 0;
    const overlaps = this.pending.hasWaiting(TURN_REQUESTS);
    const receipt = new Promise<PromptReceipt>((resolve) => {
      this.pending.open('message', { reqId, threadId, timeoutMs: CHANNEL_WAIT_MS }, (ending) =>
        resolve(messageReceipt(ending)),
      );
    });
    const acknowledgements = this.attachmentCapabilities()?.sendAcknowledgements === true;
    const unkeyedErrors = this.unkeyedErrors;
    const sent = this.send({
      op,
      threadId,
      reqId,
      content: content.trim(),
      ...(shownAs === undefined ? {} : { shownAs }),
      ...(hasAttachments ? { attachments } : {}),
      ...(resendOfSeq === undefined ? {} : { resendOfSeq }),
    });
    if (sent && overlaps) this.draftRepliesAmbiguous = true;
    if (sent && acknowledgements) {
      this.namedReceipts.add(receipt);
      void receipt.then(() => this.namedReceipts.delete(receipt));
    }
    if (sent && !acknowledgements) {
      const before = this.rosterCount;
      this.send({ op: 'list' });
      this.waitUntil(() => this.rosterCount > before, CHANNEL_WAIT_MS).then(
        () => {
          if (unkeyedErrors === this.unkeyedErrors) this.pending.answer('message', reqId, null);
          else this.pending.reject('message', reqId, 'unidentified refusal before roster');
        },
        () => {},
      );
    }
    return receipt;
  }

  steer(threadId: string, content: string, attachments?: readonly AttachmentPart[]): void {
    const trimmed = content.trim();
    const hasAttachments = attachments !== undefined && attachments.length > 0;
    if (trimmed === '' && !hasAttachments) return;
    this.reqCounter += 1;
    this.send({
      op: 'steer',
      threadId,
      reqId: `steer-${this.reqCounter}`,
      content: trimmed,
      ...(hasAttachments ? { attachments } : {}),
    });
  }

  editQueued(threadId: string, id: string, content: string): Promise<QueuedEditOutcome> {
    const trimmed = content.trim();
    if (trimmed === '') return Promise.resolve('applied');
    this.reqCounter += 1;
    const reqId = `queue-edit-${this.reqCounter}`;
    const promise = new Promise<QueuedEditOutcome>((resolve) => {
      this.pending.open(
        'queue-edit',
        { reqId, threadId, timeoutMs: QUEUE_EDIT_TIMEOUT_MS },
        (ending) => {
          if (ending.kind === 'answered') resolve('applied');
          else if (ending.kind === 'refused' && ending.code === 'not-ready')
            resolve('already-sent');
          else resolve('unconfirmed');
        },
      );
    });
    this.send({ op: 'queue_edit', threadId, id, content: trimmed, reqId });
    return promise;
  }

  takeHeldAfterUpdate(
    threadId: string,
    stage: (messages: readonly QueuedMessage[]) => void,
  ): Promise<boolean> {
    this.reqCounter += 1;
    const reqId = `held-take-${this.reqCounter}`;
    if (!this.send({ op: 'held_take', threadId, reqId })) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      this.pending.open(
        'held-take',
        { reqId, threadId, timeoutMs: HELD_TAKE_TIMEOUT_MS },
        (ending) => {
          if (ending.kind !== 'answered' || !this.isChatOpen(threadId)) {
            resolve(false);
            return;
          }
          if (ending.answer.length > 0) {
            stage(ending.answer);
            this.send({ op: 'held_staged', threadId, reqId });
          }
          resolve(true);
        },
      );
    });
  }

  holdQueued(threadId: string, id: string, held: boolean, pause?: 'edit'): void {
    this.send(
      pause === undefined
        ? { op: 'queue_hold', threadId, id, held }
        : { op: 'queue_hold', threadId, id, held, pause },
    );
  }

  removeQueued(threadId: string, id: string): void {
    this.send({ op: 'queue_remove', threadId, id });
  }

  sendQueuedNow(threadId: string, id: string): void {
    this.send({ op: 'queue_send_now', threadId, id });
  }

  respondPermission(
    threadId: string,
    requestId: string,
    outcome: { kind: 'selected'; optionId: string } | { kind: 'cancelled' },
  ): boolean {
    return this.send({ op: 'permission_response', threadId, requestId, outcome });
  }

  respondElicitation(threadId: string, requestId: string, outcome: ElicitationOutcome): boolean {
    return this.send({ op: 'elicitation_response', threadId, requestId, outcome });
  }

  respondBinaryConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): boolean {
    return this.send({ op: 'binary_consent_response', threadId, requestId, outcome });
  }

  respondRuntimeConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): boolean {
    return this.send({ op: 'runtime_consent_response', threadId, requestId, outcome });
  }

  respondPiBridgeConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): boolean {
    return this.send({ op: 'pi_bridge_consent_response', threadId, requestId, outcome });
  }

  respondProjectTrustConsent(
    threadId: string,
    requestId: string,
    outcome: { kind: 'granted' } | { kind: 'declined' },
  ): boolean {
    return this.send({ op: 'project_trust_consent_response', threadId, requestId, outcome });
  }

  cancel(threadId: string): ThreadCancelOutcome {
    if (this.send({ op: 'cancel', threadId })) return 'sent';
    this.connectNow();
    return 'channel-unavailable';
  }

  setMode(threadId: string, modeId: string): Promise<boolean> {
    return this.configure(threadId, (reqId) => ({ op: 'set_mode', threadId, modeId, reqId }));
  }

  renameThread(threadId: string, title: string): void {
    const trimmed = title.trim();
    if (trimmed === '') return;
    this.send({ op: 'rename', threadId, title: trimmed });
  }

  setConfigOption(threadId: string, configId: string, value: string | boolean): Promise<boolean> {
    return this.configure(threadId, (reqId) => ({
      op: 'set_config_option',
      threadId,
      configId,
      value,
      reqId,
    }));
  }

  private configure(
    threadId: string,
    frame: (reqId: string) => ThreadClientFrame,
  ): Promise<boolean> {
    this.reqCounter += 1;
    const reqId = `configure-${this.reqCounter}`;
    const answered = new Promise<boolean>((resolve) => {
      this.pending.open(
        'configure',
        { reqId, threadId, timeoutMs: CONFIGURE_TIMEOUT_MS },
        (ending) => {
          if (ending.kind === 'refused' && this.toastsAbout(threadId)) {
            toast.show({ title: t`Setting not changed: ${ending.message}`, tone: 'error' });
          }
          resolve(ending.kind === 'answered' && ending.answer);
        },
      );
    });
    this.send(frame(reqId));
    return answered;
  }

  private isChatOpen(threadId: string): boolean {
    const info = this.threads.get(threadId)?.info;
    return info !== undefined && (info.archived !== true || this.openedArchived.has(threadId));
  }

  closeThread(threadId: string): void {
    for (const dismissed of this.dismissedDuringCreate) dismissed.add(threadId);
    const state = this.threads.get(threadId);
    if (this.pendingDraftTabs.delete(threadId) && state?.info.archived !== true)
      this.abandonedReplacements.add(threadId);
    if (state?.info.archived === true) {
      this.send({ op: 'unsubscribe', threadId });
      this.openedArchived.delete(threadId);
      this.modelBuilders.delete(threadId);
      this.threads.set(threadId, {
        info: state.info,
        events: [],
        lastSeq: -1,
        replayThroughSeq: Number.POSITIVE_INFINITY,
      });
      this.bump();
      return;
    }
    if (!state?.detachedDraft) this.send({ op: 'close', threadId });
    this.openedArchived.delete(threadId);
    this.modelBuilders.delete(threadId);
    this.signalTrackers.delete(threadId);
    if (this.threads.delete(threadId)) this.bump();
  }

  async archiveThread(threadId: string): Promise<void> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    const before = this.rosterCount;
    this.closeThread(threadId);
    await this.waitUntil(() => {
      const state = this.threads.get(threadId);
      return state === undefined ? this.rosterCount > before : state.info.archived === true;
    }, ARCHIVE_TIMEOUT_MS);
  }

  openChat(threadId: string, clickedAt?: number): void {
    this.pick(threadId);
    this.openArchivedThread(threadId, clickedAt);
  }

  openArchivedThread(threadId: string, clickedAt?: number): void {
    const state = this.threads.get(threadId);
    if (state === undefined || state.info.archived !== true) return;
    if (this.openedArchived.has(threadId)) return;
    this.openedArchived.add(threadId);
    if (clickedAt !== undefined) {
      const sentAt = performance.now();
      chatOpenTimings.track(threadId, {
        agentId: state.info.agent.id,
        entryPoint: 'saved-chat',
        clickedAt,
        requestedAt: sentAt,
        sentAt,
      });
    }
    this.send({ op: 'subscribe', threadId, sinceSeq: state.lastSeq + 1 });
    this.bump();
  }

  deleteThread(threadId: string, callerReports = false): boolean {
    if (this.replacement !== null || !this.send({ op: 'delete', threadId })) return false;
    this.pendingDeletes.set(threadId, {
      draftPlace: this.draftPlaceOf(threadId),
      state: this.threads.get(threadId),
      callerReports,
    });
    this.deletedThreadIds = new Set([...this.deletedThreadIds, threadId]);
    dropFirstMessage(threadId);
    this.openedArchived.delete(threadId);
    this.modelBuilders.delete(threadId);
    this.signalTrackers.delete(threadId);
    this.lastViewedByThread.delete(threadId);
    this.threads.delete(threadId);
    this.bump();
    return true;
  }

  private forgetSubscribeRepeat(threadId: string): void {
    const repeat = this.subscribeRepeats.get(threadId);
    if (repeat !== 'sent') clearTimeout(repeat);
    this.subscribeRepeats.delete(threadId);
  }

  private repeatFailedSubscribe(threadId: string): void {
    const repeat = this.subscribeRepeats.get(threadId);
    if (repeat === 'sent') {
      this.subscribeRepeats.delete(threadId);
      this.sayHistoryUnread(
        threadId,
        t`Chat history could not be loaded. Close this chat's tab, then open the chat again from Chat history.`,
      );
    }
    if (repeat !== undefined) return;
    const timer = setTimeout(() => {
      this.subscribeRepeats.delete(threadId);
      const state = this.threads.get(threadId);
      if (
        state !== undefined &&
        this.subscribedOnSocket.has(threadId) &&
        this.send({ op: 'subscribe', threadId, sinceSeq: state.lastSeq + 1 })
      )
        this.subscribeRepeats.set(threadId, 'sent');
    }, SUBSCRIBE_REPEAT_DELAY_MS);
    this.subscribeRepeats.set(threadId, timer);
  }

  private sayHistoryUnread(threadId: string, title: string): void {
    if (this.toastsAbout(threadId)) toast.show({ title, tone: 'error' });
  }

  private keepRefusedDelete(threadId: string): void {
    const refused = this.pendingDeletes.get(threadId);
    if (refused === undefined) return;
    this.pendingDeletes.delete(threadId);
    this.deletedThreadIds = this.deletedThreadIds.difference(new Set([threadId]));
    if (refused.state !== undefined && !this.threads.has(threadId))
      this.threads.set(threadId, refused.state);
    this.bump();
    if (!refused.callerReports && this.toastsAbout(threadId))
      toast.show({
        title: t`Couldn't delete the chat. Try again.`,
        tone: 'error',
        scope: 'brain',
      });
  }

  private async waitForRoster(): Promise<void> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    await this.waitUntil(
      () => this.initialRosterIds !== null && this.replacement === null,
      CHANNEL_WAIT_MS,
    );
  }

  renameThreadAndConfirm(threadId: string, title: string): Promise<RenameOutcome> {
    const outcome = this.renameTail.then(() => this.renameAndReadAnswer(threadId, title));
    this.renameTail = outcome.then(() => {});
    return outcome;
  }

  private async renameAndReadAnswer(threadId: string, title: string): Promise<RenameOutcome> {
    try {
      await this.waitForRoster();
      if (!this.threads.has(threadId)) await this.refreshThreads();
      await this.waitUntil(() => !this.unansweredSubscribes.has(threadId), CHANNEL_WAIT_MS);
    } catch (error) {
      return { kind: 'refused', reason: String(error) };
    }
    const state = this.threads.get(threadId);
    if (state === undefined) return { kind: 'refused', reason: 'the chat is gone' };
    const subscribed = state.info.archived !== true || this.subscribedOnSocket.has(threadId);
    const answer = subscribed ? 'subscribed' : 'info';
    const { promise, resolve } = Promise.withResolvers<RenameOutcome>();
    const lost = () => resolve({ kind: 'unknown' });
    if (!this.send({ op: 'rename', threadId, title: title.trim() }))
      return { kind: 'refused', reason: 'the name was not sent' };
    this.sentRename = {
      threadId,
      lost,
      read: (frame) => {
        if (frame.op === answer && frame.info.threadId === threadId)
          resolve({ kind: 'confirmed', title: frame.info.title });
        else if (frame.op === 'error' && frame.reqId === undefined && frame.threadId === threadId)
          resolve(
            frame.code === 'internal'
              ? { kind: 'unknown' }
              : { kind: 'refused', reason: frame.message },
          );
      },
    };
    const timer = setTimeout(lost, ARCHIVE_TIMEOUT_MS);
    if (subscribed && !this.send({ op: 'subscribe', threadId, sinceSeq: state.lastSeq + 1 }))
      lost();
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      this.sentRename = null;
    }
  }

  async deleteThreadAndConfirm(threadId: string): Promise<void> {
    await this.waitForRoster();
    const before = this.rosterCount;
    if (!this.deleteThread(threadId, true)) throw new ThreadChannelUnavailableError();
    const refused = () => !this.deletedThreadIds.has(threadId);
    await this.waitUntil(
      () => refused() || (this.rosterCount > before && !this.threads.has(threadId)),
      ARCHIVE_TIMEOUT_MS,
    );
    if (refused()) throw new Error('The brain refused to delete the chat');
  }

  async resumeThread(
    threadId: string,
    prompt?: string,
    attachments?: readonly AttachmentPart[],
    clickedAt?: number,
    shownAs?: string,
  ): Promise<ThreadInfo> {
    const requestedAt = performance.now();
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    await this.waitUntil(() => this.handshakeReady(), CHANNEL_WAIT_MS);
    this.reqCounter += 1;
    const reqId = `resume-${this.reqCounter}`;
    const sentAt = performance.now();
    const promise = new Promise<ThreadInfo>((resolve, reject) => {
      this.pending.open('resume', { reqId, threadId, timeoutMs: RESUME_TIMEOUT_MS }, (ending) =>
        settle(
          resolve,
          reject,
          ending,
          (info) => {
            chatOpenTimings.track(info.threadId, {
              agentId: info.agent.id,
              entryPoint: 'resume',
              clickedAt,
              requestedAt,
              sentAt,
              waitsForPaint: false,
            });
            return info;
          },
          {
            refused: (refusal) =>
              new ThreadResumeError(
                refusal.code,
                refusal.message,
                refusal.reason,
                refusal.installReason,
              ),
            malformed: unreadableAnswer,
            timeout: () => new ThreadResumeError('timeout', 'resume timed out'),
          },
        ),
      );
    });
    if (!this.openedArchived.has(threadId)) this.send({ op: 'unsubscribe', threadId });
    this.send({
      op: 'resume',
      threadId,
      reqId,
      ...(clickedAt === undefined
        ? {}
        : { clickLead: clickLeadAt({ clickedAt, requestedAt, sentAt }) }),
      prompt,
      ...(shownAs === undefined ? {} : { shownAs }),
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
    });
    return promise;
  }

  retryThread(threadId: string): Promise<ThreadInfo> {
    return this.queueTurn(
      'retry',
      threadId,
      (stillHere) => this.sendRetry(threadId, stillHere),
      () => Promise.reject(new ThreadChannelUnavailableError()),
    );
  }

  private async sendRetry(threadId: string, stillHere: () => boolean): Promise<ThreadInfo> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    if (!stillHere()) throw new ThreadChannelUnavailableError();
    this.reqCounter += 1;
    const reqId = `retry-${this.reqCounter}`;
    const promise = new Promise<ThreadInfo>((resolve, reject) => {
      this.pending.open('retry', { reqId, threadId, timeoutMs: RETRY_TIMEOUT_MS }, (ending) =>
        settle(resolve, reject, ending, (info) => info, {
          refused: (refusal) =>
            new ThreadRetryError(
              refusal.code,
              refusal.message,
              refusal.reason,
              refusal.installReason,
            ),
          malformed: unreadableAnswer,
          timeout: () => new ThreadRetryError('timeout', 'retry timed out'),
        }),
      );
    });
    this.send({ op: 'retry', threadId, reqId });
    return promise;
  }

  async terminalAuthLaunch(threadId: string, methodId: string): Promise<ThreadAuthTerminalLaunch> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    this.reqCounter += 1;
    const reqId = `terminal-auth-${this.reqCounter}`;
    const promise = new Promise<ThreadAuthTerminalLaunch>((resolve, reject) => {
      this.pending.open(
        'terminal-auth',
        { reqId, threadId, timeoutMs: RETRY_TIMEOUT_MS },
        (ending) =>
          settle(resolve, reject, ending, (launch) => launch, {
            refused: (refusal) => new Error(refusal.message),
            malformed: unreadableAnswer,
            timeout: () => new Error('the sign-in terminal request timed out'),
          }),
      );
    });
    this.send({ op: 'terminal_auth_launch', threadId, reqId, methodId });
    return promise;
  }

  async authenticateThread(threadId: string, methodId: string): Promise<ThreadInfo> {
    this.connectNow();
    await this.waitForOpen(CHANNEL_WAIT_MS);
    this.reqCounter += 1;
    const reqId = `authenticate-${this.reqCounter}`;
    const promise = new Promise<ThreadInfo>((resolve, reject) => {
      this.pending.open(
        'authenticate',
        { reqId, threadId, timeoutMs: AUTHENTICATE_TIMEOUT_MS },
        (ending) =>
          settle(resolve, reject, ending, (info) => info, {
            refused: (refusal) =>
              new ThreadAuthenticateError(
                refusal.code,
                refusal.message,
                refusal.reason,
                refusal.installReason,
              ),
            malformed: unreadableAnswer,
            timeout: () => new ThreadAuthenticateError('timeout', 'sign-in timed out'),
          }),
      );
    });
    this.send({ op: 'authenticate', threadId, reqId, methodId });
    return promise;
  }

  private connectNow(): void {
    if (this.url === null || this.ws !== null) return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.connect(true);
  }

  private waitForOpen(timeoutMs: number | undefined, stop?: AbortSignal): Promise<void> {
    return this.waitUntil(
      () => this.ws !== null && this.ws.readyState === WebSocket.OPEN,
      timeoutMs,
      stop,
    );
  }

  private waitUntil(
    reached: () => boolean,
    timeoutMs: number | undefined,
    stop?: AbortSignal,
  ): Promise<void> {
    if (reached()) return Promise.resolve();
    if (stop?.aborted === true) return Promise.reject(new ThreadChannelUnavailableError());
    return new Promise((resolve, reject) => {
      const giveUp = () => settle(false);
      const settle = (ok: boolean) => {
        clearTimeout(timer);
        unsubscribe();
        stop?.removeEventListener('abort', giveUp);
        if (ok) resolve();
        else reject(new ThreadChannelUnavailableError());
      };
      const unsubscribe = this.subscribe(() => {
        if (reached()) settle(true);
      });
      const timer = timeoutMs === undefined ? undefined : setTimeout(giveUp, timeoutMs);
      stop?.addEventListener('abort', giveUp, { once: true });
    });
  }

  private connect(hurried = false): void {
    if (this.url === null) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      this.channelEvent({ kind: 'socket-failed' });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.channelEvent({ kind: 'socket-created', hurried });
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.channelEvent({ kind: 'socket-opened' });
      this.send({ op: 'list' });
      if (this.replacement !== null) return;
      for (const [threadId, state] of this.threads) {
        if (
          state.detachedDraft ||
          (state.info.archived === true && !this.openedArchived.has(threadId))
        )
          continue;
        this.send({ op: 'subscribe', threadId, sinceSeq: state.lastSeq + 1 });
      }
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return;
      if (typeof event.data !== 'string') return;
      this.receiveServerFrame(event.data);
    };
    ws.onclose = (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (event?.code === 1009 && !this.draftRepliesAmbiguous)
        this.pending.refuseAll(
          {
            code: 'bad-frame',
            message: t`Message too large. Your draft was kept. Remove some content or attachments and try again.`,
            reason: null,
            installReason: null,
            uncorrelated: true,
          },
          DRAFT_REQUESTS,
        );
      this.forgetSocketState();
      this.pending.closeAll('channel-dropped');
      this.channelEvent({ kind: 'socket-closed' });
      this.scheduleReconnect();
    };
    ws.onerror = () => {};
  }

  private teardownSocket(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.pending.closeAll('channel-stopped');
    const ws = this.ws;
    this.ws = null;
    this.forgetSocketState();
    if (ws !== null) {
      try {
        ws.close();
      } catch {}
    }
    this.channelEvent({ kind: 'stopped' });
  }

  private scheduleReconnect(): void {
    const channel = this.channel.snapshot();
    if (this.url === null || this.reconnectTimer !== null) return;
    if (channel.kind !== 'waiting-to-reconnect') return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, channel.delayMs);
  }

  private send(frame: ThreadClientFrame): boolean {
    const reqId = 'reqId' in frame ? frame.reqId : undefined;
    const carriesDraft =
      frame.op === 'create' ||
      frame.op === 'prompt' ||
      frame.op === 'steer' ||
      frame.op === 'resume';
    let outgoing = frame;
    if (carriesDraft && frame.attachments !== undefined) {
      const brainFiles = this.attachmentCapabilities()?.projectFiles === true;
      const supportsOutOfBandRefs = this.attachmentCapabilities()?.commentRequests === true;
      const fallbackRefLines: string[] = [];
      const parts = frame.attachments.flatMap((part): AttachmentPart[] => {
        if (
          !supportsOutOfBandRefs &&
          (part.kind === 'project-file' || part.kind === 'folder') &&
          part.refIndex !== undefined
        ) {
          const refLabel = part.kind === 'folder' ? 'Attached folder' : 'Attached file';
          fallbackRefLines.push(`${refLabel} [${part.refIndex}]: ${part.path}`);
        }
        if (!brainFiles && part.kind === 'project-file') {
          return part.open === true ? [] : [{ kind: 'file', path: part.path, name: part.name }];
        }
        if (
          !supportsOutOfBandRefs &&
          (part.kind === 'project-file' || part.kind === 'folder') &&
          part.refIndex !== undefined
        ) {
          const { refIndex: _, ...plainPart } = part;
          return [plainPart];
        }
        return [part];
      });
      const fallbackRefMarker = fallbackRefLines.join('\n');
      if (this.attachmentCapabilities()?.pathOnly !== true) {
        const attachments = parts.filter((part) => part.kind !== 'path');
        const marker = [attachmentPathLines(parts), fallbackRefMarker].filter(Boolean).join('\n\n');
        if (frame.op === 'prompt' || frame.op === 'steer') {
          outgoing = {
            ...frame,
            content: [frame.content, marker].filter(Boolean).join('\n\n'),
            attachments,
          };
        } else {
          outgoing = {
            ...frame,
            prompt: [frame.prompt, marker].filter(Boolean).join('\n\n'),
            attachments,
          };
        }
      } else if (!brainFiles || fallbackRefMarker !== '') {
        if (frame.op === 'prompt' || frame.op === 'steer') {
          outgoing = {
            ...frame,
            content: [frame.content, fallbackRefMarker].filter(Boolean).join('\n\n'),
            attachments: parts,
          };
        } else {
          outgoing = {
            ...frame,
            prompt: [frame.prompt, fallbackRefMarker].filter(Boolean).join('\n\n'),
            attachments: parts,
          };
        }
      }
    }
    const shownPage =
      carriesDraft && this.attachmentCapabilities()?.shownPage === true && servesTheShownPlace(this)
        ? shownPageAt(openPagePath(frame))
        : undefined;
    const raw = JSON.stringify(shownPage === undefined ? outgoing : { ...outgoing, shownPage });
    const advertisedMaximum = this.attachmentCapabilities()?.maxFrameBytes;
    const maximum =
      advertisedMaximum !== undefined &&
      Number.isSafeInteger(advertisedMaximum) &&
      advertisedMaximum > 4096
        ? advertisedMaximum
        : 1024 * 1024;
    const refuse = (message: string, tooLarge = false): false => {
      if (reqId === undefined) return false;
      const refusal: RequestRefusal = {
        code: 'bad-frame',
        message,
        reason: null,
        installReason: null,
        uncorrelated: true,
        ...(tooLarge ? { tooLarge: true } : {}),
      };
      if (this.pending.refuse(reqId, refusal) === null) {
        this.handleFrame({
          op: 'error',
          code: 'bad-frame',
          message,
          reqId,
          ...('threadId' in frame ? { threadId: frame.threadId } : {}),
        });
      }
      return false;
    };
    if (carriesDraft && new TextEncoder().encode(raw).byteLength > maximum - 4096) {
      return refuse(
        t`Message too large. Your draft was kept. Remove some content or attachments and try again.`,
        true,
      );
    }
    const ws = this.ws;
    if (ws === null || ws.readyState !== WebSocket.OPEN) {
      return carriesDraft
        ? refuse(t`Message not sent. Your draft was kept. Reconnect and try again.`)
        : false;
    }
    try {
      if (
        (frame.op === 'create' || frame.op === 'resume' || frame.op === 'retry') &&
        this.pending.hasWaiting(['message'])
      )
        this.draftRepliesAmbiguous = true;
      if (carriesDraft) this.latestSendId = reqId;
      ws.send(raw);
      if (frame.op === 'subscribe' || frame.op === 'unsubscribe' || frame.op === 'close')
        this.forgetSubscribeRepeat(frame.threadId);
      if (frame.op === 'subscribe') {
        this.subscribedOnSocket.add(frame.threadId);
        this.unansweredSubscribes.add(frame.threadId);
      } else if (frame.op === 'unsubscribe' || frame.op === 'close') {
        this.subscribedOnSocket.delete(frame.threadId);
        this.unansweredSubscribes.delete(frame.threadId);
        this.archivedReplayOnSocket.delete(frame.threadId);
        if (frame.op === 'close') this.closedOnSocket.add(frame.threadId);
      }
      return true;
    } catch {
      return carriesDraft
        ? refuse(t`Message not sent. Your draft was kept. Reconnect and try again.`)
        : false;
    }
  }

  receiveServerFrame(data: string): void {
    let frame: ThreadServerFrame;
    try {
      frame = JSON.parse(data) as ThreadServerFrame;
    } catch {
      return;
    }
    const wasUnfinished = this.background && this.hasUnfinishedWork();
    this.handleFrame(frame);
    this.sentRename?.read(frame);
    if (
      this.background &&
      (wasUnfinished || frame.op === 'info' || frame.op === 'threads') &&
      !this.hasUnfinishedWork()
    ) {
      if (frame.op === 'threads') this.setUrl(null);
      else this.send({ op: 'list' });
    }
  }

  private handleFrame(frame: ThreadServerFrame, request: 'named' | 'guessed' = 'named'): void {
    switch (frame.op) {
      case 'message_accepted': {
        this.pending.answer('message', frame.reqId, null);
        return;
      }
      case 'created': {
        const invalidField = invalidCreatedThreadInfoField(frame.info);
        if (invalidField !== null) {
          console.warn('[agent-threads] invalid created thread info', {
            field: invalidField,
            threadId: createdThreadIdOf(frame.info),
            reqId: frame.reqId,
          });
          this.pending.reject('create', frame.reqId, invalidField);
          return;
        }
        if (this.pendingDraftTabs.get(frame.info.threadId) !== 'preparing')
          this.pendingDraftTabs.delete(frame.info.threadId);
        this.pending.answer('create', frame.reqId, frame.info);
        if (frame.earlyStart === 'claimed' || frame.earlyStart === 'missed')
          chatOpenTimings.noteEarlyStart(frame.info.threadId, frame.earlyStart);
        this.pick(frame.info.threadId);
        this.upsertInfo(frame.info, undefined, frame.earlyStart === 'claimed');
        return;
      }
      case 'threads': {
        this.channelEvent({
          kind: 'roster-received',
          capabilities: frame.attachmentCapabilities ?? null,
        });
        if (this.initialRosterIds === null) {
          this.initialRosterIds = new Set(
            frame.threads.filter((info) => info.archived !== true).map((info) => info.threadId),
          );
        }
        const replacing = this.replacement !== null;
        this.replacement = null;
        const seen = new Set<string>();
        const rosterUpdates: ThreadInfoUpdate[] = [];
        for (const info of frame.threads) {
          seen.add(info.threadId);
          if (this.abandonedReplacements.has(info.threadId)) {
            if (info.archived !== true) {
              if (!this.closedOnSocket.has(info.threadId))
                this.send({ op: 'close', threadId: info.threadId });
              continue;
            }
            this.abandonedReplacements.delete(info.threadId);
          }
          const previous = this.threads.get(info.threadId);
          const known = previous !== undefined;
          const reopened =
            previous?.info.archived === true &&
            info.archived !== true &&
            !this.subscribedOnSocket.has(info.threadId);
          const hold =
            known || info.archived === true || this.pendingDraftTabs.has(info.threadId)
              ? undefined
              : this.repeatedReplacementHold(info);
          if (hold !== undefined) {
            this.pendingDraftTabs.set(info.threadId, hold);
            this.pick(info.threadId);
          }
          if (replacing && previous) {
            if (previous.info.archived !== true && info.archived === true)
              this.openedArchived.add(info.threadId);
            this.threads.delete(info.threadId);
            this.modelBuilders.delete(info.threadId);
            this.signalTrackers.delete(info.threadId);
          }
          this.upsertInfo(info, rosterUpdates);
          if (
            this.returning &&
            known &&
            (info.archived !== true || this.archivedReplayOnSocket.has(info.threadId))
          ) {
            const state = this.threads.get(info.threadId);
            if (state !== undefined) {
              this.threads.set(info.threadId, { ...state, replayThroughSeq: info.lastSeq });
            }
          }
          if (info.attachmentDraftId !== undefined) {
            const draftId = info.attachmentDraftId;
            const scope = this.url;
            this.associationTail = this.associationTail.then(async () => {
              if (scope === this.url) await this.associateAttachments(info, draftId, true);
            });
          }
          if (
            (!known || replacing || reopened) &&
            (info.archived !== true || this.openedArchived.has(info.threadId))
          ) {
            this.send({ op: 'subscribe', threadId: info.threadId, sinceSeq: 0 });
          }
        }
        rememberAnnouncedCommands(this.commandsScope, rosterUpdates);
        for (const [threadId, state] of this.threads) {
          if (!seen.has(threadId)) {
            if (state.detachedDraft) continue;
            if (
              replacing &&
              state.info.archived !== true &&
              firstMessageState(state.events).fate !== 'sent' &&
              (isFirstMessageHeld(threadId) || hasThreadDraft(threadId))
            ) {
              this.threads.set(threadId, {
                ...state,
                info: { ...state.info, status: 'exited' },
                detachedDraft: true,
              });
              continue;
            }
            dropFirstMessage(threadId);
            this.threads.delete(threadId);
            this.modelBuilders.delete(threadId);
            this.signalTrackers.delete(threadId);
            this.openedArchived.delete(threadId);
            this.lastViewedByThread.delete(threadId);
          }
        }
        for (const [draftId, info] of this.pendingAssociations) {
          if (!seen.has(info.threadId)) this.pendingAssociations.delete(draftId);
        }
        for (const id of this.pendingDraftTabs.keys()) {
          if (!seen.has(id)) this.pendingDraftTabs.delete(id);
        }
        for (const id of this.abandonedReplacements) {
          if (!seen.has(id)) this.abandonedReplacements.delete(id);
        }
        for (const [threadId, { draftPlace }] of this.pendingDeletes) {
          if (this.background || seen.has(threadId)) continue;
          this.pendingDeletes.delete(threadId);
          if (draftPlace !== null) forgetStoredThreadDraft(draftPlace);
          const bridge = this.attachmentChannel();
          if (bridge !== undefined) {
            for (const owner of [threadId, unsentFilesOwner(threadId)])
              void bridge
                .dispatch({ kind: 'delete-thread', threadId: owner })
                .then((result) => {
                  if (!result.ok) console.warn('[chat-attachments] cleanup refused', result.reason);
                })
                .catch(() => console.warn('[chat-attachments] cleanup unavailable'));
          }
        }
        this.returning = false;
        this.rosterCount += 1;
        this.bump();
        return;
      }
      case 'resumed': {
        this.pending.answer('resume', frame.reqId, frame.info);
        this.upsertInfo(frame.info);
        return;
      }
      case 'retried': {
        this.pending.answer('retry', frame.reqId, frame.info);
        this.upsertInfo(frame.info);
        return;
      }
      case 'terminal_auth_launch_ready': {
        this.pending.answer('terminal-auth', frame.reqId, frame.launch);
        return;
      }
      case 'authenticated': {
        this.pending.answer('authenticate', frame.reqId, frame.info);
        this.upsertInfo(frame.info);
        return;
      }
      case 'subscribed': {
        this.unansweredSubscribes.delete(frame.threadId);
        if (this.subscribeRepeats.get(frame.threadId) !== 'sent')
          this.forgetSubscribeRepeat(frame.threadId);
        this.upsertInfo(frame.info);
        const state = this.threads.get(frame.threadId);
        if (frame.info.archived === true) {
          if (state !== undefined && frame.fromSeq > state.lastSeq + 1) return;
          this.archivedReplayOnSocket.add(frame.threadId);
        } else this.subscribedOnSocket.add(frame.threadId);
        if (state !== undefined) {
          this.threads.set(frame.threadId, { ...state, replayThroughSeq: frame.info.lastSeq });
          this.bump();
        }
        return;
      }
      case 'queue_edited': {
        this.pending.answer('queue-edit', frame.reqId, null);
        return;
      }
      case 'held_taken': {
        this.pending.answer('held-take', frame.reqId, frame.messages);
        return;
      }
      case 'configured': {
        this.pending.answer('configure', frame.reqId, frame.applied);
        return;
      }
      case 'info': {
        this.upsertInfo(frame.info);
        return;
      }
      case 'notice': {
        const state = this.threads.get(frame.threadId);
        if (!state || state.info.archived) return;
        this.threads.set(frame.threadId, {
          ...state,
          liveNotices: [
            frame,
            ...(state.liveNotices ?? []).filter((n) => n.text !== frame.text).slice(0, 4),
          ],
        });
        this.bump();
        return;
      }
      case 'event': {
        this.appendEvents(frame.threadId, frame.seq, [frame.event]);
        return;
      }
      case 'events': {
        this.appendEvents(frame.threadId, frame.fromSeq, frame.events);
        return;
      }
      case 'error': {
        if (frame.code === 'bad-frame' && frame.reqId === undefined) {
          this.unkeyedErrors += 1;
          if (!this.draftRepliesAmbiguous && this.latestSendId !== undefined) {
            this.handleFrame({ ...frame, reqId: this.latestSendId }, 'guessed');
            this.bump();
            return;
          }
        }
        if (frame.reqId !== undefined) {
          const refusal: RequestRefusal = {
            code: frame.code,
            message: frame.message,
            reason: refusalReason(frame),
            installReason: installFailureReason(frame),
            ...(request === 'guessed' ? { uncorrelated: true } : {}),
          };
          if (this.pending.refuse(frame.reqId, refusal) !== null) return;
          if (
            this.toastsAbout(frame.threadId) &&
            (frame.reqId.startsWith('prompt-') || frame.reqId.startsWith('steer-'))
          ) {
            toast.show({ title: t`Message not sent: ${frame.message}`, tone: 'error' });
            return;
          }
        }
        console.warn('[agent-threads] server error frame:', frame.code);
        if (frame.reqId === undefined && frame.threadId !== undefined) {
          if (frame.code === 'internal' || frame.code === 'unknown-thread') {
            const unanswered = this.unansweredSubscribes.delete(frame.threadId);
            if (unanswered) this.bump();
            const state = this.threads.get(frame.threadId);
            if (
              frame.code === 'internal' &&
              state !== undefined &&
              state.info.archived !== true &&
              (unanswered || state.lastSeq < state.replayThroughSeq)
            )
              this.repeatFailedSubscribe(frame.threadId);
          } else if (this.sentRename?.threadId !== frame.threadId)
            this.keepRefusedDelete(frame.threadId);
        }
        if (
          frame.reqId === undefined &&
          frame.threadId !== undefined &&
          this.openedArchived.has(frame.threadId)
        ) {
          const state = this.threads.get(frame.threadId);
          if (state !== undefined && state.lastSeq < state.replayThroughSeq) {
            this.closeThread(frame.threadId);
            this.sayHistoryUnread(
              frame.threadId,
              t`Chat history could not be loaded. Try opening the chat again from Chat history.`,
            );
            return;
          }
        }
        return;
      }
      default:
        return;
    }
  }

  private appendEvents(threadId: string, fromSeq: number, events: readonly ThreadEvent[]): void {
    const state = this.threads.get(threadId);
    if (state === undefined || events.length === 0) return;
    if (state.info.archived === true && state.replayThroughSeq === Number.POSITIVE_INFINITY) {
      return;
    }
    if (state.lastSeq === -1 && fromSeq > 0 && this.unansweredSubscribes.has(threadId)) return;
    const skip = Math.max(state.lastSeq + 1 - fromSeq, 0);
    if (skip >= events.length) return;
    const fresh = skip === 0 ? events : events.slice(skip);
    const missing = Math.max(fromSeq - (state.lastSeq + 1), 0);
    if (missing > 0) {
      console.warn('[agent-threads] replay opened above the transcript tail', {
        threadId,
        fromSeq,
        have: state.lastSeq,
      });
    }
    let info = state.info;
    let hasReply = state.hasReply ?? false;
    let firstWords = false;
    let progressOnly = state.lastSeq >= state.replayThroughSeq;
    for (const event of fresh) {
      info = applyEventToInfo(info, event);
      if (event.kind === 'turn_started') hasReply = false;
      const delivery = deliveryOf(event, info.agent);
      if (delivery === 'immediate') progressOnly = false;
      if (delivery === 'words' && !hasReply) {
        firstWords = true;
        hasReply = true;
      }
      if (agentStopped(event) && event.ts >= this.startedMs)
        this.lastStopAt = Math.max(this.lastStopAt, event.ts);
    }
    chatOpenTimings.observe(info);
    const lastSeq = fromSeq + events.length - 1;
    if (lastSeq >= state.replayThroughSeq) this.subscribeRepeats.delete(threadId);
    this.threads.set(threadId, {
      ...state,
      info,
      hasReply,
      liveNotices: fresh.some((event) => event.kind === 'turn_started')
        ? undefined
        : state.liveNotices,
      events: [
        ...state.events,
        ...(missing > 0 ? (Array(missing).fill(SEQ_GAP_EVENT) as ThreadEvent[]) : []),
        ...fresh,
      ],
      lastSeq,
      replayThroughSeq: state.replayThroughSeq,
    });
    if (!progressOnly) this.bump();
    else if (firstWords) this.writingPace.firstWordsArrived();
    else this.writingPace.progressArrived();
  }

  private upsertInfo(
    info: ThreadInfo,
    batchedCommands?: ThreadInfoUpdate[],
    claimed = false,
  ): void {
    if (this.abandonedReplacements.has(info.threadId) && info.archived !== true) return;
    chatOpenTimings.observe(info);
    const existing = this.threads.get(info.threadId);
    if (info.archived !== true) {
      this.openedArchived.delete(info.threadId);
      if (usesNewChatDefault(info)) {
        rememberAgentOffer(info);
        rememberChatValues(info);
        const update = { previous: existing?.info, info, claimed };
        if (batchedCommands === undefined) rememberAnnouncedCommands(this.commandsScope, [update]);
        else batchedCommands.push(update);
      }
    }
    if (existing === undefined) {
      this.threads.set(info.threadId, {
        info,
        events: [],
        lastSeq: -1,
        replayThroughSeq: Number.POSITIVE_INFINITY,
      });
      if (!this.lastViewedByThread.has(info.threadId)) {
        this.lastViewedByThread.set(info.threadId, info.lastActivityAt);
      }
    } else if (info.archived === true && existing.info.archived !== true) {
      if (
        this.pending.isOutstanding('resume', info.threadId) &&
        this.archivedReplayOnSocket.has(info.threadId)
      ) {
        this.openedArchived.add(info.threadId);
        this.threads.set(info.threadId, { ...existing, info });
        this.bump();
        return;
      }
      this.openedArchived.delete(info.threadId);
      this.modelBuilders.delete(info.threadId);
      this.archivedReplayOnSocket.delete(info.threadId);
      this.threads.set(info.threadId, {
        info,
        events: [],
        lastSeq: -1,
        replayThroughSeq: Number.POSITIVE_INFINITY,
      });
    } else {
      this.threads.set(info.threadId, { ...existing, info });
      if (
        existing.info.archived === true &&
        info.archived !== true &&
        this.hostOmitsHistoryOf(info.threadId)
      )
        this.send({ op: 'subscribe', threadId: info.threadId, sinceSeq: existing.lastSeq + 1 });
    }
    if (batchedCommands === undefined) this.bump();
  }

  private readonly startWritingPace = () => createWritingPace(() => this.bump());
  private writingPace = this.startWritingPace();

  private bump(): void {
    this.writingPace.everythingShown();
    this.version += 1;
    for (const listener of this.listeners) listener();
  }
}

function deliveryOf(
  event: ThreadEvent,
  agent: ThreadInfo['agent'],
): 'immediate' | 'words' | 'progress' {
  if (event.kind === 'terminal_output') return 'progress';
  if (event.kind !== 'session_update') return 'immediate';
  const { update } = event;
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      if (isCodexLegacyWarningUpdate(update, agent)) return 'immediate';
      return update.content?.type === 'text' && update.content.text.trim() ? 'words' : 'progress';
    case 'agent_thought_chunk':
      return 'progress';
    case 'tool_call_update':
      return update.status === 'completed' || update.status === 'failed' ? 'immediate' : 'progress';
    default:
      return 'immediate';
  }
}

function agentStopped(event: ThreadEvent): boolean {
  return (
    event.kind === 'turn_ended' ||
    event.kind === 'permission_request' ||
    event.kind === 'elicitation_request'
  );
}

function applyEventToInfo(info: ThreadInfo, event: ThreadEvent): ThreadInfo {
  switch (event.kind) {
    case 'status':
      return { ...info, status: event.status, lastActivityAt: event.ts };
    case 'title_changed':
      return { ...info, title: event.title };
    default:
      return { ...info, lastActivityAt: event.ts };
  }
}

interface BrainThreadClient {
  readonly client: AgentThreadClient;
  readonly account: CloudAccountRef | undefined;
}

// precedent #project-scope-as-one-unit app-wide: each brain keeps its own agent connection and unread positions for this document.
const clients = new Map<ThreadClientKey, BrainThreadClient>();
// precedent #project-scope-as-one-unit app-wide: the last bound client stays connected through pages without an agent binder.
let lastBound: AgentThreadClient | undefined;
// precedent #project-scope-as-one-unit app-wide: the window's agent panel keeps a place's chats mounted after the window leaves that place, so it holds that place's client connected until it lets the place go.
const heldClients = new Map<AgentThreadClient, number>();

function openPagePath(
  frame: Extract<ThreadClientFrame, { op: 'create' | 'prompt' | 'steer' | 'resume' }>,
): string | undefined {
  const attached = frame.attachments?.find((part) => part.kind === 'project-file' && part.open);
  return attached?.path ?? (frame.op === 'create' ? frame[THREAD_DOCUMENT_PATH] : undefined);
}

answerWhichChatsAreHeld((threadId) =>
  [...heldClients.keys()].some((client) => client.getThread(threadId) !== null),
);

type ThreadClientKey = AgentChatHost | null;

function servesTheShownPlace(client: AgentThreadClient): boolean {
  const shown = getShownBrain();
  const view = appliedWindowView();
  const shownKey = threadClientKey(shown, view);
  const settingsOfHome = shown === null ? settingsHomeKey(view) : undefined;
  for (const [key, registered] of clients) {
    if (registered.client === client) return key === shownKey || key === settingsOfHome;
  }
  return true;
}

function settingsHomeKey(view: WindowView | null): AgentChatHost | undefined {
  return view?.kind === 'other' && view.settings === true && view.place !== null
    ? homeKey(view.place)
    : undefined;
}

function repeatWithNoAnswerKind(
  unanswered: unknown,
): 'too-large' | 'dropped' | 'stopped' | 'unanswered' {
  if (unanswered instanceof ThreadCreateError && unanswered.tooLarge) return 'too-large';
  if (unanswered instanceof ThreadChannelUnavailableError)
    return unanswered.code === 'channel-dropped' ? 'dropped' : 'stopped';
  return 'unanswered';
}

function threadClientKey(shown: ShownBrain | null, view: WindowView | null): ThreadClientKey {
  switch (shown?.kind) {
    case 'cloud':
    case 'local':
      return brainKey(identityOf(shown.brain));
    default: {
      const home = shownHome(shown, view);
      return home === undefined ? null : homeKey(home);
    }
  }
}

function threadClientAccount(
  shown: ShownBrain | null,
  view: WindowView | null,
): CloudAccountRef | undefined {
  if (shown?.kind === 'cloud') return shown.brain.account;
  const home = shownHome(shown, view);
  return home?.host === 'cloud' ? home.account : undefined;
}

function releaseEndedAccountClients(): void {
  if (!hasAccountSessionEnded()) return;
  const ended = accountWhoseSessionEnds();
  if (ended === undefined) return;
  const shown = clients.get(threadClientKey(getShownBrain(), appliedWindowView()))?.client;
  for (const { client, account } of clients.values()) {
    if (client === lastBound || client === shown || account === undefined) continue;
    if (heldClients.has(client)) continue;
    if (accountKey(account) === accountKey(ended)) client.setUrl(null);
  }
}

subscribeAccountSession(releaseEndedAccountClients);

subscribeWindowReportTaken((reason) => {
  if (reason === 'stopped') {
    for (const { client } of clients.values()) client.retireEndpoint();
  }
});

export function getAgentThreadClient(
  shown = getShownBrain(),
  view = appliedWindowView(),
): AgentThreadClient {
  const key = threadClientKey(shown, view);
  const existing = clients.get(key);
  if (existing !== undefined) return existing.client;
  const client = new AgentThreadClient(agentCommandsScope(shown, view), key ?? undefined, shown);
  clients.set(key, { client, account: threadClientAccount(shown, view) });
  return client;
}

export function useAppliedWindowView(): WindowView | null {
  const live = useSyncExternalStore(
    subscribeAppliedWindowView,
    appliedWindowView,
    appliedWindowView,
  );
  const pinned = usePinnedPlace();
  return pinned === null ? live : pinned.view;
}

export function switchToAgentThreadClient(client: AgentThreadClient): void {
  client.showEveryOpenChat();
  if (client === lastBound) return;
  const previous = lastBound;
  lastBound = client;
  if (previous !== undefined && heldClients.has(previous)) previous.stepAside();
  else previous?.keepWhileUnfinished();
  releaseEndedAccountClients();
}

export function bindAgentThreadAddress(client: AgentThreadClient, url: string | null): void {
  switchToAgentThreadClient(client);
  client.showAt(url);
}

export function holdAgentThreadClient(client: AgentThreadClient): () => void {
  heldClients.set(client, (heldClients.get(client) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const holds = (heldClients.get(client) ?? 1) - 1;
    if (holds > 0) {
      heldClients.set(client, holds);
      return;
    }
    heldClients.delete(client);
    client.forgetPickedChats();
    if (client !== lastBound) client.keepWhileUnfinished();
    releaseEndedAccountClients();
    announceHeldChatsReleased((threadId) => client.getThread(threadId) !== null);
  };
}

export function heldAgentThreadClient(host: AgentChatHost): AgentThreadClient | undefined {
  const client = clients.get(host)?.client;
  return client !== undefined && heldClients.has(client) ? client : undefined;
}

export function useAgentChatHost(): AgentChatHost | null {
  return threadClientKey(useShownBrain(), useAppliedWindowView());
}

export function useHeldChatHost(): string | undefined {
  const host = useAgentChatHost();
  return usePinnedPlace() === null ? undefined : (host ?? undefined);
}

export function useAgentThreadClient(): AgentThreadClient {
  return getAgentThreadClient(useShownBrain(), useAppliedWindowView());
}

export function useAgentThreads(): ThreadInfo[] {
  const client = useAgentThreadClient();
  return useSyncExternalStore(client.subscribe, client.getThreads, client.getThreads);
}

export function useOpenAgentThreadTabs(): OpenThreadTab[] {
  const client = useAgentThreadClient();
  return useSyncExternalStore(client.subscribe, client.getOpenTabs, client.getOpenTabs);
}

export function useDeletedAgentThreadIds(): ReadonlySet<string> {
  const client = useAgentThreadClient();
  return useSyncExternalStore(
    client.subscribe,
    client.getDeletedThreadIds,
    client.getDeletedThreadIds,
  );
}

export function useInitialRosterThreadIds(): ReadonlySet<string> | null {
  const client = useAgentThreadClient();
  return useSyncExternalStore(
    client.subscribe,
    client.getInitialRosterThreadIds,
    client.getInitialRosterThreadIds,
  );
}

export function useAgentThreadListStatus(): ThreadListStatus {
  const client = useAgentThreadClient();
  return useSyncExternalStore(client.subscribe, client.getListStatus, client.getListStatus);
}

export function useAgentThread(threadId: string): ThreadState | null {
  const client = useAgentThreadClient();
  const getSnapshot = () => client.getThread(threadId);
  return useSyncExternalStore(client.subscribe, getSnapshot, getSnapshot);
}

export function useAgentThreadModel(threadId: string): ThreadRenderModel | null {
  const client = useAgentThreadClient();
  const getSnapshot = () => client.getThreadModel(threadId);
  return useSyncExternalStore(client.subscribe, getSnapshot, getSnapshot);
}

function useTabThreadClient(tabHost: AgentChatHost | undefined): AgentThreadClient {
  const own = useAgentThreadClient();
  return (tabHost === undefined ? undefined : heldAgentThreadClient(tabHost)) ?? own;
}

export function useAgentThreadUnread(threadId: string, tabHost?: AgentChatHost): boolean {
  const client = useTabThreadClient(tabHost);
  const getSnapshot = () => client.getThreadUnread(threadId);
  return useSyncExternalStore(client.subscribe, getSnapshot, getSnapshot);
}

export function useAgentThreadStoppedWaiting(threadId: string, tabHost?: AgentChatHost): boolean {
  const client = useTabThreadClient(tabHost);
  const getSnapshot = () => client.getThreadStoppedWaiting(threadId);
  return useSyncExternalStore(client.subscribe, getSnapshot, getSnapshot);
}

export function useAgentThreadConnection(): ThreadConnectionStatus {
  const client = useAgentThreadClient();
  return useSyncExternalStore(
    client.subscribe,
    client.getConnectionStatus,
    client.getConnectionStatus,
  );
}

export function useAgentThreadScope(): string | null {
  const client = useAgentThreadClient();
  return useSyncExternalStore(client.subscribe, client.getThreadScope, client.getThreadScope);
}

export function useAgentThreadDeliversOpenFile(): boolean {
  const client = useAgentThreadClient();
  return useSyncExternalStore(
    client.subscribe,
    client.getDeliversOpenFile,
    client.getDeliversOpenFile,
  );
}

export function threadUrlFromCollabUrl(
  collabUrl: string | null,
  server?: LocalPageServer,
): string | null {
  if (collabUrl === null) return null;
  try {
    const url = new URL(collabUrl);
    url.pathname = `${url.pathname.replace(/\/$/, '')}/thread`;
    url.search = '';
    nameLocalBrainSocket(url, server);
    return url.toString();
  } catch {
    return null;
  }
}
