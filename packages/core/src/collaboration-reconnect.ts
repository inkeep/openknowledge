const FULL_JITTER_BACKOFF = {
  delay: 1_000,
  minDelay: 0,
  factor: 2,
  maxDelay: 8_000,
  jitter: true,
};

export const DROPPED_SOCKET_RECONNECT_SPREAD_MS = 8_000;

export const DROPPED_SOCKET_RECONNECTS_WITHIN_MS =
  FULL_JITTER_BACKOFF.delay + DROPPED_SOCKET_RECONNECT_SPREAD_MS;

const SMALLEST_CROWD = 50;
const LARGEST_CROWD = 400;
const SPREAD_MS_PER_WINDOW = DROPPED_SOCKET_RECONNECT_SPREAD_MS / LARGEST_CROWD;

export const SMALLEST_CROWD_SPREAD_MS = SMALLEST_CROWD * SPREAD_MS_PER_WINDOW;

export interface CrowdSpread {
  readonly upTo: number;
  readonly spreadMs: number;
}

export function crowdSpread(windows: number, held?: CrowdSpread): CrowdSpread {
  const crowd = Math.min(windows, LARGEST_CROWD);
  if (held && crowd <= held.upTo && crowd >= held.upTo * 0.4) return held;
  let upTo = SMALLEST_CROWD;
  while (upTo < crowd) upTo *= 2;
  return upTo === held?.upTo ? held : { upTo, spreadMs: upTo * SPREAD_MS_PER_WINDOW };
}

const SUBSCRIPTION_RETRY_BASE_MS = 250;
const SUBSCRIPTION_RETRY_MAX_MS = 5_000;
const SUBSCRIPTION_SLOW_RETRY_MS = 30_000;
const SUBSCRIPTION_RETRY_JITTER_FLOOR = 0.5;

export const SUBSCRIPTION_QUICK_RETRIES = 10;

export function subscriptionRetryDelayMs(attempt: number, random: number): number {
  const delay =
    attempt < SUBSCRIPTION_QUICK_RETRIES
      ? Math.min(SUBSCRIPTION_RETRY_BASE_MS * 2 ** attempt, SUBSCRIPTION_RETRY_MAX_MS)
      : SUBSCRIPTION_SLOW_RETRY_MS;
  return delay * (SUBSCRIPTION_RETRY_JITTER_FLOOR + random * (1 - SUBSCRIPTION_RETRY_JITTER_FLOOR));
}

interface ReconnectingCollaborationSocket {
  shouldConnect: boolean;
  configuration: {
    delay: number;
    initialDelay: number;
    minDelay: number;
    factor: number;
    maxDelay: number;
    jitter: boolean;
  };
  on(event: 'disconnect', listener: () => void): unknown;
}

export function applyCollaborationReconnectBackoff(socket: ReconnectingCollaborationSocket): void {
  Object.assign(socket.configuration, FULL_JITTER_BACKOFF);
  socket.on('disconnect', () => {
    socket.configuration.initialDelay = socket.shouldConnect
      ? Math.floor(Math.random() * DROPPED_SOCKET_RECONNECT_SPREAD_MS)
      : 0;
  });
}
