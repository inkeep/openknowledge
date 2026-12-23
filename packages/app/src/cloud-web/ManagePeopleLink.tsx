import { Trans } from '@lingui/react/macro';
import type { ManagePeopleLinkProps } from '@/components/share/manage-people-link';
import { TextLink } from '@/components/ui/text-link';
import { BrainSettingsLink } from './BrainSettingsLink';
import { SETTINGS_PEOPLE_SECTION } from './settings-sections';
import { usePresentedRoute } from './use-shell-location';

export function ManagePeopleLink({ onOpen }: ManagePeopleLinkProps) {
  const { workspaceAlias, brainAlias } = usePresentedRoute();
  if (workspaceAlias === null || brainAlias === null) return null;
  return (
    <span className="text-1sm text-muted-foreground">
      <TextLink render={<BrainSettingsLink section={SETTINGS_PEOPLE_SECTION} onClick={onOpen} />}>
        <Trans>Manage people and access</Trans>
      </TextLink>
    </span>
  );
}
