import { Trans } from '@lingui/react/macro';
import { Check } from 'lucide-react';

export function SavedIndicator({ visible }: { visible: boolean }) {
  return (
    <span role="status" aria-live="polite" className="text-success">
      {visible ? (
        <>
          <Check aria-hidden="true" className="size-3.5" />
          <span className="sr-only">
            <Trans>Saved</Trans>
          </span>
        </>
      ) : null}
    </span>
  );
}
