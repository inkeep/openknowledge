import {
  SPAWN_STARTUP_DEADLINE_MS,
  SPAWN_WAIT_EXTENSION_FACTOR,
} from '@inkeep/openknowledge-core/server';
import type { WaterfallPhase } from '../main/startup-waterfall.ts';

export { SPAWN_STARTUP_DEADLINE_MS, SPAWN_WAIT_EXTENSION_FACTOR };

export const SPAWN_WAIT_HEARTBEAT_MS = 5_000;

export function startupWaitHardCapMs(
  startupDeadlineMs: number,
  progressDeadlineMs?: number,
): number {
  return Math.max(
    startupDeadlineMs,
    progressDeadlineMs ?? startupDeadlineMs * SPAWN_WAIT_EXTENSION_FACTOR,
  );
}

export const BOOT_HEARTBEAT_MAX_BEATS = 24;

export const DESKTOP_BOOT_EVENT = 'desktop.boot';

export const FIRST_RUN_PAGE_READY_MESSAGE = 'dispatched show to renderer';

export const BOOT_HEARTBEAT_EVENTS = {
  boot: 'desktop-boot-progress',
  spawnWait: 'desktop-spawn-wait-progress',
  rendererLoad: 'desktop-renderer-load-progress',
} as const;

export const BOOT_HEARTBEAT_ABANDONED_SUFFIX = '-abandoned';

export type BootHeartbeatEvent = (typeof BOOT_HEARTBEAT_EVENTS)[keyof typeof BOOT_HEARTBEAT_EVENTS];

const STARTUP_MARK_EVENT_PREFIX = 'desktop.startup.';

export interface StartupMarkLine extends Record<string, unknown> {
  readonly event: `${typeof STARTUP_MARK_EVENT_PREFIX}${WaterfallPhase}`;
  readonly phase: WaterfallPhase;
  readonly elapsedMs: number;
}

export function startupMarkLine(phase: WaterfallPhase, elapsedMs: number): StartupMarkLine {
  return { event: `${STARTUP_MARK_EVENT_PREFIX}${phase}`, phase, elapsedMs };
}
