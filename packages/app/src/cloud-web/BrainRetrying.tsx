import { Trans } from '@lingui/react/macro';
import { AppUpdateRequiredBanner } from '@/components/AppUpdateRequiredBanner';
import { HeaderBanner } from '@/components/HeaderBanner';
import { NoticeActionControl } from '@/components/notice-card';
import { useAppUpdateRequired } from '@/lib/app-update-required';
import { BrainSkeleton } from './BrainSkeleton';

export function BrainRetrying({
  onRetry,
  frameShowsUpdate = false,
}: {
  onRetry: () => void;
  frameShowsUpdate?: boolean;
}) {
  const updateRequired = useAppUpdateRequired();
  return (
    <>
      {updateRequired ? (
        frameShowsUpdate ? null : (
          <AppUpdateRequiredBanner />
        )
      ) : (
        <HeaderBanner
          severity="info"
          actions={
            <NoticeActionControl variant="outline" action={{ kind: 'retry', onSelect: onRetry }} />
          }
        >
          <Trans>Can't reach the cloud. Retrying automatically.</Trans>
        </HeaderBanner>
      )}
      <BrainSkeleton />
    </>
  );
}
