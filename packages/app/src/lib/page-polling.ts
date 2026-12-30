import {
  PAUSE_POLLING_AFTER_MS,
  type PollingState,
  pollInterval,
  pollingState,
} from '@inkeep/openknowledge-core/cloud-constants';
import type { Query, QueryClient } from '@tanstack/react-query';
import { namedWaitMs } from './data/resource-error';
import { pageIdleMs, resumeAfterUnlock, subscribeToPollingResume } from './input-modality';

export { subscribeToPollingResume };

const FRESH_READ_MS = 10_000;

function isActivityPoll(interval: unknown): interval is (query: Query) => number | false {
  return typeof interval === 'function' && 'resumeOnActivity' in interval;
}

function updatePollTimers(client: QueryClient): void {
  for (const query of client.getQueryCache().getAll()) {
    for (const observer of query.observers) {
      if (isActivityPoll(observer.options.refetchInterval)) observer.setOptions(observer.options);
    }
  }
}

function readWithin({ state }: Query, ms: number): boolean {
  const age = Date.now() - state.dataUpdatedAt;
  return state.status === 'success' && !state.isInvalidated && age >= 0 && age < ms;
}

export interface RefusableRead {
  readonly state: { readonly error: unknown; readonly errorUpdatedAt: number };
}

export function waitsOutRefusal({ state }: RefusableRead): boolean {
  const named = namedWaitMs(state.error, state.errorUpdatedAt);
  return named !== undefined && Date.now() < state.errorUpdatedAt + named;
}

export function watchScreenLock(client: QueryClient) {
  return window.okDesktop?.screenLock?.onChange((locked) => {
    if (locked) updatePollTimers(client);
    else resumeAfterUnlock();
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

export function resumePollingQueries(
  client: QueryClient,
  concerns: (query: Query) => boolean = () => true,
): void {
  updatePollTimers(client);
  void client.refetchQueries(
    {
      type: 'active',
      predicate: (query) =>
        concerns(query) &&
        !waitsOutRefusal(query) &&
        query.observers.some((observer) => {
          const interval = observer.options.refetchInterval;
          if (!isActivityPoll(interval) || !observer.getCurrentResult().isEnabled) return false;
          const delay = interval(query);
          if (delay === false) return false;
          const { refetchOnWindowFocus: onReturn } = observer.options;
          const always = (typeof onReturn === 'function' ? onReturn(query) : onReturn) === 'always';
          return always || !readWithin(query, Math.min(delay, FRESH_READ_MS));
        }),
    },
    { cancelRefetch: false },
  );
}
