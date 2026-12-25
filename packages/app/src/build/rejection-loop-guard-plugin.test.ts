import { createServer } from 'vite';
import { expect, test, vi } from 'vitest';
import { rejectionLoopGuardPlugin } from './rejection-loop-guard-plugin.ts';

const PAGE =
  '<!doctype html><html><head><script type="module" src="/main.js"></script></head></html>';

interface RejectionEvent {
  readonly reason: { readonly message?: string; readonly stack?: string } | null;
  readonly stopImmediatePropagation: () => void;
  readonly preventDefault: () => void;
}

async function devPageScripts() {
  const server = await createServer({
    configFile: false,
    logLevel: 'silent',
    plugins: [rejectionLoopGuardPlugin()],
    server: { middlewareMode: true, ws: false, preTransformRequests: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const html = await server.transformIndexHtml('/index.html', PAGE);
    return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map(
      ([, attributes = '', code = '']) => ({ attributes, code }),
    );
  } finally {
    await server.close();
  }
}

test("the dev page stops Vite's disconnected-transport rejections from looping, and lets every other rejection through", async () => {
  const scripts = await devPageScripts();
  const runBeforeDeferredModules = scripts.filter(
    ({ attributes }) => !/type="module"|\bdefer\b/.test(attributes),
  );
  expect(runBeforeDeferredModules).toHaveLength(1);
  expect(scripts.length).toBeGreaterThan(1);
  const guard = runBeforeDeferredModules[0]?.code ?? '';

  const listeners: Array<(event: RejectionEvent) => void> = [];
  const page = {
    addEventListener(type: string, listener: (event: RejectionEvent) => void) {
      if (type === 'unhandledrejection') listeners.push(listener);
    },
  };
  const warn = vi.fn<(message: string) => void>();
  const setInterval = vi.fn<(callback: () => void, delay: number) => void>();
  const install = new Function('window', 'console', 'setInterval', guard);
  install(page, { warn }, setInterval);
  install(page, { warn }, setInterval);
  expect(listeners).toHaveLength(1);
  expect(setInterval).toHaveBeenCalledOnce();

  const suppresses = (reason: RejectionEvent['reason']): boolean => {
    const stopImmediatePropagation = vi.fn();
    const preventDefault = vi.fn();
    listeners[0]?.({ reason, stopImmediatePropagation, preventDefault });
    expect(preventDefault.mock.calls).toEqual(stopImmediatePropagation.mock.calls);
    return stopImmediatePropagation.mock.calls.length === 1;
  };
  expect(suppresses({ message: 'send was called before connect' })).toBe(true);
  expect(suppresses({ message: 'something else', stack: 'at @vite/client:518' })).toBe(true);
  expect(suppresses({ message: 'unrelated app bug', stack: 'at App.tsx:42' })).toBe(false);
  expect(suppresses(null)).toBe(false);
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Reload the page'));

  const report = setInterval.mock.lastCall?.[0];
  report?.();
  expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('suppressed 2'));
  report?.();
  expect(warn).toHaveBeenCalledTimes(2);
});
