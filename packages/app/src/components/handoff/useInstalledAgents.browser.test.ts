import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { focusManager } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useInstalledClis } from '@/hooks/use-installed-clis';
import { unresolvedDesktopTargets } from '@/lib/acp/launcher-selection';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { useInstalledAgents } from './useInstalledAgents';

routeQueryFocusToReturns(focusManager);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function openCloudBrain(): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://ok.example.com')), accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    name: 'Notes',
  });
}

const detectProtocol = vi.fn<OkDesktopBridge['shell']['detectProtocol']>();
const cliInstalledMap = vi.fn(async () => ({ claude: true, codex: false }));

beforeEach(() => {
  detectProtocol.mockImplementation(async (scheme) => ({ installed: scheme === 'claude' }));
  vi.stubGlobal('okDesktop', { shell: { detectProtocol }, terminal: { cliInstalledMap } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  setBrainRuntime(false);
  switchBrainScope({ brainPath: null });
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  detectProtocol.mockReset();
  cliInstalledMap.mockClear();
});

function comeBackLater(ms: number) {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + ms });
  act(() => {
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
  });
}

const checksOf = (scheme: string) =>
  detectProtocol.mock.calls.filter(([checked]) => checked === scheme).length;

test('three places that list apps share one check, and one return to the window asks once more', async () => {
  const { result } = renderHook(() => ({
    apps: [useInstalledAgents(), useInstalledAgents(), useInstalledAgents()],
    clis: [useInstalledClis(), useInstalledClis(), useInstalledClis()],
  }));
  expect(result.current.apps[0].states['claude-code']).toEqual({ installed: null });
  await vi.waitFor(() => {
    for (const { states } of result.current.apps)
      expect(states['claude-code'].installed).toBe(true);
    for (const clis of result.current.clis) expect(clis.claude).toBe(true);
  });
  expect([checksOf('claude'), cliInstalledMap.mock.calls.length]).toEqual([1, 1]);

  comeBackLater(60_000);

  await vi.waitFor(() =>
    expect([checksOf('claude'), cliInstalledMap.mock.calls.length]).toEqual([2, 2]),
  );
  await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect([checksOf('claude'), cliInstalledMap.mock.calls.length]).toEqual([2, 2]);
});

test('opening the app list again within ten seconds does not check again, and later does', async () => {
  const { result } = renderHook(() => useInstalledAgents());
  await vi.waitFor(() => expect(result.current.states.codex.installed).toBe(false));

  await act(() => result.current.refresh());
  expect(checksOf('codex')).toBe(1);

  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11_000 });
  detectProtocol.mockImplementation(async () => ({ installed: true }));
  await act(() => result.current.refresh());
  expect(checksOf('codex')).toBe(2);
  await vi.waitFor(() => expect(result.current.states.codex.installed).toBe(true));
});

test('an app whose later check fails keeps its last answer, and the next look asks again at once', async () => {
  detectProtocol.mockImplementation(async () => ({ installed: true }));
  const { result } = renderHook(() => useInstalledAgents());
  await vi.waitFor(() => expect(result.current.states.codex.installed).toBe(true));

  detectProtocol.mockImplementation(async (scheme) => {
    if (scheme === 'codex') throw new Error('the check failed');
    return { installed: false };
  });
  comeBackLater(60_000);
  await vi.waitFor(() => expect(result.current.states.cursor.installed).toBe(false));
  expect(result.current.states.codex.installed).toBe(true);
  expect(result.current.complete).toBe(false);

  detectProtocol.mockImplementation(async () => ({ installed: false }));
  await act(() => result.current.refresh());
  await vi.waitFor(() => expect(result.current.states.codex.installed).toBe(false));
  expect(result.current.complete).toBe(true);
});

test('an app found missing earlier is unknown to a send when the next check fails, and stays listed as missing', async () => {
  const { result } = renderHook(() => useInstalledAgents());
  await vi.waitFor(() => expect(result.current.states.codex.installed).toBe(false));

  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11_000 });
  detectProtocol.mockRejectedValue(new Error('the check failed'));
  const checked = await act(() => result.current.refresh());

  expect(checksOf('codex')).toBe(2);
  expect(checked?.codex.installed).toBeNull();
  expect(checked?.['claude-code'].installed).toBe(true);
  expect(result.current.states.codex.installed).toBe(false);
});

test.each([
  { before: 'was found missing', earlier: { installed: false }, unresolved: false },
  { before: 'was never checked', earlier: null, unresolved: true },
])(
  'a chosen app that $before is unresolved after a failed check: $unresolved',
  async ({ earlier, unresolved }) => {
    detectProtocol.mockImplementation(async (scheme) => {
      if (scheme !== 'codex') return { installed: false };
      if (earlier === null) throw new Error('the check failed');
      return earlier;
    });
    const { result } = renderHook(() => useInstalledAgents());
    await vi.waitFor(() => expect(result.current.states.cursor.installed).toBe(false));

    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11_000 });
    detectProtocol.mockRejectedValue(new Error('the check failed'));
    await act(() => result.current.refresh());

    expect(checksOf('codex')).toBe(2);
    expect(unresolvedDesktopTargets({}, result.current.states).includes('codex')).toBe(unresolved);
  },
);

test('an app whose first check fails is not left checking forever', async () => {
  detectProtocol.mockImplementation(async (scheme) => {
    if (scheme === 'codex') throw new Error('the check failed');
    return { installed: true };
  });
  const { result } = renderHook(() => useInstalledAgents());

  await vi.waitFor(() => expect(result.current.states['claude-code'].installed).toBe(true));
  expect(result.current.states.codex.installed).toBeNull();
  expect(result.current.pending).toBe(false);
  expect(result.current.complete).toBe(false);
});

test('a desktop window showing a Cloud brain checks installed apps like any desktop window', async () => {
  openCloudBrain();
  setBrainRuntime(true);
  const { result } = renderHook(() => useInstalledAgents());
  await vi.waitFor(() => expect(result.current.states['claude-code'].installed).toBe(true));
});

test('a local brain in a browser tab asks its own server which apps are installed', async () => {
  vi.stubGlobal('okDesktop', undefined);
  const asked: string[] = [];
  const beneath = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(input instanceof Request ? input.url : input, location.href);
    if (pathname !== '/v1/local/agents/installed') return beneath(input, init);
    asked.push(pathname);
    return Promise.resolve(Response.json({}));
  });

  const { result } = renderHook(() => useInstalledAgents());

  expect(result.current.detects).toBe(true);
  expect(result.current.pending).toBe(true);
  await expect.poll(() => asked).toHaveLength(1);
  await expect.poll(() => result.current.pending).toBe(false);
  expect(result.current.states.codex.installed).toBeNull();
});

test('a Cloud brain in a browser tab asks nobody, since Cloud cannot see installed apps', () => {
  vi.stubGlobal('okDesktop', undefined);
  openCloudBrain();

  const { result } = renderHook(() => useInstalledAgents());

  expect(result.current.detects).toBe(false);
});
