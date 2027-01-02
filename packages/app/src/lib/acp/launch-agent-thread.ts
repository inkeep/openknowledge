import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import {
  type AttachmentPart,
  launchFirstMessage,
  type ThreadInfo,
  type ThreadInstallFailureReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { t } from '@lingui/core/macro';
import { agentDisplayName } from '@/lib/acp/agent-display';
import { agentHostUnavailable, retryAgentHost } from '@/lib/acp/agent-host';
import type { ChatEntryPoint } from '@/lib/acp/chat-open-timing';
import { getRegisteredAgentOptions } from '@/lib/acp/registered-agents';
import {
  type AgentThreadClient,
  getAgentThreadClient,
  ThreadAttachmentsUnavailableError,
  ThreadChannelUnavailableError,
  ThreadCreateError,
  ThreadLaunchAbandonedError,
  threadInstallFailureOf,
} from '@/lib/acp/thread-client';
import { withDraftFiles } from '@/lib/acp/thread-draft-files';
import {
  isEmptyThreadDraft,
  readThreadDraft,
  stageThreadDraft,
  stageThreadDraftContent,
  type ThreadDraftContent,
} from '@/lib/acp/thread-draft-staging';
import {
  adoptDraftLeftInUnsentChat,
  keepHandedOverThreadDraft,
  threadDraftPlace,
} from '@/lib/acp/thread-draft-storage';
import { threadInstallFailureCopy } from '@/lib/acp/thread-install-failure-copy';
import { threadChannelUnavailableCopy } from '@/lib/acp/thread-refusal-copy';
import { asksQuestion, holdFirstMessage, worthHolding } from '@/lib/acp/unsent-first-message';
import { saveUnsentQuestion } from '@/lib/acp/unsent-questions';
import { getBrainScopeSignal, getShownBrain, type ShownBrain } from '@/lib/brain-scope';
import { placeStorageScope } from '@/lib/storage-scope';
import { toast } from '@/lib/toast';

const IMAGE_CAPABILITY_WATCH_MS = 60_000;
type LaunchInFlight = { readonly scope: AbortSignal; readonly ended: Promise<void> };
const inflightLaunches = new WeakMap<object, Map<string, LaunchInFlight>>();
const ownedLaunchScopes = new WeakMap<object, AbortSignal>();

function ownedLaunchScope(client: object): AbortSignal {
  const known = ownedLaunchScopes.get(client);
  if (known !== undefined) return known;
  const scope = new AbortController().signal;
  ownedLaunchScopes.set(client, scope);
  return scope;
}

function launchesInFlightAt(client: object): Map<string, LaunchInFlight> {
  const known = inflightLaunches.get(client);
  if (known !== undefined) return known;
  const launches = new Map<string, LaunchInFlight>();
  inflightLaunches.set(client, launches);
  return launches;
}

export type ThreadLaunchOutcome = 'started' | 'deduped' | 'failed';

export type ThreadLaunchFailure =
  | { readonly kind: 'busy' }
  | { readonly kind: 'attachments-unavailable' }
  | { readonly kind: 'not-sent' }
  | { readonly kind: 'unconfirmed' }
  | { readonly kind: 'too-large' }
  | {
      readonly kind: 'refused';
      readonly message: string;
      readonly installReason: ThreadInstallFailureReason | null;
    };

function warnWhenLaunchedImagesAreUnsupported(
  client: AgentThreadClient,
  info: ThreadInfo,
  attachments: readonly AttachmentPart[] | undefined,
  scope: AbortSignal,
): void {
  if (
    scope.aborted ||
    attachments === undefined ||
    !attachments.some((part) => part.kind === 'image' && part.path === undefined)
  )
    return;
  const agentName = agentDisplayName(info.agent.name);
  const stop = () => {
    clearTimeout(timer);
    unsubscribe();
    scope.removeEventListener('abort', stop);
  };
  const check = () => {
    const capabilities = client.getThread(info.threadId)?.info.promptCapabilities;
    if (capabilities == null) return;
    stop();
    if (capabilities.image !== true)
      toast.show({ title: t`${agentName} doesn't accept image attachments.`, tone: 'error' });
  };
  const unsubscribe = client.subscribe(check);
  const timer = setTimeout(() => {
    console.warn(
      '[agent-threads] image capability still unknown for',
      info.threadId,
      'after the watch window — skipping the attachment warning',
    );
    stop();
  }, IMAGE_CAPABILITY_WATCH_MS);
  scope.addEventListener('abort', stop, { once: true });
  check();
}

export function handOverDraftLeftInUnsentChat(
  threadId: string,
  brain: ShownBrain | null,
  client: AgentThreadClient,
): void {
  const shown = readThreadDraft(threadId);
  if (shown !== null && !isEmptyThreadDraft(shown)) return;
  const left = adoptDraftLeftInUnsentChat(threadDraftPlace(threadId, brain), client);
  if (left !== null && shown !== null)
    stageThreadDraftContent(threadId, {
      storedAsDraft: true,
      doc: left.doc,
      attachments: withDraftFiles(left.passages, left.files ?? []),
      removedOpenFilePath: left.removedOpenFilePath ?? null,
    });
}

export function attachFilesAgainCopy(): string {
  return t`Your text was kept. Attach the files again.`;
}

function notSentWithoutFilesCopy(): string {
  return `${t`Your message wasn't sent.`} ${attachFilesAgainCopy()}`;
}

export function attachmentsUnpreparedCopy(filesLost: boolean): string {
  return filesLost
    ? `${t`Attachments could not be prepared. Try again.`} ${attachFilesAgainCopy()}`
    : t`Attachments could not be prepared. Your text was kept. Try again.`;
}

export type AgentThreadLaunchRequest = {
  readonly acpPreview?: true;
  readonly agent: { source: 'registry' | 'custom'; id: string };
  readonly owner?: { readonly brain: ShownBrain | null; readonly client: AgentThreadClient };
  readonly agentName?: string;
  readonly documentPath?: string | null;
  readonly titleHint?: string | null;
  readonly attachments?: readonly AttachmentPart[];
  readonly attachmentDraftId?: string;
  readonly newChatSettings?: ResolvedNewChatSettings | null;
  readonly filesLost?: () => boolean;
  readonly clickedAt?: number;
  readonly entryPoint?: ChatEntryPoint;
  readonly onFailure?: (message: string, failure: ThreadLaunchFailure) => void;
  readonly claim?: () => boolean;
  readonly boxIsOpen?: boolean;
  readonly onCreated?: (info: ThreadInfo) => void;
  readonly onClosedWhileStarting?: () => void;
  readonly stillWanted?: () => boolean;
  readonly toastOnFailure?: boolean;
  readonly outlivesBrainSwitch?: boolean;
  readonly placeUnreached?: boolean;
} & (
  | { readonly prompt?: string | null; readonly stageDraft?: never }
  | { readonly prompt?: never; readonly stageDraft: string | ThreadDraftContent }
);

function launchFailureKind(
  err: unknown,
): 'attachments-unavailable' | 'channel-dropped' | 'thread-launch-failed' {
  if (err instanceof ThreadAttachmentsUnavailableError) return 'attachments-unavailable';
  if (err instanceof ThreadChannelUnavailableError && err.code === 'channel-dropped')
    return 'channel-dropped';
  return 'thread-launch-failed';
}

export function launchAgentThread(request: AgentThreadLaunchRequest): Promise<ThreadLaunchOutcome> {
  const {
    acpPreview,
    agent,
    agentName: givenAgentName,
    prompt = null,
    documentPath = null,
    titleHint = null,
    stageDraft,
    attachments,
    attachmentDraftId,
    newChatSettings,
    filesLost = () => false,
    clickedAt,
    entryPoint,
    onFailure,
    claim,
    onCreated,
    boxIsOpen,
    onClosedWhileStarting,
    stillWanted,
    toastOnFailure = true,
    owner,
    outlivesBrainSwitch,
    placeUnreached = false,
  } = request;
  const launchKey = JSON.stringify([agent.source, agent.id, acpPreview === true]);
  const { brain, client } = owner ?? {
    brain: getShownBrain(),
    client: getAgentThreadClient(),
  };
  const scope = outlivesBrainSwitch === true ? ownedLaunchScope(client) : getBrainScopeSignal();
  const draftScope = placeStorageScope(brain);
  const inFlight = launchesInFlightAt(client);
  const running = inFlight.get(launchKey);
  if (running?.scope === scope) {
    if (boxIsOpen !== true) return Promise.resolve('deduped');
    return running.ended.then(() => (scope.aborted ? 'failed' : launchAgentThread(request)));
  }
  const opensEmpty = prompt === null && stageDraft == null && (attachments?.length ?? 0) === 0;
  let closedWhileStarting = false;
  const { promise: ended, resolve: end } = Promise.withResolvers<void>();
  const thisLaunch = { scope, ended };
  inFlight.set(launchKey, thisLaunch);
  const firstMessage = launchFirstMessage({ prompt, titleHint, attachments });
  const fail = (
    message: string,
    failure: ThreadLaunchFailure,
    toastCopy = message,
    toastCopyWithoutFiles = `${toastCopy} ${attachFilesAgainCopy()}`,
  ) => {
    onFailure?.(message, failure);
    if (toastOnFailure)
      toast.show({
        title: filesLost() ? toastCopyWithoutFiles : toastCopy,
        tone: 'error',
        ...(agentHostUnavailable()
          ? { actions: { main: { kind: 'retry' as const, onSelect: retryAgentHost } } }
          : {}),
      });
    return 'failed' as const;
  };
  return client
    .createThread(
      {
        agent: { source: agent.source, id: agent.id },
        ...(acpPreview ? { acpPreview } : {}),
        ...(attachmentDraftId === undefined ? {} : { attachmentDraftId }),
        prompt: prompt ?? undefined,
        documentPath: documentPath ?? undefined,
        titleHint: titleHint ?? undefined,
        ...(newChatSettings == null ? {} : { newChatSettings }),
        ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
      },
      (info) => {
        if (firstMessage !== null && worthHolding(firstMessage)) {
          if (draftScope !== undefined && asksQuestion(firstMessage))
            saveUnsentQuestion({ scope: draftScope, threadId: info.threadId }, true);
          if (!scope.aborted) holdFirstMessage(info.threadId, firstMessage);
        }
        onCreated?.(info);
      },
      {
        repeatSignal: scope,
        waitsForConnection: boxIsOpen,
        clickedAt,
        ...(entryPoint === undefined ? {} : { entryPoint }),
        ...(stillWanted === undefined ? {} : { stillWanted }),
        ...(claim === undefined ? {} : { claim }),
        onClosedWhileStarting: () => {
          closedWhileStarting = true;
          onClosedWhileStarting?.();
        },
      },
    )
    .then((info) => {
      warnWhenLaunchedImagesAreUnsupported(client, info, attachments, scope);
      if (closedWhileStarting) return 'started' as const;
      if (opensEmpty && !acpPreview && !scope.aborted && !boxIsOpen)
        handOverDraftLeftInUnsentChat(info.threadId, brain, client);
      if (stageDraft != null) {
        try {
          if (typeof stageDraft === 'string') stageThreadDraft(info.threadId, stageDraft);
          else {
            const kept =
              draftScope !== undefined &&
              keepHandedOverThreadDraft({ scope: draftScope, threadId: info.threadId }, stageDraft);
            if (!scope.aborted)
              stageThreadDraftContent(
                info.threadId,
                kept ? { ...stageDraft, storedAsDraft: true } : stageDraft,
              );
            if (!kept || (kept === 'words' && scope.aborted))
              toast.show({
                title:
                  kept === 'words'
                    ? attachFilesAgainCopy()
                    : t`Couldn't save the draft for your new chat. Add it again in that chat.`,
                tone: 'error',
              });
          }
        } catch {
          console.error('[agent-threads] draft staging failed', { kind: 'draft-staging-failed' });
        }
      }
      return 'started' as const;
    })
    .catch((err) => {
      if ((scope.aborted && opensEmpty) || err instanceof ThreadLaunchAbandonedError) {
        console.error('[agent-threads] launch failed', {
          kind: launchFailureKind(err),
          brainLeft: scope.aborted,
        });
        return 'failed' as const;
      }
      if (err instanceof ThreadAttachmentsUnavailableError) {
        console.error('[agent-threads] launch failed', { kind: 'attachments-unavailable' });
        return fail(
          attachmentsUnpreparedCopy(false),
          { kind: 'attachments-unavailable' },
          undefined,
          attachmentsUnpreparedCopy(true),
        );
      }
      if (err instanceof ThreadChannelUnavailableError && err.code === 'channel-dropped') {
        console.error('[agent-threads] launch failed', { kind: 'channel-dropped' });
        return fail(
          t`The connection dropped before the chat started. Your draft was kept. If the chat doesn't appear, try again.`,
          { kind: 'unconfirmed' },
          undefined,
          t`The connection dropped before the chat started. Your text was kept. If the chat doesn't appear, attach the files again, then send.`,
        );
      }
      if (err instanceof ThreadCreateError && err.code === 'unknown-thread') {
        console.error('[agent-threads] launch failed', { kind: 'chat-deleted' });
        return fail(
          t`This chat was deleted in another window. Your draft was kept.`,
          { kind: 'refused', message: err.message, installReason: null },
          undefined,
          t`This chat was deleted in another window. Your text was kept. Attach the files again.`,
        );
      }
      const installReason = threadInstallFailureOf(err);
      const agentName =
        givenAgentName ??
        getRegisteredAgentOptions().find(
          (registered) => registered.source === agent.source && registered.id === agent.id,
        )?.name;
      const installCopy =
        installReason === null || agentName === undefined
          ? null
          : threadInstallFailureCopy(installReason, agentDisplayName(agentName));
      const placeGone =
        err instanceof ThreadChannelUnavailableError &&
        (placeUnreached || scope.aborted) &&
        !agentHostUnavailable();
      console.error('[agent-threads] launch failed', { kind: 'thread-launch-failed' });
      return fail(
        err instanceof ThreadCreateError
          ? installCopy === null
            ? err.message
            : `${installCopy} ${err.message}`
          : t`Message not sent. Your draft was kept. Reconnect and try again.`,
        err instanceof ThreadCreateError
          ? err.tooLarge
            ? { kind: 'too-large' }
            : { kind: 'refused', message: err.message, installReason }
          : err instanceof ThreadChannelUnavailableError
            ? { kind: 'not-sent' }
            : { kind: 'unconfirmed' },
        placeGone
          ? undefined
          : err instanceof ThreadChannelUnavailableError
            ? threadChannelUnavailableCopy()
            : (installCopy ?? t`Couldn't start the agent thread — please try again.`),
        placeGone ? notSentWithoutFilesCopy() : undefined,
      );
    })
    .finally(() => {
      if (inFlight.get(launchKey) === thisLaunch) inFlight.delete(launchKey);
      end();
    });
}

export function hasInflightThreadLaunch(): boolean {
  const scope = getBrainScopeSignal();
  return launchesInFlightAt(getAgentThreadClient())
    .values()
    .some((launch) => launch.scope === scope);
}
