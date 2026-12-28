import type { BrainTrustAnswer } from '@inkeep/openknowledge-core/settings';
import { useLingui } from '@lingui/react/macro';
import { useShownBrain } from '@/lib/brain-scope';
import { SettingSelectRow } from '@/settings/kit/setting-rows';
import { SettingsActionGroup } from '@/settings/kit/settings-action-row';
import { SettingsRowsSection } from '@/settings/kit/settings-section';
import type { SettingChange, SettingValue } from '@/settings/root/setting-names';

const ASK = 'ask';

export function AgentConfigFilesSection({
  location,
  open,
}: {
  readonly location: string;
  readonly open: () => void;
}) {
  const shown = useShownBrain();
  if (window.okDesktop === undefined) return null;
  if (shown?.kind !== 'local' && shown?.kind !== 'cloud') return null;
  const brainId: string = shown.brain.brainId;
  return (
    <SettingsRowsSection
      entry="folderSync.agentConfigSection"
      hideTitle
      location={location}
      open={open}
    >
      <SettingsActionGroup>
        <AgentConfigFilesRow
          shared={shown.kind === 'cloud'}
          pickOf={(trusted) => trusted[brainId] ?? ASK}
          intent={(picked) => ({
            kind: 'set',
            value: (answers) => {
              const others = Object.fromEntries(
                Object.entries(answers).filter(([id]) => id !== brainId),
              );
              return picked === 'trusted' || picked === 'declined'
                ? { ...others, [brainId]: picked }
                : others;
            },
          })}
        />
      </SettingsActionGroup>
    </SettingsRowsSection>
  );
}

function AgentConfigFilesRow({
  shared,
  pickOf,
  intent,
}: {
  readonly shared: boolean;
  readonly pickOf: (trusted: SettingValue<'agents.trustedBrains'>) => string;
  readonly intent: (picked: string) => SettingChange<'agents.trustedBrains'>;
}) {
  const { t } = useLingui();
  const options: readonly { value: BrainTrustAnswer | typeof ASK; label: string }[] = [
    { value: ASK, label: t`Ask first` },
    { value: 'trusted', label: t`Allowed` },
    { value: 'declined', label: t`Not allowed` },
  ];
  return (
    <SettingSelectRow
      setting="agents.trustedBrains"
      pickOf={pickOf}
      entry="folderSync.agentConfig"
      description={
        shared
          ? t`Let AI tools use files in this folder, like .mcp.json, .claude/ and .codex/, that can run commands on this computer. Anyone who can edit this brain can add or change them. Applies to every agent.`
          : t`Let AI tools use files in this folder, like .mcp.json, .claude/ and .codex/, that can run commands on this computer. Applies to every agent.`
      }
      options={options}
      intent={intent}
    />
  );
}
