import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { markdownToPlainText } from '@inkeep/openknowledge-core/markdown/plain-text';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { t } from '@lingui/core/macro';
import { type RefObject, useEffect, useEffectEvent, useLayoutEffect, useRef } from 'react';
import { type StepKind, stepRunLabel, turnEndText } from '@/lib/acp/step-run-copy';
import { isMissingLogEntry, type ThreadState } from '@/lib/acp/thread-client';
import {
  agentActivityLabel,
  type RenderedItem,
  type ThreadOutput,
  type ThreadRenderModel,
} from '@/lib/acp/thread-event-model';
import { promptFailureHeadline } from '@/lib/acp/thread-install-failure-copy';
import { segmentRows, type TurnSegment } from '@/lib/acp/transcript-segments';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import type { ThreadRecoveryStateKind } from './thread-recovery-state';
import { transcriptItemId } from './transcript-item-id';

export const KEYS_AT_REST_MS = 1_000;
export const REQUESTS_TOGETHER_MS = 100;
const NOT_SAID_YET = 0;

function startSpeech() {
  const host = document.createElement('div');
  host.className = 'sr-only';
  host.dataset.testid = 'chat-announcements';
  document.body.append(host);
  function prepare(urgent: boolean) {
    const next = document.createElement('div');
    if (!urgent) next.setAttribute('role', 'status');
    next.setAttribute('aria-live', urgent ? 'assertive' : 'polite');
    next.setAttribute('aria-atomic', 'true');
    host.append(next);
    return next;
  }
  let polite = prepare(false);
  let alert = prepare(true);
  let frame: number | undefined;
  const listeners = new Set<() => void>();
  let pause: number | undefined;
  const wake = () => {
    for (const read of listeners) read();
  };
  function waitForEmptyFrame() {
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = undefined;
        wake();
      });
    });
  }
  waitForEmptyFrame();
  const holdFor = (ms: number) => {
    clearTimeout(pause);
    pause = window.setTimeout(() => {
      pause = undefined;
      wake();
    }, ms);
  };
  const typing = () => holdFor(KEYS_AT_REST_MS);
  const inFront = () => document.visibilityState === 'visible' && document.hasFocus();
  const settleInFront = () => {
    if (!inFront()) return;
    if (frame !== undefined) cancelAnimationFrame(frame);
    waitForEmptyFrame();
  };
  window.addEventListener('keydown', typing, true);
  window.addEventListener('focus', settleInFront);
  document.addEventListener('visibilitychange', settleInFront);
  return {
    listeners,
    wake,
    holdFor,
    get available() {
      return frame === undefined && pause === undefined && inFront();
    },
    say(text: string, urgent = false) {
      const spoken = urgent ? alert : polite;
      if (urgent) alert = prepare(true);
      else polite = prepare(false);
      waitForEmptyFrame();
      spoken.textContent = text;
      window.setTimeout(() => spoken.remove(), 1000);
    },
    dispose() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(pause);
      window.removeEventListener('keydown', typing, true);
      window.removeEventListener('focus', settleInFront);
      document.removeEventListener('visibilitychange', settleInFront);
      host.remove();
    },
  };
}

// precedent #project-scope-as-one-unit app-wide: open chats from several places share the window's keyboard and live regions.
let speech: ReturnType<typeof startSpeech> | undefined;

function subscribe(wake: () => void) {
  speech ??= startSpeech();
  const speaker = speech;
  speaker.listeners.add(wake);
  return () => {
    speaker.listeners.delete(wake);
    if (speaker.listeners.size === 0) {
      speaker.dispose();
      speech = undefined;
    }
  };
}

interface ChatMark {
  output: number;
  notice: number;
  spokenItems: number;
  progress: string;
  failure: string;
  reminders: Map<string, number>;
}

let marks = new WeakMap<ThreadState['events'][number], ChatMark>();
registerBrainScopeReset(() => {
  marks = new WeakMap();
});

function outputText(
  output: ThreadOutput,
  spokenItems: number,
  agentName: string,
  segments: readonly TurnSegment<StepKind>[],
  focused: boolean,
  hiddenTitle: string | null,
) {
  const locale = i18n.locale;
  if (output.kind === 'stopped') return turnEndText(output.turn, locale, 'long');
  const from = Math.max(output.from, spokenItems);
  let steps = '';
  let text = '';
  for (const segment of segments) {
    for (const row of segmentRows(segment)) {
      const index = row.kind === 'steps' ? row.run.steps[0].modelIndex : row.entry.modelIndex;
      if (index < from || index >= output.until) continue;
      if (row.kind === 'steps') {
        steps = stepRunLabel(row.run.summary, locale);
      } else if (row.entry.item.kind === 'message' && row.entry.item.role === 'agent') {
        text = row.entry.item.text;
      }
    }
  }
  if (hiddenTitle !== null)
    return text
      ? t`${hiddenTitle}: ${agentName} replied`
      : t`${hiddenTitle}: ${agentName} finished`;
  const plain = markdownToPlainText(text).trim();
  if (output.kind === 'message') return steps ? t`${steps}. ${plain}` : plain;
  if (!plain) return steps ? t`${agentName} finished. ${steps}` : t`${agentName} finished`;
  const answer = focused
    ? plain
    : (new Intl.Segmenter(locale, { granularity: 'sentence' })
        .segment(plain)
        .containing(0)
        ?.segment.trim() ?? plain);
  return t`${agentName} replied. ${answer}`;
}

function promptFailureText(
  item: Extract<RenderedItem, { kind: 'notice' }>,
  agentName: string,
): string {
  const reason = item.failure?.agentMessage;
  const headline = promptFailureHeadline(item, agentName);
  return reason ? `${headline} ${reason}` : headline;
}

function closeToComposer(chat: HTMLElement, row: string): boolean {
  const box = document.activeElement;
  if (
    !(box instanceof HTMLElement) ||
    !chat.contains(box) ||
    !box.matches('[role="textbox"][contenteditable="true"]')
  )
    return false;
  const request = chat.querySelector(`[data-turn-step="${CSS.escape(row)}"]`);
  if (request === null) return false;
  const stops = chat.querySelectorAll<HTMLElement>(
    'button, a[href], input, textarea, select, [tabindex], [contenteditable="true"]',
  );
  let remaining = 3;
  for (let index = Array.from(stops).indexOf(box) - 1; index >= 0 && remaining > 0; index--) {
    const stop = stops[index];
    if (
      stop.tabIndex < 0 ||
      stop.matches(':disabled') ||
      stop.closest('[inert]') ||
      !stop.checkVisibility({ visibilityProperty: true })
    )
      continue;
    if (request.contains(stop)) return true;
    remaining--;
  }
  return false;
}

function waiting(
  item: RenderedItem,
  agentName: string,
  hidden: boolean,
  chat: HTMLElement,
  index: number,
  askedTrust: string | null,
): string | null {
  switch (item.kind) {
    case 'permission': {
      if (item.resolved !== null) return null;
      const title = item.title;
      return !hidden && closeToComposer(chat, transcriptItemId(item, index))
        ? t`${agentName} waits for your approval: ${title}. Shift+Tab reaches it.`
        : t`${agentName} waits for your approval: ${title}.`;
    }
    case 'elicitation': {
      const question = item.message;
      return item.resolved === null ? t`${agentName} asks: ${question}` : null;
    }
    case 'runtime_consent': {
      const { displayName, version } = item;
      return item.resolved === null
        ? t`${agentName} needs your approval to download ${displayName} ${version}.`
        : null;
    }
    case 'project_trust':
      return item.decision === null && item.requestId === askedTrust
        ? t`Allow this brain's agent config?`
        : null;
    case 'pi_bridge': {
      const prompt = item.prompt;
      return prompt !== null && item.decision === null && item.outcome === null
        ? t`Enable OpenKnowledge tools for ${prompt.agentName}?`
        : null;
    }
    case 'binary_consent':
      return hidden && item.resolved === null
        ? t`Run ${item.agentName} ${item.version} without verification?`
        : null;
    case 'agent_notice':
    case 'message':
    case 'tool_call':
    case 'notice':
    case 'project_config_changed':
    case 'divider':
      return null;
    default:
      return item satisfies never;
  }
}

interface ChatSpeech {
  root: RefObject<HTMLElement | null>;
  state: ThreadState | null;
  model: ThreadRenderModel | null;
  agentName: string;
  segments: readonly TurnSegment<StepKind>[];
  info: ThreadInfo;
  canAnswerRequests: boolean;
  progress: string;
  failed: boolean;
  recovery: ThreadRecoveryStateKind;
  askedTrust: string | null;
  signIn: { notice: RenderedItem | undefined; headline: string } | null;
}

export function useChatSpeech({
  root,
  state,
  model,
  agentName,
  segments,
  info,
  canAnswerRequests,
  progress,
  failed,
  recovery,
  askedTrust,
  signIn,
}: ChatSpeech) {
  const current = useRef<ChatMark | undefined>(undefined);
  const reminder = useRef<number | undefined>(undefined);
  const read = useEffectEvent(() => {
    if (state === null || model === null) return;
    const caughtUp = state.lastSeq >= Math.max(state.replayThroughSeq, info.lastSeq);
    if (!caughtUp && recovery === 'idle') return;
    const first = state.events.find((event) => !isMissingLogEntry(event));
    const knownFailure =
      failed && recovery === 'idle' && state.lastSeq <= state.replayThroughSeq ? progress : '';
    const mark = current.current ??
      (first && marks.get(first)) ?? {
        output: Infinity,
        notice: Infinity,
        spokenItems: 0,
        progress: knownFailure,
        failure: knownFailure,
        reminders: new Map<string, number>(),
      };
    if (caughtUp && mark.output === Infinity) mark.output = mark.notice = state.replayThroughSeq;
    current.current = mark;
    if (first !== undefined) marks.set(first, mark);
    if (!speech?.available) return;
    clearTimeout(reminder.current);
    let soonest = Infinity;
    const now = performance.now();
    const chat = root.current;
    if (chat === null) return;
    const hidden =
      chat.closest('[hidden], [inert], [aria-hidden="true"]') !== null ||
      !chat.checkVisibility({ visibilityProperty: true });
    const hiddenTitle = escapeNameForDisplay(info.title);
    if (caughtUp && canAnswerRequests) {
      const due = new Map<string, string>();
      for (const [index, item] of model.items.entries()) {
        const request =
          item === signIn?.notice
            ? signIn.headline
            : waiting(item, agentName, hidden, chat, index, askedTrust);
        if (request === null) continue;
        const key = item.kind === 'notice' ? `${index}:${item.attempts}` : String(index);
        const at = mark.reminders.get(key) ?? NOT_SAID_YET;
        if (at <= now) due.set(key, request);
        else soonest = Math.min(soonest, at);
      }
      if (due.size > 0) {
        const keys = [...due.keys()];
        if (keys.every((key) => !mark.reminders.has(key))) {
          for (const key of keys) mark.reminders.set(key, NOT_SAID_YET);
          speech.holdFor(REQUESTS_TOGETHER_MS);
          return;
        }
        speech.say(
          hidden ? t`${hiddenTitle}: ${agentName} waits for you` : [...due.values()].join(' '),
          true,
        );
        for (const key of keys)
          mark.reminders.set(key, mark.reminders.get(key) ? Infinity : now + 60000);
        return;
      }
    }
    if (soonest !== Infinity) reminder.current = window.setTimeout(speech.wake, soonest - now);

    const focused = !hidden && chat.contains(document.activeElement);
    const latest =
      focused && (info.acpPreview !== 'v2' || model.lastOutput?.kind === 'stopped')
        ? model.lastOutput
        : model.lastReply;
    const output = latest !== undefined && latest.seq > mark.output ? latest : undefined;
    const warning = hidden
      ? undefined
      : model.items
          .filter((item) => item.kind === 'agent_notice')
          .filter((item) => item.seq > mark.notice)
          .sort((a, b) => a.seq - b.seq)[0];
    const failures = model.items.filter(
      (item) =>
        item.kind === 'notice' &&
        item.tone === 'error' &&
        !item.superseded &&
        item.seq !== undefined &&
        item.seq > mark.notice &&
        (hidden || item.failure?.reason === 'prompt'),
    );
    const failure = hidden ? failures.at(-1) : failures[0];

    if (mark.progress !== progress && !(failed && (output || warning || (!hidden && failure)))) {
      mark.progress = progress;
      const news = progress !== mark.failure;
      if (failed) mark.failure = progress;
      else if (recovery !== 'starting-new-chat') mark.failure = '';
      if (progress && news && (!hidden || failed)) {
        speech.say(hidden ? t`${hiddenTitle}: ${agentName} stopped with an error` : progress);
        if (failed && caughtUp) mark.notice = state.lastSeq;
        return;
      }
    }
    if (!caughtUp) return;

    const warnedAt = warning?.kind === 'agent_notice' ? warning.seq : Infinity;
    const failedAt = failure?.kind === 'notice' ? (failure.seq ?? Infinity) : Infinity;
    if (output !== undefined && output.seq <= Math.min(warnedAt, failedAt)) {
      speech.say(
        outputText(
          output,
          mark.spokenItems,
          agentName,
          segments,
          focused,
          hidden ? hiddenTitle : null,
        ),
      );
      mark.output = output.seq;
      if (output.kind !== 'stopped') mark.spokenItems = output.until;
    } else if (warning?.kind === 'agent_notice' && warnedAt < failedAt) {
      const headline = [
        warning.label,
        agentActivityLabel(warning.status),
        warning.text.split('\n', 1)[0].trim(),
      ]
        .filter(Boolean)
        .join(' — ');
      speech.say(t`${agentName} reported: ${headline}`);
      mark.notice = warnedAt;
    } else if (failure?.kind === 'notice') {
      speech.say(
        hidden
          ? t`${hiddenTitle}: ${agentName} stopped with an error`
          : promptFailureText(failure, agentName),
      );
      mark.notice = failedAt;
    } else {
      mark.output = mark.notice = state.lastSeq;
    }
  });

  useLayoutEffect(() => {
    const unsubscribe = subscribe(() => read());
    return () => {
      clearTimeout(reminder.current);
      unsubscribe();
    };
  }, []);
  useEffect(() => {
    read();
  });
}
