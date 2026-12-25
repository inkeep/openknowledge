import { AGENT_READ_BUDGETS_MS } from '@inkeep/openknowledge-core/local-api';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { queryOptions } from '@tanstack/react-query';
import { connectAgentHostApi, desktopHostsAgents } from '@/lib/acp/agent-host';
import { withKnownSourceAgents } from '@/lib/acp/agent-source';
import type { AgentCatalog } from '@/lib/acp/catalog';
import { serverServesAgentThreads } from '@/lib/brain-capabilities';
import { connectLocalApi } from '@/lib/local-api-client';
import { type BrainReadScope, brainReadKey } from './brain-read-scope';
import { isPublicApiResourceMissing } from './public-api-resource';
import { ResourceError } from './resource-error';

const CATALOG_TIMEOUT_MS = AGENT_READ_BUDGETS_MS.local_agents_catalog_get + 5_000;

const NO_IN_APP_AGENTS: AgentCatalog = {
  agents: [],
  stale: false,
  registryUnreachable: false,
  maxThreads: 8,
  unavailable: true,
};

function settledBefore<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

async function loadCatalog(
  reader: AbortSignal,
  connect: typeof connectAgentHostApi,
): Promise<AgentCatalog> {
  const signal = AbortSignal.any([reader, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]);
  let connected = false;
  try {
    const api = await settledBefore(
      () =>
        connect({
          validation: 'except-outputs',
          timeoutMs: CATALOG_TIMEOUT_MS,
        }),
      signal,
    );
    if (api === undefined) return NO_IN_APP_AGENTS;
    connected = true;
    return withKnownSourceAgents(await api.agents.catalog.get(undefined, { signal }));
  } catch (error) {
    if (reader.aborted) throw error;
    const { source, status } = classifyPublicApiError(error);
    if (isPublicApiResourceMissing(error)) return NO_IN_APP_AGENTS;
    throw new ResourceError(
      error instanceof Error ? error.message : String(error),
      {
        status: status ?? null,
        source: connected ? source : 'transport',
      },
      { cause: error },
    );
  }
}

async function readAgentCatalog(signal: AbortSignal): Promise<AgentCatalog> {
  if (desktopHostsAgents()) return loadCatalog(signal, connectAgentHostApi);
  return serverServesAgentThreads() ? loadCatalog(signal, connectLocalApi) : NO_IN_APP_AGENTS;
}

export function agentCatalogReadOptions(scope: BrainReadScope) {
  const rootNamesBrain = scope.root.length > 1;
  return queryOptions({
    queryKey: brainReadKey(
      scope,
      ['agents', 'catalog', 'get'],
      rootNamesBrain ? {} : { brainId: scope.brainId },
    ),
    queryFn: ({ signal }) => readAgentCatalog(signal),
    staleTime: 5 * 60_000,
    meta: { diagnostic: 'acp-catalog' },
  });
}
