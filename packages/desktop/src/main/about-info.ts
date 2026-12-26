import { CLIENT_RUNTIME_VERSION_FALLBACK } from '@inkeep/openknowledge-core/client-version';
import type { OkAboutInfo, OkUpdateStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { PUBLIC_RELEASES_URL, releaseUrlFor } from '../shared/release-links.ts';

export function buildAboutInfo({
  version,
  variant,
  updateStatus,
  updateEligibility,
  syncPausedForUpdate,
}: {
  version: string;
  variant: { readonly productName: string };
  updateEligibility?: 'vendor' | 'self-managed' | undefined;
  updateStatus: OkUpdateStatus | undefined;
  syncPausedForUpdate: readonly string[];
}): OkAboutInfo {
  const base = {
    productName: variant.productName,
    version,
    releaseNotesUrl:
      updateEligibility === 'self-managed' || version === CLIENT_RUNTIME_VERSION_FALLBACK
        ? PUBLIC_RELEASES_URL
        : releaseUrlFor(version),
    syncPausedForUpdate,
  };
  if (updateEligibility === 'self-managed') return { ...base, updateChecks: 'not-applicable' };
  return updateStatus
    ? { ...base, updateChecks: 'available', updateStatus }
    : { ...base, updateChecks: 'unavailable' };
}
