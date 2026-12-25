import { OPENKNOWLEDGE_PLUGINS_REPO } from '@inkeep/openknowledge-core/constants/skills';
import { type QueryKey, queryOptions } from '@tanstack/react-query';
import { requirePublicApiClient } from '@/lib/brain-api-support';
import { connectPublicApi } from '@/lib/public-api-client';
import { operationQueryKey } from './operation-key';

const REGISTRY_FRESH_MS = 300_000;

function registryApi() {
  return requirePublicApiClient(() => connectPublicApi({ validation: 'except-outputs' }));
}

export function popularSkillsReadOptions(accountRoot: QueryKey, limit: number) {
  return queryOptions({
    queryKey: [...accountRoot, ...operationQueryKey(['skillRegistry', 'list'], { limit })],
    queryFn: async ({ signal }) => (await registryApi()).skillRegistry.list({ limit }, { signal }),
    staleTime: REGISTRY_FRESH_MS,
  });
}

export function discoveredSkillsReadOptions(accountRoot: QueryKey) {
  const source = OPENKNOWLEDGE_PLUGINS_REPO;
  return queryOptions({
    queryKey: [...accountRoot, ...operationQueryKey(['skillRegistry', 'discover'], { source })],
    queryFn: async ({ signal }) =>
      (await registryApi()).skillRegistry.discover({ source }, { signal }),
    staleTime: REGISTRY_FRESH_MS,
  });
}
