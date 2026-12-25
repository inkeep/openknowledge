import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { Editor } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { getCollector } from '../lib/perf/collector';
import {
  __coldMountSpanCount,
  __resetColdMountSpans,
  emitColdMountChild,
} from '../lib/perf/otel-spans';
import { __resetCacheForTests, mountTiptapEditor, peekTiptap } from './editor-cache';
import {
  __resetMountPromiseCache,
  getMountAbortController,
  invalidateMountPromise,
  MountAbortError,
  mountPromiseHasResolved,
  mountTiptapEditorPromise,
  subscribeMountStalled,
} from './mount-promise';

const STALLED_AFTER_MS = 10_000;

function openPage(documentPath: string) {
  const dom = { parentElement: null as object | null };
  const place = () => ({
    appendChild: (child: typeof dom) => Object.assign(child, { parentElement: place }),
  });
  const mount = vi.fn((container: ReturnType<typeof place>) => container.appendChild(dom));
  const destroy = vi.fn();
  const ydoc = new Y.Doc();
  const built = {
    editor: { editorView: { dom }, isDestroyed: false, mount, destroy } as unknown as Editor,
    ydoc,
    ytext: ydoc.getText('source'),
    provider: { document: ydoc, destroy() {} } as unknown as HocuspocusProvider,
  };
  const construct = vi.fn(() => built);
  emitColdMountChild(`mount of ${documentPath}`, 'ok.provider-pool.open', {}, Date.now());
  const show = () =>
    mountTiptapEditorPromise({
      documentPath,
      mountId: `mount of ${documentPath}`,
      provider: built.provider,
      construct,
    });
  return { documentPath, dom, built, construct, mount, destroy, show };
}

function outcomeOf(mounting: Promise<unknown>) {
  const outcome: { settled: boolean; error: unknown } = { settled: false, error: undefined };
  mounting.then(
    () => Object.assign(outcome, { settled: true }),
    (error: unknown) => Object.assign(outcome, { settled: true, error }),
  );
  return outcome;
}

const steps = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function pauseBefore(step: 'building' | 'mounting') {
  const paused = Promise.withResolvers<void>();
  const yields = vi.spyOn(scheduler, 'yield');
  onTestFinished(() => yields.mockRestore());
  if (step === 'mounting') yields.mockResolvedValueOnce(undefined);
  yields.mockReturnValueOnce(paused.promise);
  return paused;
}

const tab = Object.assign(new EventTarget(), {
  visibilityState: 'visible',
  createElement: () => ({ appendChild() {} }),
  querySelectorAll: () => [],
  activeElement: null,
});

beforeEach(() => {
  __resetMountPromiseCache();
  __resetCacheForTests();
  __resetColdMountSpans();
  vi.stubGlobal('document', tab);
});

afterEach(() => {
  __resetMountPromiseCache();
  __resetCacheForTests();
  vi.unstubAllGlobals();
});

function recordMounts() {
  const collector = getCollector() ?? expect.unreachable('the collector is on in tests');
  const before = collector.marks.toArray().length;
  return () =>
    collector.marks
      .toArray()
      .slice(before)
      .filter(({ name }) => name.startsWith('ok/mount/'));
}

test('a page is built and mounted once, and every render waits on that', async () => {
  const recorded = recordMounts();
  const page = openPage('page');
  const mounting = page.show();
  expect(page.show()).toBe(mounting);
  expect(mountPromiseHasResolved('page')).toBe(false);

  const entry = await mounting;

  expect(entry).toMatchObject({ activeMountKey: 'page' });
  for (const [part, value] of Object.entries(page.built))
    expect(Reflect.get(entry, part), part).toBe(value);
  expect(peekTiptap('page')).toBe(entry);
  expect(mountPromiseHasResolved('page')).toBe(true);
  expect(page.show()).toBe(mounting);
  expect(page.construct).toHaveBeenCalledTimes(1);
  expect(page.mount).toHaveBeenCalledTimes(1);
  expect(page.destroy).not.toHaveBeenCalled();

  const marks = recorded();
  expect(marks.map(({ name }) => name)).toEqual(['ok/mount/create', 'ok/mount/resolve']);
  for (const { properties } of marks)
    expect(properties).toMatchObject({ documentPath: 'page', mountId: 'mount of page' });
  expect(marks[1]?.properties).toMatchObject({ elapsedMs: expect.any(Number) });
  expect(__coldMountSpanCount()).toBe(0);
});

test('a page whose editor is still kept shows it at once, without building or waiting', async () => {
  const page = openPage('page');
  const entry = mountTiptapEditor({
    documentPath: 'page',
    container: { appendChild() {} } as unknown as HTMLElement,
    factory: () => page.built,
  });
  const yields = vi.spyOn(scheduler, 'yield');
  onTestFinished(() => yields.mockRestore());
  const recorded = recordMounts();

  const mounting = page.show();

  expect(mountPromiseHasResolved('page')).toBe(true);
  expect(await mounting).toBe(entry);
  expect(yields).not.toHaveBeenCalled();
  expect(recorded().map(({ name }) => name)).toEqual(['ok/mount/create']);
  expect(page.construct).not.toHaveBeenCalled();
  expect(page.mount).not.toHaveBeenCalled();
});

describe.each(['building', 'mounting'] as const)('a page left before %s', (step) => {
  const built = step === 'mounting' ? 1 : 0;

  test('is dropped without an error, and is mounted afresh when it is shown again', async () => {
    const paused = pauseBefore(step);
    const page = openPage('page');
    const mounting = page.show();
    const outcome = outcomeOf(mounting);
    await steps();
    expect(page.construct).toHaveBeenCalledTimes(built);

    invalidateMountPromise('page');
    expect(page.destroy).toHaveBeenCalledTimes(built);
    expect(__coldMountSpanCount()).toBe(0);
    paused.resolve();
    await steps();

    expect(outcome.settled).toBe(false);
    expect(page.construct).toHaveBeenCalledTimes(built);
    expect(page.mount).not.toHaveBeenCalled();
    expect(page.destroy).toHaveBeenCalledTimes(built);

    const again = openPage('page');
    const mountedAgain = again.show();
    expect(mountedAgain).not.toBe(mounting);
    expect((await mountedAgain).editor).toBe(again.built.editor);
  });

  test.each(['cleanly', 'with an error'])(
    'by pressing Cancel says it was cancelled, and lets go of its editor %s',
    async (how) => {
      const paused = pauseBefore(step);
      const page = openPage('page');
      if (how === 'with an error')
        page.destroy.mockImplementation(() => {
          throw new Error('destroying failed');
        });
      const outcome = outcomeOf(page.show());
      await steps();

      getMountAbortController('page')?.abort();
      paused.resolve();
      await steps();

      expect(outcome.error).toBeInstanceOf(MountAbortError);
      expect(outcome.error).toMatchObject({ name: 'MountAbortError', documentPath: 'page' });
      expect(page.construct).toHaveBeenCalledTimes(built);
      expect(page.mount).not.toHaveBeenCalled();
      expect(page.destroy).toHaveBeenCalledTimes(built);
      expect(getMountAbortController('page')).toBeNull();
      expect(__coldMountSpanCount()).toBe(0);
    },
  );
});

describe('a page whose editor', () => {
  const fail = (why: string) => () => {
    throw new Error(why);
  };

  test.each<[string, (page: ReturnType<typeof openPage>) => void, string, number]>([
    [
      'cannot be built',
      (page) => page.construct.mockImplementation(fail('building')),
      'building',
      0,
    ],
    ['cannot be mounted', (page) => page.mount.mockImplementation(fail('mounting')), 'mounting', 1],
    [
      'cannot be mounted or destroyed',
      (page) => {
        page.mount.mockImplementation(fail('mounting'));
        page.destroy.mockImplementation(fail('destroying'));
      },
      'mounting',
      1,
    ],
    [
      'is interrupted before building',
      () => pauseBefore('building').reject(new Error('waiting')),
      'waiting',
      0,
    ],
    [
      'is interrupted before mounting',
      () => pauseBefore('mounting').reject(new Error('waiting')),
      'waiting',
      1,
    ],
  ])(
    '%s fails with that reason on every render, and can be tried again',
    async (_, prepare, why, built) => {
      const page = openPage('page');
      prepare(page);
      const recorded = recordMounts();
      const mounting = page.show();

      await expect(mounting).rejects.toThrow(why);
      expect(recorded().at(-1)).toMatchObject({
        name: 'ok/mount/reject',
        properties: { message: why },
      });

      expect(page.show()).toBe(mounting);
      expect(mountPromiseHasResolved('page')).toBe(false);
      expect(page.destroy).toHaveBeenCalledTimes(built);
      expect(peekTiptap('page')).toBeUndefined();
      expect(__coldMountSpanCount()).toBe(0);

      invalidateMountPromise('page');
      const retried = openPage('page');
      expect((await retried.show()).editor).toBe(retried.built.editor);
    },
  );

  function keepBroken(page: ReturnType<typeof openPage>) {
    mountTiptapEditor({
      documentPath: page.documentPath,
      container: { appendChild() {} } as unknown as HTMLElement,
      factory: () => page.built,
    });
    page.dom.parentElement = { removeChild: fail('moving') };
  }

  test('is kept but cannot be moved into place fails instead of waiting forever', async () => {
    const page = openPage('page');
    keepBroken(page);

    await expect(page.show()).rejects.toThrow('moving');
  });

  test('fails after the page was already left bothers nobody, and is recorded', async () => {
    const recorded = recordMounts();
    const page = openPage('page');
    keepBroken(page);
    const outcome = outcomeOf(page.show());

    invalidateMountPromise('page');
    await steps();

    expect(outcome.settled).toBe(false);
    expect(recorded().at(-1)).toMatchObject({
      name: 'ok/mount/post-settle-throw',
      properties: { documentPath: 'page', message: 'moving' },
    });
  });
});

describe('a page that takes long to mount', () => {
  function stall() {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const paused = pauseBefore('building');
    const outcome = outcomeOf(openPage('page').show());
    return { paused, outcome };
  }

  test('is said to be slow once after 10 s, to whoever watches then or later, and is never given up', async () => {
    const heard = vi.fn();
    onTestFinished(subscribeMountStalled(heard));
    const stopped = vi.fn();
    subscribeMountStalled(stopped)();
    const { outcome } = stall();

    await vi.advanceTimersByTimeAsync(STALLED_AFTER_MS - 1);
    expect(heard).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(heard).toHaveBeenCalledExactlyOnceWith('page', 'mount of page');

    const late = vi.fn();
    onTestFinished(subscribeMountStalled(late));
    expect(late).toHaveBeenCalledExactlyOnceWith('page', 'mount of page');

    tab.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(STALLED_AFTER_MS * 10);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(stopped).not.toHaveBeenCalled();
    expect(outcome.settled).toBe(false);
  });

  test('is said to be slow when a sleeping tab wakes, and not once it has mounted', async () => {
    const heard = vi.fn();
    onTestFinished(subscribeMountStalled(heard));
    const { paused } = stall();
    const wake = (after: number) => {
      vi.setSystemTime(Date.now() + after);
      tab.dispatchEvent(new Event('visibilitychange'));
    };

    wake(STALLED_AFTER_MS - 1);
    expect(heard).not.toHaveBeenCalled();
    wake(1);
    expect(heard).toHaveBeenCalledTimes(1);

    const quick = openPage('quick');
    await quick.show();
    paused.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(mountPromiseHasResolved('page')).toBe(true);
    wake(STALLED_AFTER_MS);
    const late = vi.fn();
    onTestFinished(subscribeMountStalled(late));
    expect(heard).toHaveBeenCalledTimes(1);
    expect(late).not.toHaveBeenCalled();
  });
});
