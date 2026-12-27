import {
  type BackgroundHostPaths,
  type GatewayOwnerFailure,
  inspectGatewayRecord,
} from '@inkeep/openknowledge-core/server';

export const BACKGROUND_START_TRIES = 3;
export const BACKGROUND_START_TRY_WINDOW_MS = 300_000;
export const BACKGROUND_START_WAIT_MS = 20_000;

export function stillStarting(
  paths: BackgroundHostPaths,
  owner: { readonly pid: number; readonly category: GatewayOwnerFailure },
  allowedMs: number,
  now: number,
): boolean {
  if (owner.category !== 'control-unanswered') return false;
  const listed = inspectGatewayRecord(paths);
  if (listed.kind !== 'host' || listed.discovery.pid !== owner.pid) return false;
  const age = now - Date.parse(listed.discovery.startedAt);
  return age >= 0 && age < allowedMs;
}
