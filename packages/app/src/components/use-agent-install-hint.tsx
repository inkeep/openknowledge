import { Trans } from '@lingui/react/macro';
import type { ReactElement } from 'react';
import { useBrainEditAccess } from '@/components/empty-state/use-brain-edit-access';
import { EntityName } from '@/components/entity-name';
import { isInAppAgentEnabled } from '@/lib/acp/agent-visibility';
import { useAgentCatalogQuery } from '@/lib/acp/catalog';
import { useEnabledOverrides } from '@/lib/acp/enabled-agents';
import { useRegisteredAgents } from '@/lib/acp/registered-agents';
import { isCloudHost, isDesktopPage } from '@/lib/brain-capabilities';

export function useAgentInstallHint(): ReactElement | undefined {
  const access = useBrainEditAccess();
  const catalog = useAgentCatalogQuery(false);
  const overrides = useEnabledOverrides();
  const registered = useRegisteredAgents();
  if (
    isDesktopPage() ||
    isCloudHost() ||
    access !== 'editable' ||
    registered.length > 0 ||
    catalog.isError
  )
    return undefined;

  const example = catalog.data?.agents.find(
    (agent) =>
      agent.harness != null &&
      isInAppAgentEnabled(overrides, agent.source, agent.id, true, agent.supported),
  );
  if (!example) return undefined;
  const name = example.harness?.cli === 'claude' ? 'Claude Code' : example.name;
  return (
    <Trans>
      To use AI here, install <EntityName>{name}</EntityName> or another supported agent. Then wait
      a minute and reload this page.
    </Trans>
  );
}
