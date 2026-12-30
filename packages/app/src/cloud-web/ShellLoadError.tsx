import { Trans, useLingui } from '@lingui/react/macro';
import { RotateCcwIcon } from 'lucide-react';
import { type MouseEvent, type ReactNode, useId, useState } from 'react';
import { AppUpdateAction, AppUpdateMenuItem } from '@/components/AppUpdateRequiredBanner';
import { Button } from '@/components/ui/base-button';
import { DropdownMenuGroup, DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { CLOUD_UNAVAILABLE_OFFLINE_MESSAGE } from '@/lib/cloud-connection-copy';
import { useHandFocusOn } from '@/lib/focus-return';
import { cn } from '@/lib/utils';
import { useSettingsSearchFailed } from '@/settings/search/settings-search';
import { useQueryOnline } from './shell-data';
import type { AppUpdateGuidance } from './workspace-list-guidance';

function ShellLoadErrorMessage({
  message,
  guidance,
  online,
}: {
  message: ReactNode;
  guidance?: AppUpdateGuidance;
  online: boolean;
}) {
  const { t } = useLingui();
  return online ? (
    <div key="alert" role="alert" className="flex flex-col gap-1">
      <p>{message}</p>
      {guidance !== undefined && <p>{guidance.message}</p>}
    </div>
  ) : (
    <p key="status" role="status">
      {t(CLOUD_UNAVAILABLE_OFFLINE_MESSAGE)}
    </p>
  );
}

export function ShellLoadError({
  message,
  guidance,
  onRetry,
  onFocusedRetryLeave,
  worksOffline = false,
  className,
}: {
  message: ReactNode;
  guidance?: AppUpdateGuidance;
  onRetry: (
    event: MouseEvent<HTMLButtonElement>,
  ) => void | Promise<void> | Promise<{ readonly isError: boolean }>;
  onFocusedRetryLeave?: () => void;
  worksOffline?: boolean;
  className?: string;
}) {
  useSettingsSearchFailed();
  const online = useQueryOnline() || worksOffline;
  const retry = useHandFocusOn(() => onFocusedRetryLeave?.());
  const [failedRetries, setFailedRetries] = useState(0);
  async function tryAgain(event: MouseEvent<HTMLButtonElement>) {
    const outcome = await onRetry(event);
    if (outcome?.isError) setFailedRetries((count) => count + 1);
  }
  return (
    <div
      data-slot="shell-load-error"
      className={cn('flex flex-col items-start gap-2 text-sm', className)}
    >
      <ShellLoadErrorMessage
        key={failedRetries}
        message={message}
        guidance={guidance}
        online={online}
      />
      <div className="flex flex-wrap gap-2">
        {online && guidance?.updateBridge && (
          <AppUpdateAction bridge={guidance.updateBridge} size="sm" primary />
        )}
        <Button
          ref={retry}
          size="sm"
          variant="outline-mono"
          onClick={(event) => void tryAgain(event)}
        >
          <Trans>Try again</Trans>
        </Button>
      </div>
    </div>
  );
}

export function ShellMenuLoadError({
  message,
  guidance,
  onRetry,
}: {
  message: ReactNode;
  guidance?: AppUpdateGuidance;
  onRetry: () => void;
}) {
  const heading = useId();
  const online = useQueryOnline();
  return (
    <DropdownMenuGroup data-slot="shell-load-error" aria-labelledby={heading}>
      <div id={heading} className="px-2 py-1.5 text-sm">
        <ShellLoadErrorMessage message={message} guidance={guidance} online={online} />
      </div>
      {online && guidance?.updateBridge && <AppUpdateMenuItem bridge={guidance.updateBridge} />}
      <DropdownMenuItem size="list" closeOnClick={false} onClick={onRetry}>
        <RotateCcwIcon aria-hidden="true" />
        <Trans>Try again</Trans>
      </DropdownMenuItem>
    </DropdownMenuGroup>
  );
}
