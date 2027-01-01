import type { HocuspocusProvider } from '@hocuspocus/provider';
import { composeWithSourceHead, parsedBodyOf } from '@inkeep/openknowledge-core/bridge';
import { withoutMarkdownComments } from '@inkeep/openknowledge-core/markdown';
import { plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Copy, FileText, Link, Printer } from 'lucide-react';
import { use, useId, useLayoutEffect, useRef } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { useAnchoredPageActionPopup } from '@/components/page-action-interaction';
import { ToolbarFocusContext } from '@/components/toolbar-focus-context';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { useDocumentEditorKind } from '@/components/use-document-editor-kind';
import { getEditorForDoc, getVisibleEditorForDoc, registerPagePrint } from '@/editor/active-editor';
import { namesOfNotedHeadings } from '@/editor/anchor-target';
import {
  OK_INTERNAL_CLIPBOARD_MIME,
  stripClipboardOmittedFromNode,
} from '@/editor/clipboard/comment-scrub';
import { createClipboardMarkdownManager } from '@/editor/clipboard/markdown';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import { showsSkillChrome } from '@/editor/editor-tabs';
import { getEditorSourceMode } from '@/editor/extensions/editor-mode-context';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { useMentionName } from '@/hooks/use-mention-name';
import { useControlPlane } from '@/lib/brain-capabilities';
import { chunkLoadCopy } from '@/lib/chunk-load-copy';
import { isChunkLoadError } from '@/lib/chunk-load-error';
import { BRAIN_SETUP_UNAVAILABLE_MESSAGE } from '@/lib/cloud-connection-copy';
import { copyRelativePathWithToast } from '@/lib/copy-text-with-toast';
import { hashFromDocOrArtifactName } from '@/lib/doc-hash';
import { copyLinkForHash } from '@/lib/document-link';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { revealInFileManagerMessage } from '@/lib/platform-labels';
import { summaryOnDemand } from '@/lib/publish/page-summary-loader';
import { scheduleClipboardWrite, tryExecCommandCopy } from '@/lib/share/clipboard-adapter';
import { showStaleChunkToast } from '@/lib/stale-chunk-toast';
import { useStudioPaths } from '@/lib/studio-doc-views';
import { toast, toastId } from '@/lib/toast';
import { cn } from '@/lib/utils';

function copyOfPage(documentPath: string, source: string, sourceHasMore: boolean) {
  const asSaved = { markdown: source, withoutComments: withoutMarkdownComments(source) };
  const editor = getVisibleEditorForDoc(documentPath);
  if (!editor || getEditorSourceMode(editor) || sourceHasMore) return asSaved;

  const { doc, schema } = editor.state;
  const manager = createClipboardMarkdownManager();
  const body = manager.serialize(doc.toJSON());
  const saved = parsedBodyOf(source);
  const savedPage = () => ({ ...manager.parseWithFallback(saved), attrs: undefined });
  if (saved === body || manager.serialize(savedPage()) === body) return asSaved;

  const shared = manager.serialize(stripClipboardOmittedFromNode(doc, schema).toJSON());
  return {
    markdown: composeWithSourceHead(source, body).md,
    withoutComments: withoutMarkdownComments(composeWithSourceHead(source, shared).md),
  };
}

async function copyWithoutComments(
  arrived: boolean,
  ...page: Parameters<typeof copyOfPage>
): Promise<boolean> {
  const { markdown, withoutComments } = copyOfPage(...page);
  if (markdown === '' && !arrived) throw new Error('the page has not arrived');
  const leavesCommentsOut = withoutComments !== markdown;
  const copied =
    leavesCommentsOut &&
    tryExecCommandCopy({ 'text/plain': withoutComments, [OK_INTERNAL_CLIPBOARD_MIME]: markdown });
  if (!copied) await scheduleClipboardWrite(withoutComments);
  return leavesCommentsOut;
}

function usePageExport(
  documentPath: string,
  provider: HocuspocusProvider,
  nameOf: (userId: string) => string,
) {
  const { t } = useLingui();

  const reportFailure = (action: string, error: unknown, message: string) => {
    console.warn(
      `[export] ${action} did not complete`,
      error instanceof Error ? `${error.name}: ${error.message}` : typeof error,
    );
    if (!isChunkLoadError(error)) {
      toast.show({ title: message, tone: 'error' });
      return;
    }
    const stale = chunkLoadCopy();
    showStaleChunkToast({
      id: 'export-stale-chunk',
      title: stale.title,
      description: stale.summary,
      reloadLabel: t`Reload`,
    });
  };

  const copyMarkdown = (sourceHasMore: boolean) => {
    const source = provider.document.getText('source').toString();
    copyWithoutComments(provider.synced, documentPath, source, sourceHasMore)
      .then((leftCommentsOut) =>
        toast.show({
          title: t`Markdown copied`,
          tone: 'success',
          description: leftCommentsOut ? t`Hidden comments are left out in other apps.` : undefined,
        }),
      )
      .catch((error: unknown) => reportFailure('the copy', error, t`Couldn't copy the Markdown`));
  };

  const printPage = (fallbackFocus: () => HTMLElement | null) => {
    const editor = getEditorForDoc(documentPath);
    const view = editor === null || editor.isDestroyed ? undefined : getEditorView(editor);
    if (editor === null || view === undefined) {
      toast.show({
        title: t`Switch to the visual editor to export this page as a PDF.`,
        tone: 'error',
      });
      return;
    }
    const content = view.dom;
    const headingNames = () => (view.isDestroyed ? new Map() : namesOfNotedHeadings(view));
    const desktop = window.okDesktop;
    const failure = desktop
      ? t`Couldn't save the PDF. Try again.`
      : t`Could not open the print dialog.`;
    summaryOnDemand(provider, editor, documentPath, t`Untitled`, nameOf)
      .then(async ({ title }) => {
        const { printPageContent } = await import('@/lib/print-page');
        const result = await printPageContent(content, title, fallbackFocus, headingNames);
        if (!desktop || !result || result.status === 'cancelled') return;
        if (result.status === 'failed') {
          toast.show({ title: failure, tone: 'error' });
          return;
        }
        const { missingImages } = result;
        toast.show({
          id: toastId('page-pdf-saved'),
          title: missingImages
            ? t`PDF saved without ${plural(missingImages, { one: '# image', other: '# images' })}`
            : t`PDF saved`,
          description: renderEntityName(result.name),
          tone: missingImages ? 'warning' : 'success',
          lifetime: missingImages ? { kind: 'timed', ms: 30_000 } : undefined,
          actions: {
            main: {
              kind: 'leave-app',
              label: revealInFileManagerMessage(desktop.platform),
              onSelect: () => void desktop.shell.revealPagePdf(result.id),
            },
          },
        });
      })
      .catch((error: unknown) => reportFailure('the PDF export', error, failure));
  };

  return { copyMarkdown, printPage };
}

interface DocumentExportProps {
  documentPath: string;
  provider: HocuspocusProvider;
  printable: boolean;
  menu?: boolean;
}

export function DocumentExport(props: DocumentExportProps) {
  const editorKind = useDocumentEditorKind(props.documentPath);
  const studio = useStudioPaths().has(props.documentPath);
  if (editorKind !== 'markdown' || showsSkillChrome(props.documentPath, studio)) return null;
  return <PageExportMenu {...props} />;
}

function PageExportMenu({ documentPath, provider, printable, menu = false }: DocumentExportProps) {
  const { t } = useLingui();
  const pool = useOptionalDocumentContext()?.providerPool;
  const popup = useAnchoredPageActionPopup();
  const { open } = popup;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const toolbarFocus = use(ToolbarFocusContext);
  const nameOf = useMentionName(open, { showLoading: false });
  const { copyMarkdown, printPage } = usePageExport(documentPath, provider, nameOf);
  useLayoutEffect(() => {
    if (!menu && printable) return registerPagePrint(provider, () => printPage(() => null));
  }, [menu, printable, provider, printPage]);
  const sourceHeld = usePresentedPendingBrain() !== null;
  const heldReasonId = useId();
  const cloud = useControlPlane().kind === 'cloud';
  const linkHash = hashFromDocOrArtifactName(documentPath);
  const items = (
    <>
      {cloud ? (
        <DropdownMenuItem
          onClick={() => copyLinkForHash(linkHash)}
          data-testid="page-export-copy-link"
        >
          <Link aria-hidden="true" />
          <Trans>Copy link</Trans>
        </DropdownMenuItem>
      ) : null}
      <DropdownMenuItem
        onClick={() => copyRelativePathWithToast(documentPath)}
        data-testid="page-export-copy-relative-path"
      >
        <Copy aria-hidden="true" />
        <Trans>Copy relative path</Trans>
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={() => {
          if (!sourceHeld) copyMarkdown(pool?.serverLacksSourceText(provider) === true);
        }}
        closeOnClick={!sourceHeld}
        aria-label={sourceHeld ? t`Copy as Markdown` : undefined}
        aria-disabled={sourceHeld ? true : undefined}
        aria-describedby={sourceHeld ? heldReasonId : undefined}
        className={cn(sourceHeld && 'items-start')}
        data-testid="page-export-markdown"
      >
        <FileText aria-hidden="true" className={cn(sourceHeld && 'opacity-50')} />
        <span className="flex flex-col gap-0.5">
          <span className={cn(sourceHeld && 'opacity-50')}>
            <Trans>Copy as Markdown</Trans>
          </span>
          {sourceHeld ? (
            <span id={heldReasonId} className="text-muted-foreground text-xs">
              {t(BRAIN_SETUP_UNAVAILABLE_MESSAGE)}
            </span>
          ) : null}
        </span>
      </DropdownMenuItem>
      {printable ? (
        <DropdownMenuItem
          onClick={() => printPage(() => toolbarFocus?.() ?? triggerRef.current)}
          data-testid="page-export-print"
        >
          <Printer aria-hidden="true" />
          <Trans>Export as PDF</Trans>
        </DropdownMenuItem>
      ) : null}
    </>
  );
  if (menu)
    return (
      <DropdownMenuSub
        open={open}
        onOpenChange={popup.onOpenChange}
        onOpenChangeComplete={popup.onOpenChangeComplete}
      >
        <DropdownMenuSubTrigger data-testid="page-export">
          <Copy aria-hidden="true" />
          <Trans>Copy page</Trans>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">{items}</DropdownMenuSubContent>
      </DropdownMenuSub>
    );
  return (
    <Tooltip>
      <DropdownMenu
        open={open}
        onOpenChange={popup.onOpenChange}
        onOpenChangeComplete={popup.onOpenChangeComplete}
      >
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  ref={triggerRef}
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t`Copy page`}
                  data-testid="page-export"
                  className="shrink-0 text-muted-foreground"
                />
              }
            />
          }
        >
          <Copy aria-hidden="true" className="size-4" />
        </TooltipTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          {items}
        </DropdownMenuContent>
      </DropdownMenu>
      <TooltipContent hidden={open}>
        <Trans>Copy page</Trans>
      </TooltipContent>
    </Tooltip>
  );
}
