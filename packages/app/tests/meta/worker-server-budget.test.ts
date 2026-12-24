import { EventEmitter } from 'node:events';
import type { Browser } from '@playwright/test';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  WORKER_SERVER_SETUP_STARVATION_LINE_MS,
  warmupAppFirstLoad,
} from '../stress/_helpers/fixtures.ts';

const APP = 'http://127.0.0.1:4100';

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
});

afterEach(() => {
  vi.useRealTimers();
});

function moduleRequest(name: string) {
  return { url: () => `${APP}/src/${name}.ts` };
}

function firstLoad(navigate: (page: EventEmitter) => Promise<void>) {
  const page = Object.assign(new EventEmitter(), {
    goto: () => navigate(page),
    getByRole: () => ({ waitFor: async () => undefined }),
  });
  const context = {
    newPage: async () => page,
    close: vi.fn(async () => undefined),
  };
  const browser = { newContext: vi.fn(async () => context) };
  return {
    context,
    browser,
    run: () =>
      warmupAppFirstLoad(
        browser as unknown as Browser,
        APP,
        Date.now() + WORKER_SERVER_SETUP_STARVATION_LINE_MS,
      ),
  };
}

function loadsOneModuleASecond(moduleCount: number) {
  return (page: EventEmitter) =>
    new Promise<void>((resolve) => {
      let loaded = 0;
      const timer = setInterval(() => {
        const request = moduleRequest(`module-${loaded}`);
        page.emit('request', request);
        page.emit('requestfinished', request);
        loaded += 1;
        if (loaded === moduleCount) {
          clearInterval(timer);
          resolve();
        }
      }, 1_000);
    });
}

async function outcomeWithin(run: Promise<void>, limitMs: number) {
  const startedAt = Date.now();
  let outcome: { status: string; reason?: unknown; elapsedMs?: number } = { status: 'pending' };
  run.then(
    () => {
      outcome = { status: 'let in' };
    },
    (reason: unknown) => {
      outcome = { status: 'refused', reason, elapsedMs: Date.now() - startedAt };
    },
  );
  await vi.advanceTimersByTimeAsync(limitMs);
  return outcome;
}

test('a first load that keeps moving is let in, however long after a minute it finishes', async () => {
  const load = firstLoad(loadsOneModuleASecond(150));

  expect(await outcomeWithin(load.run(), 150_000)).toMatchObject({ status: 'let in' });

  expect(load.context.close).toHaveBeenCalledOnce();
});

test('a first load that goes silent is refused within a minute, naming what it still waits for', async () => {
  const load = firstLoad((page) => {
    page.emit('request', moduleRequest('answered'));
    page.emit('requestfinished', moduleRequest('answered'));
    page.emit('request', moduleRequest('never-answered'));
    return new Promise(() => undefined);
  });

  expect(await outcomeWithin(load.run(), 59_000)).toMatchObject({
    status: 'refused',
    reason: {
      message: expect.stringMatching(
        /made no network progress for \d+ms .*2 requests issued, 1 finished, .*\/src\/never-answered\.ts/,
      ),
    },
  });
  expect(load.context.close).toHaveBeenCalledOnce();
});

test('a first load that is still moving when setup runs out of time is refused there, saying so', async () => {
  const load = firstLoad(loadsOneModuleASecond(Number.POSITIVE_INFINITY));

  expect(await outcomeWithin(load.run(), WORKER_SERVER_SETUP_STARVATION_LINE_MS)).toMatchObject({
    status: 'refused',
    elapsedMs: WORKER_SERVER_SETUP_STARVATION_LINE_MS,
    reason: { message: expect.stringMatching(/still making network progress .* starvation line/) },
  });
  expect(load.context.close).toHaveBeenCalledOnce();
});

test('a context that fails to close is reported beside the refusal, not in its place', async () => {
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  onTestFinished(() => warned.mockRestore());
  const load = firstLoad(() => new Promise(() => undefined));
  load.context.close.mockRejectedValue(new Error('the browser is gone'));

  expect(await outcomeWithin(load.run(), 60_000)).toMatchObject({
    status: 'refused',
    reason: { message: expect.stringContaining('made no network progress') },
  });

  expect(warned).toHaveBeenCalledWith(expect.stringContaining('the browser is gone'));
});

test('a context that opens only after setup ran out of time is closed', async () => {
  const load = firstLoad(async () => undefined);
  const opened = Promise.withResolvers<typeof load.context>();
  load.browser.newContext.mockReturnValue(opened.promise);

  expect(await outcomeWithin(load.run(), WORKER_SERVER_SETUP_STARVATION_LINE_MS)).toMatchObject({
    status: 'refused',
    reason: { message: expect.stringContaining('browser.newContext had not settled') },
  });
  expect(load.context.close).not.toHaveBeenCalled();
  opened.resolve(load.context);
  await vi.advanceTimersByTimeAsync(0);

  expect(load.context.close).toHaveBeenCalledOnce();
});
