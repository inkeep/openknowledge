function addMissing<T extends object>(target: T, standIns: Partial<T> & ThisType<T>): void {
  for (const [name, standIn] of Object.entries(Object.getOwnPropertyDescriptors(standIns)))
    if (!(name in target)) Object.defineProperty(target, name, { ...standIn, enumerable: false });
}

addMissing<object>(Promise, {
  async try<Args extends unknown[], T>(callback: (...args: Args) => T, ...args: Args) {
    return callback(...args);
  },
});

addMissing(Promise, {
  withResolvers<T>() {
    let resolve!: PromiseWithResolvers<T>['resolve'];
    let reject!: PromiseWithResolvers<T>['reject'];
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  },
});

addMissing(AbortSignal, {
  any(signals) {
    const controller = new AbortController();
    for (const signal of signals) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }
      signal.addEventListener('abort', () => controller.abort(signal.reason), {
        once: true,
        signal: controller.signal,
      });
    }
    return controller.signal;
  },
});

addMissing(URL, {
  canParse: (url, base) => URL.parse(url, base) !== null,
  parse(url, base) {
    try {
      return new URL(url, base);
    } catch {
      return null;
    }
  },
});

addMissing(URLSearchParams.prototype, {
  get size() {
    return [...this].length;
  },
});

addMissing(Response, {
  json(data, init) {
    const headers = new Headers(init?.headers);
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    return new Response(JSON.stringify(data), { ...init, headers });
  },
});

addMissing(Map, {
  groupBy<K, T>(items: Iterable<T>, keyOf: (item: T, index: number) => K) {
    const groups = new Map<K, T[]>();
    let index = 0;
    for (const item of items) {
      const key = keyOf(item, index++);
      const group = groups.get(key);
      if (group === undefined) groups.set(key, [item]);
      else group.push(item);
    }
    return groups;
  },
});

addMissing(Set.prototype, {
  union(other) {
    const all = new Set(this);
    const keys = other.keys();
    for (let key = keys.next(); !key.done; key = keys.next()) all.add(key.value);
    return all;
  },
  difference(other) {
    return new Set([...this].filter((value) => !other.has(value)));
  },
  intersection(other) {
    return new Set([...this].filter((value) => other.has(value)));
  },
});

const iteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));

addMissing<object>(globalThis, {
  Iterator: Object.assign(function Iterator() {}, { prototype: iteratorPrototype }),
});

addMissing<object>(iteratorPrototype, {
  *map<T, U>(this: Iterable<T>, callback: (value: T, index: number) => U) {
    let index = 0;
    for (const value of this) yield callback(value, index++);
  },
  *filter<T>(this: Iterable<T>, test: (value: T, index: number) => unknown) {
    let index = 0;
    for (const value of this) if (test(value, index++)) yield value;
  },
  *take<T>(this: Iterable<T>, limit: number) {
    let left = limit;
    if (left <= 0) return;
    for (const value of this) {
      yield value;
      if (--left <= 0) return;
    }
  },
  *drop<T>(this: Iterable<T>, limit: number) {
    let left = limit;
    for (const value of this) if (left-- <= 0) yield value;
  },
  *flatMap<T, U>(this: Iterable<T>, callback: (value: T, index: number) => Iterable<U>) {
    let index = 0;
    for (const value of this) yield* callback(value, index++);
  },
  reduce<T>(this: Iterable<T>, ...args: Parameters<T[]['reduce']>) {
    return [...this].reduce(...args);
  },
  toArray<T>(this: Iterable<T>) {
    return [...this];
  },
  forEach<T>(this: Iterable<T>, callback: (value: T, index: number) => void) {
    let index = 0;
    for (const value of this) callback(value, index++);
  },
  some<T>(this: Iterable<T>, test: (value: T, index: number) => unknown) {
    let index = 0;
    for (const value of this) if (test(value, index++)) return true;
    return false;
  },
  every<T>(this: Iterable<T>, test: (value: T, index: number) => unknown) {
    let index = 0;
    for (const value of this) if (!test(value, index++)) return false;
    return true;
  },
  find<T>(this: Iterable<T>, test: (value: T, index: number) => unknown) {
    let index = 0;
    for (const value of this) if (test(value, index++)) return value;
  },
});

const getOrInsert = {
  getOrInsert<K, V>(this: Map<K, V>, key: K, value: V) {
    if (!this.has(key)) this.set(key, value);
    return this.get(key);
  },
  getOrInsertComputed<K, V>(this: Map<K, V>, key: K, compute: (key: K) => V) {
    if (!this.has(key)) this.set(key, compute(key));
    return this.get(key);
  },
};
addMissing<object>(Map.prototype, getOrInsert);
addMissing<object>(WeakMap.prototype, getOrInsert);

addMissing<object>(Math, {
  sumPrecise: (numbers: Iterable<number>) => [...numbers].reduce((sum, number) => sum + number, 0),
});

addMissing<object>(Uint8Array.prototype, {
  toHex(this: Uint8Array) {
    return Array.from(this, (byte) => byte.toString(16).padStart(2, '0')).join('');
  },
});

addMissing(ArrayBuffer.prototype, {
  transferToFixedLength(this: ArrayBuffer, newByteLength = this.byteLength) {
    const moved = structuredClone(this, { transfer: [this] });
    const result = new Uint8Array(newByteLength);
    result.set(new Uint8Array(moved).subarray(0, newByteLength));
    return result.buffer;
  },
});

if (typeof Element === 'function') {
  addMissing(Element.prototype, {
    checkVisibility({ opacityProperty = false, visibilityProperty = false } = {}) {
      if (this.getClientRects().length === 0) return false;
      if (visibilityProperty && getComputedStyle(this).visibility !== 'visible') return false;
      if (opacityProperty)
        for (let element: Element | null = this; element; element = element.parentElement)
          if (getComputedStyle(element).opacity === '0') return false;
      return true;
    },
  });

  const { checkVisibility } = Element.prototype;
  let readsVisibilityProperty = false;
  checkVisibility.call(document.createElement('p'), {
    get visibilityProperty() {
      readsVisibilityProperty = true;
      return true;
    },
  });
  if (!readsVisibilityProperty)
    Element.prototype.checkVisibility = function checkVisibilityByFirstNames(options) {
      return checkVisibility.call(this, {
        checkOpacity: options?.opacityProperty,
        checkVisibilityCSS: options?.visibilityProperty,
        ...options,
      });
    };
}

export {};
