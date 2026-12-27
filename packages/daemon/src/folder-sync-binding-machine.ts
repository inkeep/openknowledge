const FIRST_REFUSAL_RECHECK_MS = 60_000;
const MAX_REFUSAL_RECHECK_MS = 60 * 60_000;

export function nextRefusalRecheckMs(previousMs: number | undefined): number {
  return previousMs === undefined
    ? FIRST_REFUSAL_RECHECK_MS
    : Math.min(previousMs * 2, MAX_REFUSAL_RECHECK_MS);
}
