import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { AgentThreadLaunchDetail } from '@/components/handoff/thread-launch-events';
import { clickStamp } from '@/lib/acp/chat-open-timing';
import { enabledOverridesRead } from '@/lib/acp/enabled-agents';
import { newChatSettingsFor } from '@/lib/acp/held-new-chat-settings';
import type { ChatAgentRef } from '@/lib/acp/new-chat-draft';

export interface ThreadLaunchIntent {
  readonly agent: ChatAgentRef | null;
  readonly prompt: string | null;
  readonly documentPath: string | null;
  readonly sharesPage?: boolean;
  readonly titleHint: string | null;
  readonly attachments: readonly AttachmentPart[] | null;
  readonly attachmentDraftId?: string;
  readonly newChatSettings?: AgentThreadLaunchDetail['newChatSettings'];
  readonly settingsPending?: boolean;
  readonly clickedAt?: number;
  readonly entryPoint?: AgentThreadLaunchDetail['entryPoint'];
  readonly filesLost?: AgentThreadLaunchDetail['filesLost'];
  readonly onSettled?: AgentThreadLaunchDetail['onSettled'];
  readonly retry?: () => boolean;
  readonly begin?: () => boolean;
  readonly park?: () => void;
  readonly nonce: number;
}

export interface ThreadLaunchQueue {
  readonly add: (detail: AgentThreadLaunchDetail) => void;
  readonly current: () => ThreadLaunchIntent | null;
  readonly subscribe: (listener: () => void) => () => void;
}

interface QueuedLaunch {
  readonly nonce: number;
  intent: ThreadLaunchIntent;
}

export function createThreadLaunchQueue(
  settingsAtSend: (
    agentId: string,
  ) =>
    | ResolvedNewChatSettings
    | undefined
    | Promise<ResolvedNewChatSettings | undefined> = newChatSettingsFor,
  now: () => number = clickStamp,
): ThreadLaunchQueue {
  let queued: readonly QueuedLaunch[] = [];
  const parked = new Set<number>();
  let lastNonce = 0;
  const listeners = new Set<() => void>();

  const current = (): ThreadLaunchIntent | null =>
    (queued.find((launch) => !parked.has(launch.nonce)) ?? queued[0])?.intent ?? null;

  const change = (apply: () => void): void => {
    const before = current();
    apply();
    if (current() === before) return;
    for (const listener of listeners) listener();
  };

  return {
    add(detail) {
      lastNonce += 1;
      const nonce = lastNonce;
      const leaveQueue = (): void =>
        change(() => {
          queued = queued.filter((other) => other !== launch);
          parked.delete(nonce);
        });
      const clickedAt = detail.clickedAt ?? now();
      const intentWith = (
        settings: Pick<ThreadLaunchIntent, 'newChatSettings' | 'settingsPending'>,
      ): ThreadLaunchIntent => ({
        agent: detail.agent,
        prompt: detail.prompt,
        documentPath: detail.documentPath,
        ...(detail.sharesPage === true && { sharesPage: true }),
        titleHint: detail.titleHint,
        attachments: detail.attachments ?? null,
        attachmentDraftId: detail.attachmentDraftId,
        clickedAt,
        ...(detail.entryPoint === undefined ? {} : { entryPoint: detail.entryPoint }),
        filesLost: detail.filesLost,
        settingsPending: false,
        ...settings,
        nonce,
        retry: detail.parking?.retry,
        begin: () => {
          if (parked.has(nonce) && detail.parking?.resume() === false) {
            leaveQueue();
            return false;
          }
          change(() => parked.delete(nonce));
          return true;
        },
        park: () => {
          if (parked.has(nonce) || !queued.includes(launch)) return;
          change(() => parked.add(nonce));
          detail.parking?.parked();
        },
        onSettled: (started, message) => {
          leaveQueue();
          detail.onSettled?.(started, message);
        },
      });
      const settings =
        detail.newChatSettings ??
        (detail.agent === null ? enabledOverridesRead() : settingsAtSend(detail.agent.id));
      const launch: QueuedLaunch = {
        nonce,
        intent:
          settings instanceof Promise
            ? intentWith({ settingsPending: true })
            : intentWith({ newChatSettings: settings }),
      };
      if (settings instanceof Promise) {
        const ready = (read?: ResolvedNewChatSettings): void =>
          change(() => {
            launch.intent = intentWith({ newChatSettings: read });
          });
        settings.then(ready, () => ready());
      }
      change(() => {
        queued = [...queued, launch];
      });
    },
    current,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
