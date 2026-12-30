import { AsyncLocalStorage } from 'node:async_hooks';

type QueueKind = 'start' | 'turn';

interface Slot {
  kind: QueueKind;
  parent: Slot | undefined;
  wait<T>(promise: Promise<T>, busy: boolean): Promise<T>;
  workers(width: number, work: () => Promise<void>): Promise<void>;
}

const active = new AsyncLocalStorage<Slot | undefined>();

export function waitOutsideFolderQueue(wait: Promise<void>): Promise<void> {
  const slot = active.getStore();
  return slot ? slot.wait(wait, true) : wait;
}

export function withoutFolderTurn<T>(work: () => T): T {
  const slot = active.getStore();
  return slot?.kind === 'turn' ? active.run(slot.parent, work) : work();
}

export function outsideFolderTurn<T>(work: () => Promise<T>): Promise<T> {
  const slot = active.getStore();
  if (!slot) return work();
  return slot.wait(withoutFolderTurn(work), false);
}

export async function runFolderWorkers(width: number, work: () => Promise<void>): Promise<void> {
  if (width <= 0) return;
  const slot = active.getStore();
  if (slot?.kind === 'turn') await slot.workers(width, work);
  else {
    await Promise.all(Array.from({ length: width }, () => work()));
  }
}

export class FolderWorkQueue {
  readonly #kind: QueueKind;
  #available = 2;
  readonly #waiting = new Set<() => void>();

  constructor(kind: QueueKind = 'turn') {
    this.#kind = kind;
  }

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
    const kind = this.#kind;
    let runnable = 1;
    const suspend = () => {
      if (kind === 'turn' && --runnable > 0) return;
      if (held) {
        held = false;
        this.#release();
      }
    };
    const current: Slot = {
      kind,
      parent,
      async workers(width, work) {
        let left = width;
        runnable += width - 1;
        await Promise.all(
          Array.from({ length: width }, async () => {
            try {
              await work();
            } finally {
              if (--left > 0) suspend();
            }
          }),
        );
      },
      async wait(promise, busy) {
        if (finished) return promise;
        const pause = busy || kind === 'turn';
        if (pause) suspend();
        try {
          return await (parent ? parent.wait(promise, busy) : promise);
        } finally {
          if (pause && kind === 'turn') runnable++;
          if (!finished && !held && !drain.aborted) {
            rejoining ??= rejoin();
            await rejoining;
          }
        }
      },
    };
    try {
      return await active.run(current, work);
    } finally {
      finished = true;
      if (held) this.#release();
    }
  }
}
