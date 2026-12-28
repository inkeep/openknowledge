import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronRightIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';
import { OkBlobRunnerEasterEgg } from '@/components/blob-run/OkBlobRunnerEasterEgg';
import { ReportBugAction } from '@/components/ReportBugAction';
import { Button } from '@/components/ui/base-button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import { Spinner } from '@/components/ui/spinner';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { rememberComponentStack } from '@/lib/component-stack-registry';
import { recordAppShellCrashTrip } from '@/lib/tab-session-restore-suppression';

declare global {
  interface Window {
    __OK_RETRY_STARTUP__?: (failed: () => void) => void;
  }
}

function AppErrorFallback({ error, resetErrorBoundary }: FallbackProps) {
  const { t } = useLingui();
  const retryRef = useRef<HTMLButtonElement>(null);
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const staleChunk = isChunkLoadError(error);
  const [retrying, setRetrying] = useState(
    () => staleChunk && typeof window !== 'undefined' && !!window.__OK_RETRY_STARTUP__,
  );
  const { title, summary } = staleChunk
    ? chunkLoadCopy()
    : {
        title: bridge ? t`Couldn't display this window` : t`Couldn't display this tab`,
        summary: t`Try again.`,
      };

  useEffect(() => {
    if (!retrying) return retryRef.current?.focus();
    const retry = window.__OK_RETRY_STARTUP__;
    if (retry) retry(() => setRetrying(false));
    else setRetrying(false);
  }, [retrying]);

  if (retrying)
    return (
      <Spinner
        aria-label={t`Loading`}
        className="absolute top-1/2 left-1/2 size-5 -translate-1/2"
      />
    );

  return (
    <div className="subtle-scrollbar flex h-dvh min-h-0 flex-col items-center justify-center-safe gap-8 overflow-y-auto p-8 text-center [&>*]:shrink-0">
      <OkBlobRunnerEasterEgg keyboard={false} />
      <div className="flex w-full max-w-sm flex-col items-center gap-1">
        <div
          role="alert"
          aria-labelledby="app-error-title"
          data-slot="app-error-boundary"
          className="flex max-w-full flex-col items-center gap-1"
        >
          <h1 id="app-error-title" className="text-2xl font-normal tracking-tighter text-balance">
            {title}
          </h1>
          <p className="max-w-sm text-sm break-words text-muted-foreground">{summary}</p>
        </div>
        {!staleChunk && <CrashDetails error={error} />}
      </div>
      <div className="mt-1 w-full max-w-sm pointer-coarse:[&>button]:min-h-11">
        {staleChunk ? (
          <Button ref={retryRef} variant="default" onClick={() => window.location.reload()}>
            <Trans>Reload</Trans>
          </Button>
        ) : (
          <Button ref={retryRef} variant="default" onClick={() => resetErrorBoundary()}>
            <Trans>Try again</Trans>
          </Button>
        )}
        <ReportBugAction request={staleChunk ? { kind: 'page' } : { kind: 'app-crash', error }} />
      </div>
    </div>
  );
}

export function CrashDetails({ error }: { error: unknown }) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const technicalMessage = error instanceof Error && error.message ? error.message : String(error);
  return (
    <Collapsible
      open={detailsOpen}
      onOpenChange={setDetailsOpen}
      className="mt-2 flex w-full max-w-sm flex-col items-center"
    >
      <CollapsibleTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="group h-7 px-2 text-xs font-normal text-muted-foreground data-panel-open:text-foreground"
          />
        }
      >
        <ChevronRightIcon
          className="size-3.5 transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none"
          aria-hidden="true"
        />
        {detailsOpen ? <Trans>Hide details</Trans> : <Trans>Show details</Trans>}
      </CollapsibleTrigger>
      <CollapsibleContent className="w-full min-w-0">
        <p className="subtle-scrollbar mt-1 max-h-48 overflow-y-auto font-mono text-xs whitespace-pre-wrap text-muted-foreground wrap-anywhere select-text [-webkit-app-region:no-drag]">
          {technicalMessage}
        </p>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function AppErrorBoundary({ children }: { children: React.ReactNode }) {
  return (
    <ErrorBoundary
      FallbackComponent={AppErrorFallback}
      onError={(error, info) => {
        rememberComponentStack(error, info.componentStack);
        recordAppShellCrashTrip(error);
        console.error(
          '[AppErrorBoundary] app-shell render crash',
          error,
          info.componentStack ?? '',
        );
      }}
    >
      {children}
    </ErrorBoundary>
  );
}

export function CrashReportingBoundary({ children }: { children: React.ReactNode }) {
  return (
    <ErrorBoundary
      fallback={null}
      onError={(error) => {
        console.error('[CrashReportingBoundary] crash-reporting UI render crash', error);
      }}
    >
      {children}
    </ErrorBoundary>
  );
}
