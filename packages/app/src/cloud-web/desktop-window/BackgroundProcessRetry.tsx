import { Trans } from '@lingui/react/macro';
import { Button } from '@/components/ui/base-button';
import {
  tryBackgroundProcessAgain,
  usePageSaysBackgroundProcessNeedsYou,
} from './background-process-message';

export function BackgroundProcessRetry({ afterTryAgain }: { afterTryAgain?: () => void }) {
  usePageSaysBackgroundProcessNeedsYou();
  return (
    <Button
      onClick={() => {
        tryBackgroundProcessAgain();
        afterTryAgain?.();
      }}
    >
      <Trans>Try again</Trans>
    </Button>
  );
}
