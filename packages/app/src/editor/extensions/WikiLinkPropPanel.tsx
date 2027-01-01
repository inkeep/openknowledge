import {
  getWikiLinkText,
  normalizeNullableString,
  renderWikiLink,
  wikiLinkHoldsTarget,
} from '@inkeep/openknowledge-core/extensions/wiki-link';
import { readWikiLinkAt } from '@inkeep/openknowledge-core/markdown/inline-link';
import { isExternalWikiTarget } from '@inkeep/openknowledge-core/utils/link-targets';
import {
  resolveWikiLinkTarget,
  wikiLinkTargetForPage,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/core';
import { posToDOMRect } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { useEditorState } from '@tiptap/react';
import {
  CircleAlert,
  File,
  FileImage,
  FolderOpen,
  Globe,
  Lock,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useFileLinkAccess } from '@/cloud-web/use-file-link-access';
import {
  HeldTooltipLabel,
  heldControlProps,
  useWriteHoldNotice,
} from '@/components/BrainOpenStatus';
import { CopyButton } from '@/components/copy/CopyButton';
import { Spinner } from '@/components/ui/spinner';
import { useDocumentAccess } from '@/editor/document-access';
import { listWikiLinkTargetHeadings } from '@/lib/document-versions-client';
import { useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { InteractionPropPanel } from '../../components/InteractionPropPanel';
import { usePageList } from '../../components/PageListContext';
import { Button } from '../../components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogCancel,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../components/ui/base-dialog';
import { Field, FieldLabel } from '../../components/ui/base-field';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/base-tooltip';
import { Input } from '../../components/ui/input';
import { hrefOfRoute } from '../../lib/app-route';
import { getBrainScopeGeneration } from '../../lib/brain-scope';
import {
  type CreatePageSeed,
  createPageFromSeedAndUpdate,
  showCreatePageFailure,
  writeInPageCreatedFromLink,
} from '../../lib/create-page';
import { hashFromAssetPath, hashFromDocPath } from '../../lib/doc-hash';
import { cn } from '../../lib/utils';
import {
  type ChipLinkNavigation,
  chipLinkActivation,
  sectionHashHref,
  toInternalHashHref,
} from '../internal-link-helpers';
import { type LinkPathSuggestion, LinkPathSuggestionInput } from '../link-path-suggestions';
import { CloudPagePreview } from '../link-preview/CloudPagePreview';
import { InternalDocPreviewCard } from '../link-preview/InternalDocPreviewCard.tsx';
import { useInternalDocPreview } from '../link-preview/use-internal-doc-preview.ts';
import { LinkSectionField } from '../link-section-field';
import { isSafeNavigationUrl } from '../safe-navigation-url';
import { typeIntoPageBeingMade } from '../type-into-page-being-made';
import { inferTypedLinkHref } from '../typed-link';
import { dispatchAsOwnUndoStep } from '../undo-isolation';
import { wikiHrefAnchor } from '../wiki-embed-target';
import { isInMissingLinkBubbleMenu, showCreatePageControl } from './missing-wiki-link-bubble-menu';
import { useHeadings } from './use-headings';
import { isResolvedWikiLinkTarget, resolveWikiLinkAssetTarget } from './wiki-link-helpers';
import { resolveWikiLinkIntent } from './wiki-link-intent';

interface EditWikiLinkDialogProps {
  open: boolean;
  target: string;
  alias: string | null;
  anchor: string | null;
  onOpenChange: (open: boolean) => void;
  onSave: (target: string, alias: string | null, anchor: string | null) => void;
}

function EditWikiLinkDialog({
  open,
  target,
  alias,
  anchor,
  onOpenChange,
  onSave,
}: EditWikiLinkDialogProps) {
  const listing = usePageList();
  const { pages, assetPaths, filePaths, loading } = listing;
  const [typedTarget, setTypedTarget] = useState<string | null>(null);
  const [selectedTarget, setSelectedTarget] = useState(target);
  const editTarget = typedTarget ?? selectedTarget;
  const [editAlias, setEditAlias] = useState(alias ?? '');
  const [editAnchor, setEditAnchor] = useState(anchor ?? '');
  const { t } = useLingui();

  const editAssetPath = resolveWikiLinkAssetTarget(editTarget, assetPaths, filePaths);
  const isEditTargetResolved = isResolvedWikiLinkTarget(editTarget, pages, assetPaths, filePaths);
  const headings = useHeadings(
    editTarget,
    isEditTargetResolved && !editAssetPath && open,
    listWikiLinkTargetHeadings,
  );

  const prevOpenRef = useRef(false);
  useEffect(() => {
    if (!open) {
      prevOpenRef.current = false;
      return;
    }
    if (prevOpenRef.current) return;
    prevOpenRef.current = true;
    setTypedTarget(null);
    setSelectedTarget(target);
    setEditAlias(alias ?? '');
    setEditAnchor(anchor ?? '');
  }, [open, target, alias, anchor]);

  const trimmedTarget = editTarget.trim();
  const heading = editAnchor.trim();
  const linkOnThisPage = renderWikiLink({ target: '', anchor: heading, alias: editAlias.trim() });
  const read = readWikiLinkAt(linkOnThisPage, 0);
  const pageRequired = read?.anchor !== heading || read.end !== linkOnThisPage.length;
  const hasDestination = Boolean(trimmedTarget) || !pageRequired;
  const inferred =
    trimmedTarget === selectedTarget ? null : inferTypedLinkHref(trimmedTarget, listing, 'name');

  function handleSave() {
    if (!hasDestination) return;
    const section = inferred === null ? heading || null : null;
    const picked =
      section !== null && headings !== 'failed'
        ? headings?.find(({ slug }) => slug === section)
        : undefined;
    const shownWords = picked?.alias ? `${trimmedTarget}#${picked.alias}` : null;
    onSave(inferred ?? trimmedTarget, editAlias.trim() || shownWords, section);
    onOpenChange(false);
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSave();
    }
  }

  function handlePathSuggestionSelect(suggestion: LinkPathSuggestion) {
    setTypedTarget(null);
    setSelectedTarget(
      suggestion.kind === 'page' ? wikiLinkTargetForPage(suggestion.path, pages) : suggestion.path,
    );
    setEditAnchor('');
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-ok-layer-spawned="">
        <DialogHeader>
          <DialogTitle>
            <Trans>Edit wiki link</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Modify the link target, anchor, and display label.</Trans>
          </DialogDescription>
        </DialogHeader>

        <DialogBody>
          <div className="space-y-6">
            <Field>
              <FieldLabel>
                <Trans>
                  Page{' '}
                  <span hidden={!pageRequired} className="text-destructive">
                    *
                  </span>
                </Trans>
              </FieldLabel>
              <LinkPathSuggestionInput
                value={editTarget}
                pages={pages}
                assetPaths={assetPaths}
                loading={loading}
                isAddress={isExternalWikiTarget}
                onValueChange={setTypedTarget}
                onSuggestionSelect={handlePathSuggestionSelect}
                placeholder={t`page-name`}
                autoFocus
                aria-required={pageRequired}
                onKeyDown={handleKeyDown}
              />
            </Field>

            <Field>
              <FieldLabel>
                <Trans>
                  Label{' '}
                  <span className="font-normal text-muted-foreground">(optional display text)</span>
                </Trans>
              </FieldLabel>
              <Input
                value={editAlias}
                onChange={(e) => setEditAlias(e.target.value)}
                placeholder={t`Custom display text`}
                onKeyDown={handleKeyDown}
              />
            </Field>

            {inferred === null ? (
              <LinkSectionField
                value={editAnchor}
                onValueChange={setEditAnchor}
                headings={headings}
                onKeyDown={handleKeyDown}
              />
            ) : null}
          </div>
        </DialogBody>

        <DialogFooter>
          <DialogCancel>
            <Trans>Cancel</Trans>
          </DialogCancel>
          <Button onClick={handleSave} disabled={!hasDestination}>
            <Trans>Save</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface WikiLinkPropPanelProps {
  documentPath: string;
  editor: Editor;
  nodeId: string;
  getPos: () => number | undefined;
  onClose: () => void;
  onNavigate: ChipLinkNavigation;
}

export function WikiLinkPropPanel({
  documentPath,
  editor,
  nodeId,
  getPos,
  onClose,
  onNavigate,
}: WikiLinkPropPanelProps) {
  const attrs = useEditorState({
    editor,
    selector: ({ editor: currentEditor }) => {
      const pos = getPos();
      return pos == null ? undefined : currentEditor.state.doc.nodeAt(pos)?.attrs;
    },
  });
  const target = String(attrs?.target ?? '');
  const alias = normalizeNullableString(attrs?.alias);
  const anchor = normalizeNullableString(attrs?.anchor);
  const label = getWikiLinkText({ target, alias, anchor });

  const {
    addPage,
    assetPaths,
    filePaths,
    folderPaths,
    pages,
    pagesBySlug,
    pagesByBasename,
    loading: pagesLoading,
  } = usePageList();
  const section = target ? null : wikiHrefAnchor({ anchor });
  const loading = section === null && pagesLoading;
  const singleFileHost = useLocalSingleFileHost();
  const browserNoteId = useId();
  const classifiedTarget = resolveWikiLinkTarget(target, anchor, {
    pages,
    pagesBySlug,
    pagesByBasename,
    assetPaths,
    filePaths,
  });
  const externalTarget = classifiedTarget?.kind === 'external' ? classifiedTarget : null;
  const assetPath =
    classifiedTarget?.kind === 'asset'
      ? (resolveWikiLinkAssetTarget(classifiedTarget.url, assetPaths, filePaths) ??
        classifiedTarget.url.replace(/^\//, ''))
      : null;
  const linkIntent =
    assetPath || section
      ? null
      : resolveWikiLinkIntent(target, { pages, folderPaths, pagesBySlug, pagesByBasename });

  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const { t } = useLingui();
  const readOnly = !useDocumentAccess().canEdit;
  const hold = useWriteHoldNotice('edit');
  const fileLink = useFileLinkAccess(
    externalTarget || assetPath || !target ? null : { form: 'wiki', text: target },
  );

  const resolvedDocPreview = useInternalDocPreview({
    documentPath:
      !externalTarget &&
      !loading &&
      linkIntent?.kind === 'navigate' &&
      linkIntent.displayState === 'resolved'
        ? linkIntent.hashPath
        : null,
    anchor,
    enabled: true,
  });

  if (!attrs) {
    return null;
  }

  function handleSaveEdit(newTarget: string, newAlias: string | null, newAnchor: string | null) {
    const livePos = getPos();
    if (livePos == null) return;
    const node = editor.state.doc.nodeAt(livePos);
    if (!node) return;
    editor.commands.focus(livePos + node.nodeSize);
    const tr = editor.state.tr.setNodeMarkup(livePos, undefined, {
      ...node.attrs,
      target: newTarget,
      alias: newAlias,
      anchor: newAnchor,
    });
    tr.setSelection(TextSelection.create(tr.doc, livePos + node.nodeSize));
    editor.view.dispatch(tr);
  }

  function handleRemove() {
    editor.view.focus();
    const livePos = getPos();
    if (livePos == null) return;
    const nodeAtPos = editor.state.doc.nodeAt(livePos);
    if (!nodeAtPos) return;
    editor.commands.setTextSelection(livePos + nodeAtPos.nodeSize);
    const tr = editor.state.tr.delete(livePos, livePos + nodeAtPos.nodeSize);
    tr.setSelection(TextSelection.create(tr.doc, livePos));
    dispatchAsOwnUndoStep(editor.view, tr);
    onClose();
  }

  function updateMissingLinkTarget(linkText: string) {
    if (linkText !== target) {
      const livePos = getPos();
      if (livePos == null) return;
      editor.view.dispatch(
        editor.state.tr.setNodeMarkup(livePos, undefined, {
          ...editor.state.doc.nodeAt(livePos)?.attrs,
          target: linkText,
          alias: alias ?? label,
        }),
      );
    }
  }

  function missingCreateSeed(): CreatePageSeed | null {
    if (linkIntent?.kind !== 'create') return null;
    return {
      initialDir: linkIntent.initialDir,
      suggestedName: linkIntent.suggestedName,
    };
  }

  async function handleCreatePage() {
    const seed = missingCreateSeed();
    if (!seed || isCreating) return;
    setIsCreating(true);
    const createStartedInScopeGeneration = getBrainScopeGeneration();
    try {
      await createPageFromSeedAndUpdate(seed, {
        addPage,
        create: typeIntoPageBeingMade,
        onCreated(path) {
          updateMissingLinkTarget(wikiLinkTargetForPage(path, pages));
          writeInPageCreatedFromLink(path, createStartedInScopeGeneration);
          onClose();
        },
      });
      setIsCreating(false);
    } catch (err) {
      showCreatePageFailure(err);
      setIsCreating(false);
    }
  }

  const isAsset = !externalTarget && !loading && assetPath !== null;
  const isResolved =
    section !== null ||
    fileLink?.kind === 'open' ||
    (fileLink === null &&
      !externalTarget &&
      !loading &&
      linkIntent?.kind === 'navigate' &&
      linkIntent.displayState === 'resolved');
  const isFolder =
    fileLink === null &&
    !externalTarget &&
    !loading &&
    linkIntent?.kind === 'navigate' &&
    linkIntent.displayState === 'folder';
  const isMissing =
    fileLink === null && !externalTarget && !loading && !assetPath && linkIntent?.kind === 'create';
  const isUnresolved = isMissing && singleFileHost === null;
  const isFileBesideNote = isMissing && singleFileHost !== null;

  const isExternalLink = !!externalTarget;
  const linkHref = section
    ? hrefOfRoute(sectionHashHref(section, documentPath))
    : externalTarget
      ? isSafeNavigationUrl(externalTarget.url)
        ? externalTarget.url
        : null
      : isAsset && assetPath
        ? hashFromAssetPath(assetPath)
        : fileLink?.kind === 'open'
          ? hashFromDocPath(fileLink.path, anchor)
          : isResolved && linkIntent?.kind === 'navigate'
            ? toInternalHashHref({ documentPath: linkIntent.hashPath, anchor })
            : isFileBesideNote
              ? toInternalHashHref({ documentPath: target, anchor })
              : null;
  const opensAsset = isAsset && singleFileHost !== 'browser';
  const opensFileBesideNote = isFileBesideNote && singleFileHost === 'desktop';
  const chipHref = linkHref ?? (opensFileBesideNote ? target : null);
  const navigable =
    !loading &&
    chipHref !== null &&
    (isExternalLink || opensAsset || opensFileBesideNote || isResolved);
  const showsBrowserNote = singleFileHost === 'browser' && (isFileBesideNote || isAsset);

  let stateLabel: { icon: React.ReactNode; text: string; className: string };
  if (loading || fileLink?.kind === 'checking') {
    stateLabel = {
      icon: <Spinner className="size-3.5 shrink-0" />,
      text: t`Loading`,
      className: 'text-muted-foreground/80',
    };
  } else if (fileLink?.kind === 'no-access') {
    stateLabel = {
      icon: <Lock className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`You don't have access to this page.`,
      className: 'text-muted-foreground',
    };
  } else if (fileLink?.kind === 'could-not-check') {
    stateLabel = {
      icon: <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Couldn't check this link.`,
      className: 'text-muted-foreground',
    };
  } else if (externalTarget) {
    stateLabel = {
      icon: <Globe className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`External wiki link`,
      className: 'text-muted-foreground',
    };
  } else if (isAsset) {
    stateLabel = {
      icon: <FileImage className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Asset`,
      className: 'text-muted-foreground',
    };
  } else if (isFolder) {
    stateLabel = {
      icon: <FolderOpen className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Folder`,
      className: 'text-muted-foreground',
    };
  } else if (isUnresolved) {
    stateLabel = {
      icon: <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Page not found`,
      className: 'text-destructive',
    };
  } else if (isResolved || isFileBesideNote) {
    stateLabel = {
      icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
      text: target ? t`Wiki link` : t`Anchor in this page`,
      className: 'text-muted-foreground',
    };
  } else {
    stateLabel = {
      icon: <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Unrecognized wiki link`,
      className: 'text-muted-foreground/80',
    };
  }

  const triggerReference = {
    getBoundingClientRect: () => {
      const livePos = getPos();
      if (typeof livePos !== 'number') return new DOMRect();
      const liveNode = editor.state.doc.nodeAt(livePos);
      if (!liveNode) return new DOMRect();
      try {
        return posToDOMRect(editor.view, livePos, livePos + liveNode.nodeSize);
      } catch {
        return new DOMRect();
      }
    },
    contextElement: editor.view.dom,
  };

  const displayText =
    assetPath ?? (externalTarget ? externalTarget.url : `${target}${anchor ? `#${anchor}` : ''}`);
  const copyContent = (() => {
    const page = target || wikiLinkTargetForPage(documentPath, pages);
    const linked = target || wikiLinkHoldsTarget(page) ? page : '';
    const inner = anchor ? `${linked}#${anchor}` : linked;
    return alias ? `[[${inner}|${alias}]]` : `[[${inner}]]`;
  })();

  const iconNode = (
    <span className={cn('flex shrink-0', stateLabel.className)}>{stateLabel.icon}</span>
  );
  const iconElement =
    isUnresolved || isFileBesideNote ? (
      <Tooltip>
        <TooltipTrigger
          render={<span className="flex shrink-0" data-slot="wiki-link-prop-panel-icon-trigger" />}
        >
          {iconNode}
        </TooltipTrigger>
        <TooltipContent>{stateLabel.text}</TooltipContent>
      </Tooltip>
    ) : (
      iconNode
    );

  return (
    <>
      <InteractionPropPanel
        kind="wiki-link"
        nodeId={nodeId}
        belongsToPanel={(element) => isInMissingLinkBubbleMenu(editor, nodeId, element)}
        ariaLabel={`${stateLabel.text}: ${displayText}`}
        ariaDescribedBy={showsBrowserNote ? browserNoteId : undefined}
        onDeactivate={onClose}
        triggerReference={triggerReference}
        className="w-96"
      >
        <div className="flex items-center gap-2">
          {iconElement}
          <div className="min-w-0 flex-1">
            <Tooltip>
              <TooltipTrigger
                render={
                  navigable ? (
                    <a
                      href={chipHref ?? undefined}
                      {...(isExternalLink ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
                      {...chipLinkActivation(onNavigate, onClose)}
                      data-slot="wiki-link-prop-panel-text"
                      className="block truncate text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
                    >
                      {displayText}
                    </a>
                  ) : (
                    <span
                      data-slot="wiki-link-prop-panel-text"
                      className={cn(
                        'block truncate text-sm font-medium',
                        isUnresolved ? 'text-muted-foreground' : 'text-foreground',
                      )}
                    >
                      {displayText}
                    </span>
                  )
                }
              />
              <TooltipContent className="max-w-80 break-all">{displayText}</TooltipContent>
            </Tooltip>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {isUnresolved && !readOnly ? (
              <Button
                type="button"
                size="sm"
                variant="link"
                ref={(element) =>
                  element ? showCreatePageControl(editor, { nodeId, element, getPos }) : undefined
                }
                {...heldControlProps(hold)}
                pending={isCreating}
                onClick={() => {
                  if (hold === null) void handleCreatePage();
                }}
                data-slot="wiki-link-prop-panel-create"
                className="flex items-center text-foreground aria-disabled:opacity-50"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {isCreating ? <Trans>Creating...</Trans> : <Trans>Create page</Trans>}
              </Button>
            ) : null}
            {readOnly ? null : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t`Edit`}
                      {...heldControlProps(hold)}
                      onClick={() => {
                        if (hold === null) setEditDialogOpen(true);
                      }}
                      data-slot="wiki-link-prop-panel-edit"
                      className="aria-disabled:opacity-50"
                    />
                  }
                >
                  <Pencil className="size-3.5" aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>
                  <HeldTooltipLabel hold={hold}>
                    <Trans>Edit</Trans>
                  </HeldTooltipLabel>
                </TooltipContent>
              </Tooltip>
            )}
            <CopyButton text={copyContent} label={t`Copy link`} size="icon-sm" />
            {readOnly ? null : (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={t`Remove`}
                      {...heldControlProps(hold)}
                      onClick={() => {
                        if (hold === null) handleRemove();
                      }}
                      data-slot="wiki-link-prop-panel-remove"
                      className="aria-disabled:opacity-50"
                    />
                  }
                >
                  <Trash2 className="size-3.5" aria-hidden="true" />
                </TooltipTrigger>
                <TooltipContent>
                  <HeldTooltipLabel hold={hold}>
                    <Trans>Remove</Trans>
                  </HeldTooltipLabel>
                </TooltipContent>
              </Tooltip>
            )}
          </div>
        </div>

        {fileLink?.kind === 'no-access' ? (
          <p className="mt-1 text-sm text-muted-foreground">{stateLabel.text}</p>
        ) : null}
        {fileLink?.kind === 'could-not-check' ? (
          <div className="mt-1 flex items-center gap-2 text-sm text-muted-foreground">
            <p>{stateLabel.text}</p>
            <Button type="button" variant="outline" size="sm" onClick={fileLink.retry}>
              <Trans>Try again</Trans>
            </Button>
          </div>
        ) : null}
        {showsBrowserNote ? (
          <p id={browserNoteId} className="mt-1 text-sm text-muted-foreground">
            <Trans>This link won't open in the browser.</Trans>
          </p>
        ) : null}
        {hold !== null && !readOnly ? (
          <p id={hold.reasonId} className="mt-1 text-sm text-muted-foreground">
            {hold.reason}
          </p>
        ) : null}
        {externalTarget ? <CloudPagePreview key={nodeId} href={externalTarget.url} /> : null}
        {resolvedDocPreview ? <InternalDocPreviewCard preview={resolvedDocPreview} /> : null}
      </InteractionPropPanel>

      <EditWikiLinkDialog
        open={editDialogOpen}
        target={target}
        alias={alias}
        anchor={anchor}
        onOpenChange={setEditDialogOpen}
        onSave={handleSaveEdit}
      />
    </>
  );
}
