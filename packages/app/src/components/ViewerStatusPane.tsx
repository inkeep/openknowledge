import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans } from '@lingui/react/macro';
import { renderEntityName } from '@/components/entity-name';
import { ReportBugAction } from '@/components/ReportBugAction';
import { Button } from '@/components/ui/base-button';
import { delegatedAssetClickDownloads, dispatchAssetClick } from '@/editor/asset-dispatch';
import { useAssetByteLength } from '@/editor/components/asset-upload-view';
import { useSyncedFolderActive } from '@/lib/synced-folder';
import { FileViewerRegion } from './file-viewer-region';
import type { ViewerOpenFileTarget } from './viewer-open-file';

interface ViewerStatusPaneBaseProps {
  fileName: string;
  dataAttr: string;
  extraAttrs?: Record<string, string>;
}

export function ViewerLoadingPane({
  fileName: storedName,
  dataAttr,
  extraAttrs,
}: ViewerStatusPaneBaseProps) {
  const fileName = renderEntityName(storedName);
  return (
    <FileViewerRegion
      name={escapeNameForDisplay(storedName)}
      className="flex h-full min-h-0 flex-col items-center justify-center bg-background text-muted-foreground text-sm"
      {...{ [dataAttr]: '', [`${dataAttr}-state`]: 'loading' }}
      {...extraAttrs}
    >
      <span>
        <Trans>Loading {fileName}</Trans>
      </span>
    </FileViewerRegion>
  );
}

export function CouldNotLoadFile({ fileName: storedName }: { fileName: string }) {
  const fileName = renderEntityName(storedName);
  return <Trans>Couldn't load {fileName}</Trans>;
}

export function ViewerErrorPane({
  fileName: storedName,
  dataAttr,
  extraAttrs,
  title,
  message,
  openFile,
  onRetry,
  retryLabel,
}: ViewerStatusPaneBaseProps & {
  title?: string;
  message: string;
  openFile?: ViewerOpenFileTarget;
  onRetry?: () => void;
  retryLabel?: string;
}) {
  const byteLength = useAssetByteLength(openFile?.brainRelPath ?? null);
  const syncedFolder = useSyncedFolderActive();
  const downloads =
    openFile !== undefined &&
    delegatedAssetClickDownloads(openFile, { assetByteLength: () => byteLength, syncedFolder });
  return (
    <FileViewerRegion
      name={escapeNameForDisplay(storedName)}
      className="flex h-full min-h-0 flex-col items-center justify-center gap-2 bg-background p-4 text-center"
      {...{ [dataAttr]: '', [`${dataAttr}-state`]: 'error' }}
      {...extraAttrs}
    >
      <div className="font-medium text-sm **:data-[slot=entity-name]:font-semibold">
        {title ?? <CouldNotLoadFile fileName={storedName} />}
      </div>
      <div className="text-muted-foreground text-xs">{message}</div>
      <div className="w-full max-w-sm">
        {onRetry || openFile ? (
          <div className="mt-2 flex flex-wrap justify-center gap-2">
            {onRetry ? (
              <Button variant="default" size="sm" data-testid="viewer-retry" onClick={onRetry}>
                {retryLabel ?? <Trans>Retry</Trans>}
              </Button>
            ) : null}
            {openFile ? (
              <Button
                variant="outline-mono"
                size="sm"
                data-testid="viewer-open-file"
                onClick={() => {
                  void dispatchAssetClick(
                    {
                      url: openFile.url,
                      brainRelPath: openFile.brainRelPath,
                      ext: openFile.ext,
                      title: openFile.title,
                    },
                    openFile.openUrl ? { openUrl: openFile.openUrl } : {},
                  );
                }}
              >
                {downloads ? <Trans>Download</Trans> : <Trans>Open file</Trans>}
              </Button>
            ) : null}
          </div>
        ) : null}
        <ReportBugAction request={{ kind: 'page' }} />
      </div>
    </FileViewerRegion>
  );
}
