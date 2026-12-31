import { AsyncLocalStorage } from 'node:async_hooks';

const arrivals = new AsyncLocalStorage<number>();

export function sinceArrival<T>(arrivedAt: number, handle: () => T): T {
  return arrivals.run(arrivedAt, handle);
}

export function requestArrivedAt(): number {
  return arrivals.getStore() ?? performance.now();
}
