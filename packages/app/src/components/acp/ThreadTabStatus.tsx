import { type ThreadInfo, threadTabState } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import type { AgentChatHost } from '@/comments/open-agent-chat';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { THREAD_STATE_DOT_CLASSES, useThreadStateWords } from '@/components/acp/thread-state';
import { useActivityClock } from '@/lib/acp/activity-clock';
import { useAgentThreadStoppedWaiting, useAgentThreadUnread } from '@/lib/acp/thread-client';
import { timeAgo } from '@/lib/time-display';
import { cn } from '@/lib/utils';

const STOPPED_WAITING_DOT_CLASS = THREAD_STATE_DOT_CLASSES['needs-you'];

const SURFACE_CLASSES = {
  tab: { icon: 'size-3.5', dot: 'ring-background' },
  history: { icon: 'size-4', dot: 'ring-sidebar' },
} as const;

export function ThreadTabPeek({
  info,
  threadId,
  label,
  brain,
  tabHost,
}: {
  info: Pick<ThreadInfo, 'status' | 'archived' | 'lastActivityAt'>;
  threadId: string;
  label: string;
  brain?: string;
  tabHost?: AgentChatHost;
}): ReactNode {
  const { t, i18n } = useLingui();
  const now = useActivityClock();
  const status = useThreadStateWords(info);
  const unread = useAgentThreadUnread(threadId, tabHost);
  const stoppedWaiting = useAgentThreadStoppedWaiting(threadId, tabHost);
  const lastActivity = timeAgo(info.lastActivityAt, i18n.locale, now) ?? '';
  return (
    <span className="flex max-w-64 flex-col gap-0.5 text-start">
      <span className="break-words font-medium">{label}</span>
      {brain === undefined ? null : <span className="break-words">{brain}</span>}
      <span>{status}</span>
      {stoppedWaiting ? <span>{t`Stopped waiting for your approval`}</span> : null}
      {unread ? <span>{t`New activity`}</span> : null}
      <span className="opacity-70">{t`Last activity ${lastActivity}`}</span>
    </span>
  );
}

export function ThreadTabScreenReaderStatus({
  info,
  threadId,
  tabHost,
}: {
  info: Pick<ThreadInfo, 'status' | 'archived'>;
  threadId: string;
  tabHost?: AgentChatHost;
}): ReactNode {
  const { t } = useLingui();
  const status = useThreadStateWords(info);
  const unread = useAgentThreadUnread(threadId, tabHost);
  const stoppedWaiting = useAgentThreadStoppedWaiting(threadId, tabHost);
  if (stoppedWaiting) {
    return unread
      ? t`, ${status}, stopped waiting for your approval, new activity`
      : t`, ${status}, stopped waiting for your approval`;
  }
  return unread ? t`, ${status}, new activity` : t`, ${status}`;
}

export function ThreadTabIcon({
  info,
  threadId,
  tabHost,
  surface = 'tab',
}: {
  info: Pick<ThreadInfo, 'agent' | 'status' | 'archived'> | undefined;
  threadId: string;
  tabHost?: AgentChatHost;
  surface?: keyof typeof SURFACE_CLASSES;
}): ReactNode {
  const unread = useAgentThreadUnread(threadId, tabHost);
  const stoppedWaiting = useAgentThreadStoppedWaiting(threadId, tabHost);
  return (
    <span className="relative inline-flex shrink-0">
      <RegisteredAgentIcon
        agentId={info?.agent.id ?? ''}
        iconUrl={info?.agent.iconUrl}
        className={SURFACE_CLASSES[surface].icon}
      />
      {info != null ? (
        <span
          className={cn(
            '-end-0.5 -bottom-0.5 absolute size-1.5 rounded-full ring-1',
            SURFACE_CLASSES[surface].dot,
            stoppedWaiting
              ? STOPPED_WAITING_DOT_CLASS
              : THREAD_STATE_DOT_CLASSES[threadTabState(info)],
            unread &&
              threadTabState(info) === 'ready' && [
                'motion-safe:animate-pulse motion-reduce:outline-1 motion-reduce:outline-offset-1',
                stoppedWaiting ? 'motion-reduce:outline-warning' : 'motion-reduce:outline-success',
              ],
          )}
          data-thread-state={threadTabState(info)}
          data-thread-attention={stoppedWaiting ? 'stopped-waiting' : undefined}
          aria-hidden="true"
        />
      ) : null}
    </span>
  );
}
