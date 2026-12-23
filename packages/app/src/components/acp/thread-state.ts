import type { ThreadInfo, ThreadTabState } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';

export const THREAD_STATE_DOT_CLASSES: Record<ThreadTabState, string> = {
  working: 'bg-info motion-safe:animate-pulse',
  'needs-you': 'bg-warning',
  ready: 'bg-success',
  stopped: 'bg-destructive',
  closed: 'bg-muted-foreground',
};

export function useThreadStateWords(info: Pick<ThreadInfo, 'status' | 'archived'>): string {
  const { t } = useLingui();
  if (info.archived === true) return t`Not running`;
  switch (info.status) {
    case 'installing':
    case 'spawning':
      return t`Starting`;
    case 'authenticating':
      return t`Signing in`;
    case 'auth_required':
      return t`Needs you to sign in`;
    case 'awaiting_permission':
      return t`Waiting for your approval`;
    case 'running':
      return t`Working`;
    case 'ready':
      return t`Ready`;
    case 'error':
      return t`Something went wrong`;
    case 'exited':
      return t`Stopped`;
    default: {
      const exhaustive: never = info.status;
      return exhaustive;
    }
  }
}
