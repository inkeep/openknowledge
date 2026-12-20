import {
  desktopDownloadUrl,
  desktopProductNameForCliCommand,
} from '@inkeep/openknowledge-core/constants/product';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';

export function appDownloadUrl(
  bridge: Pick<OkDesktopBridge, 'cliCommandName' | 'platform'>,
): string {
  return desktopDownloadUrl(
    desktopProductNameForCliCommand(bridge.cliCommandName),
    bridge.platform,
  );
}
