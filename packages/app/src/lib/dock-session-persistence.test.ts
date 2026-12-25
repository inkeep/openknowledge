import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import {
  readDockRestoreState,
  readWebDockSessionOrder,
  writeAgentsPanelLevel,
  writeDockSessionOrder,
} from './dock-session-persistence';
import { writeAgentsOrderFromStoredRecord } from './dock-session-persistence.agents-overload.test-helper';

const AGENTS_KEY = 'ok-agent-session-order-v1';

function makeDesktopBridge(
  initial: Partial<{
    terminal: { order: string[]; activeKey: string | null };
    agents: { order: string[]; activeKey: string | null };
  }> = {},
) {
  const store = { ...initial };
  const setDockState = vi.fn(
    (state: {
      surface: 'terminal' | 'agents';
      order: string[];
      activeKey: string | null;
      terminalSnapshot?: { tabs: []; activeOrdinal: null };
    }) => {
      store[state.surface] = { order: state.order, activeKey: state.activeKey };
    },
  );
  const bridge = {
    terminal: {
      getDockState: async () => ({
        terminalVisible: false,
        agentPanelVisible: false,
        terminal: store.terminal,
        agents: store.agents,
      }),
      setDockState,
    },
  } as unknown as OkDesktopBridge;
  return { bridge, store, setDockState };
}

function makeLocalStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  };
}
let localStorageStub: ReturnType<typeof makeLocalStorage>;

beforeEach(() => {
  localStorageStub = makeLocalStorage();
  vi.stubGlobal('window', { localStorage: localStorageStub });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('web backend (localStorage)', () => {
  test('each surface owns its own key, so neither read sees the other', () => {
    writeDockSessionOrder(null, 'terminal', { order: ['pty-1', 'pty-2'], activeKey: 'pty-2' });
    writeDockSessionOrder(null, 'agents', { order: ['thread-a'], activeKey: 'thread-a' });

    expect(readWebDockSessionOrder('terminal')).toEqual({
      order: ['pty-1', 'pty-2'],
      activeKey: 'pty-2',
    });
    expect(readWebDockSessionOrder('agents')).toEqual({
      order: ['thread-a'],
      activeKey: 'thread-a',
    });
  });

  test('an unwritten surface reads null so the caller cold-starts', () => {
    writeDockSessionOrder(null, 'terminal', { order: ['pty-1'], activeKey: 'pty-1' });
    expect(readWebDockSessionOrder('agents')).toBeNull();
  });

  test('non-string keys are dropped rather than restored as junk tabs', () => {
    localStorageStub.setItem(
      AGENTS_KEY,
      JSON.stringify({ order: ['thread-a', 7, null], activeKey: 42 }),
    );
    expect(readWebDockSessionOrder('agents')).toEqual({ order: ['thread-a'], activeKey: null });
  });
});

describe('whether the Agents panel was open, kept in the web record', () => {
  test.each([true, false])('%s is read back, and a later order write keeps it', (open) => {
    writeAgentsPanelLevel(null, open);
    writeDockSessionOrder(null, 'agents', { order: ['t1'], activeKey: 't1' });

    expect(readWebDockSessionOrder('agents')).toEqual({
      order: ['t1'],
      activeKey: 't1',
      agentPanelVisible: open,
    });
  });

  test('is written without losing the saved order', () => {
    writeDockSessionOrder(null, 'agents', { order: ['t1'], activeKey: 't1' });
    writeAgentsPanelLevel(null, false);

    expect(readWebDockSessionOrder('agents')).toEqual({
      order: ['t1'],
      activeKey: 't1',
      agentPanelVisible: false,
    });
  });

  test('is dropped when the stored value is not a boolean', () => {
    localStorageStub.setItem(
      AGENTS_KEY,
      JSON.stringify({ order: ['t1'], activeKey: 't1', agentPanelVisible: 'yes' }),
    );

    expect(readWebDockSessionOrder('agents')).toStrictEqual({ order: ['t1'], activeKey: 't1' });
  });

  test('cannot be changed by an order write that carries it', () => {
    writeAgentsPanelLevel(null, false);

    writeAgentsOrderFromStoredRecord({ order: ['t1'], activeKey: 't1', agentPanelVisible: true });

    expect(readWebDockSessionOrder('agents')).toEqual({
      order: ['t1'],
      activeKey: 't1',
      agentPanelVisible: false,
    });
  });

  test('is left alone by a desktop window, which keeps its own', () => {
    const stored = JSON.stringify({ order: ['t1'], activeKey: 't1', agentPanelVisible: true });
    localStorageStub.setItem(AGENTS_KEY, stored);

    writeAgentsPanelLevel({ terminal: {} } as unknown as OkDesktopBridge, false);

    expect(localStorageStub.getItem(AGENTS_KEY)).toBe(stored);
  });

  test('is still written over a record that is not JSON, which is ignored with a warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    localStorageStub.setItem(AGENTS_KEY, 'not json');

    expect(readWebDockSessionOrder('agents')).toBeNull();
    expect(String(warn.mock.calls[0]?.[0])).toContain('not valid JSON');
    writeAgentsPanelLevel(null, true);

    expect(readWebDockSessionOrder('agents')?.agentPanelVisible).toBe(true);
  });

  test('warns and does not throw when the browser refuses the write', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(localStorageStub, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });

    expect(() => writeAgentsPanelLevel(null, true)).not.toThrow();
    expect(String(warn.mock.calls[0]?.[0])).toContain(`writing ${AGENTS_KEY} failed`);
  });

  test.each([
    { write: 'a visibility', run: () => writeAgentsPanelLevel(null, true) },
    {
      write: 'an order',
      run: () => writeDockSessionOrder(null, 'agents', { order: ['t2'], activeKey: 't2' }),
    },
  ])(
    '$write write is withheld, and says so, when the saved record could not be read',
    ({ run }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const stored = JSON.stringify({ order: ['t1'], activeKey: 't1', agentPanelVisible: false });
      localStorageStub.setItem(AGENTS_KEY, stored);
      const getItem = vi.spyOn(localStorageStub, 'getItem').mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });

      run();

      getItem.mockRestore();
      expect(localStorageStub.getItem(AGENTS_KEY)).toBe(stored);
      expect(warn.mock.calls.map((call) => String(call[0]))).toContainEqual(
        expect.stringContaining(
          `${AGENTS_KEY} could not be read; withholding this write rather than overwriting the unread record`,
        ),
      );
    },
  );
});

describe('desktop backend (bridge)', () => {
  test('reads the sub-record for the asked-for surface only', async () => {
    const { bridge } = makeDesktopBridge({
      terminal: { order: ['pty-1'], activeKey: 'pty-1' },
      agents: { order: ['thread-a', 'thread-b'], activeKey: 'thread-b' },
    });

    await expect(readDockRestoreState(bridge, 'terminal')).resolves.toMatchObject({
      sessionOrder: { order: ['pty-1'], activeKey: 'pty-1' },
    });
    await expect(readDockRestoreState(bridge, 'agents')).resolves.toMatchObject({
      sessionOrder: { order: ['thread-a', 'thread-b'], activeKey: 'thread-b' },
    });
  });

  test('reads session order and the terminal restart snapshot from one bridge state', async () => {
    const getDockState = vi.fn(async () => ({
      terminalVisible: true,
      agentPanelVisible: false,
      terminal: { order: ['pty-1'], activeKey: 'pty-1' },
      terminalSnapshot: {
        tabs: [{ ordinal: 1, customLabel: 'deploy' }],
        activeOrdinal: 1,
      },
    }));
    const bridge = { terminal: { getDockState } } as unknown as OkDesktopBridge;

    await expect(readDockRestoreState(bridge, 'terminal')).resolves.toEqual({
      sessionOrder: { order: ['pty-1'], activeKey: 'pty-1' },
      failed: false,
      terminalSnapshot: {
        tabs: [{ ordinal: 1, customLabel: 'deploy' }],
        activeOrdinal: 1,
      },
    });
    expect(getDockState).toHaveBeenCalledOnce();
  });

  test('writes carry the surface, so main files them apart', () => {
    const { bridge, setDockState, store } = makeDesktopBridge();

    writeDockSessionOrder(bridge, 'agents', { order: ['thread-a'], activeKey: 'thread-a' });
    writeDockSessionOrder(bridge, 'terminal', { order: ['pty-1'], activeKey: null });

    expect(setDockState).toHaveBeenNthCalledWith(1, {
      surface: 'agents',
      order: ['thread-a'],
      activeKey: 'thread-a',
    });
    expect(store.agents).toEqual({ order: ['thread-a'], activeKey: 'thread-a' });
    expect(store.terminal).toEqual({ order: ['pty-1'], activeKey: null });
    expect(setDockState).toHaveBeenNthCalledWith(2, {
      surface: 'terminal',
      order: ['pty-1'],
      activeKey: null,
      terminalSnapshot: { tabs: [], activeOrdinal: null },
    });
  });

  test('window-teardown writes warn without reporting a persistence error', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const bridge = {
      terminal: {
        setDockState: async () => ({ ok: false as const, reason: 'ipc-unavailable' as const }),
      },
    } as unknown as OkDesktopBridge;

    writeDockSessionOrder(bridge, 'terminal', { order: ['pty-1'], activeKey: 'pty-1' });
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());

    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[dock-session-persistence] setDockState skipped during window teardown',
    );
  });

  test('an absent sub-record reads null (fresh launch → cold start)', async () => {
    const { bridge } = makeDesktopBridge({ terminal: { order: ['pty-1'], activeKey: 'pty-1' } });
    await expect(readDockRestoreState(bridge, 'agents')).resolves.toMatchObject({
      sessionOrder: null,
    });
  });

  test('an empty retained record reads null rather than seeding an empty arrangement', async () => {
    const { bridge } = makeDesktopBridge({ agents: { order: [], activeKey: null } });
    await expect(readDockRestoreState(bridge, 'agents')).resolves.toMatchObject({
      sessionOrder: null,
    });
  });

  test('a rejecting dock-state read reads null, reports the failure, and settles the complete restore state', async () => {
    const bridge = {
      terminal: {
        getDockState: async () => {
          throw new Error('ipc torn down mid-reload');
        },
      },
    } as unknown as OkDesktopBridge;

    await expect(readDockRestoreState(bridge, 'terminal')).resolves.toEqual({
      sessionOrder: null,
      terminalSnapshot: undefined,
      failed: true,
    });
  });

  test('an absent sub-record is a successful read, not a failed one', async () => {
    const bridge = {
      terminal: {
        list: async () => [],
        getDockState: async () => ({ terminalSnapshot: { tabs: [], activeOrdinal: null } }),
      },
    } as unknown as OkDesktopBridge;

    await expect(readDockRestoreState(bridge, 'terminal')).resolves.toEqual({
      sessionOrder: null,
      terminalSnapshot: { tabs: [], activeOrdinal: null },
      failed: false,
    });
  });

  test('a live terminal bridge without dock-state capability ignores stale web order', async () => {
    writeDockSessionOrder(null, 'terminal', { order: ['stale-pty'], activeKey: 'stale-pty' });
    const bridge = { terminal: { list: async () => [] } } as unknown as OkDesktopBridge;

    await expect(readDockRestoreState(bridge, 'terminal')).resolves.toEqual({
      sessionOrder: null,
      terminalSnapshot: undefined,
      failed: false,
    });

    writeDockSessionOrder(bridge, 'terminal', { order: ['desktop-pty'], activeKey: null });
    expect(readWebDockSessionOrder('terminal')).toEqual({
      order: ['stale-pty'],
      activeKey: 'stale-pty',
    });
  });

  test('a bridge with no dock-state methods falls back to the web backend', async () => {
    const sessionOnly = { editor: {} } as unknown as OkDesktopBridge;
    writeDockSessionOrder(sessionOnly, 'terminal', { order: ['pty-1'], activeKey: 'pty-1' });

    expect(localStorageStub.getItem('ok-dock-session-order-v1')).not.toBeNull();
    await expect(readDockRestoreState(sessionOnly, 'terminal')).resolves.toMatchObject({
      sessionOrder: { order: ['pty-1'], activeKey: 'pty-1' },
    });
  });
});
