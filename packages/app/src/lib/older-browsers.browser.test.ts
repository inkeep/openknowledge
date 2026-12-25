import { expect, test } from 'vitest';

const call = (owner: object, name: string, ...args: unknown[]) =>
  Reflect.apply(Reflect.get(owner, name), owner, args);

const isIterable = (value: unknown): value is Iterable<unknown> =>
  value instanceof Object && Symbol.iterator in value;

const iteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));

function overIterator(name: string, ...args: unknown[]) {
  const log: unknown[] = [];
  function* source() {
    try {
      for (const value of [3, 4, 5, 6]) {
        log.push(value);
        yield value;
      }
    } finally {
      log.push('closed');
    }
  }
  const answer = call(source(), name, ...args);
  const values = isIterable(answer) ? [...answer] : answer;
  return { values, log };
}

function overElements(options?: CheckVisibilityOptions) {
  const host = document.createElement('div');
  host.innerHTML = `
    <p>shown</p>
    <p style="display: none">not displayed</p>
    <p style="visibility: hidden">hidden</p>
    <div style="opacity: 0"><p>transparent</p></div>`;
  document.body.append(host);
  try {
    return [...host.querySelectorAll('p')].map((element) => element.checkVisibility(options));
  } finally {
    host.remove();
  }
}

function anySignal() {
  const [first, second] = [new AbortController(), new AbortController()];
  const signal = AbortSignal.any([first.signal, second.signal]);
  const before = signal.aborted;
  second.abort('second');
  first.abort('first');
  const late = AbortSignal.any([new AbortController().signal, AbortSignal.abort('already')]);
  const canceled = new AbortController();
  const bounded = AbortSignal.any([canceled.signal, new AbortController().signal]);
  canceled.abort('canceled');
  return [before, signal.aborted, signal.reason, late.aborted, late.reason, bounded.reason];
}

async function jsonResponse(init?: ResponseInit) {
  const response = Response.json({ a: 1 }, init);
  return [response.status, [...response.headers], await response.text()];
}

function inserted(map: object, name: string, value: unknown) {
  const key = {};
  return [call(map, name, key, value), call(map, name, key, () => 'again')];
}

const isEven = (value: number) => value % 2 === 0;
const withIndex = (value: number, index: number) => [value, index];

const uses: [owner: object, name: string, use: () => unknown][] = [
  [Promise, 'try', () => call(Promise, 'try', isEven, 2)],
  [
    Promise,
    'withResolvers',
    async () => {
      const { promise, resolve } = Promise.withResolvers();
      resolve('done');
      return promise;
    },
  ],
  [AbortSignal, 'any', anySignal],
  [URL, 'canParse', () => [URL.canParse('/a'), URL.canParse('/a', 'https://a.test')]],
  [URL, 'parse', () => [URL.parse('/a'), URL.parse('/a', 'https://a.test')?.href]],
  [URLSearchParams.prototype, 'size', () => new URLSearchParams('a=1&a=2&b=3').size],
  [
    Response,
    'json',
    () =>
      Promise.all([
        jsonResponse(),
        jsonResponse({ status: 404, headers: { 'Content-Type': 'application/problem+json' } }),
      ]),
  ],
  [Map, 'groupBy', () => [...Map.groupBy([1, 2, 3], isEven)]],
  [Set.prototype, 'union', () => [...new Set([1, 2]).union(new Set([2, 3]))]],
  [Set.prototype, 'difference', () => [...new Set([1, 2]).difference(new Set([2, 3]))]],
  [Set.prototype, 'intersection', () => [...new Set([1, 2]).intersection(new Set([2, 3]))]],
  [globalThis, 'Iterator', () => Iterator.prototype === iteratorPrototype],
  [iteratorPrototype, 'map', () => overIterator('map', withIndex)],
  [iteratorPrototype, 'filter', () => overIterator('filter', isEven)],
  [iteratorPrototype, 'take', () => [0, 2, 9].map((limit) => overIterator('take', limit))],
  [iteratorPrototype, 'drop', () => [0, 2, 9].map((limit) => overIterator('drop', limit))],
  [iteratorPrototype, 'flatMap', () => overIterator('flatMap', withIndex)],
  [
    iteratorPrototype,
    'reduce',
    () => {
      const add = (sum: number, value: number) => sum + value;
      return [overIterator('reduce', add), overIterator('reduce', add, 10)];
    },
  ],
  [iteratorPrototype, 'toArray', () => overIterator('toArray')],
  [
    iteratorPrototype,
    'forEach',
    () => {
      const seen: unknown[] = [];
      overIterator('forEach', (value: number, index: number) => seen.push([value, index]));
      return seen;
    },
  ],
  [iteratorPrototype, 'some', () => overIterator('some', isEven)],
  [iteratorPrototype, 'every', () => overIterator('every', isEven)],
  [iteratorPrototype, 'find', () => overIterator('find', isEven)],
  [Map.prototype, 'getOrInsert', () => inserted(new Map(), 'getOrInsert', 'first')],
  [
    Map.prototype,
    'getOrInsertComputed',
    () => inserted(new Map(), 'getOrInsertComputed', () => 'first'),
  ],
  [
    WeakMap.prototype,
    'getOrInsertComputed',
    () => inserted(new WeakMap(), 'getOrInsertComputed', () => 'first'),
  ],
  [Math, 'sumPrecise', () => call(Math, 'sumPrecise', [4, 8, 15])],
  [Uint8Array.prototype, 'toHex', () => call(new Uint8Array([0, 10, 255]), 'toHex')],
  [
    ArrayBuffer.prototype,
    'transferToFixedLength',
    () =>
      [undefined, 2, 5].map((length) => {
        const source = new Uint8Array([1, 2, 3]).buffer;
        const moved = source.transferToFixedLength(length);
        return [[...new Uint8Array(moved)], source.byteLength];
      }),
  ],
  [
    Element.prototype,
    'checkVisibility',
    () => [
      overElements(),
      overElements({ visibilityProperty: true }),
      overElements({ opacityProperty: true }),
    ],
  ],
];

const { checkVisibility } = Element.prototype;
const native = await Promise.all(uses.map(([, , use]) => use()));
for (const [owner, name] of uses) Reflect.deleteProperty(owner, name);
const missing = uses.filter(([owner, name]) => !(name in owner)).length;
await import('./older-browsers');

test('the browser really was without the functions', () => {
  expect(missing).toBe(uses.length);
});

test.for(uses.map(([, name, use], index) => [name, use, native[index]] as const))(
  '%s answers what the browser itself answers',
  async ([, use, answer]) => {
    expect(await use()).toEqual(answer);
  },
);

test('checkVisibility stays the browser function and learns the newer option names', async ({
  onTestFinished,
}) => {
  const standIn = Element.prototype.checkVisibility;
  const closed = document.createElement('details');
  const folded = closed.appendChild(document.createElement('p'));
  document.body.append(closed);
  onTestFinished(() => {
    Element.prototype.checkVisibility = standIn;
    closed.remove();
  });
  const loadAgain = () =>
    import(/* @vite-ignore */ `./older-browsers.ts?instance=${crypto.randomUUID()}`);

  Element.prototype.checkVisibility = checkVisibility;
  await loadAgain();
  expect(Element.prototype.checkVisibility).toBe(checkVisibility);

  Element.prototype.checkVisibility = function asInChrome111To120({
    checkOpacity,
    checkVisibilityCSS,
  }: CheckVisibilityOptions = {}) {
    return checkVisibility.call(this, { checkOpacity, checkVisibilityCSS });
  };
  await loadAgain();
  expect(overElements()).toEqual([true, false, true, true]);
  expect(overElements({ visibilityProperty: true })).toEqual([true, false, false, true]);
  expect(overElements({ opacityProperty: true })).toEqual([true, false, true, false]);
  expect(folded.checkVisibility()).toBe(false);
});
