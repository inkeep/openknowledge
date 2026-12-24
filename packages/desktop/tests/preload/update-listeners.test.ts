import { describe, expect, test, vi } from 'vitest';
import { windowKindArg } from '../../src/shared/window-kind-arg.ts';

type Listener = (event: unknown, payload: unknown) => void;

const exposed = new Map<string, Record<string, unknown>>();
const listeners = new Map<string, Listener[]>();

vi.mock('../../src/preload/window-zoom.ts', () => ({ publishWindowZoom: () => {} }));

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: Record<string, unknown>) => {
      exposed.set(key, value);
    },
  },
  ipcRenderer: {
    invoke: () => Promise.resolve(undefined),
    on: (channel: string, listener: Listener) => {
      listeners.set(channel, [...(listeners.get(channel) ?? []), listener]);
    },
    removeListener: (channel: string, listener: Listener) => {
      listeners.set(
        channel,
        (listeners.get(channel) ?? []).filter((candidate) => candidate !== listener),
      );
    },
    send: () => {},
  },
}));

type Subscribe = (cb: (payload: unknown) => void) => () => void;

async function loadBridge(): Promise<Record<string, unknown>> {
  exposed.clear();
  listeners.clear();
  vi.resetModules();
  const argv = process.argv;
  process.argv = [...argv, windowKindArg('main')];
  try {
    await import('../../src/preload/index.ts');
  } finally {
    process.argv = argv;
  }
  const bridge = exposed.get('okDesktop');
  if (bridge === undefined) throw new Error('preload did not expose okDesktop');
  return bridge;
}

function emit(channel: string, payload: unknown): void {
  for (const listener of listeners.get(channel) ?? []) listener({ sender: null }, payload);
}

const UPDATE_SUBSCRIPTIONS = [
  ['onUpdateDownloaded', 'ok:update:downloaded', { version: '0.1.1' }],
  ['onUpdateRelaunching', 'ok:update:relaunching', { version: '0.1.1' }],
  ['onUpdateFetchingLatest', 'ok:update:fetching-latest', { version: '0.1.1' }],
  ['onUpdateDownloadProgress', 'ok:update:download-progress', { version: '0.1.1', percent: 42 }],
  ['onUpdateRelaunchFailed', 'ok:update:relaunch-failed', { reason: 'boom' }],
  ['onWhatsNew', 'ok:update:whats-new', { version: '0.1.1' }],
  ['onWhatsNewDismissed', 'ok:update:whats-new-dismissed', { version: '0.1.1' }],
  ['onUpdateStuckHint', 'ok:update:stuck-hint', { version: '0.1.1' }],
  ['onUpdateManualCheck', 'ok:update:manual-check', { phase: 'started' }],
] as const;

describe('preload update-listener subscriptions', () => {
  test.each(UPDATE_SUBSCRIPTIONS)(
    '%s delivers the %s payload without the IPC event and stops after unsubscribe',
    async (method, channel, payload) => {
      const bridge = await loadBridge();
      const subscribe = bridge[method] as Subscribe;
      const cb = vi.fn();

      const unsubscribe = subscribe(cb);
      emit(channel, payload);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(cb).toHaveBeenCalledWith(payload);

      unsubscribe();
      emit(channel, payload);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(listeners.get(channel)).toEqual([]);
    },
  );

  test('onAboutChanged tells the page to read About again until it unsubscribes', async () => {
    const bridge = await loadBridge();
    const subscribe = bridge.onAboutChanged as (cb: () => void) => () => void;
    const cb = vi.fn();

    const unsubscribe = subscribe(cb);
    emit('ok:about:changed', undefined);
    expect(cb).toHaveBeenCalledExactlyOnceWith();

    unsubscribe();
    emit('ok:about:changed', undefined);
    expect(cb).toHaveBeenCalledTimes(1);
  });

  test('unsubscribing one subscriber leaves another on the same channel attached', async () => {
    const bridge = await loadBridge();
    const subscribe = bridge.onUpdateDownloaded as Subscribe;
    const first = vi.fn();
    const second = vi.fn();

    const unsubscribeFirst = subscribe(first);
    subscribe(second);
    unsubscribeFirst();
    emit('ok:update:downloaded', { version: '0.2.0' });

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith({ version: '0.2.0' });
  });
});
