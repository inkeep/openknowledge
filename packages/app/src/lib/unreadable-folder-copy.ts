import {
  type ProtectedFolder,
  protectedFolderOf,
} from '@inkeep/openknowledge-core/protected-folder';
import { t } from '@lingui/core/macro';
import { okProductName } from '@/lib/channel-cli-copy';

function macSwitchName({ name }: Extract<ProtectedFolder, { kind: 'home-folder' }>): string {
  switch (name) {
    case 'Desktop':
      return t`Desktop Folder`;
    case 'Documents':
      return t`Documents Folder`;
    case 'Downloads':
      return t`Downloads Folder`;
  }
}

function protectedPlace(folder: string | undefined): ProtectedFolder | null {
  const desktop = window.okDesktop;
  const userHome = desktop?.config.homeDirectory;
  if (folder === undefined || desktop === undefined || userHome === undefined) return null;
  return protectedFolderOf(folder, { platform: desktop.platform, userHome });
}

export function unreadableFolderCopy(folder: string | undefined): string {
  const place = protectedPlace(folder);
  if (place === null)
    return t`OpenKnowledge couldn't read this folder. Check that you can open it, then try again.`;
  const productName = okProductName();
  if (place.kind !== 'home-folder')
    return t`OpenKnowledge couldn't read this folder. macOS may be blocking it. Allow access in System Settings > Privacy & Security > Files & Folders > ${productName}, then try again.`;
  const switchName = macSwitchName(place);
  return t`OpenKnowledge couldn't read this folder. macOS may be blocking it. Turn on ${switchName} in System Settings > Privacy & Security > Files & Folders > ${productName}, then try again.`;
}
