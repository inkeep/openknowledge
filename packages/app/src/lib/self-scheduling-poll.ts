export type PollOutcome = 'ok' | 'error';

export interface SelfSchedulingPollOptions {
  poll: (signal: AbortSignal) => Promise<PollOutcome>;
  baseMs: number;
  maxBackoffMs: number;
  isPaused: () => boolean;
  nextDelay?: (delayMs: number) => number | false;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface SelfSchedulingPoll {
  start(initialDelayMs?: number): void;
  resume(): void;
  stop(): void;
}

export function createSelfSchedulingPoll(opts: SelfSchedulingPollOptions): SelfSchedulingPoll {
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let stopped = false;
  let started = false;
  let timer: unknown = null;
  let controller: AbortController | null = null;
  let backoffMs = opts.baseMs;
  let deferred = false;

  const scheduleNext = (delayMs: number): void => {
    if (stopped) return;
    const delay = opts.isPaused() ? false : (opts.nextDelay?.(delayMs) ?? delayMs);
    deferred = delay === false || delay > delayMs;
    if (delay !== false) timer = setTimer(tick, delay);
  };

  async function tick(): Promise<void> {
    timer = null;
    deferred = false;
    if (stopped) return;
    if (opts.isPaused()) {
      deferred = true;
      return;
    }
    controller = new AbortController();
    const signal = controller.signal;
    try {
      const outcome = await opts.poll(signal);
      if (stopped) return;
      if (outcome === 'ok') {
        backoffMs = opts.baseMs;
        scheduleNext(opts.baseMs);
      } else {
        backoffMs = Math.min(backoffMs * 2, opts.maxBackoffMs);
        scheduleNext(backoffMs);
      }
    } catch {
      if (stopped || signal.aborted) return;
      backoffMs = Math.min(backoffMs * 2, opts.maxBackoffMs);
      scheduleNext(backoffMs);
    }
  }

  return {
    start(initialDelayMs = 0) {
      if (stopped || started) return;
      started = true;
      if (initialDelayMs > 0) scheduleNext(initialDelayMs);
      else void tick();
    },
    resume() {
      if (stopped || !deferred || opts.isPaused()) return;
      if (timer !== null) clearTimer(timer);
      void tick();
    },
    stop() {
      stopped = true;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      controller?.abort();
    },
  };
}
