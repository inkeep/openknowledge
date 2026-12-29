import type { ToolCall, ToolCallUpdate } from '@agentclientprotocol/sdk';
import {
  type ThreadEvent,
  type ThreadStatus,
  type ThreadStopReason,
  threadTabState,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { UpdateBlockerReason } from '@inkeep/openknowledge-core/desktop-bridge';
import type { ThreadRestart } from './thread-command-state.ts';
import type { ThreadTurnStateKind } from './thread-turn-machine.ts';

export interface UpdateHoldSignal {
  readonly holding: boolean;
  onHold(listener: () => void): () => void;
  onRelease(listener: () => void): () => void;
}

export type UpdateStopKind =
  | 'none'
  | 'awaiting-quiet'
  | 'cancel-sent'
  | 'ending-anyway'
  | 'cancel-unanswered';

export type UpdateStopTrigger =
  | 'stop-requested'
  | 'cut-off'
  | 'grace-expired'
  | 'turn-ended'
  | 'hold-released'
  | 'user-stopped'
  | 'user-closed'
  | 'removed';

export interface UpdateBlocker {
  readonly threadId: string;
  readonly title: string;
  readonly why: UpdateBlockerReason;
}

const UPDATE_INTERRUPTED_YOU =
  'OpenKnowledge interrupted your previous turn to install an update. The user did not ask you to stop.';

export const AFTER_UPDATE_NOTE = `${UPDATE_INTERRUPTED_YOU} Before continuing, check whether your most recent action completed and don't repeat it if it did. Then carry on.`;

export const AFTER_UPDATE_CHECK_NOTE = `${UPDATE_INTERRUPTED_YOU} Before acting on the message below, check whether your most recent action completed and don't repeat it if it did.`;

export interface UpdateHoldClock {
  now(): number;
  defer(run: () => void, ms: number): () => void;
}

export const SYSTEM_UPDATE_HOLD_CLOCK: UpdateHoldClock = {
  now: () => Date.now(),
  defer: (run, ms) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

export interface UpdateBlockerSubject {
  readonly status: ThreadStatus;
  readonly turn: ThreadTurnStateKind;
  readonly restart: ThreadRestart;
  readonly awaitingAnswer: boolean;
  readonly liveTerminals: number;
  readonly previewWorking?: boolean;
  readonly closed: boolean;
  readonly archived: boolean;
}

export function blockerOf(chat: UpdateBlockerSubject): UpdateBlockerReason | null {
  if (chat.closed || chat.archived) return null;
  const state = threadTabState({ status: chat.status });
  if (chat.awaitingAnswer || state === 'needs-you') return 'needs-you';
  if (chat.previewWorking || chat.turn !== 'idle' || state === 'working' || chat.restart !== 'idle')
    return 'working';
  return chat.liveTerminals > 0 ? 'background-command' : null;
}

export type ToolCallReport = Pick<ToolCall | ToolCallUpdate, 'status'> & {
  readonly sessionUpdate: 'tool_call' | 'tool_call_update';
};

export function toolCallOpenAfter(report: ToolCallReport): boolean | null {
  const status = report.status ?? (report.sessionUpdate === 'tool_call' ? 'pending' : null);
  if (status === null) return null;
  return status === 'pending' || status === 'in_progress';
}

export function quietNow(
  openToolCalls: ReadonlySet<string>,
  awaitingPerson: ReadonlySet<string>,
): boolean {
  for (const toolCallId of openToolCalls) {
    if (!awaitingPerson.has(toolCallId)) return false;
  }
  return true;
}

export interface TranscriptTailEntry {
  readonly seq: number;
  readonly kind: ThreadEvent['kind'];
  readonly stopReason?: ThreadStopReason;
}

const ENDS_A_CUT_OFF: ReadonlySet<ThreadEvent['kind']> = new Set([
  'user_message',
  'turn_ended',
  'continued_after_update',
]);

export function cutOffStands(cutOffAtSeq: number, tail: readonly TranscriptTailEntry[]): boolean {
  const cutOff = tail.find((entry) => entry.seq === cutOffAtSeq);
  if (cutOff?.kind !== 'turn_ended' || cutOff.stopReason !== 'cancelled') return false;
  return !tail.some((entry) => entry.seq > cutOffAtSeq && ENDS_A_CUT_OFF.has(entry.kind));
}

export function transcriptTailEntry(seq: number, event: ThreadEvent): TranscriptTailEntry {
  return event.kind === 'turn_ended'
    ? { seq, kind: event.kind, stopReason: event.stopReason }
    : { seq, kind: event.kind };
}
