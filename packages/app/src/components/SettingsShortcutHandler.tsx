import { useShortcut } from '@/hooks/use-shortcut';
import { isSettingsShortcut, useOpenSettings } from '@/lib/use-settings-route';

export function SettingsShortcutHandler() {
  const openSettings = useOpenSettings();
  useShortcut(isSettingsShortcut, () => openSettings?.(), { enabled: openSettings !== null });
  return null;
}
