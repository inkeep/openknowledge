import { useLingui } from '@lingui/react/macro';
import { UsersIcon } from 'lucide-react';
import type { ReactElement } from 'react';
import { SettingsEmpty } from '@/settings/kit/settings-empty';
import {
  SettingsSearchBlock,
  SettingsSearchText,
  settingsSearchEntry,
} from '@/settings/search/settings-search';

type PersonalWorkspaceShare =
  | { readonly kind: 'move-to-team-workspace' }
  | { readonly kind: 'create-team-workspace'; readonly createTeamWorkspace: ReactElement };

export function PersonalWorkspaceMembersSection({
  share,
}: {
  readonly share: PersonalWorkspaceShare;
}) {
  const { t } = useLingui();
  return (
    <SettingsSearchBlock entry="members.personal">
      <SettingsEmpty
        align="start"
        icon={UsersIcon}
        title={<SettingsSearchText text={t(settingsSearchEntry('members.personal').label)} />}
        description={t`Invite guests from People and access in a brain's settings.`}
        action={share.kind === 'move-to-team-workspace' ? undefined : share.createTeamWorkspace}
      />
    </SettingsSearchBlock>
  );
}
