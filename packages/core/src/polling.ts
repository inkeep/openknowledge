const SLOW_AFTER_MS = 5 * 60_000;
export const PAUSE_POLLING_AFTER_MS = 30 * 60_000;

export const POLLING_STATES = ['active', 'slow', 'paused'] as const;
export type PollingState = (typeof POLLING_STATES)[number];

export function pollingState(idleMs: number | 'locked'): PollingState {
  if (idleMs === 'locked' || idleMs >= PAUSE_POLLING_AFTER_MS) return 'paused';
  return idleMs >= SLOW_AFTER_MS ? 'slow' : 'active';
}

export function pollInterval(state: PollingState, activeMs: number): number | false {
  if (state === 'paused') return false;
  return state === 'slow' ? Math.max(activeMs, SLOW_AFTER_MS) : activeMs;
}
