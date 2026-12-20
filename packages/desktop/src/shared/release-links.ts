import { PUBLIC_RELEASES_URL, releaseUrlFor } from '@inkeep/openknowledge-core/cloud-constants';
import { desktopDownloadUrl } from '@inkeep/openknowledge-core/constants/product';
import type { DesktopVariantIdentity } from './desktop-variant.ts';

export { PUBLIC_RELEASES_URL, releaseUrlFor };

export function manualDownloadUrl(
  variant: Pick<DesktopVariantIdentity, 'name'>,
  platform: string,
): string {
  return desktopDownloadUrl(variant.name, platform);
}
