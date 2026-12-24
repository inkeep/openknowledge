import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { useInstalledAgents } from './useInstalledAgents';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

afterEach(() => {
  setBrainRuntime(false);
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  vi.unstubAllGlobals();
});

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

describe('useInstalledAgents install probes', () => {
  test('a desktop window showing a Cloud brain checks installed apps like any desktop window', async () => {
    const detectProtocol = vi.fn(async (_scheme: string) => ({ installed: false }));
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: { shell: { detectProtocol } },
    });
    openCloudBrain();
    setBrainRuntime(true);
    renderHook(() => useInstalledAgents());
    await new Promise((resolve) => setTimeout(resolve, 0));
    window.dispatchEvent(new Event('focus'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(detectProtocol).toHaveBeenCalled();
  });

  test('a local brain in a browser tab asks its own server which apps are installed', async () => {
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
    await expect.poll(() => asked).toHaveLength(1);
  });

  test('a Cloud brain in a browser tab asks nobody, since Cloud cannot see installed apps', () => {
    openCloudBrain();

    const { result } = renderHook(() => useInstalledAgents());

    expect(result.current.detects).toBe(false);
  });
});
