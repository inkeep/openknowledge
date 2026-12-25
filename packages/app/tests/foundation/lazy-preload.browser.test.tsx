import {
  act,
  cleanup,
  configure,
  getConfig,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { type ReactNode, Suspense, useEffect, useLayoutEffect, useState } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { lazyWithPreload } from '@/lib/lazy-with-preload';

test('settles rendered nested chunks for concurrent queries that reach their timeout', async () => {
  const parent = Promise.withResolvers<{ default: () => ReactNode }>();
  const child = Promise.withResolvers<{ default: () => ReactNode }>();
  const childStarted = Promise.withResolvers<void>();
  const firstChecks = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const queries: Promise<unknown>[] = [];
  const Child = lazyWithPreload(() => {
    childStarted.resolve();
    return child.promise;
  });
  const Parent = lazyWithPreload(() => parent.promise);
  const parentModule = { default: () => <Child /> };
  const childModule = { default: () => <span>Released nested content</span> };
  onTestFinished(async () => {
    vi.useRealTimers();
    parent.resolve(parentModule);
    child.resolve(childModule);
    await Promise.allSettled(queries);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  render(
    <Suspense fallback={<span>Holding nested content</span>}>
      <Parent />
    </Suspense>,
  );
  let settled = 0;
  for (const firstCheck of firstChecks) {
    queries.push(
      waitFor(() => {
        firstCheck.resolve();
        return screen.getByText('Released nested content');
      }).then(
        (value) => {
          settled += 1;
          return value;
        },
        (error: unknown) => {
          settled += 1;
          return error;
        },
      ),
    );
  }
  await Promise.all(firstChecks.map((check) => check.promise));
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(getConfig().asyncUtilTimeout);
  vi.useRealTimers();
  expect(settled).toBe(0);
  parent.resolve(parentModule);
  await childStarted.promise;
  expect(settled).toBe(0);
  child.resolve(childModule);
  const results = await Promise.all(queries);
  expect(results).toEqual([
    screen.getByText('Released nested content'),
    screen.getByText('Released nested content'),
  ]);
});

test.each(['Late lazy content', 'Different lazy content'])(
  'settles a chunk that starts after the async query begins (%s)',
  async (content) => {
    const held = Promise.withResolvers<{ default: () => ReactNode }>();
    const firstCheck = Promise.withResolvers<void>();
    const queries: Promise<unknown>[] = [];
    const loaded = { default: () => <span>{content}</span> };
    let loadStarted = false;
    const Lazy = lazyWithPreload(() => {
      loadStarted = true;
      return held.promise;
    });
    onTestFinished(async () => {
      vi.useRealTimers();
      held.resolve(loaded);
      await Promise.allSettled(queries);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const view = render(<span>Before lazy content</span>);
    let settled = false;
    const query = waitFor(() => {
      firstCheck.resolve();
      return screen.getByText('Late lazy content');
    }).then(
      (value) => {
        settled = true;
        return value;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    queries.push(query);
    await firstCheck.promise;
    expect(loadStarted).toBe(false);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    view.rerender(
      <Suspense fallback={<span>Holding late content</span>}>
        <Lazy />
      </Suspense>,
    );
    expect(loadStarted).toBe(true);
    await vi.advanceTimersByTimeAsync(getConfig().asyncUtilTimeout);
    vi.useRealTimers();
    expect(settled).toBe(false);
    held.resolve(loaded);
    const result = await query;
    if (content === 'Late lazy content') {
      expect(result).toBe(screen.getByText('Late lazy content'));
    } else {
      expect(result).toBeInstanceOf(Error);
      expect(result).toMatchObject({ message: expect.stringContaining('Late lazy content') });
      expect(screen.getByText('Different lazy content')).not.toBeNull();
    }
  },
);

test.each([
  ['lets an async callback resolve after lazy settlement', false],
  ['reports the async callback rejection after lazy settlement', true],
])('%s', async (_name, rejectAssertion) => {
  const held = Promise.withResolvers<{ default: () => ReactNode }>();
  const firstCheck = Promise.withResolvers<void>();
  const settledCheck = Promise.withResolvers<void>();
  const assertion = Promise.withResolvers<void>();
  const queries: Promise<unknown>[] = [];
  let mounted = false;
  const loaded = {
    default: function Loaded() {
      useLayoutEffect(() => {
        mounted = true;
      }, []);
      return null;
    },
  };
  const Lazy = lazyWithPreload(() => held.promise);
  onTestFinished(async () => {
    vi.useRealTimers();
    held.resolve(loaded);
    assertion.resolve();
    await Promise.allSettled(queries);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  const view = render(<span>Before held chunk</span>);
  let settled = false;
  const query = waitFor(async () => {
    firstCheck.resolve();
    if (!mounted) throw new Error('held component not mounted');
    settledCheck.resolve();
    await assertion.promise;
    if (rejectAssertion) throw new Error('async assertion failed after lazy load');
    return 'mounted';
  }).then(
    (value) => {
      settled = true;
      return value;
    },
    (error: unknown) => {
      settled = true;
      return error;
    },
  );
  queries.push(query);
  await firstCheck.promise;
  view.rerender(
    <Suspense fallback={null}>
      <Lazy />
    </Suspense>,
  );
  await vi.advanceTimersByTimeAsync(getConfig().asyncUtilTimeout);
  vi.useRealTimers();
  expect(settled).toBe(false);
  held.resolve(loaded);
  await settledCheck.promise;
  assertion.resolve();
  const result = await query;
  if (rejectAssertion) {
    expect(result).toBeInstanceOf(Error);
    expect(result).toMatchObject({
      message: expect.stringContaining('async assertion failed after lazy load'),
    });
  } else {
    expect(result).toBe('mounted');
  }
});

test('a query has its whole budget again once a chunk arrived, and settles a chunk that post-mount content starts within it', async () => {
  const outer = Promise.withResolvers<{ default: typeof Content }>();
  const nested = Promise.withResolvers<{ default: typeof Nested }>();
  const data = Promise.withResolvers<void>();
  const firstDrainFinished = Promise.withResolvers<void>();
  const secondDrainFinished = Promise.withResolvers<void>();
  const queries: Promise<unknown>[] = [];
  const beforeTimeout = getConfig().asyncUtilBeforeTimeout;
  if (beforeTimeout === undefined) throw new Error('The lazy-settlement hook is absent');
  let drains = 0;
  let querySettled = false;

  function Nested() {
    return <span>Nested lazy content</span>;
  }

  const LazyNested = lazyWithPreload(() => nested.promise);

  function Content() {
    const [ready, setReady] = useState(false);
    useEffect(() => {
      void data.promise.then(() => setReady(true));
    }, []);
    if (!ready) return <span>Waiting for ordinary data</span>;
    return (
      <Suspense fallback={<span>Waiting for the nested chunk</span>}>
        <LazyNested />
      </Suspense>
    );
  }

  const Lazy = lazyWithPreload(() => outer.promise);
  onTestFinished(async () => {
    vi.useRealTimers();
    await act(async () => {
      outer.resolve({ default: Content });
      data.resolve();
      nested.resolve({ default: Nested });
    });
    await Promise.allSettled(queries);
    cleanup();
    configure({ asyncUtilBeforeTimeout: beforeTimeout });
  });
  vi.useFakeTimers({
    now: 0,
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  configure({
    asyncUtilBeforeTimeout: () => {
      const pending = beforeTimeout();
      if (pending === undefined) return undefined;
      drains += 1;
      const finished = drains === 1 ? firstDrainFinished : secondDrainFinished;
      void pending.then(() => finished.resolve());
      return pending;
    },
  });
  render(
    <Suspense fallback={<span>Waiting for the chunk</span>}>
      <Lazy />
    </Suspense>,
  );
  expect(screen.getByText('Waiting for the chunk')).not.toBeNull();
  const result = screen.findByText('Nested lazy content').then(
    (value) => {
      querySettled = true;
      return value;
    },
    (error: unknown) => {
      querySettled = true;
      return error;
    },
  );
  queries.push(result);
  const budget = getConfig().asyncUtilTimeout;
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(budget);
  expect(drains).toBe(1);
  expect(querySettled).toBe(false);
  outer.resolve({ default: Content });
  await firstDrainFinished.promise;
  expect(screen.getByText('Waiting for ordinary data')).not.toBeNull();
  await vi.advanceTimersByTimeAsync(budget - 1);
  expect(querySettled).toBe(false);
  await act(async () => {
    data.resolve();
  });
  expect(screen.getByText('Waiting for the nested chunk')).not.toBeNull();
  await vi.advanceTimersByTimeAsync(budget);
  expect(drains).toBe(2);
  expect(querySettled).toBe(false);
  nested.resolve({ default: Nested });
  await secondDrainFinished.promise;
  await vi.advanceTimersByTimeAsync(budget - 1);
  expect(querySettled).toBe(true);
  expect(await result).toBe(screen.getByText('Nested lazy content'));
});
