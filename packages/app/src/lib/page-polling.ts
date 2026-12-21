import {
  PAUSE_POLLING_AFTER_MS,
  type PollingState,
  pollInterval,
  pollingState,
} from '@inkeep/openknowledge-core/cloud-constants';
import type { Query, QueryClient } from '@tanstack/react-query';
import { pageIdleMs, resumeAfterUnlock, subscribeToPollingResume } from './input-modality';

export { subscribeToPollingResume };

function isActivityPoll(interval: unknown): interval is (query: Query) => number | false {
  return typeof interval === 'function' && 'resumeOnActivity' in interval;
}

export function watchScreenLock(client: QueryClient) {
  return window.okDesktop?.screenLock?.onChange((locked) => {
    if (!locked) return resumeAfterUnlock();
    for (const query of client.getQueryCache().getAll()) {
      for (const observer of query.observers) {
        if (isActivityPoll(observer.options.refetchInterval)) observer.setOptions(observer.options);
      }
    }
  });
}

export function pagePollingState(): PollingState {
  if (document.visibilityState === 'hidden' || window.okDesktop?.screenLock?.isLocked())
    return 'paused';
  return pollingState(pageIdleMs());
}

export function pagePollInterval(activeMs: number): number | false {
  const delay = pollInterval(pagePollingState(), activeMs);
  return delay !== false && pageIdleMs() + delay < PAUSE_POLLING_AFTER_MS ? delay : false;
}

export function schedulePagePoll(poll: () => void, activeMs: number): () => void {
  const run = () => {
    if (pagePollingState() === 'paused') return;
    stop();
    poll();
  };
  const unsubscribe = subscribeToPollingResume(run);
  const delay = pagePollInterval(activeMs);
  const timer = delay === false ? undefined : setTimeout(run, delay);
  function stop() {
    clearTimeout(timer);
    unsubscribe();
  }
  return stop;
}

export function pollWhileActive<Q>(
  interval: number | ((query: Q) => number | false),
): (query: Q) => number | false {
  return Object.assign(
    (query: Q) => {
      const ms = typeof interval === 'number' ? interval : interval(query);
      return ms === false ? false : pagePollInterval(ms);
    },
    { resumeOnActivity: true },
  );
}

export function resumePollingQueries(client: QueryClient): void {
  void client.refetchQueries(
    {
      type: 'active',
      predicate: (query) =>
        query.observers.some((observer) => {
          const interval = observer.options.refetchInterval;
          return (
            isActivityPoll(interval) &&
            observer.getCurrentResult().isEnabled &&
            interval(query) !== false
          );
        }),
    },
    { cancelRefetch: false },
  );
}
