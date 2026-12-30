import {
  type CodexLegacyAgentIdentity,
  isCodexLegacyWarningUpdate,
} from '@inkeep/openknowledge-core/acp/codex-legacy-notice';
import {
  type ElicitationAction,
  type ElicitationContent,
  type ElicitationField,
  FIRST_MESSAGE_UNSEEN,
  type FirstMessageState,
  firstMessageSettledBy,
  nextFirstMessageState,
  type PermissionOption,
  type PiBridgeThreadState,
  type SessionUpdate,
  type ThreadConsentDecision,
  type ThreadEvent,
  type ThreadFailureDetail,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type AcpToolIdentity,
  acpReportedToolIdentity,
  asRecord,
  CODEX_AGENT_ID,
  identifyOpenKnowledgeToolCall,
  shellCommandFromRawInput,
} from '@inkeep/openknowledge-core/acp/tool-call-input';
import {
  HOSTED_CLOUD_MCP_SERVER_NAME,
  LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
} from '@inkeep/openknowledge-core/constants/mcp';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { i18n } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';
import { type PrintedOutput, printedOutput } from './printed-output';
import { TERMINAL_RENDER_CHAR_CAP } from './terminal-text';
import { isUnfinishedToolStatus } from './tool-call-status';

export const SKIPPED_ATTACHMENT = msg({ message: 'Skipped {path}. Attach the file again.' });

type RenderedMessage =
  | {
      kind: 'message';
      role: 'user';
      text: string;
      sentText?: string;
      messageId: string;
      attachments?: readonly import('@inkeep/openknowledge-core/acp/thread-protocol').AttachmentPart[];
      sentAt?: number;
      seq?: number;
      unsent?: true;
    }
  | {
      kind: 'message';
      role: 'agent' | 'thought';
      text: string;
      messageId: string;
      turn: number;
      sentAt: number;
    };

export interface RenderedToolCall {
  kind: 'tool_call';
  toolCallId: string;
  title: string;
  toolKind: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'stopped';
  deniedFailure?: true;
  diffs: Array<{ path: string; oldText: string | null; newText: string } | { patch: string }>;
  terminalIds: string[];
  content: string[];
  printed?: PrintedOutput;
  locations: Array<{ path: string; line?: number }>;
  rawInput: unknown;
  identity: AcpToolIdentity | null;
}

export interface RenderedPermission {
  kind: 'permission';
  requestId: string;
  title: string;
  toolKind: string;
  command: string | null;
  identity?: AcpToolIdentity | null;
  stdin?: string;
  cwd?: string;
  brain?: string;
  options: PermissionOption[];
  resolved: { optionId: string | null; auto: boolean } | null;
  toolCallId: string | null;
  mergedIntoToolCall: boolean;
  seq: number;
}

interface RenderedNotice {
  seq?: number;
  kind: 'notice';
  text: string;
  tone: 'info' | 'error';
  refusedPath?: string;
  failure: ThreadFailureDetail | null;
  superseded?: boolean;
  attempts: number;
  shownUserMessageSeq?: number;
  agentExited?: true;
  hadAgentOutput?: true;
  untilNextMessage?: true;
}

interface RenderedDivider {
  kind: 'divider';
  label: 'continued-after-update' | 'agent-started-over';
}

interface RenderedAgentNotice {
  kind: 'agent_notice';
  source: 'codex_legacy' | 'agent' | 'compaction' | 'subagent' | 'session';
  activityId?: string;
  sender?: string | null;
  recipient?: string | null;
  status?: string;
  label?: string;
  severity: string;
  text: string;
  seq: number;
}

export function agentActivityLabel(status: string | undefined): string {
  switch (status) {
    case 'completed':
    case 'idle':
      return t`Done`;
    case 'failed':
      return t`Failed`;
    case 'cancelled':
      return t`Cancelled`;
    case 'requires_action':
      return t`Waiting on you`;
    case 'in_progress':
    case 'running':
      return t`Working`;
    case undefined:
      return '';
    default:
      return t`Unknown`;
  }
}

export interface RenderedTerminal {
  terminalId: string;
  command: string;
  args: string[];
  output: string;
  truncated: boolean;
  exit: { exitCode: number | null; signal: string | null } | null;
}

export interface RenderedElicitation {
  kind: 'elicitation';
  requestId: string;
  message: string;
  fields: ElicitationField[];
  resolved: { action: ElicitationAction; content: ElicitationContent | null; auto: boolean } | null;
}

interface RenderedBinaryConsent {
  kind: 'binary_consent';
  requestId: string;
  agentName: string;
  version: string;
  archive: string;
  resolved: 'granted' | 'declined' | 'timeout' | 'closed' | null;
}

interface RenderedRuntimeConsent {
  kind: 'runtime_consent';
  requestId: string;
  runtime: 'node' | 'uv';
  displayName: string;
  provides: string;
  version: string;
  approxSizeMB: number;
  sourceHost: string;
  agentName: string;
  reason: 'missing' | 'broken' | 'damaged';
  resolved: ThreadConsentDecision | null;
  install: 'running' | 'done' | 'failed' | null;
  progress: { receivedBytes: number; totalBytes: number | null } | null;
}

interface RenderedPiBridgePrompt {
  requestId: string;
  agentName: string;
  cwd: string;
  otherExtensions: readonly string[];
}

interface RenderedPiBridgeOutcome {
  state: PiBridgeThreadState;
  detail: string | null;
}

interface RenderedPiBridgeBase {
  kind: 'pi_bridge';
  bridgePath: string;
  decision: ThreadConsentDecision | null;
}

type RenderedPiBridge =
  | (RenderedPiBridgeBase & {
      row: 'prompted';
      prompt: RenderedPiBridgePrompt;
      outcome: RenderedPiBridgeOutcome | null;
    })
  | (RenderedPiBridgeBase & { row: 'notice'; prompt: null; outcome: RenderedPiBridgeOutcome });

export interface RenderedProjectTrust {
  kind: 'project_trust';
  requestId: string;
  agentName: string;
  agentId: string | undefined;
  brainId: string;
  sharedBrain: boolean;
  withoutConfig: 'skips' | 'scratch';
  brainName: string;
  found: readonly string[];
  omitted: number;
  complete: boolean;
  decision: ThreadConsentDecision | null;
  saved: boolean;
}

export interface RenderedProjectConfigChange {
  kind: 'project_config_changed';
  brainName: string;
  added: readonly string[];
  changed: readonly string[];
  earlier: boolean;
  omitted: number;
  incomplete: boolean;
}

export type RenderedItem =
  | RenderedMessage
  | RenderedToolCall
  | RenderedPermission
  | RenderedElicitation
  | RenderedNotice
  | RenderedAgentNotice
  | RenderedDivider
  | RenderedBinaryConsent
  | RenderedRuntimeConsent
  | RenderedPiBridge
  | RenderedProjectTrust
  | RenderedProjectConfigChange;

export interface PlanEntry {
  content: string;
  priority?: string;
  status?: string;
}

export type TurnOutcome = 'completed' | 'stopped' | 'failed';

export type RenderedTurn =
  | {
      startedAt: number;
      endedAt?: never;
      outcome?: never;
      itemsBefore?: never;
      noticeIndex?: never;
    }
  | {
      startedAt: number;
      endedAt: number;
      outcome: TurnOutcome;
      itemsBefore: number;
      noticeIndex?: number;
      unwatchedMs?: number;
    };

export type EndedTurn = Extract<RenderedTurn, { outcome: TurnOutcome }>;

type CurrentTurn =
  | { phase: 'running'; startedAt: number; openedBy: number | null }
  | {
      phase: 'cancelled';
      startedAt: number;
      endedAt: number;
      unwatchedMs?: number;
      openedBy: number | null;
      itemsBefore: number | null;
    }
  | {
      phase: 'ended';
      startedAt: number;
      endedAt: number;
      outcome: 'completed' | 'stopped';
      openedBy: number | null;
    }
  | {
      phase: 'exited';
      startedAt: number;
      endedAt: number;
      outcome: 'failed' | 'stopped';
      unwatchedMs?: number;
      openedBy: number | null;
      itemsBefore: number | null;
    }
  | { phase: 'settled'; turn: EndedTurn; openedBy: number | null; movesWithLateOutput: boolean };

interface SettledTurn {
  readonly turn: EndedTurn;
  readonly openedBy: number | null;
}

function renderCurrentTurn(turn: CurrentTurn, itemsBefore: number): RenderedTurn | null {
  if (turn.phase === 'running') return { startedAt: turn.startedAt };
  if (turn.phase === 'cancelled') return null;
  if (turn.phase === 'settled') return turn.turn;
  return {
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    outcome: turn.outcome,
    itemsBefore: (turn.phase === 'exited' ? turn.itemsBefore : null) ?? itemsBefore,
  };
}

interface SpokenItems {
  seq: number;
  from: number;
  until: number;
}

type ThreadReply = SpokenItems & { kind: 'reply' };

export type ThreadOutput =
  | ThreadReply
  | (SpokenItems & { kind: 'message' })
  | { kind: 'stopped'; seq: number; turn: EndedTurn };

export interface ThreadRenderModel {
  items: RenderedItem[];
  plan: PlanEntry[];
  markdownPlan?: string;
  planOutlivedAgent?: true;
  turnActive: boolean;
  turns: RenderedTurn[];
  supersededAttemptEnds?: number[];
  openTurn?: number;
  lastOutput?: ThreadOutput;
  lastReply?: ThreadReply;
  tokenUsage: { used?: number; size?: number } | null;
  terminals: Record<string, RenderedTerminal>;
  permissionsByToolCall: Record<string, RenderedPermission>;
  toolCallSpans: Record<string, ItemSpan>;
  thoughtSpans: Record<number, ItemSpan>;
}

export interface ItemSpan {
  startedAt: number;
  endedAt: number | null;
}

function textFromContent(content: unknown): string | null {
  if (typeof content !== 'object' || content === null) return null;
  const c = content as { type?: string; text?: string };
  return c.type === 'text' && typeof c.text === 'string' ? c.text : null;
}

const chatServers = [
  ...Object.values(DESKTOP_PRODUCTS).map((product) => product.mcpServerName),
  LOCAL_MCP_SERVER_NAME_IN_CLOUD_CHATS,
  HOSTED_CLOUD_MCP_SERVER_NAME,
];

function shellCommandOf(
  toolKind: string,
  rawInput: unknown,
  identity: AcpToolIdentity | null,
): Pick<RenderedPermission, 'command' | 'stdin' | 'cwd' | 'brain'> | null {
  const tool = identifyOpenKnowledgeToolCall(identity, rawInput);
  if (tool !== null ? tool.tool !== 'exec' : toolKind !== 'execute') return null;
  const args = tool?.args ?? asRecord(rawInput);
  const command = shellCommandFromRawInput(args ?? rawInput);
  if (command === null) return null;
  return {
    command,
    ...(typeof args?.stdin === 'string' && { stdin: args.stdin }),
    ...(typeof args?.cwd === 'string' && { cwd: args.cwd }),
    ...(typeof args?.brain === 'string' && { brain: args.brain }),
  };
}

function isSupersededByReady(failure: ThreadFailureDetail | null): boolean {
  return (
    failure !== null &&
    (failure.reason === 'connect' ||
      failure.reason === 'session-setup' ||
      failure.reason === 'auth-required' ||
      failure.reason === 'exited')
  );
}

function endsThinking(event: ThreadEvent): boolean {
  return (
    event.kind === 'turn_ended' || event.kind === 'turn_started' || event.kind === 'user_message'
  );
}

function isAgentWork(item: RenderedItem): boolean {
  if (item.kind === 'message') return item.role !== 'user';
  return item.kind === 'tool_call' || item.kind === 'permission' || item.kind === 'elicitation';
}

function showsAgentWork(item: RenderedItem): boolean {
  return isAgentWork(item) && (item.kind !== 'message' || item.text.trim() !== '');
}

function decidesEndedTurn(event: Extract<ThreadEvent, { kind: 'status' }>): boolean {
  return event.failure !== undefined || event.status !== 'exited';
}

export class ThreadRenderModelBuilder {
  private readonly agent: CodexLegacyAgentIdentity | null;

  constructor(agent: CodexLegacyAgentIdentity | null) {
    this.agent = agent;
  }

  private items: RenderedItem[] = [];
  private plan: PlanEntry[] = [];
  private markdownPlan: string | undefined;
  private planId: string | undefined;
  private planOutlivedAgent = false;
  private agentsOwnTurn = false;
  private settledTurns: SettledTurn[] = [];
  private supersededAttemptEnds: number[] = [];
  private currentTurn: CurrentTurn | null = null;
  private turn = 0;
  private turnFrom = 0;
  private turnWorkedWithoutRow = false;
  private lastOutput: ThreadOutput | undefined;
  private lastReply: ThreadReply | undefined;
  private tokenUsage: ThreadRenderModel['tokenUsage'] = null;
  private terminals: Record<string, RenderedTerminal> = {};
  private readonly displayedCalls = new WeakMap<RenderedToolCall, RenderedToolCall>();
  private toolCallIndex = new Map<string, number>();
  private permissionIndex = new Map<string, number>();
  private permissionByToolCall = new Map<string, number>();
  private permissionsByToolCall: Record<string, RenderedPermission> = {};
  private toolCallSpans: Record<string, ItemSpan> = {};
  private thoughtSpans: Record<number, ItemSpan> = {};
  private openThoughtIndex: number | null = null;
  private messageIndex = new Map<string, number>();
  private previewMessages = new Map<string, number>();
  private backgroundUnknown = false;
  private backgroundTools = new Set<string>();
  private backgroundTerminals = new Set<string>();
  private activityStart = 0;
  private streamStart: number | null = null;
  private shownSeqOfUserMessage = new Map<number, number>();
  private shownUserMessageSeq: number | null = null;
  private firstMessage: FirstMessageState = FIRST_MESSAGE_UNSEEN;
  private runtimeConsentIndex = new Map<string, number>();
  private piBridgeIndex = new Map<string, number>();
  private projectTrustIndex = new Map<string, number>();
  private lastConsentIndex: number | null = null;
  private appliedCount = 0;
  private dirty = false;
  private snapshot: ThreadRenderModel = {
    items: [],
    plan: [],
    turnActive: false,
    turns: [],
    tokenUsage: null,
    terminals: {},
    permissionsByToolCall: {},
    toolCallSpans: {},
    thoughtSpans: {},
  };

  sync(events: readonly ThreadEvent[]): ThreadRenderModel {
    if (events.length < this.appliedCount) this.reset();
    for (let i = this.appliedCount; i < events.length; i++) {
      this.applyEvent(events[i], i);
    }
    this.appliedCount = events.length;
    if (this.dirty) {
      const settledTurns = this.settledTurns.map(({ turn }) => turn);
      const currentTurn =
        this.currentTurn === null ? null : renderCurrentTurn(this.currentTurn, this.items.length);
      this.snapshot = {
        items: this.items.map((item) => {
          if (item.kind !== 'tool_call' || item.status === 'completed' || item.status === 'stopped')
            return item;
          const permission = this.permissionsByToolCall[item.toolCallId];
          if (permission === undefined) return item;
          const outcome = resolvePermissionOutcome(permission);
          let status: RenderedToolCall['status'] = item.status;
          if (outcome === null && item.status === 'in_progress') status = 'pending';
          if (outcome?.kind === 'approved' && item.status === 'pending') status = 'in_progress';
          if (
            outcome?.kind === 'denied' ||
            (outcome?.kind === 'dismissed' && permission.resolved?.optionId === null)
          )
            status = 'stopped';
          if (status === item.status) return item;
          const deniedFailure = item.status === 'failed' && outcome?.kind === 'denied';
          const previous = this.displayedCalls.get(item);
          if (previous?.status === status && !!previous.deniedFailure === deniedFailure)
            return previous;
          const shown: RenderedToolCall = {
            ...item,
            status,
            ...(deniedFailure ? { deniedFailure: true } : {}),
          };
          this.displayedCalls.set(item, shown);
          return shown;
        }),
        plan: this.plan,
        ...(this.markdownPlan ? { markdownPlan: this.markdownPlan } : {}),
        ...(this.planOutlivedAgent ? { planOutlivedAgent: true } : {}),
        turnActive: this.currentTurn?.phase === 'running',
        turns: currentTurn === null ? settledTurns : [...settledTurns, currentTurn],
        supersededAttemptEnds: [...this.supersededAttemptEnds],
        ...(this.currentTurn?.phase === 'running' ? { openTurn: this.turn } : {}),
        lastOutput: this.lastOutput,
        lastReply: this.lastReply,
        tokenUsage: this.tokenUsage,
        terminals: { ...this.terminals },
        permissionsByToolCall: { ...this.permissionsByToolCall },
        toolCallSpans: { ...this.toolCallSpans },
        thoughtSpans: { ...this.thoughtSpans },
      };
      this.dirty = false;
    }
    return this.snapshot;
  }

  private reset(): void {
    this.items = [];
    this.plan = [];
    this.markdownPlan = undefined;
    this.planId = undefined;
    this.planOutlivedAgent = false;
    this.agentsOwnTurn = false;
    this.settledTurns = [];
    this.supersededAttemptEnds = [];
    this.currentTurn = null;
    this.turn = 0;
    this.lastOutput = undefined;
    this.lastReply = undefined;
    this.turnFrom = 0;
    this.turnWorkedWithoutRow = false;
    this.tokenUsage = null;
    this.terminals = {};
    this.toolCallIndex = new Map();
    this.permissionIndex = new Map();
    this.permissionByToolCall = new Map();
    this.permissionsByToolCall = {};
    this.toolCallSpans = {};
    this.thoughtSpans = {};
    this.openThoughtIndex = null;
    this.messageIndex = new Map();
    this.previewMessages.clear();
    this.backgroundUnknown = false;
    this.backgroundTools.clear();
    this.backgroundTerminals.clear();
    this.activityStart = 0;
    this.streamStart = null;
    this.shownSeqOfUserMessage = new Map();
    this.shownUserMessageSeq = null;
    this.firstMessage = FIRST_MESSAGE_UNSEEN;
    this.runtimeConsentIndex = new Map();
    this.piBridgeIndex = new Map();
    this.projectTrustIndex = new Map();
    this.lastConsentIndex = null;
    this.appliedCount = 0;
    this.dirty = true;
  }

  private settleFirstMessage(event: ThreadEvent, seq: number): void {
    const before = this.firstMessage;
    this.firstMessage = nextFirstMessageState(before, event, seq);
    const settled = firstMessageSettledBy(before, this.firstMessage);
    if (settled === null) return;
    const index = this.items.findIndex(
      (item) => item.kind === 'message' && item.role === 'user' && item.seq === settled.seq,
    );
    const item = this.items[index];
    if (settled.fate === 'sent') {
      this.shownUserMessageSeq = settled.seq;
      if (item?.kind === 'message' && item.role === 'user' && item.unsent === true) {
        const { unsent: _unsent, ...sent } = item;
        this.items[index] = sent;
      }
      return;
    }
    if (item?.kind === 'message' && item.role === 'user')
      this.items[index] = { ...item, unsent: true };
  }

  private closeEarlierProcessRequests(): void {
    for (let index = 0; index < this.items.length; index += 1) {
      const item = this.items[index];
      if (item.kind === 'elicitation' && item.resolved === null) {
        this.items[index] = { ...item, resolved: { action: 'cancel', content: null, auto: true } };
      } else if (item.kind === 'permission' && item.resolved === null) {
        this.resolvePermission(index, item, { optionId: null, auto: true });
      } else if (item.kind === 'runtime_consent' && item.resolved === null) {
        this.items[index] = { ...item, resolved: 'closed' };
      } else if (
        (item.kind === 'project_trust' || (item.kind === 'pi_bridge' && item.row === 'prompted')) &&
        item.decision === null
      ) {
        this.items[index] = { ...item, decision: 'closed' };
      }
    }
  }

  private resolvePermission(
    index: number,
    permission: RenderedPermission,
    resolved: NonNullable<RenderedPermission['resolved']>,
  ): void {
    const settled: RenderedPermission = { ...permission, resolved };
    this.items[index] = settled;
    if (settled.toolCallId !== null) this.permissionsByToolCall[settled.toolCallId] = settled;
  }

  private closePendingBinaryConsents(): void {
    for (let index = 0; index < this.items.length; index += 1) {
      const item = this.items[index];
      if (item.kind === 'binary_consent' && item.resolved === null) {
        this.items[index] = { ...item, resolved: 'closed' };
      }
    }
  }

  private applyEvent(raw: ThreadEvent, seq: number): void {
    const event = this.streamStart === null ? raw : this.scopedEvent(raw, this.streamStart);
    this.dirty = true;
    this.settleFirstMessage(event, seq);
    const itemCount = this.items.length;
    this.applyEventToItems(event, seq);
    if (
      this.currentTurn?.phase === 'running' &&
      this.items.length > itemCount &&
      !(event.kind === 'session_update' && event.preview)
    ) {
      const before = this.items[itemCount - 1];
      if (before?.kind === 'message' && before.role === 'agent') {
        this.lastOutput = { kind: 'message', seq, from: this.turnFrom, until: itemCount };
      }
    }
    this.timeItems(event, itemCount);
  }

  private timeItems(event: ThreadEvent, itemCount: number): void {
    const added = this.items.length > itemCount;
    const open = this.openThoughtIndex;
    if (open !== null && (added || endsThinking(event))) {
      this.thoughtSpans[open] = { ...this.thoughtSpans[open], endedAt: event.ts };
      this.openThoughtIndex = null;
    }
    if (event.kind === 'permission_resolved') {
      this.startToolSpanAtAnswer(event.requestId, event.ts);
      return;
    }
    if (event.kind !== 'session_update') return;
    const last = this.items.length - 1;
    const item = this.items[last];
    if (added && item?.kind === 'message' && item.role === 'thought') {
      this.thoughtSpans[last] = { startedAt: event.ts, endedAt: null };
      this.openThoughtIndex = last;
    }
    const toolCallId = (event.update as { toolCallId?: unknown }).toolCallId;
    if (typeof toolCallId !== 'string') return;
    const index = this.toolCallIndex.get(toolCallId);
    const call = index === undefined ? undefined : this.items[index];
    if (call?.kind !== 'tool_call') return;
    const finished = call.status === 'completed' || call.status === 'failed';
    const span = this.toolCallSpans[toolCallId];
    if (span === undefined) {
      if (!finished) this.toolCallSpans[toolCallId] = { startedAt: event.ts, endedAt: null };
    } else if (finished !== (span.endedAt !== null)) {
      this.toolCallSpans[toolCallId] = { ...span, endedAt: finished ? event.ts : null };
    }
  }

  private startToolSpanAtAnswer(requestId: string, answeredAt: number): void {
    const index = this.permissionIndex.get(requestId);
    const permission = index === undefined ? undefined : this.items[index];
    if (permission?.kind !== 'permission' || permission.toolCallId === null) return;
    const span = this.toolCallSpans[permission.toolCallId];
    if (span?.endedAt !== null) return;
    this.toolCallSpans[permission.toolCallId] = { startedAt: answeredAt, endedAt: null };
  }

  private applyEventToItems(event: ThreadEvent, seq: number): void {
    switch (event.kind) {
      case 'user_message': {
        this.agentsOwnTurn = false;
        if (this.currentTurn?.phase !== 'running') this.turn += 1;
        this.endTurnBeforeMessage(seq);
        for (const [index, item] of this.items.entries())
          if (item.kind === 'notice' && item.untilNextMessage)
            this.items[index] = { ...item, superseded: true };
        const shownAt =
          event.resendOfSeq === undefined
            ? undefined
            : this.shownSeqOfUserMessage.get(event.resendOfSeq);
        this.shownSeqOfUserMessage.set(seq, shownAt ?? seq);
        if (event.beforeReady !== true) this.shownUserMessageSeq = shownAt ?? seq;
        if (shownAt !== undefined) {
          const kept = this.settledTurns.filter((settled) => settled.openedBy !== shownAt);
          if (kept.length < this.settledTurns.length) {
            this.supersededAttemptEnds.push(this.items.length);
          }
          this.settledTurns = kept;
          break;
        }
        const message: RenderedMessage = {
          kind: 'message',
          role: 'user',
          text: event.shownAs ?? event.content,
          messageId: `user-${this.items.length}`,
          sentAt: event.ts,
          seq,
        };
        if (event.shownAs !== undefined) message.sentText = event.content;
        if (event.attachments !== undefined && event.attachments.length > 0) {
          message.attachments = event.attachments;
        }
        this.items.push(message);
        this.messageIndex.clear();
        break;
      }
      case 'attachment_dropped':
        this.items.push({
          kind: 'notice',
          text:
            event.reason === 'image-path-only'
              ? t`This agent can't view images inline. The file path was sent.`
              : event.refusedPath !== undefined
                ? i18n._({
                    ...SKIPPED_ATTACHMENT,
                    values: { path: escapeNameForDisplay(event.refusedPath) },
                  })
                : t`An attachment wasn't sent. Attach it again.`,
          refusedPath: event.refusedPath,
          tone: event.reason === 'image-path-only' ? 'info' : 'error',
          failure: null,
          attempts: 1,
        });
        break;
      case 'turn_started':
        this.turnFrom = this.items.length;
        this.turnWorkedWithoutRow = false;
        if (this.currentTurn?.phase !== 'running') this.turn += 1;
        this.closeTurn(seq);
        this.stopUnfinishedToolCalls();
        this.currentTurn = {
          phase: 'running',
          startedAt: event.ts,
          openedBy: this.shownUserMessageSeq,
        };
        this.agentsOwnTurn = event.agentInitiated === true;
        break;
      case 'turn_ended':
        if (
          this.currentTurn?.phase === 'running' &&
          event.stopReason !== 'cancelled' &&
          (event.stopReason !== 'unknown' ||
            this.items
              .slice(this.turnFrom)
              .some((i) => i.kind === 'message' && i.role === 'agent' && i.text))
        ) {
          this.lastReply = { kind: 'reply', seq, from: this.turnFrom, until: this.items.length };
          this.lastOutput = this.lastReply;
        }
        this.endRunningTurn(event);
        this.messageIndex.clear();
        this.stopUnfinishedToolCalls();
        break;
      case 'continued_after_update':
        this.items.push({ kind: 'divider', label: 'continued-after-update' });
        this.shownUserMessageSeq = null;
        break;
      case 'agent_started_over':
        this.streamStart = seq;
        this.backgroundUnknown = false;
        this.backgroundTools.clear();
        this.backgroundTerminals.clear();
        this.stopUnfinishedToolCalls();
        this.previewMessages.clear();
        this.messageIndex.clear();
        this.toolCallIndex.clear();
        this.permissionByToolCall.clear();
        this.activityStart = this.items.length;
        this.planOutlivedAgent = this.plan.length > 0 || this.markdownPlan !== undefined;
        if (this.items.some(isAgentWork) || this.planOutlivedAgent)
          this.items.push({ kind: 'divider', label: 'agent-started-over' });
        break;
      case 'status': {
        this.closePendingBinaryConsents();
        if (event.status === 'spawning') this.closeEarlierProcessRequests();
        if (event.status === 'exited') {
          this.backgroundUnknown = false;
          this.backgroundTools.clear();
          this.backgroundTerminals.clear();
          this.stopUnfinishedToolCalls();
        }
        if (this.lastConsentIndex !== null) {
          const c = this.items[this.lastConsentIndex];
          if (c?.kind === 'runtime_consent' && c.install === 'running') {
            if (
              event.status === 'spawning' ||
              event.status === 'ready' ||
              event.status === 'running'
            ) {
              this.items[this.lastConsentIndex] = { ...c, install: 'done' };
            } else if (event.status === 'error' || event.status === 'exited') {
              this.items[this.lastConsentIndex] = { ...c, install: 'failed' };
            }
          }
        }
        if (event.status === 'ready') {
          for (let index = 0; index < this.items.length; index += 1) {
            const item = this.items[index];
            if (
              item?.kind === 'notice' &&
              item.superseded !== true &&
              isSupersededByReady(item.failure)
            ) {
              this.items[index] =
                item.failure?.reason === 'auth-required' &&
                item.hadAgentOutput &&
                !this.items
                  .slice(index + 1)
                  .some((later) => later.kind === 'message' && later.role === 'user')
                  ? {
                      ...item,
                      seq,
                      text: '',
                      tone: 'error',
                      failure: { reason: 'prompt' },
                      untilNextMessage: true,
                    }
                  : { ...item, superseded: true };
            }
          }
        }
        let noticeIndex: number | null = null;
        if (
          event.status === 'error' ||
          event.status === 'auth_required' ||
          (event.status === 'exited' && event.failure?.reason === 'exited')
        ) {
          if (event.failure !== undefined || (event.detail ?? '') !== '') {
            const next: RenderedNotice = {
              seq,
              kind: 'notice',
              text: event.detail ?? '',
              tone: event.status === 'auth_required' ? 'info' : 'error',
              failure: event.failure ?? null,
              attempts: 1,
            };
            if (this.shownUserMessageSeq !== null)
              next.shownUserMessageSeq = this.shownUserMessageSeq;
            const reason = event.failure?.reason;
            if (reason === 'prompt' || (reason === 'auth-required' && !this.agentsOwnTurn)) {
              if (this.currentTurn?.phase === 'exited') next.agentExited = true;
              if (this.hadAgentOutput()) next.hadAgentOutput = true;
              if (reason === 'prompt' || next.hadAgentOutput) this.shownUserMessageSeq = null;
            }
            const last = this.items[this.items.length - 1];
            if (last?.kind === 'notice' && last.superseded !== true && isSameFailure(last, next)) {
              const merged: RenderedNotice = {
                ...last,
                seq,
                failure: event.status === 'auth_required' ? next.failure : last.failure,
                attempts: last.attempts + 1,
              };
              if (next.shownUserMessageSeq !== undefined)
                merged.shownUserMessageSeq = next.shownUserMessageSeq;
              this.items[this.items.length - 1] = merged;
            } else {
              this.items.push(next);
            }
            noticeIndex = this.items.length - 1;
          }
        }
        if (event.status === 'exited') this.exitTurn(event.ts);
        if (decidesEndedTurn(event))
          this.settleEndedTurn(
            event.status === 'spawning' ? null : seq,
            event.failure !== undefined,
            noticeIndex,
          );
        break;
      }
      case 'permission_request': {
        const toolCallId = event.toolCall.toolCallId ?? null;
        const callIndex = toolCallId === null ? undefined : this.toolCallIndex.get(toolCallId);
        const call = callIndex === undefined ? undefined : this.items[callIndex];
        const linked = call?.kind === 'tool_call' ? call : undefined;
        const toolKind = event.toolCall.kind ?? linked?.toolKind ?? 'other';
        const identity =
          acpReportedToolIdentity(this.agent?.id ?? null, event.toolCall) ??
          linked?.identity ??
          null;
        const permission: RenderedPermission = {
          kind: 'permission',
          requestId: event.requestId,
          title: event.toolCall.title ?? t`Permission required`,
          toolKind,
          identity,
          ...(shellCommandOf(toolKind, event.toolCall.rawInput, identity) ?? { command: null }),
          options: event.options,
          resolved: null,
          toolCallId,
          mergedIntoToolCall: callIndex !== undefined,
          seq,
        };
        this.permissionIndex.set(event.requestId, this.items.length);
        if (toolCallId !== null) {
          this.permissionByToolCall.set(toolCallId, this.items.length);
          this.permissionsByToolCall[toolCallId] = permission;
        }
        this.items.push(permission);
        if (linked) this.fillPermissionCommand(linked);
        break;
      }
      case 'permission_resolved': {
        const index = this.permissionIndex.get(event.requestId);
        if (index === undefined) break;
        const target = this.items[index];
        if (target.kind !== 'permission') break;
        this.resolvePermission(index, target, { optionId: event.optionId, auto: event.auto });
        break;
      }
      case 'elicitation_request':
        this.items.push({
          kind: 'elicitation',
          requestId: event.requestId,
          message: event.message,
          fields: event.fields,
          resolved: null,
        });
        break;
      case 'elicitation_resolved': {
        const index = this.items.findIndex(
          (item) => item.kind === 'elicitation' && item.requestId === event.requestId,
        );
        const item = this.items[index];
        if (item?.kind === 'elicitation')
          this.items[index] = {
            ...item,
            resolved: {
              action: event.action,
              content: event.action === 'accept' ? event.content : null,
              auto: event.auto,
            },
          };
        break;
      }
      case 'binary_consent_request':
        this.closePendingBinaryConsents();
        this.items.push({ ...event, kind: 'binary_consent', resolved: null });
        break;
      case 'binary_consent_resolved': {
        const index = this.items.findIndex(
          (item) => item.kind === 'binary_consent' && item.requestId === event.requestId,
        );
        const item = this.items[index];
        if (item?.kind === 'binary_consent')
          this.items[index] = { ...item, resolved: event.decision };
        break;
      }
      case 'runtime_consent_request':
        this.runtimeConsentIndex.set(event.requestId, this.items.length);
        this.lastConsentIndex = this.items.length;
        this.items.push({
          kind: 'runtime_consent',
          requestId: event.requestId,
          runtime: event.runtime,
          displayName: event.displayName,
          provides: event.provides,
          version: event.version,
          approxSizeMB: event.approxSizeMB,
          sourceHost: event.sourceHost,
          agentName: event.agentName,
          reason: event.reason ?? 'missing',
          resolved: null,
          install: null,
          progress: null,
        });
        break;
      case 'runtime_consent_resolved': {
        const index = this.runtimeConsentIndex.get(event.requestId);
        if (index === undefined) break;
        const target = this.items[index];
        if (target.kind !== 'runtime_consent') break;
        this.items[index] = {
          ...target,
          resolved: event.decision,
          install: event.decision === 'granted' ? 'running' : null,
        };
        break;
      }
      case 'pi_bridge_consent_request':
        this.piBridgeIndex.set(event.requestId, this.items.length);
        this.items.push({
          kind: 'pi_bridge',
          row: 'prompted',
          prompt: {
            requestId: event.requestId,
            agentName: event.agentName,
            cwd: event.cwd,
            otherExtensions: event.otherExtensions ?? [],
          },
          bridgePath: event.bridgePath,
          decision: null,
          outcome: null,
        });
        break;
      case 'project_trust_consent_request':
        this.projectTrustIndex.set(event.requestId, this.items.length);
        this.items.push({
          kind: 'project_trust',
          requestId: event.requestId,
          agentName: event.agentName,
          agentId: event.agentId,
          brainId: event.brainId,
          sharedBrain: event.sharedBrain === true,
          withoutConfig: event.withoutConfig ?? 'skips',
          brainName: event.brainName,
          found: event.found,
          omitted: event.omitted ?? 0,
          complete: event.complete,
          decision: null,
          saved: false,
        });
        break;
      case 'project_config_changed':
        this.items.push({
          kind: 'project_config_changed',
          brainName: event.brainName,
          added: event.added,
          changed: event.changed,
          earlier: event.earlier === true,
          omitted: event.omitted ?? 0,
          incomplete: event.incomplete === true,
        });
        break;
      case 'project_trust_consent_resolved': {
        const index = this.projectTrustIndex.get(event.requestId);
        if (index === undefined) break;
        const target = this.items[index];
        if (target.kind !== 'project_trust') break;
        this.items[index] = { ...target, decision: event.decision, saved: event.saved === true };
        break;
      }
      case 'pi_bridge_consent_resolved': {
        const index = this.piBridgeIndex.get(event.requestId);
        if (index === undefined) break;
        const target = this.items[index];
        if (target.kind !== 'pi_bridge') break;
        this.items[index] = { ...target, decision: event.decision };
        break;
      }
      case 'pi_bridge_status': {
        const outcome = { state: event.state, detail: event.detail ?? null };
        const index =
          event.requestId === undefined ? undefined : this.piBridgeIndex.get(event.requestId);
        const target = index === undefined ? undefined : this.items[index];
        if (index !== undefined && target?.kind === 'pi_bridge') {
          this.items[index] = { ...target, outcome };
          break;
        }
        this.items.push({
          kind: 'pi_bridge',
          row: 'notice',
          prompt: null,
          bridgePath: event.bridgePath,
          decision: null,
          outcome,
        });
        break;
      }
      case 'runtime_install_progress': {
        if (this.lastConsentIndex === null) break;
        const target = this.items[this.lastConsentIndex];
        if (target === undefined || target.kind !== 'runtime_consent') break;
        this.items[this.lastConsentIndex] = {
          ...target,
          progress: {
            receivedBytes: event.receivedBytes ?? 0,
            totalBytes: event.totalBytes ?? null,
          },
        };
        break;
      }
      case 'terminal_created':
        this.turnWorkedWithoutRow = true;
        if (event.preserveOutput && this.terminals[event.terminalId]) {
          const previous = this.terminals[event.terminalId];
          this.terminals[event.terminalId] = {
            ...previous,
            command: event.command || previous.command,
          };
          break;
        }
        this.terminals[event.terminalId] = {
          terminalId: event.terminalId,
          command: event.command,
          args: event.args,
          output: '',
          truncated: false,
          exit: null,
        };
        break;
      case 'terminal_output': {
        const terminal = this.terminals[event.terminalId];
        if (terminal === undefined) break;
        let output = terminal.output + event.chunk;
        let truncated = terminal.truncated;
        if (output.length > TERMINAL_RENDER_CHAR_CAP) {
          output = output.slice(-TERMINAL_RENDER_CHAR_CAP);
          truncated = true;
        }
        this.terminals[event.terminalId] = { ...terminal, output, truncated };
        break;
      }
      case 'terminal_exit': {
        const terminal = this.terminals[event.terminalId];
        if (terminal === undefined) break;
        this.terminals[event.terminalId] = {
          ...terminal,
          exit: { exitCode: event.exitCode, signal: event.signal },
        };
        break;
      }
      case 'terminal_reopened': {
        const terminal = this.terminals[event.terminalId];
        if (terminal) this.terminals[event.terminalId] = { ...terminal, exit: null };
        break;
      }
      case 'background_tools':
        this.backgroundUnknown = event.unreported === true;
        this.backgroundTools = new Set(event.ids);
        this.backgroundTerminals = new Set(event.terminals);
        if (event.idle && this.currentTurn?.phase !== 'running') this.stopUnfinishedToolCalls();
        break;
      case 'usage_cleared':
        this.tokenUsage = null;
        break;
      case 'session_update': {
        const itemCount = this.items.length;
        this.applyUpdate(event.update, seq, event.ts, event.preview === true);
        const turn = this.currentTurn;
        if (
          turn?.phase === 'settled' &&
          turn.movesWithLateOutput &&
          this.items.length > itemCount
        ) {
          this.currentTurn = { ...turn, turn: { ...turn.turn, itemsBefore: this.items.length } };
        }
        break;
      }
      default:
        break;
    }
  }

  private mergePermissionInto(toolCallId: string): void {
    const index = this.permissionByToolCall.get(toolCallId);
    if (index === undefined) return;
    const target = this.items[index];
    if (target === undefined || target.kind !== 'permission' || target.mergedIntoToolCall) return;
    const merged: RenderedPermission = { ...target, mergedIntoToolCall: true };
    this.items[index] = merged;
    this.permissionsByToolCall[toolCallId] = merged;
  }

  private fillPermissionCommand({
    toolCallId,
    toolKind,
    rawInput,
    identity,
  }: RenderedToolCall): void {
    const index = this.permissionByToolCall.get(toolCallId);
    if (index === undefined) return;
    const target = this.items[index];
    if (target?.kind !== 'permission' || target.resolved !== null || target.command !== null)
      return;
    const command = shellCommandOf(
      target.toolKind === 'other' ? toolKind : target.toolKind,
      rawInput,
      target.identity ?? identity,
    );
    if (command === null) return;
    const filled: RenderedPermission = { ...target, ...command };
    this.items[index] = filled;
    this.permissionsByToolCall[toolCallId] = filled;
  }

  private pushMessageChunk(
    role: RenderedMessage['role'],
    messageId: string,
    text: string,
    ts: number,
    replace = false,
    preview = false,
  ): void {
    const key = `${role}:${messageId}`;
    const messages = preview ? this.previewMessages : this.messageIndex;
    const index = messages.get(key);
    if (index !== undefined && (preview || index === this.items.length - 1)) {
      const existing = this.items[index] as RenderedMessage;
      this.items[index] =
        existing.role === 'user'
          ? { ...existing, text: existing.text + text }
          : { ...existing, text: replace ? text : existing.text + text, sentAt: ts };
      return;
    }
    messages.set(key, this.items.length);
    this.items.push(
      role === 'user'
        ? { kind: 'message', role, text, messageId }
        : { kind: 'message', role, text, messageId, turn: this.turn, sentAt: ts },
    );
  }

  private hadAgentOutput(): boolean {
    const turn = this.currentTurn;
    if (turn === null || turn.phase === 'ended' || turn.phase === 'settled') return false;
    return this.turnWorkedWithoutRow || this.items.slice(this.turnFrom).some(showsAgentWork);
  }

  private endRunningTurn({
    stopReason,
    unwatchedMs,
    ts: endedAt,
  }: Extract<ThreadEvent, { kind: 'turn_ended' }>): void {
    const turn = this.currentTurn;
    if (turn?.phase !== 'running') return;
    this.currentTurn =
      stopReason === 'cancelled'
        ? {
            ...turn,
            phase: 'cancelled',
            endedAt,
            itemsBefore: null,
            ...(unwatchedMs === undefined ? {} : { unwatchedMs }),
          }
        : {
            ...turn,
            phase: 'ended',
            endedAt,
            outcome: 'completed',
          };
  }

  private exitTurn(exitedAt: number): void {
    const turn = this.currentTurn;
    if (turn?.phase === 'running') {
      this.currentTurn = {
        ...turn,
        phase: 'exited',
        endedAt: exitedAt,
        outcome: 'failed',
        itemsBefore: null,
      };
    } else if (turn?.phase === 'cancelled') {
      this.currentTurn = { ...turn, phase: 'exited', outcome: 'stopped' };
    }
  }

  private settleEndedTurn(
    stoppedAtSeq: number | null,
    failed: boolean,
    noticeIndex: number | null,
  ): void {
    const turn = this.currentTurn;
    if (turn === null || turn.phase === 'running' || turn.phase === 'settled') return;
    const shown = turn.phase === 'cancelled' ? 'stopped' : turn.outcome;
    const outcome = failed && shown === 'stopped' ? 'failed' : shown;
    const heldAt = turn.phase === 'ended' ? null : turn.itemsBefore;
    const ended: EndedTurn = {
      startedAt: turn.startedAt,
      endedAt: turn.endedAt,
      outcome,
      itemsBefore: heldAt ?? this.items.length,
      ...(turn.phase !== 'ended' && turn.unwatchedMs !== undefined
        ? { unwatchedMs: turn.unwatchedMs }
        : {}),
      ...(noticeIndex === null ? {} : { noticeIndex }),
    };
    if (outcome === 'stopped' && stoppedAtSeq !== null)
      this.lastOutput = { kind: 'stopped', seq: stoppedAtSeq, turn: ended };
    this.currentTurn = {
      phase: 'settled',
      turn: ended,
      openedBy: turn.openedBy,
      movesWithLateOutput: heldAt === null,
    };
  }

  private endTurnBeforeMessage(seq: number): void {
    const turn = this.currentTurn;
    if (turn?.phase !== 'cancelled' && turn?.phase !== 'exited') {
      this.closeTurn(seq);
      return;
    }
    if (turn.itemsBefore === null) this.currentTurn = { ...turn, itemsBefore: this.items.length };
  }

  private closeTurn(seq: number): void {
    this.settleEndedTurn(seq, false, null);
    const turn = this.currentTurn;
    if (turn?.phase !== 'settled') return;
    this.settledTurns.push({ turn: turn.turn, openedBy: turn.openedBy });
    this.currentTurn = null;
  }

  private scopedEvent(event: ThreadEvent, seq: number): ThreadEvent {
    const scope = (id: string) => JSON.stringify([seq, id]);
    if ('terminalId' in event) return { ...event, terminalId: scope(event.terminalId) };
    if (event.kind === 'background_tools')
      return { ...event, ids: event.ids.map(scope), terminals: event.terminals?.map(scope) };
    if (event.kind === 'permission_request')
      return {
        ...event,
        toolCall: { ...event.toolCall, toolCallId: scope(event.toolCall.toolCallId) },
      };
    if (
      event.kind === 'session_update' &&
      (event.update.sessionUpdate === 'tool_call' ||
        event.update.sessionUpdate === 'tool_call_update')
    ) {
      const update = { ...event.update };
      update.toolCallId = scope(update.toolCallId);
      if (update.content)
        update.content = update.content.map((block) =>
          block.type === 'terminal' ? { ...block, terminalId: scope(block.terminalId) } : block,
        );
      return { ...event, update };
    }
    return event;
  }

  private stopUnfinishedToolCalls(): void {
    if (this.backgroundUnknown) return;
    for (const index of this.toolCallIndex.values()) {
      const call = this.items[index];
      if (
        call?.kind === 'tool_call' &&
        !this.backgroundTools.has(call.toolCallId) &&
        !call.terminalIds.some((id) => this.backgroundTerminals.has(id)) &&
        isUnfinishedToolStatus(call.status)
      ) {
        this.items[index] = { ...call, status: 'stopped' };
      }
    }
  }

  private applyUpdate(update: SessionUpdate, seq: number, ts: number, preview: boolean): void {
    if (
      preview &&
      update.sessionUpdate === 'tool_call' &&
      this.toolCallIndex.has(update.toolCallId)
    ) {
      this.applyUpdate({ ...update, sessionUpdate: 'tool_call_update' }, seq, ts, true);
      return;
    }
    switch (update.sessionUpdate) {
      case 'session_message':
      case 'session_message_chunk': {
        const id = update.messageId;
        const index = this.items.findIndex(
          (item, i) =>
            i >= this.activityStart &&
            item.kind === 'agent_notice' &&
            item.source === 'session' &&
            item.activityId === id,
        );
        const previous = this.items[index];
        const before = previous?.kind === 'agent_notice' ? previous : undefined;
        const sender =
          update.sessionUpdate === 'session_message' && update.senderSessionId !== undefined
            ? update.senderSessionId
            : before?.sender;
        const recipient =
          update.sessionUpdate === 'session_message' && update.recipientSessionId !== undefined
            ? update.recipientSessionId
            : before?.recipient;
        const text =
          update.sessionUpdate === 'session_message'
            ? update.content === undefined
              ? (before?.text ?? '')
              : (update.content ?? []).map(textFromContent).join('')
            : (before?.text ?? '') + (textFromContent(update.content) ?? '');
        const item: RenderedAgentNotice = {
          kind: 'agent_notice',
          source: 'session',
          sender,
          recipient,
          label: [sender ?? '…', recipient ?? '…'].join(' → '),
          activityId: id,
          severity: 'info',
          seq,
          text,
        };
        if (index < 0) this.items.push(item);
        else this.items[index] = item;
        break;
      }
      case 'agent_message_chunk': {
        const text = textFromContent(update.content);
        if (text === null) break;
        if (isCodexLegacyWarningUpdate(update, this.agent)) {
          this.items.push({
            kind: 'agent_notice',
            source: 'codex_legacy',
            severity: 'warning',
            text,
            seq,
          });
          break;
        }
        this.pushMessageChunk(
          'agent',
          messageId(update),
          text,
          ts,
          preview && update._meta?.replaceMessage === true,
          preview,
        );
        break;
      }
      case 'agent_thought_chunk': {
        const text = textFromContent(update.content);
        if (text !== null)
          this.pushMessageChunk(
            'thought',
            messageId(update),
            text,
            ts,
            preview && update._meta?.replaceMessage === true,
            preview,
          );
        break;
      }
      case 'user_message_chunk': {
        const text = textFromContent(update.content);
        if (text !== null) this.pushMessageChunk('user', messageId(update), text, ts);
        break;
      }
      case 'tool_call': {
        const call: RenderedToolCall = {
          kind: 'tool_call',
          toolCallId: update.toolCallId,
          title: update.title ?? t`Tool call`,
          toolKind: update.kind ?? 'other',
          status: update.status ?? 'pending',
          diffs: [],
          terminalIds: [],
          content: [],
          printed: printedOutput(undefined, update),
          locations: normalizeLocations(update.locations),
          rawInput: update.rawInput,
          identity: acpReportedToolIdentity(this.agent?.id ?? null, update),
        };
        mergeToolContent(call, update.content, false, preview);
        if (
          this.agent?.source === 'registry' &&
          this.agent.id === CODEX_AGENT_ID &&
          call.status === 'failed' &&
          call.content.length === 1 &&
          chatServers.some(
            (server) =>
              call.toolCallId.startsWith(`mcp_startup.${server}.`) &&
              call.title === `mcp__${server}__startup` &&
              call.content[0] ===
                `[codex-acp] MCP server \`${server}\` was not started, because the Codex config already defines an MCP server with this name. Codex uses its own entry, or no server if that entry is disabled.`,
          )
        )
          break;
        this.toolCallIndex.set(update.toolCallId, this.items.length);
        this.items.push(call);
        this.mergePermissionInto(update.toolCallId);
        this.fillPermissionCommand(call);
        break;
      }
      case 'tool_call_update': {
        const index = this.toolCallIndex.get(update.toolCallId);
        if (index === undefined) break;
        const existing = this.items[index];
        if (existing.kind !== 'tool_call') break;
        const call: RenderedToolCall = {
          ...existing,
          terminalIds: [...existing.terminalIds],
          printed: printedOutput(existing.printed, update),
        };
        if (update.status) call.status = update.status;
        if (update.title) call.title = update.title;
        if (update.locations) {
          const next = normalizeLocations(update.locations);
          call.locations =
            preview && update._meta?.appendToolContent === true
              ? [
                  ...existing.locations,
                  ...next.filter(
                    (location) =>
                      !existing.locations.some((previous) => previous.path === location.path),
                  ),
                ]
              : next;
        }
        const rawInput = update.rawInput;
        if (rawInput !== undefined) {
          call.rawInput = rawInput;
        }
        call.identity =
          acpReportedToolIdentity(this.agent?.id ?? null, {
            _meta: update._meta,
            rawInput: call.rawInput,
          }) ?? call.identity;
        mergeToolContent(
          call,
          update.content,
          preview && update._meta?.appendToolContent === true,
          preview,
        );
        this.fillPermissionCommand(call);
        this.items[index] = call;
        break;
      }
      case 'plan_removed': {
        if (this.planId !== update.planId) break;
        this.plan = [];
        this.markdownPlan = undefined;
        this.planId = undefined;
        this.planOutlivedAgent = false;
        break;
      }
      case 'plan_update': {
        this.turnWorkedWithoutRow = true;
        this.planOutlivedAgent = false;
        this.planId = update.plan.planId;
        this.plan = update.plan.type === 'items' ? update.plan.entries : [];
        this.markdownPlan = update.plan.type === 'markdown' ? update.plan.content : undefined;
        break;
      }
      case 'plan': {
        this.markdownPlan = undefined;
        this.planId = undefined;
        const entries = (update as { entries?: unknown }).entries;
        if (Array.isArray(entries)) {
          this.turnWorkedWithoutRow = true;
          this.planOutlivedAgent = false;
          this.plan = entries
            .map((e) => e as Record<string, unknown>)
            .filter((e) => typeof e.content === 'string')
            .map((e) => ({
              content: e.content as string,
              priority: typeof e.priority === 'string' ? e.priority : undefined,
              status: typeof e.status === 'string' ? e.status : undefined,
            }));
        }
        break;
      }
      case 'compaction_update':
      case 'compaction_summary_chunk':
      case 'subagent_update': {
        const child = update.sessionUpdate === 'subagent_update';
        const source = child ? 'subagent' : 'compaction';
        const activityId = child ? update.sessionId : update.compactionId;
        const index = this.items.findIndex(
          (item, i) =>
            i >= this.activityStart &&
            item.kind === 'agent_notice' &&
            item.source === source &&
            item.activityId === activityId,
        );
        const previous = this.items[index];
        const item: RenderedAgentNotice =
          previous?.kind === 'agent_notice'
            ? { ...previous, seq }
            : { kind: 'agent_notice', source, activityId, severity: 'info', seq, text: '' };
        if (child) {
          if (update.title !== undefined) item.label = update.title ?? undefined;
          if (update.description !== undefined) item.text = update.description ?? '';
          if (update.state !== undefined) {
            const state = update.state;
            const reason = state?.state === 'idle' ? state.stopReason : undefined;
            item.status =
              reason === 'cancelled' ? 'cancelled' : reason === 'error' ? 'failed' : state?.state;
          }
        } else if (update.sessionUpdate === 'compaction_update') {
          item.status = update.status;
          if (update.summary !== undefined)
            item.text = update.summary?.map(textFromContent).join('') ?? '';
          if (update.error) item.text = update.error;
        } else item.text += textFromContent(update.content) ?? '';
        if (index < 0) this.items.push(item);
        else this.items[index] = item;
        break;
      }
      case 'notice': {
        this.items.push({
          kind: 'agent_notice',
          source: 'agent',
          severity: update.severity,
          text: [update.title, update.description].filter(Boolean).join('\n\n'),
          seq,
        });
        break;
      }
      case 'usage_update': {
        const u = update as { used?: unknown; size?: unknown };
        this.tokenUsage = {
          used: typeof u.used === 'number' ? u.used : undefined,
          size: typeof u.size === 'number' ? u.size : undefined,
        };
        break;
      }
      default: {
        const usage = (update as { usage?: { used?: number; size?: number } }).usage;
        if (usage !== undefined) this.tokenUsage = { used: usage.used, size: usage.size };
        break;
      }
    }
  }
}

export function threadHasUserMessage(model: Pick<ThreadRenderModel, 'items'>): boolean {
  return model.items.some(
    (item) => item.kind === 'message' && item.role === 'user' && item.unsent !== true,
  );
}

export function buildThreadRenderModel(
  events: readonly ThreadEvent[],
  agent: CodexLegacyAgentIdentity | null,
): ThreadRenderModel {
  return new ThreadRenderModelBuilder(agent).sync(events);
}

export type PermissionOutcome =
  | { kind: 'approved'; auto: boolean; optionName: string | null }
  | { kind: 'denied'; auto: boolean; optionName: string | null }
  | { kind: 'dismissed' }
  | null;

export function resolvePermissionOutcome(
  item: Extract<RenderedItem, { kind: 'permission' }>,
): PermissionOutcome {
  const resolved = item.resolved;
  if (resolved === null) return null;
  if (resolved.optionId === null) {
    return resolved.auto
      ? { kind: 'dismissed' }
      : { kind: 'denied', auto: false, optionName: null };
  }
  const chosen = item.options.find((option) => option.optionId === resolved.optionId);
  if (chosen === undefined) {
    return { kind: 'dismissed' };
  }
  const denied = chosen.kind.startsWith('reject');
  const approved = chosen.kind.startsWith('allow');
  if (!denied && !approved) return { kind: 'dismissed' };
  return {
    kind: denied ? 'denied' : 'approved',
    auto: resolved.auto,
    optionName: chosen.name,
  };
}

function messageId(update: SessionUpdate): string {
  const id = (update as { messageId?: unknown }).messageId;
  return typeof id === 'string' ? id : 'default';
}

function normalizeLocations(locations: unknown): Array<{ path: string; line?: number }> {
  if (!Array.isArray(locations)) return [];
  return locations
    .map((l) => l as { path?: unknown; line?: unknown })
    .filter((l) => typeof l.path === 'string')
    .map((l) => ({
      path: l.path as string,
      line: typeof l.line === 'number' ? l.line : undefined,
    }));
}

function isSameFailure(a: RenderedNotice, b: RenderedNotice): boolean {
  if (a.tone !== b.tone) return false;
  if (a.text !== b.text) return false;
  if (a.hadAgentOutput !== b.hadAgentOutput) return false;
  if ((a.failure === null) !== (b.failure === null)) return false;
  if (a.failure !== null && b.failure !== null) {
    if (a.failure.reason !== b.failure.reason) return false;
    if (
      a.failure.reason === 'session-setup' &&
      b.failure.reason === 'session-setup' &&
      a.failure.explanation !== b.failure.explanation
    )
      return false;
    if (a.failure.installReason !== b.failure.installReason) return false;
    if ((a.failure.agentMessage ?? '') !== (b.failure.agentMessage ?? '')) return false;
    if ((a.failure.machineDetail ?? '') !== (b.failure.machineDetail ?? '')) return false;
    if (!isSameExit(a.failure.exit, b.failure.exit)) return false;
  }
  return true;
}

function isSameExit(a: ThreadFailureDetail['exit'], b: ThreadFailureDetail['exit']): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.cause === b.cause && a.exitCode === b.exitCode && a.signal === b.signal;
}

function isDiffBlock(b: Record<string, unknown>): b is Record<string, unknown> & {
  path: string;
  newText: string;
} {
  return b.type === 'diff' && typeof b.path === 'string' && typeof b.newText === 'string';
}

function mergeToolContent(
  call: RenderedToolCall,
  content: unknown,
  append = false,
  preview = false,
): void {
  if (!Array.isArray(content)) return;
  if (preview && !append) {
    call.terminalIds = [];
    call.diffs = [];
    call.content = [];
  }
  const diffs: RenderedToolCall['diffs'] = [];
  const texts: string[] = [];
  for (const block of content) {
    const b = block as Record<string, unknown>;
    if (isDiffBlock(b)) {
      diffs.push({
        path: b.path,
        oldText: typeof b.oldText === 'string' ? b.oldText : null,
        newText: b.newText,
      });
    } else if (b.type === 'terminal' && typeof b.terminalId === 'string') {
      if (!call.terminalIds.includes(b.terminalId)) call.terminalIds.push(b.terminalId);
    } else if (b.type === 'content') {
      const text = textFromContent(b.content);
      if (text !== null) {
        if (preview && asRecord(b._meta)?.patchFormat === 'git_patch') diffs.push({ patch: text });
        else texts.push(text);
      }
    } else {
      const text = textFromContent(b);
      if (text !== null) texts.push(text);
    }
  }
  if (diffs.length > 0) call.diffs = append ? [...call.diffs, ...diffs] : diffs;
  if (texts.length > 0) call.content = append ? [...call.content, ...texts] : texts;
}
