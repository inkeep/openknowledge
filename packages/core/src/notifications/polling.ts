import { pollInterval, pollingState } from '../polling.ts';

export function notificationPollInterval(idleMs: number, activeIntervalMs: number): number | false {
  const state = pollingState(idleMs);
  return state === 'active' ? activeIntervalMs : pollInterval(state, 0);
}
