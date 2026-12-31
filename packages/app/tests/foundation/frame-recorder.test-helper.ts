import { onTestFinished } from 'vitest';
import { playAnimationsAtTheirOwnSpeed } from './animation-speed';

export interface FrameRecording<T> {
  readonly stop: () => readonly T[];
  readonly framesWhere: (matches: (frame: T) => boolean, count: number) => Promise<void>;
}

interface FrameWaiter<T> {
  readonly matches: (frame: T) => boolean;
  readonly count: number;
  seen: number;
  readonly reached: () => void;
  readonly stopped: (error: Error) => void;
}

export function recordEveryFrame<T>(sample: () => T): FrameRecording<T> {
  playAnimationsAtTheirOwnSpeed();
  const samples: T[] = [];
  const waiters = new Set<FrameWaiter<T>>();
  const record = (frame: T) => {
    samples.push(frame);
    for (const waiter of waiters) {
      if (waiter.matches(frame)) waiter.seen += 1;
      if (waiter.seen < waiter.count) continue;
      waiters.delete(waiter);
      waiter.reached();
    }
  };
  record(sample());
  let stopped = false;
  let handle = requestAnimationFrame(function next() {
    if (stopped) return;
    record(sample());
    handle = requestAnimationFrame(next);
  });
  const halt = () => {
    stopped = true;
    cancelAnimationFrame(handle);
  };
  const releaseWaiters = () => {
    for (const waiter of waiters)
      waiter.stopped(new Error(`Recording stopped after ${waiter.seen} of ${waiter.count}`));
    waiters.clear();
  };
  onTestFinished(() => {
    halt();
    releaseWaiters();
  });
  return {
    stop: () => {
      if (!stopped) {
        halt();
        record(sample());
        releaseWaiters();
      }
      return samples;
    },
    framesWhere: (matches, count) => {
      const seen = samples.filter(matches).length;
      if (seen >= count) return Promise.resolve();
      if (stopped) return Promise.reject(new Error(`Recording stopped after ${seen} of ${count}`));
      return new Promise((reached, stoppedWaiting) => {
        waiters.add({ matches, count, seen, reached, stopped: stoppedWaiting });
      });
    },
  };
}
