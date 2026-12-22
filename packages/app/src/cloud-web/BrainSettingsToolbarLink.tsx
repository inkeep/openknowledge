import { BrainSettingsIconLink } from './BrainSettingsLink';
import { usePresentedBrainAccessAt, useRouteFileAccess } from './file-access';
import { SETTINGS_GENERAL_SECTION } from './settings-sections';
import { shellBrainPath } from './shell-paths';
import { usePresentedRoute } from './use-shell-location';

export function BrainSettingsToolbarLink() {
  const { workspaceAlias, brainAlias, settingsView } = usePresentedRoute();
  const fileAccess = useRouteFileAccess();
  const shown = usePresentedBrainAccessAt(
    workspaceAlias && brainAlias ? shellBrainPath(workspaceAlias, brainAlias) : null,
  );
  if (shown?.kind === 'member' && shown.brain.workspaceStanding !== 'member') return null;
  if (workspaceAlias === null || brainAlias === null || settingsView !== null) return null;
  if (fileAccess !== null) return null;
  return <BrainSettingsIconLink section={SETTINGS_GENERAL_SECTION} />;
}
