import { Trans } from '@lingui/react/macro';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';
import { ChunkLoadFailureNote } from '@/components/ChunkFailureFallback';
import { ReportBugAction } from '@/components/ReportBugAction';
import { Button } from '@/components/ui/base-button';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { rememberComponentStack } from '@/lib/component-stack-registry';
import { cn } from '@/lib/utils';

function RegionErrorFallback({
  error,
  resetErrorBoundary,
  title,
  bar,
  retryIsFutile,
}: FallbackProps & {
  readonly title: string;
  readonly bar: boolean;
  readonly retryIsFutile: boolean;
}) {
  const actionRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) actionRef.current?.focus();
  }, []);
  if (isChunkLoadError(error))
    return (
      <ChunkLoadFailureNote
        className={bar ? 'flex min-w-0 items-center gap-2 [&>*]:mt-0' : 'px-4 py-3'}
      />
    );
  return (
    <div
      data-slot="region-error-boundary"
      className={cn(
        'flex min-w-0 items-center text-center',
        bar
          ? 'gap-2'
          : 'subtle-scrollbar h-full min-h-0 flex-1 flex-col justify-center-safe gap-2 overflow-y-auto p-4',
      )}
    >
      <p role="alert" className={cn('text-sm', bar ? 'truncate' : 'text-balance')}>
        {title}
      </p>
      <Button
        ref={actionRef}
        size="sm"
        variant="outline"
        onClick={() => {
          if (retryIsFutile) window.location.reload();
          else resetErrorBoundary();
        }}
      >
        {retryIsFutile ? <Trans>Reload</Trans> : <Trans>Try again</Trans>}
      </Button>
      <ReportBugAction
        request={{ kind: 'app-crash', error }}
        className={bar ? 'm-0 w-auto shrink-0' : 'mt-0'}
      />
    </div>
  );
}

export function RegionErrorBoundary({
  title,
  bar = false,
  frame,
  resetKeys,
  children,
}: {
  readonly title: string;
  readonly bar?: boolean;
  readonly frame?: (fallback: ReactNode) => ReactNode;
  readonly resetKeys?: unknown[];
  readonly children: ReactNode;
}) {
  const [retried, setRetried] = useState<unknown>();
  return (
    <ErrorBoundary
      resetKeys={resetKeys}
      onReset={(details) => {
        if (details.reason === 'imperative-api') setRetried(details.args[0]);
      }}
      onError={(error, info) => {
        rememberComponentStack(error, info.componentStack);
        console.error('[RegionErrorBoundary] render crash', error, info.componentStack ?? '');
      }}
      fallbackRender={(props) => {
        const fallback = (
          <RegionErrorFallback
            {...props}
            resetErrorBoundary={() => props.resetErrorBoundary(props.error)}
            title={title}
            bar={bar}
            retryIsFutile={props.error === retried}
          />
        );
        return frame === undefined ? fallback : frame(fallback);
      }}
    >
      {children}
    </ErrorBoundary>
  );
}
