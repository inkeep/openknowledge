import { Trans, useLingui } from '@lingui/react/macro';
import { RotateCcwIcon } from 'lucide-react';
import {
  type MouseEventHandler,
  type ReactNode,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
} from 'react';
import { AppUpdateAction, AppUpdateMenuItem } from '@/components/AppUpdateRequiredBanner';
import { Button } from '@/components/ui/base-button';
import { DropdownMenuGroup, DropdownMenuItem } from '@/components/ui/base-dropdown-menu';
import { CLOUD_UNAVAILABLE_OFFLINE_MESSAGE } from '@/lib/cloud-connection-copy';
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
  onRetry: MouseEventHandler<HTMLButtonElement>;
  onFocusedRetryLeave?: (button: HTMLButtonElement) => void;
  worksOffline?: boolean;
  className?: string;
}) {
  useSettingsSearchFailed();
  const online = useQueryOnline() || worksOffline;
  const retry = useRef<HTMLButtonElement>(null);
  const notifyLeave = useEffectEvent((button: HTMLButtonElement) => onFocusedRetryLeave?.(button));
  useLayoutEffect(() => {
    const button = retry.current;
    return () => {
      if (button && button.ownerDocument.activeElement === button) notifyLeave(button);
    };
  }, []);
  return (
    <div
      data-slot="shell-load-error"
      className={cn('flex flex-col items-start gap-2 text-sm', className)}
    >
      <ShellLoadErrorMessage message={message} guidance={guidance} online={online} />
      <div className="flex flex-wrap gap-2">
        {online && guidance?.updateBridge && (
          <AppUpdateAction bridge={guidance.updateBridge} size="sm" primary />
        )}
        <Button ref={retry} size="sm" variant="outline-mono" onClick={onRetry}>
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
