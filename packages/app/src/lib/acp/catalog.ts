import type { AcpCatalogSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import { useServerServesAgentThreads } from '@/lib/brain-capabilities';
import { agentCatalogReadOptions } from '@/lib/data/agent-catalog';
import { pageBrainReadScope, useBrainReadScope } from '@/lib/data/brain-read-scope';
import { queryClient } from '@/lib/data/query-client';
import { readAgain } from '@/lib/data/read-again';
import { desktopHostsAgents } from './agent-host';
import type { CatalogAgent } from './agent-source';
import { forgetUnlistedCustomAgents, hydrateRegisteredAgentMeta } from './registered-agents';

export function isHarnessDetected(agent: CatalogAgent): boolean {
  if (!agent.supported) return false;
  return agent.harness?.availability === 'present' || agent.harness?.credentials === 'present';
}

export function detectedHarnessAgents(agents: readonly CatalogAgent[]): CatalogAgent[] {
  const priority = ['claude-acp', 'codex-acp', 'cursor', 'opencode'];
  const rank = (id: string): number => {
    const i = priority.indexOf(id);
    return i === -1 ? priority.length : i;
  };
  return agents.filter(isHarnessDetected).sort((a, b) => rank(a.id) - rank(b.id));
}

export function harnessPresenceRank(agent: CatalogAgent): number {
  if (agent.harness?.credentials === 'present') return 0;
  return agent.harness?.availability === 'not_found' ? 1 : 0;
}

export interface AgentCatalog extends Omit<AcpCatalogSuccess, 'agents'> {
  readonly agents: CatalogAgent[];
  readonly unavailable?: boolean;
}

export function useAgentCatalogQuery(enabled = true) {
  const scope = useBrainReadScope();
  return useQuery({ ...agentCatalogReadOptions(scope), enabled }, queryClient);
}

export function useNpmHold(agentId: string): CatalogAgent['heldBackByNpm'] {
  const { data } = useAgentCatalogQuery();
  return data?.agents.find(({ id }) => id === agentId)?.heldBackByNpm ?? null;
}

export function readAgentCatalogOnOpen(open: boolean): void {
  if (!open) return;
  const { queryKey } = agentCatalogReadOptions(pageBrainReadScope());
  void readAgain(queryClient, { queryKey });
}

export function useAgentCatalogEnabled(): boolean {
  const servesAgentThreads = useServerServesAgentThreads();
  return servesAgentThreads || desktopHostsAgents();
}

export function useHydrateRegisteredAgentMeta(): AgentCatalog | undefined {
  const enabled = useAgentCatalogEnabled();
  const { data } = useAgentCatalogQuery(enabled);

  const agents = data?.agents;
  const unavailable = data?.unavailable === true;
  useEffect(() => {
    if (!agents) return;
    if (!unavailable) forgetUnlistedCustomAgents(agents);
    hydrateRegisteredAgentMeta(
      agents.map((agent) => ({
        source: agent.source,
        id: agent.id,
        name: agent.name,
        supported: agent.supported,
        featured: agent.featured,
        ...(agent.iconUrl != null ? { iconUrl: agent.iconUrl } : {}),
      })),
    );
  }, [agents, unavailable]);
  return data;
}
