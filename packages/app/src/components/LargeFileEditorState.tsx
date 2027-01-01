import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { Trans } from '@lingui/react/macro';
import { ArrowLeft, FileWarning } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { LazyTextViewer } from '@/components/LazyTextViewer';
import { useOptionalPageList } from '@/components/PageListContext';
import { ReadOnlyEditLimitNote } from '@/components/ReadOnlyEditLimitNote';
import { ReportBugAction } from '@/components/ReportBugAction';
import { followServerDocument } from '@/components/server-document-follower';
import { Button } from '@/components/ui/base-button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/base-empty';
import { ViewerLoadingPane } from '@/components/ViewerStatusPane';
import { hostOpensFilesInOtherApps } from '@/components/viewer-open-file';
import { dispatchAssetClick } from '@/editor/asset-dispatch';
import { showPageOnScreen } from '@/lib/acp/page-on-screen';
import { assetFileName } from '@/lib/asset-file-name';
import { viewerExtensionOf } from '@/lib/asset-view';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { getShownBrain } from '@/lib/brain-scope';
import { formatLocalizedFileSize } from '@/lib/byte-size';

interface LargeFileEditorStateProps {
  documentPath: string;
  size: number;
  limit: number;
  opensInActivePane?: boolean;
  backNav?: {
    previousPath: string;
    onNavigateBack: (previousPath: string) => void;
  };
}

function refusedFilePath(path: string): string {
  const shown = getShownBrain();
  return shown?.kind === 'lone-file' ? shown.fileName : path;
}

function openInOtherApp(filePath: string): void {
  const fileName = assetFileName(filePath);
  void dispatchAssetClick({
    url: assetHref(filePath),
    brainRelPath: filePath,
    ext: viewerExtensionOf(fileName).toLowerCase(),
    title: fileName,
  });
}

export function LargeFileEditorState({
  documentPath: storedPath,
  size,
  limit,
  opensInActivePane = true,
  backNav,
}: LargeFileEditorStateProps) {
  const documentPath = escapeNameForDisplay(storedPath);
  const canGoBack = backNav !== undefined;
  const otherAppPath = hostOpensFilesInOtherApps() ? refusedFilePath(storedPath) : undefined;
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const focusSettledRef = useRef(!opensInActivePane);
  const titleId = useId();

  useEffect(() => {
    const heading = headingRef.current;
    if (focusSettledRef.current && document.activeElement !== heading) return;
    focusSettledRef.current = true;
    (canGoBack ? backButtonRef.current : heading)?.focus();
  }, [canGoBack]);

  return (
    <Empty data-slot="large-file-editor-state" className="h-full gap-8 p-8">
      <EmptyMedia
        variant="icon"
        className="mb-0 size-16 rounded-full border bg-muted/40 text-muted-foreground"
      >
        <FileWarning className="size-9" aria-hidden="true" />
      </EmptyMedia>
      <EmptyHeader role="status" aria-labelledby={titleId} className="max-w-md gap-1">
        <EmptyTitle
          render={
            <h2 ref={headingRef} id={titleId} tabIndex={-1}>
              <Trans>File too large to open</Trans>
            </h2>
          }
          className="text-2xl font-normal outline-none"
        />
        <EmptyDescription>
          <Trans>
            {documentPath} is {formatLocalizedFileSize(size)}. OpenKnowledge currently opens files
            up to {formatLocalizedFileSize(limit)}.
          </Trans>
        </EmptyDescription>
      </EmptyHeader>
      <div className="w-full max-w-sm">
        {canGoBack || otherAppPath !== undefined ? (
          <EmptyContent className="flex-row flex-wrap justify-center">
            {canGoBack ? (
              <Button
                ref={backButtonRef}
                variant="default"
                onClick={() => backNav.onNavigateBack(backNav.previousPath)}
              >
                <ArrowLeft className="size-4" aria-hidden="true" />
                <Trans>Go back</Trans>
              </Button>
            ) : null}
            {otherAppPath !== undefined ? (
              <Button
                variant={canGoBack ? 'outline-mono' : 'default'}
                onClick={() => openInOtherApp(otherAppPath)}
              >
                <Trans>Open in default app</Trans>
              </Button>
            ) : null}
          </EmptyContent>
        ) : null}
        <ReportBugAction request={{ kind: 'page' }} />
      </div>
    </Empty>
  );
}

export function LargeFileView({
  documentPath,
  size,
  limit,
  opensInActivePane,
  backNav,
}: LargeFileEditorStateProps) {
  if (brainCapabilities().oversizePages === 'refused') {
    return (
      <LargeFileEditorState
        documentPath={documentPath}
        size={size}
        limit={limit}
        opensInActivePane={opensInActivePane}
        backNav={backNav}
      />
    );
  }
  return (
    <ReadOnlyLargePage
      documentPath={documentPath}
      size={size}
      limit={limit}
      opensInActivePane={opensInActivePane}
      backNav={backNav}
    />
  );
}

interface ReadOnlyLargePageProps extends Omit<LargeFileEditorStateProps, 'size'> {
  size?: number;
}

export function ReadOnlyLargePage({
  documentPath,
  size,
  limit,
  opensInActivePane,
  backNav,
}: ReadOnlyLargePageProps) {
  const pageList = useOptionalPageList();
  const meta = pageList?.pageMeta.get(documentPath);
  const listedSize = meta?.size !== undefined && meta.size > limit ? meta.size : undefined;
  const knownSize = size ?? listedSize;
  const [changedSinceOpen, setChangedSinceOpen] = useState<string | null>(null);
  useEffect(() => {
    const follower = followServerDocument(documentPath, () => setChangedSinceOpen(documentPath));
    return () => follower.dispose();
  }, [documentPath]);
  const version = meta?.modified === undefined ? undefined : `${meta.modified}:${meta.size}`;
  useEffect(
    () => (version === undefined ? undefined : showPageOnScreen({ path: documentPath, version })),
    [documentPath, version],
  );
  if (knownSize !== undefined && knownSize > ASSET_TEXT_MAX_BYTES) {
    return (
      <LargeFileEditorState
        documentPath={documentPath}
        size={knownSize}
        limit={ASSET_TEXT_MAX_BYTES}
        opensInActivePane={opensInActivePane}
        backNav={backNav}
      />
    );
  }
  const fileName = documentPath.split('/').pop() ?? documentPath;
  const extension = viewerExtensionOf(fileName);
  const listingPending = pageList?.loading === true && meta === undefined;
  return (
    <div className="flex h-full min-h-0 flex-col" data-slot="large-page-read-only">
      <ReadOnlyEditLimitNote
        fileName={fileName}
        size={changedSinceOpen === documentPath ? undefined : knownSize}
        limit={limit}
      />
      <div className="min-h-0 flex-1">
        {listingPending ? (
          <ViewerLoadingPane fileName={fileName} dataAttr="data-text-viewer" />
        ) : (
          <LazyTextViewer
            key={documentPath}
            assetPath={documentPath}
            assetVersion={meta?.modified}
            livePath={documentPath}
            fileName={fileName}
            extension={extension.toLowerCase()}
          />
        )}
      </div>
    </div>
  );
}
