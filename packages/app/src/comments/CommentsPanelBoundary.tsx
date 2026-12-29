import { Trans } from '@lingui/react/macro';
import { type ReactNode, type Ref, useEffect, useId, useState } from 'react';
import { ErrorBoundary, type FallbackProps } from 'react-error-boundary';
import { Button } from '@/components/ui/base-button';
import { Panel, PanelBody, PanelError, PanelHeader, PanelTitle } from '@/components/ui/panel';
import { useOfflineWithoutServer } from '@/hooks/use-offline-without-server';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { browserReportsOffline, offlineWithoutServer } from '@/lib/server-reachability';
import { useCommentsPanelState } from './machines/panel-readiness';

function CommentsPanelFailure({
  error,
  resetErrorBoundary,
  panelRef,
}: FallbackProps & { panelRef?: Ref<HTMLElement> }) {
  const titleId = useId();
  const offline = useOfflineWithoutServer();
  const [wentOffline, setWentOffline] = useState(offline);
  if (offline && !wentOffline) setWentOffline(true);
  const chunk = isChunkLoadError(error);
  useEffect(() => {
    if (chunk && wentOffline && !offline) resetErrorBoundary();
  }, [chunk, wentOffline, offline, resetErrorBoundary]);
  const state = useCommentsPanelState({ kind: 'failed', on: 'panel-code' });
  return (
    <Panel ref={panelRef} aria-labelledby={titleId} tabIndex={-1} data-comments-state={state}>
      <PanelHeader>
        <PanelTitle id={titleId}>
          <Trans>Comments</Trans>
        </PanelTitle>
      </PanelHeader>
      <PanelBody className="flex flex-col items-start gap-2">
        <PanelError role="alert">
          {offline ? (
            <Trans>
              Comments could not load because this device is offline. Try again once it is back
              online.
            </Trans>
          ) : chunk ? (
            <Trans>
              Comments could not load. The connection may have dropped, or a newer version of
              OpenKnowledge may have been deployed since this tab opened.
            </Trans>
          ) : (
            <Trans>Comments could not be loaded.</Trans>
          )}
        </PanelError>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={resetErrorBoundary}>
            <Trans>Try again</Trans>
          </Button>
          {chunk && !offline && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => window.location.reload()}
            >
              <Trans>Reload</Trans>
            </Button>
          )}
        </div>
      </PanelBody>
    </Panel>
  );
}

export function CommentsPanelBoundary({
  children,
  panelRef,
  onRetry,
}: {
  children: ReactNode;
  panelRef?: Ref<HTMLElement>;
  onRetry?: () => void;
}) {
  return (
    <ErrorBoundary
      fallbackRender={(props) => <CommentsPanelFailure {...props} panelRef={panelRef} />}
      onReset={onRetry}
      onError={(error) => {
        console.error('[comments] the Comments panel failed to load', {
          name: error instanceof Error ? error.name : typeof error,
          offline: offlineWithoutServer(),
          browserReportsOffline: browserReportsOffline(),
        });
      }}
    >
      {children}
    </ErrorBoundary>
  );
}
