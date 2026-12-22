import { AsyncLocalStorage } from 'node:async_hooks';

type YieldSlot = (wait: Promise<void>) => Promise<void>;
const active = new AsyncLocalStorage<YieldSlot>();

export function waitOutsideFolderQueue(wait: Promise<void>): Promise<void> {
  const yieldSlot = active.getStore();
  return yieldSlot ? yieldSlot(wait) : wait;
}

export class FolderWorkQueue {
  #available = 2;
  readonly #waiting = new Set<() => void>();

  #admit(drain: AbortSignal): true | Promise<boolean> {
    if (this.#available > 0) {
      this.#available--;
      return true;
    }
    const slot = Promise.withResolvers<boolean>();
    const grant = () => slot.resolve(true);
    const release = () => {
      if (this.#waiting.delete(grant)) slot.resolve(false);
    };
    this.#waiting.add(grant);
    drain.addEventListener('abort', release, { once: true });
    return slot.promise.finally(() => drain.removeEventListener('abort', release));
  }

  #release() {
    const next = this.#waiting.values().next();
    if (next.done) this.#available++;
    else {
      this.#waiting.delete(next.value);
      next.value();
    }
  }

  async run<T>(work: () => Promise<T>, drain: AbortSignal): Promise<T> {
    if (drain.aborted) return work();
    const slot = this.#admit(drain);
    if (slot !== true && !(await slot)) return work();
    const parent = active.getStore();
    let held = true;
    let finished = false;
    let rejoining: Promise<void> | undefined;
    const rejoin = async () => {
      const granted = await this.#admit(drain);
      if (finished && granted) this.#release();
      else held = granted;
      rejoining = undefined;
    };
    const yieldSlot: YieldSlot = async (wait) => {
      if (finished) return wait;
      if (held) {
        held = false;
        this.#release();
      }
      try {
        await (parent ? parent(wait) : wait);
      } finally {
        if (!finished && !held && !drain.aborted) {
          rejoining ??= rejoin();
          await rejoining;
        }
      }
    };
    try {
      return await active.run(yieldSlot, work);
    } finally {
      finished = true;
      if (held) this.#release();
    }
  }
}
