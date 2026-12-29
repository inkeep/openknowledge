import { t } from '@lingui/core/macro';
import { openPageThrough, openShellPage } from './brain-switch';
import type { createCloudWebRouter } from './router';
import { findSettingsSection } from './settings-sections';
import { workspaceSettingsPath } from './shell-paths';

function settingsName(section: string): string {
  const page = findSettingsSection('workspace', section);
  return page === null ? t`Settings` : t(page.label);
}

export function openWorkspaceSettings(
  router: ReturnType<typeof createCloudWebRouter>,
  target: { readonly workspace: string; readonly section: string },
): Promise<void> {
  const params = { workspace: target.workspace, _splat: target.section };
  return openShellPage(router, {
    name: settingsName(target.section),
    arrivalPath: workspaceSettingsPath(target.workspace, target.section),
    focus: 'heading',
    navigate: () => router.navigate({ to: '/$workspace/~/settings/$', params }),
  });
}

export function openWorkspaceSettingsById(
  router: ReturnType<typeof createCloudWebRouter>,
  target: { readonly workspaceId: string; readonly section: string },
): Promise<void> {
  const params = { workspaceId: target.workspaceId, section: target.section };
  return openPageThrough(router, {
    name: settingsName(target.section),
    href: router.buildLocation({ to: '/~/workspaces/$workspaceId/settings/$section', params }).href,
  });
}
