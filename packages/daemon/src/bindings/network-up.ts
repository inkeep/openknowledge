import type { DaemonEvent, UploadFileStatus } from '@inkeep/openknowledge-daemon';

export const CLOUD_PROBE_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
export const NETWORK_UP_MIN_SPACING_MS = 5_000;
const CLOUD_PROBE_TIMEOUT_MS = 5_000;
const CLOUD_HEALTH_PATH = '/healthz';
const CLOUD_HEALTH_ANSWER = 'ok\n';
const NETWORK_ASKS_FOR_SIGN_IN = 511;
export const CLOUD_RECOVERY_SPREAD_MS = 30_000;

export type CloudAnswer = 'up' | 'failing' | 'none';
export type CloudProbe = (brainUrl: string) => Promise<boolean>;

interface NetworkUpSource {
  onNetworkUp(listener: () => void): () => void;
}

export interface CloudReachabilityWatch extends NetworkUpSource {
  observe(brainUrl: string, event: DaemonEvent): void;
  watch(brainUrl: string): void;
  unwatch(brainUrl: string): void;
  probing(brainUrl: string): boolean;
  dispose(): void;
}

interface ProbeLoop {
  readonly origin: string;
  readonly brainUrls: Set<string>;
  attempt: number;
  cloudFailed: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

function cloudOrigin(brainUrl: string): string {
  return URL.parse(brainUrl)?.origin ?? brainUrl;
}

const AWAITS_CONNECTION: Readonly<Record<UploadFileStatus['kind'], boolean>> = {
  settling: false,
  'waiting-for-connection': true,
  'pending-rename': true,
  'pending-delete': true,
  retrying: false,
  'leg-paused': false,
  held: false,
  gone: false,
};

function startsProbing(event: DaemonEvent): boolean {
  if (event.kind === 'reachability') return !event.reachable;
  return event.kind === 'upload-status' && AWAITS_CONNECTION[event.status.kind];
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  timer.unref?.();
  return timer;
}

export function askCloudOrigin(
  fetchImpl: typeof fetch,
): (brainUrl: string) => Promise<CloudAnswer> {
  return async (brainUrl) => {
    try {
      const response = await fetchImpl(new URL(CLOUD_HEALTH_PATH, brainUrl), {
        redirect: 'manual',
        signal: AbortSignal.timeout(CLOUD_PROBE_TIMEOUT_MS),
      });
      if (response.ok) return (await response.text()) === CLOUD_HEALTH_ANSWER ? 'up' : 'none';
      await response.body?.cancel();
      return response.status >= 500 && response.status !== NETWORK_ASKS_FOR_SIGN_IN
        ? 'failing'
        : 'none';
    } catch {
      return 'none';
    }
  };
}

export function probeCloudOrigin(fetchImpl: typeof fetch): CloudProbe {
  const ask = askCloudOrigin(fetchImpl);
  return async (brainUrl) => (await ask(brainUrl)) !== 'none';
}

export class PendingUploadConnection {
  #state: Promise<boolean> | 'offline' | null = null;

  get offline(): boolean {
    return this.#state === 'offline';
  }

  reset(): void {
    this.#state = null;
  }

  check(brainUrl: string, probe: CloudProbe, onOffline: () => void): void {
    if (this.#state !== null) return;
    const checking = probe(brainUrl);
    this.#state = checking;
    void checking.then((online) => {
      if (this.#state !== checking) return;
      this.#state = online ? null : 'offline';
      if (!online) onOffline();
    });
  }
}

export function createCloudReachabilityWatch(deps: {
  readonly ask: (brainUrl: string) => Promise<CloudAnswer>;
  readonly random?: () => number;
}): CloudReachabilityWatch {
  const random = deps.random ?? Math.random;
  const listeners = new Set<() => void>();
  const loops = new Map<string, ProbeLoop>();
  const inFlight = new Map<string, Promise<CloudAnswer>>();
  let lastAnnouncedMs: number | null = null;
  let deferred: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  function schedule(
    loop: ProbeLoop,
    delay: number | undefined = CLOUD_PROBE_DELAYS_MS[
      Math.min(loop.attempt, CLOUD_PROBE_DELAYS_MS.length - 1)
    ],
  ): void {
    loop.timer = unrefTimer(setTimeout(() => void probeOnce(loop), delay));
  }

  async function probeOnce(loop: ProbeLoop): Promise<void> {
    loop.timer = null;
    const previous = inFlight.get(loop.origin);
    if (previous) {
      await previous;
      if (loops.get(loop.origin) !== loop) return;
    }
    const [brainUrl] = loop.brainUrls;
    if (brainUrl === undefined) return;
    const request = deps.ask(brainUrl);
    inFlight.set(loop.origin, request);
    const answer = await request;
    inFlight.delete(loop.origin);
    if (loops.get(loop.origin) !== loop) return;
    const recovering = loop.cloudFailed;
    if (answer !== 'none') loop.cloudFailed = answer === 'failing';
    if (answer !== 'up') {
      loop.attempt += 1;
      schedule(loop);
    } else if (recovering) schedule(loop, random() * CLOUD_RECOVERY_SPREAD_MS);
    else networkUp(loop);
  }

  function stopProbing(loop: ProbeLoop): void {
    if (loop.timer !== null) clearTimeout(loop.timer);
    loops.delete(loop.origin);
  }

  function announce(): void {
    deferred = null;
    if (disposed) return;
    lastAnnouncedMs = Date.now();
    for (const listener of listeners) listener();
  }

  function networkUp(loop: ProbeLoop): void {
    stopProbing(loop);
    if (deferred !== null) return;
    const waitMs =
      lastAnnouncedMs === null ? 0 : lastAnnouncedMs + NETWORK_UP_MIN_SPACING_MS - Date.now();
    if (waitMs <= 0) {
      announce();
      return;
    }
    deferred = unrefTimer(setTimeout(announce, waitMs));
  }

  function startProbing(brainUrl: string): void {
    if (disposed) return;
    const origin = cloudOrigin(brainUrl);
    const existing = loops.get(origin);
    if (existing) {
      existing.brainUrls.add(brainUrl);
      return;
    }
    const loop: ProbeLoop = {
      origin,
      brainUrls: new Set([brainUrl]),
      attempt: 0,
      cloudFailed: false,
      timer: null,
    };
    loops.set(origin, loop);
    schedule(loop);
  }

  return {
    observe(brainUrl, event) {
      if (disposed) return;
      if (event.kind === 'reachability' && event.reachable) {
        const loop = loops.get(cloudOrigin(brainUrl));
        if (loop?.brainUrls.has(brainUrl)) networkUp(loop);
        return;
      }
      if (startsProbing(event)) startProbing(brainUrl);
    },
    watch: startProbing,
    unwatch(brainUrl) {
      const loop = loops.get(cloudOrigin(brainUrl));
      if (loop === undefined) return;
      loop.brainUrls.delete(brainUrl);
      if (loop.brainUrls.size === 0) stopProbing(loop);
    },
    probing: (brainUrl) => loops.has(cloudOrigin(brainUrl)),
    onNetworkUp(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      disposed = true;
      for (const loop of loops.values()) stopProbing(loop);
      if (deferred !== null) clearTimeout(deferred);
      deferred = null;
      listeners.clear();
    },
  };
}
