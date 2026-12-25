import type { BrainTrustAnswer } from '@inkeep/openknowledge-core/settings';
import { useLingui } from '@lingui/react/macro';
import { useShownBrain } from '@/lib/brain-scope';
import { SettingSelectRow, settingFieldPick } from '@/settings/kit/setting-rows';
import { SettingsActionGroup } from '@/settings/kit/settings-action-row';
import { SettingsSectionForm } from '@/settings/kit/settings-section';
import type { SettingChange } from '@/settings/root/setting-names';
import { useSetting } from '@/settings/root/use-setting';

const ASK = 'ask';

export function AgentConfigFilesSection({
  location,
  open,
}: {
  readonly location: string;
  readonly open: () => void;
}) {
  const shown = useShownBrain();
  const trust = useSetting('agents.trustedBrains');
  if (window.okDesktop === undefined) return null;
  if (shown?.kind !== 'local' && shown?.kind !== 'cloud') return null;
  const brainId: string = shown.brain.brainId;
  const saved = trust.value[brainId];
  return (
    <SettingsSectionForm
      entry="folderSync.agentConfigSection"
      hideTitle
      location={location}
      open={open}
      values={{ agentConfig: settingFieldPick(trust, saved ?? ASK) }}
    >
      <SettingsActionGroup>
        <AgentConfigFilesRow
          shared={shown.kind === 'cloud'}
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
    </SettingsSectionForm>
  );
}

function AgentConfigFilesRow({
  shared,
  intent,
}: {
  readonly shared: boolean;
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
      name="agentConfig"
      entry="folderSync.agentConfig"
      description={
        shared
          ? t`Let AI tools use files in this folder, like .mcp.json, .claude/ and .codex/, that can run commands on this computer. Teammates who can edit this brain can add or change them. Applies to every agent.`
          : t`Let AI tools use files in this folder, like .mcp.json, .claude/ and .codex/, that can run commands on this computer. Applies to every agent.`
      }
      options={options}
      intent={intent}
    />
  );
}
