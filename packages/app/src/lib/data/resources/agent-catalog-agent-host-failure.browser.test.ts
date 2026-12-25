import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { useAgentCatalogQuery } from '@/lib/acp/catalog';
import { switchBrainScope } from '@/lib/brain-scope';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { queryClient } from '../query-client';
import { loadResource } from '../resource';
import { ResourceError } from '../resource-error';
import { agentCatalog } from './agent-catalog';

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete window.okDesktop;
  switchBrainScope({ brainPath: null });
  setBrainRuntime(false);
});

test('a failed request for the agent host address fails the catalog as a transport failure, not as no in-app agents', async () => {
  const endpoint = vi.fn(async () => {
    throw new Error('agent host unavailable');
  });
  window.okDesktop = {
    config: { mcpLauncher: 'cloud', projectKind: 'cloud' },
    agents: { endpoint },
  } as unknown as OkDesktopBridge;
  setBrainRuntime(true);
  vi.stubGlobal('fetch', vi.fn());

  const error = await loadResource(agentCatalog, {}).then(
    () => expect.unreachable('the load resolved'),
    (reason: unknown) => reason,
  );

  expect(error).toBeInstanceOf(ResourceError);
  expect(error).toMatchObject({
    message: 'agent host unavailable',
    source: 'transport',
    transient: true,
  });
  expect(endpoint).toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test('a catalog read replaced while it waits to try again asks the agent service no more and leaves no error unhandled', async ({
  onTestFinished,
}) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (event: PromiseRejectionEvent) => unhandled.push(event.reason);
  window.addEventListener('unhandledrejection', onUnhandled);
  onTestFinished(() => window.removeEventListener('unhandledrejection', onUnhandled));
  const endpoint = vi.fn(async () => ({ brainId: null, endpoint: null }));
  const stopListeners = new Set<() => void>();
  const onStopped = (listener: () => void) => {
    stopListeners.add(listener);
    return () => stopListeners.delete(listener);
  };
  window.okDesktop = {
    config: { mcpLauncher: 'cloud', projectKind: 'cloud' },
    agents: { endpoint, onStopped },
  } as unknown as OkDesktopBridge;
  setBrainRuntime(true);
  const { result } = renderHook(() => useAgentCatalogQuery());
  await waitFor(() => expect(result.current.data).toBeDefined());
  endpoint.mockClear();
  endpoint.mockRejectedValue(new Error('agent host exited'));
  for (const stopped of stopListeners) stopped();

  void result.current.refetch();
  await waitFor(() => expect(endpoint).toHaveBeenCalledTimes(1));
  const retried = await result.current.refetch();
  await new Promise((resolve) => setTimeout(resolve));

  expect(retried.error).toMatchObject({ message: 'agent host exited' });
  expect(endpoint).toHaveBeenCalledTimes(3);
  expect(unhandled).toEqual([]);
});
