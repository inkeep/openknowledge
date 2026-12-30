import {
  type AttachmentPart,
  type FirstMessageFate,
  firstMessageState,
  type LaunchFirstMessage,
  type ThreadEvent,
  type ThreadInfo,
  type ThreadInstallFailureReason,
  type ThreadRefusalReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { OK_THREAD_SURFACE_PREAMBLE } from '@inkeep/openknowledge-core/handoff';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { I18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { useLingui } from '@lingui/react/macro';
import { useEffect, useEffectEvent, useSyncExternalStore } from 'react';
import { agentDisplayName } from '@/lib/acp/agent-display';
import type { ChatLaunchRequest, ChatLaunchResult } from '@/lib/acp/chat-launch';
import { clickStamp } from '@/lib/acp/chat-open-timing';
import { isChatHeldAcrossBrains, onHeldChatsReleased } from '@/lib/acp/held-chats';
import { asksAboutPassage } from '@/lib/acp/passage-attachment';
import { type RestageFailure, restageAttachments } from '@/lib/acp/restage-attachments';
import { attachmentPathLines, attachmentSourceRoot } from '@/lib/acp/thread-attachment-paths';
import type { AgentThreadClient } from '@/lib/acp/thread-client';
import { threadInstallFailureCopy } from '@/lib/acp/thread-install-failure-copy';
import { threadRefusalCopy } from '@/lib/acp/thread-refusal-copy';
import type { QuestionClaim } from '@/lib/acp/unsent-questions';
import { registerBrainScopeReset } from '@/lib/brain-scope';

export type FirstMessage = LaunchFirstMessage;

export type FirstMessageSendVia = 'send' | 'new-chat';

export type FirstMessageProblem =
  | { readonly kind: 'refused'; readonly reason: ThreadRefusalReason | null }
  | { readonly kind: 'files'; readonly name: string | null; readonly reason: RestageFailure }
  | { readonly kind: 'busy' }
  | { readonly kind: 'not-sent' }
  | { readonly kind: 'too-large'; readonly via: FirstMessageSendVia }
  | {
      readonly kind: 'launch';
      readonly message: string;
      readonly installReason: ThreadInstallFailureReason | null;
    };

export type FirstMessageRecipient = Readonly<Pick<ThreadInfo['agent'], 'source' | 'id' | 'name'>>;

export interface HeldFirstMessage {
  readonly message: FirstMessage;
  readonly newChatWith?: FirstMessageRecipient;
  readonly edited?: boolean;
  readonly sendingFrom: string | null;
  readonly problem: FirstMessageProblem | null;
  readonly uncertain: FirstMessageSendVia | null;
  readonly attemptFrom: number | null;
  readonly unconfirmedAtRoster: number | null;
  readonly recovered?: true;
  readonly tooLargeVia: FirstMessageSendVia | null;
}

export type FirstMessageSendOutcome =
  | { readonly kind: 'sent' }
  | { readonly kind: 'refused'; readonly problem: FirstMessageProblem }
  | { readonly kind: 'unconfirmed'; readonly roster: number; readonly via: FirstMessageSendVia };

const held = new Map<string, HeldFirstMessage>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function letGoOf(released: (threadId: string) => boolean): void {
  let dropped = false;
  for (const threadId of held.keys()) {
    if (!released(threadId)) continue;
    held.delete(threadId);
    dropped = true;
  }
  if (dropped) notify();
}

registerBrainScopeReset(() => letGoOf((threadId) => !isChatHeldAcrossBrains(threadId)));
onHeldChatsReleased(letGoOf);

function promptOnlyFromApp(message: FirstMessage): boolean {
  return message.shownAs === undefined && message.content.startsWith(OK_THREAD_SURFACE_PREAMBLE);
}

export function worthHolding(message: FirstMessage): boolean {
  return !promptOnlyFromApp(message) || (message.attachments?.length ?? 0) > 0;
}

export function firstMessageWording(message: FirstMessage): string {
  return promptOnlyFromApp(message) ? '' : (message.shownAs ?? message.content).trim();
}

export function asksQuestion(message: FirstMessage): boolean {
  return firstMessageWording(message) !== '' || (message.attachments ?? []).some(asksAboutPassage);
}

export function attachmentKey(part: AttachmentPart): string {
  if (part.kind === 'comment-request') return `comment:${part.threadId}`;
  return 'path' in part && part.path !== undefined ? part.path : part.name;
}

export function holdFirstMessage(
  threadId: string,
  message: FirstMessage,
  resend: Pick<HeldFirstMessage, 'newChatWith' | 'edited'> = {},
): void {
  held.set(threadId, {
    message,
    ...resend,
    sendingFrom: null,
    problem: null,
    uncertain: null,
    attemptFrom: null,
    unconfirmedAtRoster: null,
    tooLargeVia: null,
  });
  notify();
}

export function moveUnsentFirstMessage(
  from: string,
  to: string,
  attachments: readonly AttachmentPart[],
): void {
  const entry = held.get(from);
  if (entry === undefined) return;
  held.delete(from);
  held.set(to, {
    ...entry,
    message: attachments.length === 0 ? entry.message : { ...entry.message, attachments },
    recovered: true,
    attemptFrom: null,
  });
  notify();
}

export function dropFirstMessage(threadId: string): void {
  if (held.delete(threadId)) notify();
}

export function isFirstMessageHeld(threadId: string): boolean {
  return held.has(threadId);
}

export function heldFirstMessage(threadId: string): HeldFirstMessage | null {
  return held.get(threadId) ?? null;
}

export function claimFirstMessageSend(threadId: string, attemptFrom: number): FirstMessage | null {
  const entry = held.get(threadId);
  if (entry === undefined || entry.sendingFrom !== null) return null;
  held.set(threadId, {
    ...entry,
    sendingFrom: threadId,
    problem: null,
    unconfirmedAtRoster: null,
    attemptFrom: entry.uncertain === null ? attemptFrom : (entry.attemptFrom ?? attemptFrom),
  });
  notify();
  return entry.message;
}

function sendOwner(from: string): [string, HeldFirstMessage] | undefined {
  for (const owner of held) {
    if (owner[1].sendingFrom === from) return owner;
  }
}

export function settleFirstMessageSend(from: string, outcome: FirstMessageSendOutcome): void {
  const owner = sendOwner(from);
  if (owner === undefined) return;
  const [threadId, entry] = owner;
  if (outcome.kind === 'sent') held.delete(threadId);
  else {
    const uncertain = outcome.kind === 'unconfirmed' ? outcome.via : entry.uncertain;
    held.set(threadId, {
      ...entry,
      sendingFrom: null,
      problem: outcome.kind === 'refused' ? outcome.problem : null,
      uncertain,
      attemptFrom: uncertain === null ? null : entry.attemptFrom,
      unconfirmedAtRoster: outcome.kind === 'unconfirmed' ? outcome.roster : null,
      tooLargeVia:
        outcome.kind === 'refused' && outcome.problem.kind === 'too-large'
          ? outcome.problem.via
          : entry.tooLargeVia,
    });
  }
  notify();
}

export function useHeldFirstMessage(threadId: string): HeldFirstMessage | null {
  const snapshot = () => heldFirstMessage(threadId);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

type UserMessageEvent = Extract<ThreadEvent, { kind: 'user_message' }>;

function inlineBytes(part: AttachmentPart) {
  return (part.kind === 'image' || part.kind === 'blob') && part.path === undefined ? part : null;
}

function sameFile(held: AttachmentPart, sent: AttachmentPart): boolean {
  if (attachmentSourceRoot(held) !== attachmentSourceRoot(sent)) return false;
  if (attachmentKey(held) !== attachmentKey(sent)) return false;
  if (held.kind === 'comment-request') {
    return (
      sent.kind === 'comment-request' &&
      sent.threadId === held.threadId &&
      sent.request.body === held.request.body
    );
  }
  const heldBytes = inlineBytes(held);
  if (heldBytes === null) return true;
  const sentBytes = inlineBytes(sent);
  return (
    sentBytes !== null &&
    sentBytes.mimeType === heldBytes.mimeType &&
    sentBytes.data === heldBytes.data
  );
}

function carries(event: UserMessageEvent, part: AttachmentPart): boolean {
  if (part.kind === 'project-file' && part.open === true) return true;
  if ((event.attachments ?? []).some((sent) => sameFile(part, sent))) return true;
  return (
    part.kind === 'path' &&
    part.sourceRoot === undefined &&
    event.content.split('\n').includes(part.path)
  );
}

function echoes(event: UserMessageEvent, message: FirstMessage): boolean {
  if (!(message.attachments ?? []).every((part) => carries(event, part))) return false;
  const wording = message.content.trim();
  const content = event.content.trim();
  if (wording === '') return (event.attachments?.length ?? 0) > 0 || content !== '';
  return (
    content === wording ||
    content ===
      [wording, attachmentPathLines(message.attachments ?? [])].filter(Boolean).join('\n\n')
  );
}

export function heldFirstMessageFate(
  events: readonly ThreadEvent[],
  entry: Pick<HeldFirstMessage, 'message' | 'attemptFrom' | 'recovered'>,
): FirstMessageFate {
  const fate = entry.recovered ? 'unsent' : firstMessageState(events).fate;
  const { attemptFrom } = entry;
  if (fate !== 'unsent' || attemptFrom === null) return fate;
  const echoed = events.some(
    (event, index) =>
      index >= attemptFrom && event.kind === 'user_message' && echoes(event, entry.message),
  );
  return echoed ? 'sent' : 'unsent';
}

export type UnsentFirstMessageOffer = 'send' | 'new-chat' | 'wait' | 'none';

export interface FirstMessageViewInput {
  readonly events: readonly ThreadEvent[];
  readonly archived: boolean;
  readonly exited: boolean;
  readonly transcriptCaughtUp: boolean;
  readonly historyIncomplete: boolean;
  readonly canPrompt: boolean;
  readonly composerBusy: boolean;
  readonly rosterCount: () => number;
  readonly agentName: string;
}

export interface UnsentFirstMessageView {
  readonly message: FirstMessage;
  readonly sending: boolean;
  readonly offer: UnsentFirstMessageOffer;
  readonly headline: string;
  readonly note: string | null;
  readonly problem: string | null;
}

export interface FirstMessageView {
  readonly held: HeldFirstMessage | null;
  readonly fate: FirstMessageFate | null;
  readonly unsent: UnsentFirstMessageView | null;
  readonly announcement: string;
}

function unsentOffer(
  held: HeldFirstMessage,
  input: FirstMessageViewInput,
): UnsentFirstMessageOffer {
  const reconciling =
    held.unconfirmedAtRoster !== null &&
    (input.rosterCount() <= held.unconfirmedAtRoster || !input.transcriptCaughtUp);
  if (reconciling) return 'wait';
  if (held.tooLargeVia === 'new-chat') return 'none';
  if (
    held.newChatWith !== undefined ||
    input.archived ||
    input.exited ||
    held.tooLargeVia === 'send'
  )
    return 'new-chat';
  return input.canPrompt && !input.composerBusy ? 'send' : 'wait';
}

interface RestageProblem {
  readonly name: string | null;
  readonly reason: RestageFailure;
}

export function restageFailureNeedsNewChat(problem: RestageProblem): boolean {
  return (
    problem.name !== null &&
    (problem.reason === 'changed' ||
      problem.reason === 'unreadable' ||
      problem.reason === 'protected' ||
      problem.reason === 'unsafe-path' ||
      problem.reason === 'not-allowed')
  );
}

export function restageFailureCopy(
  problem: RestageProblem,
  i18n: I18n,
  where: 'in-input' | 'held' = 'held',
): string {
  if (problem.name === null || !restageFailureNeedsNewChat(problem))
    return i18n._(msg`Attachments could not be prepared. Try again.`);
  const name = escapeNameForDisplay(problem.name);
  if (where === 'in-input')
    return problem.reason === 'changed'
      ? i18n._(
          msg`${name} changed since it was attached. Remove it to try again, or attach it again in a new chat.`,
        )
      : i18n._(
          msg`${name} can't be copied to a new chat. Remove it to try again, or attach it again in a new chat.`,
        );
  if (problem.reason === 'changed')
    return i18n._(msg`${name} changed since it was attached. Attach it again in a new chat.`);
  return i18n._(msg`${name} can't be copied to a new chat. Attach it again in a new chat.`);
}

function problemCopy(
  problem: FirstMessageProblem,
  uncertain: FirstMessageSendVia | null,
  agentName: string,
  i18n: I18n,
): string {
  switch (problem.kind) {
    case 'refused':
      return problem.reason === null
        ? i18n._(msg`Your message couldn't be sent. Try again, or start a new chat.`)
        : threadRefusalCopy(problem.reason, agentName);
    case 'files':
      return restageFailureCopy(problem, i18n);
    case 'not-sent':
      return uncertain === 'new-chat'
        ? i18n._(
            msg`This try didn't leave this window. Reconnect, then check Chat history before you send it again.`,
          )
        : uncertain === 'send'
          ? i18n._(
              msg`This try didn't leave this window. Reconnect, then check the chat before you send it again.`,
            )
          : i18n._(msg`This try didn't leave this window. Reconnect and send it again.`);
    case 'busy':
      return i18n._(msg`Already starting a chat with this agent — try again in a moment.`);
    case 'too-large':
      return problem.via === 'send'
        ? i18n._(
            msg`This message is too large to send in this chat. Send it in a new chat, or discard it.`,
          )
        : i18n._(
            msg`This message is too large to send, even in a new chat. Copy what you want to keep from it, discard it, then start a new chat with a shorter message or fewer attachments.`,
          );
    case 'launch':
      return problem.installReason === null
        ? problem.message
        : `${threadInstallFailureCopy(problem.installReason, agentName)} ${problem.message}`;
    default:
      return problem satisfies never;
  }
}

function unsentHeadline(
  held: HeldFirstMessage,
  offer: UnsentFirstMessageOffer,
  historyCutCopy: string | null,
  input: FirstMessageViewInput,
  i18n: I18n,
): string {
  if (held.uncertain === 'new-chat')
    return i18n._(
      msg`A new chat may already have started with your message. Check Chat history before you send it again.`,
    );
  if (historyCutCopy !== null) return historyCutCopy;
  if (held.uncertain === 'send')
    return i18n._(
      msg`Your message may already have been sent. Check the chat before you send it again.`,
    );
  if (offer !== 'wait') return i18n._(msg`Your message wasn't sent.`);
  if (input.canPrompt)
    return i18n._(
      msg`Your message wasn't sent. You can send it once your other message has finished sending.`,
    );
  const { agentName } = input;
  return i18n._(msg`Your message wasn't sent. You can send it once ${agentName} is ready.`);
}

export function firstMessageView(
  held: HeldFirstMessage | null,
  input: FirstMessageViewInput,
  i18n: I18n,
): FirstMessageView {
  if (held === null) return { held, fate: null, unsent: null, announcement: '' };
  const found = heldFirstMessageFate(input.events, held);
  const fate = found === 'pending' && input.archived && input.transcriptCaughtUp ? 'unsent' : found;
  if (fate !== 'unsent') return { held, fate, unsent: null, announcement: '' };
  const historyCut = found === 'pending' && input.historyIncomplete;
  const historyCutCopy = i18n._(
    msg`This chat's history wasn't fully saved, so your message may already have been sent.`,
  );
  const offer = unsentOffer(held, input);
  const headline = unsentHeadline(held, offer, historyCut ? historyCutCopy : null, input, i18n);
  const note = held.uncertain === 'new-chat' && historyCut ? historyCutCopy : null;
  const problem =
    held.problem === null
      ? null
      : problemCopy(
          held.problem,
          held.uncertain ?? (historyCut ? 'send' : null),
          held.newChatWith === undefined
            ? input.agentName
            : agentDisplayName(held.newChatWith.name),
          i18n,
        );
  const sending = held.sendingFrom !== null;
  const announcement = sending
    ? i18n._(msg`Sending…`)
    : [headline, note ?? '', problem ?? ''].filter((line) => line !== '').join(' ');
  return {
    held,
    fate,
    unsent: {
      message: held.message,
      sending,
      offer,
      headline,
      note,
      problem,
    },
    announcement,
  };
}

export function useFirstMessageView(
  threadId: string,
  input: FirstMessageViewInput,
  onSent: () => void,
): FirstMessageView {
  const { i18n } = useLingui();
  const view = firstMessageView(useHeldFirstMessage(threadId), input, i18n);
  const sent = useEffectEvent(onSent);
  useEffect(() => {
    if (view.fate !== 'sent') return;
    dropFirstMessage(threadId);
    sent();
  }, [view.fate, threadId]);
  return view;
}

type FirstMessageClient = Pick<
  AgentThreadClient,
  'promptAndConfirm' | 'getRosterCount' | 'refreshThreads' | 'attachmentChannel'
>;

export function sendHeldFirstMessage(
  threadId: string,
  client: FirstMessageClient,
  attemptFrom: number,
  aroundSent: (settle: () => void) => void,
  question: QuestionClaim,
): void {
  const message = claimFirstMessageSend(threadId, attemptFrom);
  if (message === null) return;
  const refuse = (problem: FirstMessageProblem): void => {
    settleFirstMessageSend(threadId, { kind: 'refused', problem });
    question.release();
  };
  const parts =
    message.attachments !== undefined && message.attachments.length > 0
      ? message.attachments
      : undefined;
  void client
    .promptAndConfirm(threadId, message.content, parts, message.shownAs, undefined, question.take)
    .then((receipt) => {
      if (receipt.kind === 'unconfirmed') {
        settleFirstMessageSend(threadId, {
          kind: 'unconfirmed',
          roster: client.getRosterCount(),
          via: 'send',
        });
        void client.refreshThreads().catch(() => null);
        return;
      }
      if (receipt.kind === 'not-sent') {
        refuse({ kind: 'not-sent' });
        return;
      }
      if (receipt.kind === 'refused') {
        if (receipt.reason === null)
          console.warn('[agent-threads] first message refused', { code: receipt.code });
        refuse(
          receipt.tooLarge === true
            ? { kind: 'too-large', via: 'send' }
            : { kind: 'refused', reason: receipt.reason },
        );
        return;
      }
      aroundSent(() => settleFirstMessageSend(threadId, { kind: 'sent' }));
    });
}

function newChatSendOutcome(launched: ChatLaunchResult, roster: number): FirstMessageSendOutcome {
  if (launched.kind === 'started') return { kind: 'sent' };
  if (launched.kind === 'deduped') return { kind: 'refused', problem: { kind: 'busy' } };
  const { failure } = launched;
  if (failure === null) return { kind: 'refused', problem: { kind: 'refused', reason: null } };
  switch (failure.kind) {
    case 'busy':
      return { kind: 'refused', problem: { kind: 'busy' } };
    case 'unconfirmed':
      return { kind: 'unconfirmed', roster, via: 'new-chat' };
    case 'not-sent':
      return { kind: 'refused', problem: { kind: 'not-sent' } };
    case 'too-large':
      return { kind: 'refused', problem: { kind: 'too-large', via: 'new-chat' } };
    case 'attachments-unavailable':
      return { kind: 'refused', problem: { kind: 'files', name: null, reason: 'unavailable' } };
    case 'refused':
      return {
        kind: 'refused',
        problem: {
          kind: 'launch',
          message: failure.message,
          installReason: failure.installReason,
        },
      };
    default:
      return failure satisfies never;
  }
}

export function sendHeldFirstMessageInNewChat(
  info: Pick<ThreadInfo, 'threadId' | 'agent' | 'attachmentDraftId'>,
  client: FirstMessageClient,
  launch: (request: ChatLaunchRequest) => Promise<ChatLaunchResult>,
  attemptFrom: number,
  question: QuestionClaim,
): void {
  const { threadId } = info;
  const message = claimFirstMessageSend(threadId, attemptFrom);
  if (message === null) return;
  const agent = heldFirstMessage(threadId)?.newChatWith ?? info.agent;
  const clickedAt = clickStamp();
  const bridge = client.attachmentChannel();
  const separator = window.okDesktop?.platform === 'win32' ? '\\' : '/';
  const release = (draftId: string): Promise<unknown> =>
    bridge === undefined
      ? Promise.resolve()
      : bridge.dispatch({ kind: 'discard', draftId }).catch(() => null);
  void restageAttachments(message.attachments, bridge, separator).then(async (prepared) => {
    if (prepared.kind === 'failed') {
      settleFirstMessageSend(threadId, {
        kind: 'refused',
        problem: { kind: 'files', name: prepared.name, reason: prepared.reason },
      });
      question.release();
      return;
    }
    const stillWanted = () => sendOwner(threadId) !== undefined;
    if (!stillWanted()) {
      if (prepared.kind === 'restaged') await release(prepared.attachmentDraftId);
      return;
    }
    const launched = await launch({
      agent: { source: agent.source, id: agent.id },
      agentName: agent.name,
      clickedAt,
      entryPoint: 'thread-view',
      prompt: message.content,
      titleHint: message.shownAs ?? null,
      ...(prepared.attachments === undefined ? {} : { attachments: prepared.attachments }),
      ...(prepared.kind === 'restaged' ? { attachmentDraftId: prepared.attachmentDraftId } : {}),
      stillWanted,
      claim: question.take,
      toastOnFailure: false,
      outlivesBrainSwitch: true,
    });
    if (launched.kind !== 'started' && prepared.kind === 'restaged')
      await release(prepared.attachmentDraftId);
    const settled = newChatSendOutcome(launched, client.getRosterCount());
    settleFirstMessageSend(threadId, settled);
    if (settled.kind === 'refused') question.release();
    if (settled.kind === 'unconfirmed') void client.refreshThreads().catch(() => null);
  });
}
