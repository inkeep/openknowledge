import { useLingui } from '@lingui/react/macro';
import { AGENT_CONNECTIONS_SECTION_LABEL } from '@/components/settings/settings-section-labels';
import { useAgentSettingsOpener } from '@/components/settings/use-cloud-settings-surface';

export function useNoAgentsAttachmentHint(): string {
  const { t } = useLingui();
  const configureAgents = useAgentSettingsOpener();
  if (configureAgents === undefined)
    return t`No agents are set up yet. Install one on this computer, such as Claude Code or Codex, to attach files.`;
  const agentConnectionsLabel = t(AGENT_CONNECTIONS_SECTION_LABEL);
  return t({
    message: `No agents are set up yet — add an in-app agent in ${agentConnectionsLabel} to attach files.`,
    comment:
      'Composer hint when no agent is set up; agentConnectionsLabel is the Settings sidebar pane name',
  });
}
