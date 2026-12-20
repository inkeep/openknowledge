import {
  DESKTOP_PRODUCTS,
  desktopDownloadUrl,
  desktopProductNameForCliCommand,
} from '@inkeep/openknowledge-core/constants/product';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';

export function appDownloadUrl(
  bridge: Pick<OkDesktopBridge, 'cliCommandName' | 'platform' | 'usesLegacyBetaInstallers'>,
): string {
  const installer =
    bridge.usesLegacyBetaInstallers &&
    bridge.cliCommandName === DESKTOP_PRODUCTS.stable.cliCommandName
      ? 'legacy-beta'
      : desktopProductNameForCliCommand(bridge.cliCommandName);
  return desktopDownloadUrl(installer, bridge.platform);
}
