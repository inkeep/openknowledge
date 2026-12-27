import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { __resetBrainRuntimeForTests, setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import type { AgentCatalog } from './catalog';
import {
  useAgentCatalogEnabled,
  useAgentCatalogQuery,
  useHydrateRegisteredAgentMeta,
} from './catalog';
import {
  getDefaultRegisteredAgent,
  registerAgent,
  reloadRegisteredAgentsFromStorage,
} from './registered-agents';

const catalog: AgentCatalog = {
  agents: [
    {
      id: 'claude-acp',
      name: 'Claude',
      version: '1',
      description: null,
      license: null,
      website: null,
      harness: null,
      heldBackByNpm: null,
      source: 'registry',
      supported: true,
      featured: true,
      iconUrl: 'https://registry.example/claude.svg',
    },
  ],
  stale: false,
  registryUnreachable: false,
  maxThreads: 8,
};

beforeEach(() => {
  setBrainRuntime(false);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

afterEach(async () => {
  cleanup();
  await queryClient.cancelQueries();
  queryClient.clear();
  vi.unstubAllGlobals();
  __resetServerCapabilitiesStoreForTests();
  __resetBrainRuntimeForTests();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

describe('useAgentCatalogQuery', () => {
  test('a failed catalog read is logged once however many instances observe the shared query', async ({
    onTestFinished,
  }) => {
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => logged.mockRestore());
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 500 }));

    const { result } = renderHook(() => ({
      fetchingObserver: useAgentCatalogQuery(),
      passiveObserver: useAgentCatalogQuery(false),
    }));

    await waitFor(() => {
      const { fetchingObserver, passiveObserver } = result.current;
      expect(fetchingObserver.error).toBeInstanceOf(Error);
      expect(passiveObserver.error).toBe(fetchingObserver.error);
    });
    expect(
      logged.mock.calls.filter(([message]) =>
        String(message).startsWith('[acp-catalog] read failed'),
      ),
    ).toHaveLength(1);
  });
});

describe('useHydrateRegisteredAgentMeta', () => {
  test('fills a seeded agent brand icon from the catalog on mount', async () => {
    vi.stubGlobal('fetch', async () => Response.json(catalog));
    registerAgent({ source: 'registry', id: 'claude-acp', name: 'Claude' });
    expect(getDefaultRegisteredAgent()?.iconUrl).toBeUndefined();

    renderHook(useHydrateRegisteredAgentMeta);

    await waitFor(() =>
      expect(getDefaultRegisteredAgent()?.iconUrl).toBe('https://registry.example/claude.svg'),
    );
  });
});

test.for([
  { given: 'a server that runs agents', agentThreads: true, desktop: false, fetches: true },
  { given: 'a server that runs none', agentThreads: false, desktop: false, fetches: false },
  {
    given: 'a server that runs none, in a desktop window that hosts them',
    agentThreads: false,
    desktop: true,
    fetches: true,
  },
])('with $given, the agent catalog is fetched: $fetches', ({ agentThreads, desktop, fetches }) => {
  if (desktop)
    vi.stubGlobal('okDesktop', {
      config: { mcpLauncher: 'cloud' },
      agents: { endpoint: async () => ({ brainId: null, endpoint: null }) },
    });
  setBrainRuntime(true);
  setAdvertisedServerCapabilities({ agentThreads });
  expect(renderHook(() => useAgentCatalogEnabled()).result.current).toBe(fetches);
});
