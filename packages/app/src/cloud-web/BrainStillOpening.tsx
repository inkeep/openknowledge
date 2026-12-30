import { recheckBrainAccess } from '@/lib/brain-admission';
import { BrainRetrying } from './BrainRetrying';
import { ShellCachedLanguage } from './ShellCachedLanguage';
import { type FailedAccessCheck, useAutomaticRecheck } from './use-automatic-recheck';

export function BrainStillOpening({ failed }: { failed: FailedAccessCheck }) {
  const recheck = () => void recheckBrainAccess();
  useAutomaticRecheck(failed, recheck);
  return (
    <>
      <ShellCachedLanguage />
      <BrainRetrying onRetry={recheck} />
    </>
  );
}
