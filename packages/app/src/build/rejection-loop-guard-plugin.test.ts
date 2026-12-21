import { describe, expect, test, vi } from 'vitest';
import { rejectionLoopGuardPlugin } from './rejection-loop-guard-plugin.ts';
import GUARD_SCRIPT from './rejection-loop-guard-script.js?raw';

describe('rejectionLoopGuardPlugin', () => {
  const plugin = rejectionLoopGuardPlugin();

  test('plugin name is namespaced', () => {
    expect(plugin.name).toBe('ok:rejection-loop-guard');
  });

  test('plugin is dev-only via apply: serve', () => {
    expect(plugin.apply).toBe('serve');
  });

  test('transformIndexHtml runs pre-stage and injects to head-prepend', () => {
    const transform = plugin.transformIndexHtml as {
      order: string;
      handler: () => Array<{
        tag: string;
        injectTo: string;
        attrs?: Record<string, string>;
        children: string;
      }>;
    };
    expect(transform.order).toBe('pre');
    const tags = transform.handler();
    expect(tags).toHaveLength(1);
    expect(tags[0].tag).toBe('script');
    expect(tags[0].injectTo).toBe('head-prepend');
  });

  test('script tag is type="text/javascript" (classic, not module) so it runs before deferred @vite/client', () => {
    const transform = plugin.transformIndexHtml as {
      handler: () => Array<{ attrs?: Record<string, string> }>;
    };
    const tags = transform.handler();
    expect(tags[0].attrs?.type).toBe('text/javascript');
  });

  test('plugin children match the guard-script file byte-for-byte', () => {
    const transform = plugin.transformIndexHtml as {
      handler: () => Array<{ children: string }>;
    };
    const tags = transform.handler();
    expect(tags[0].children).toBe(GUARD_SCRIPT);
  });

  test('installs once and reports suppressed Vite rejections in five-second intervals', () => {
    const listeners: Array<(event: PromiseRejectionEvent) => void> = [];
    const fakeWindow = {
      addEventListener(type: string, listener: (event: PromiseRejectionEvent) => void) {
        if (type === 'unhandledrejection') listeners.push(listener);
      },
    };
    const warnCalls: string[] = [];
    const fakeConsole = {
      warn(msg: string) {
        warnCalls.push(msg);
      },
    };
    const setInterval = vi.fn<(callback: () => void, delay: number) => void>();
    const install = new Function('window', 'console', 'setInterval', GUARD_SCRIPT);
    install(fakeWindow, fakeConsole, setInterval);
    install(fakeWindow, fakeConsole, setInterval);

    expect(setInterval).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 5000);
    const [report] = setInterval.mock.calls[0];
    expect(listeners).toHaveLength(1);

    let stopped = 0;
    let prevented = 0;
    function fireWith(reason: { message?: string; stack?: string } | null) {
      const event = {
        reason,
        stopImmediatePropagation() {
          stopped += 1;
        },
        preventDefault() {
          prevented += 1;
        },
      } as unknown as PromiseRejectionEvent;
      listeners[0](event);
    }

    fireWith({ message: 'send was called before connect' });
    expect(stopped).toBe(1);
    expect(prevented).toBe(1);
    expect(warnCalls).toHaveLength(1);
    expect(warnCalls[0]).toContain('[ok-dev]');

    fireWith({ message: 'something else', stack: 'at @vite/client:518' });
    expect(stopped).toBe(2);
    expect(prevented).toBe(2);
    expect(warnCalls).toHaveLength(1);

    fireWith({ message: 'unrelated app bug', stack: 'at App.tsx:42' });
    expect(stopped).toBe(2);
    expect(prevented).toBe(2);

    fireWith(null);
    expect(stopped).toBe(2);

    report();
    expect(warnCalls[1]).toContain('suppressed 2');
    report();
    expect(warnCalls).toHaveLength(2);
  });
});
