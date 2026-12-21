const MINUTE = 60_000;

export function notificationPollInterval(idleMs: number, activeIntervalMs: number): number | false {
  if (idleMs >= 30 * MINUTE) return false;
  if (idleMs >= 5 * MINUTE) return 5 * MINUTE;
  return activeIntervalMs;
}
