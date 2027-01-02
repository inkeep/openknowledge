import type { LinkStyle } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import { getWikiLinkText } from '@inkeep/openknowledge-core/extensions/wiki-link';
import {
  buildRelativeMarkdownHref,
  type ClassifiedLinkTarget,
  classifyMarkdownHref,
  isExternalHref,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { decodeHrefAnchor } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { Trans, useLingui } from '@lingui/react/macro';
import type { Editor } from '@tiptap/core';
import { getMarkRange, posToDOMRect } from '@tiptap/core';
import { TextSelection } from '@tiptap/pm/state';
import { CircleAlert, File, FolderOpen, Globe, Lock, Pencil, Plus, Trash2 } from 'lucide-react';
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
import { useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { InteractionPropPanel } from '../../components/InteractionPropPanel';
import { resolveLinkTargetIntent } from '../../components/link-target-intent';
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
import { hrefOfRoute, routeHref } from '../../lib/app-route';
import { getBrainScopeGeneration } from '../../lib/brain-scope';
import {
  type CreatePageSeed,
  createPageFromSeedAndUpdate,
  showCreatePageFailure,
} from '../../lib/create-page';
import { hashFromDocPath } from '../../lib/doc-hash';
import { normalizeDocPathInput } from '../../lib/doc-paths';
import { pageLabelOf } from '../../lib/listed-entry';
import { cn } from '../../lib/utils';
import { editorOpensFileUrlLinks, opensFileUrlLink } from '../file-url-link-click';
import { isHtmlTagAddress } from '../html-attribute-link';
import {
  type ChipLinkNavigation,
  chipLinkActivation,
  sectionHashHref,
  toMarkdownTargetHashHref,
} from '../internal-link-helpers';
import { type LinkPathSuggestion, LinkPathSuggestionInput } from '../link-path-suggestions';
import { CloudPagePreview } from '../link-preview/CloudPagePreview';
import { InternalDocPreviewCard } from '../link-preview/InternalDocPreviewCard.tsx';
import { useInternalDocPreview } from '../link-preview/use-internal-doc-preview.ts';
import { LinkSectionField } from '../link-section-field';
import { isSafeNavigationUrl } from '../safe-navigation-url';
import { linksToAnotherFile } from '../single-file-link-click';
import { ARRIVED_WHOLE_META } from '../suggestion-menu/suggestion-trigger';
import { openerOfPageBeingMade, typeIntoPageBeingMade } from '../type-into-page-being-made';
import { inferTypedLinkHref } from '../typed-link';
import {
  resolveUnresolvedWikiEmbedHref,
  wikiEmbedTargetForPage,
  wikiHrefAnchor,
} from '../wiki-embed-target';
import { consumePendingLinkEdit } from './link-edit-autoopen';
import { leaveLinkAsWritten, linkEveryPiece, linkNewWords, plainWordsIn } from './link-end';
import { isResolvedAssetHref } from './link-resolution';
import { getCurrentMarkInfo } from './mark-interaction-bridge';
import { useHeadings } from './use-headings';
import { isResolvedWikiLinkTarget, resolveWikiLinkTargetPath } from './wiki-link-helpers';

export type MarkdownLinkEditMode = 'doc' | 'anchor' | 'external';

export function getMarkdownLinkEditMode(
  value: string,
  fallback: MarkdownLinkEditMode,
): MarkdownLinkEditMode {
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (trimmed.startsWith('#')) return 'anchor';
  if (isExternalHref(trimmed)) return 'external';
  return 'doc';
}

function getInitialMarkdownLinkEditMode(target: ClassifiedLinkTarget | null): MarkdownLinkEditMode {
  if (target?.kind === 'doc') return 'doc';
  if (target?.kind === 'anchor') return 'anchor';
  return 'external';
}

type Destination = string | { path: string; anchor: string | null };

interface LinkEdit {
  readonly destination: Destination;
  readonly leadsElsewhere: boolean;
  readonly label: string | null;
}

function isUntouched(value: string, initial: string): boolean {
  return value === initial || value.trim() === initial;
}

interface EditMarkdownLinkDialogProps {
  open: boolean;
  href: string;
  classified: ClassifiedLinkTarget | null;
  text: string | null;
  onOpenChange: (open: boolean) => void;
  onSave: (edit: LinkEdit) => void;
}

function EditMarkdownLinkDialog({
  open,
  href,
  classified,
  text,
  onOpenChange,
  onSave,
}: EditMarkdownLinkDialogProps) {
  const listing = usePageList();
  const { pages, folderPaths, loading } = listing;
  const [typedTarget, setTypedTarget] = useState<string | null>(null);
  const [selectedTarget, setSelectedTarget] = useState('');
  const editTarget = typedTarget ?? selectedTarget;
  const [editAnchor, setEditAnchor] = useState('');
  const [editLabel, setEditLabel] = useState('');
  const [editMode, setEditMode] = useState<MarkdownLinkEditMode>('doc');
  const { t } = useLingui();

  const prevOpenRef = useRef(false);
  const initial = useRef({ target: '', anchor: '', text: '' });

  useEffect(() => {
    if (!open) {
      prevOpenRef.current = false;
      return;
    }
    if (prevOpenRef.current) return;
    prevOpenRef.current = true;
    setTypedTarget(null);
    setEditLabel(text ?? '');
    setEditMode(getInitialMarkdownLinkEditMode(classified));
    const target =
      classified?.kind === 'doc'
        ? (resolveName(pages, classified.documentPath) ?? classified.documentPath)
        : href.trim();
    const anchor = classified?.kind === 'doc' ? (classified.anchor ?? '') : '';
    initial.current = { target, anchor, text: text ?? '' };
    setSelectedTarget(target);
    setEditAnchor(anchor);
  }, [open, href, classified, text, pages]);

  const docTarget = normalizeDocPathInput(editTarget);
  const targetPath = resolveWikiLinkTargetPath(docTarget, pages) ?? docTarget;
  const trimmedTarget = editTarget.trim();
  const inferred =
    trimmedTarget === selectedTarget ? null : inferTypedLinkHref(trimmedTarget, listing, 'name');
  const docTargetMode = editMode === 'doc' && inferred === null;
  const resolvedDocTarget = docTargetMode && isResolvedWikiLinkTarget(docTarget, pages);
  const headings = useHeadings(targetPath, resolvedDocTarget && open);

  function handleSave() {
    if (!trimmedTarget) return;
    const { target, anchor, text } = initial.current;
    const label = editLabel.trim();
    onSave({
      destination: docTargetMode
        ? { path: targetPath, anchor: editAnchor.trim() || null }
        : (inferred ?? trimmedTarget),
      leadsElsewhere: !isUntouched(editTarget, target) || !isUntouched(editAnchor, anchor),
      label: label === text.trim() ? null : label,
    });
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
    setSelectedTarget(suggestion.path);
    setEditMode('doc');
    setEditAnchor('');
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-ok-layer-spawned="">
        <DialogHeader>
          <DialogTitle>
            <Trans>Edit markdown link</Trans>
          </DialogTitle>
          <DialogDescription>
            <Trans>Update the destination and optional section anchor.</Trans>
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-6 pb-2">
          <Field>
            <FieldLabel>
              {docTargetMode ? <Trans>Page</Trans> : <Trans>Link target</Trans>}
            </FieldLabel>
            <LinkPathSuggestionInput
              value={editTarget}
              pages={pages}
              folderPaths={folderPaths}
              loading={loading}
              onValueChange={(nextValue) => {
                setTypedTarget(nextValue);
                setEditMode((current) => getMarkdownLinkEditMode(nextValue, current));
              }}
              onSuggestionSelect={handlePathSuggestionSelect}
              placeholder={t`guides/install or https://example.com`}
              autoFocus
              onKeyDown={handleKeyDown}
            />
          </Field>

          {text === null ? null : (
            <Field>
              <FieldLabel>
                <Trans>
                  Label{' '}
                  <span className="font-normal text-muted-foreground">(visible link text)</span>
                </Trans>
              </FieldLabel>
              <Input
                value={editLabel}
                onChange={(e) => setEditLabel(e.target.value)}
                placeholder={t`Display text`}
                onKeyDown={handleKeyDown}
              />
            </Field>
          )}

          {docTargetMode ? (
            <LinkSectionField
              value={editAnchor}
              onValueChange={setEditAnchor}
              headings={headings}
              onKeyDown={handleKeyDown}
            />
          ) : null}
        </DialogBody>

        <DialogFooter>
          <DialogCancel>
            <Trans>Cancel</Trans>
          </DialogCancel>
          <Button onClick={handleSave} disabled={!editTarget.trim()}>
            <Trans>Save</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface InternalLinkPropPanelProps {
  editor: Editor;
  nodeId: string;
  sourceDocumentPath: string;
  onClose: () => void;
  onNavigate: ChipLinkNavigation;
}

export function InternalLinkPropPanel({
  editor,
  nodeId,
  sourceDocumentPath,
  onClose,
  onNavigate,
}: InternalLinkPropPanelProps) {
  const info = getCurrentMarkInfo(editor.state, nodeId);
  const listing = usePageList();
  const href =
    resolveUnresolvedWikiEmbedHref(info?.attrs, sourceDocumentPath, listing) ??
    (info?.attrs?.href as string | undefined) ??
    '';
  const linkStyle = info?.attrs?.linkStyle;
  const inHtmlTag = info && isHtmlTagAddress(editor.state, info);
  const canEditDestination =
    !inHtmlTag && linkStyle !== 'full' && linkStyle !== 'collapsed' && linkStyle !== 'shortcut';

  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [isCreating, setIsCreating] = useState(false);

  useEffect(() => {
    if (consumePendingLinkEdit(nodeId)) setEditDialogOpen(true);
  }, [nodeId]);

  const {
    addPage,
    assetPaths,
    filePaths,
    folderPaths,
    pages,
    pagesBySlug,
    pagesByBasename,
    loading,
  } = listing;
  const { t } = useLingui();
  const singleFileHost = useLocalSingleFileHost();
  const browserNoteId = useId();

  const target = href ? classifyMarkdownHref(href, sourceDocumentPath) : null;
  const namesTrackedFile =
    target?.kind === 'doc' &&
    isResolvedAssetHref(href, sourceDocumentPath, assetPaths, filePaths, { literal: false });
  const docIntent =
    target?.kind === 'doc' && !namesTrackedFile
      ? resolveLinkTargetIntent(target.documentPath, {
          pages,
          folderPaths,
          pagesBySlug,
          pagesByBasename,
        })
      : null;
  const readOnly = !useDocumentAccess().canEdit;
  const hold = useWriteHoldNotice('edit');
  const fileLink = useFileLinkAccess(
    target?.kind === 'doc' && !namesTrackedFile ? { form: 'markdown', text: href } : null,
  );
  const anchor = target?.kind === 'doc' ? target.anchor : null;
  const heading =
    info?.attrs?.sourceForm === 'wikiembed' && anchor ? decodeHrefAnchor(anchor) : anchor;
  const docPreview = useInternalDocPreview({
    documentPath:
      target?.kind === 'doc' &&
      docIntent?.kind === 'navigate' &&
      docIntent.displayState === 'resolved'
        ? docIntent.hashPath
        : null,
    anchor: anchor === null ? null : decodeHrefAnchor(anchor),
    enabled: true,
  });

  if (!info) {
    return null;
  }

  const wholeLink = ({ from, to, attrs }: typeof info) =>
    getMarkRange(editor.state.doc.resolve(from), editor.schema.marks.link, attrs) ?? { from, to };
  const shown = wholeLink(info);
  const linkText = plainWordsIn(editor.state.doc, shown);

  function handleSave({ destination, leadsElsewhere, label: typedLabel }: LinkEdit) {
    const live = getCurrentMarkInfo(editor.state, nodeId);
    const linkType = editor.schema.marks.link;
    if (!live || !linkType) return;
    const { from, to } = wholeLink(live);
    editor.commands.focus(to);
    const { doc, tr } = editor.state;
    const label = plainWordsIn(doc, { from, to }) === null ? null : typedLabel;
    leaveLinkAsWritten(tr);
    if (!leadsElsewhere && label === null) return editor.view.dispatch(tr);
    const { attrs } = live;
    const embed = attrs.sourceForm === 'wikiembed';
    const chosenHref =
      typeof destination === 'string'
        ? destination
        : buildRelativeMarkdownHref(
            sourceDocumentPath,
            destination.path,
            embed ? wikiHrefAnchor(destination) : destination.anchor,
          );
    const href = leadsElsewhere || embed ? chosenHref : attrs.href;
    const oldText = doc.textBetween(from, to);
    let text = label || oldText;
    let linkMark = linkType.create({
      ...(!embed && attrs),
      href,
      ...((href !== attrs.href || text !== oldText) && {
        linkStyle: 'inline' satisfies LinkStyle,
      }),
    });
    if (embed && typeof destination !== 'string') {
      const { path, anchor } = destination;
      const old = attrs.target;
      const page = wikiEmbedTargetForPage(path, old, sourceDocumentPath, listing);
      const automatic = attrs.anchor ? `${old}#${attrs.anchor}` : old;
      const previous = attrs.alias || oldText !== automatic ? oldText : null;
      if (page && !/[[\]|]/.test(anchor ?? '') && !/[[\]]/.test(text)) {
        const next = { target: page, anchor, alias: label === null ? previous : label || null };
        linkMark = linkType.create({ sourceForm: 'wikiembed', href: page, ...next });
        text = getWikiLinkText(next);
      }
    }
    if (text === oldText) linkEveryPiece(tr, { from, to }, linkMark);
    else linkNewWords(tr, { from, to }, text, linkMark);
    tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(to)));
    editor.view.dispatch(tr.setMeta(ARRIVED_WHOLE_META, true));
  }

  function handleRemove() {
    const live = getCurrentMarkInfo(editor.state, nodeId);
    if (!live) return;
    const { from, to } = wholeLink(live);
    editor.commands.setTextSelection(to);
    editor.chain().focus().setTextSelection({ from, to }).unsetLink().setTextSelection(to).run();
    onClose();
  }

  function handleEmptyHrefDialogOpenChange(open: boolean) {
    if (open) {
      setEditDialogOpen(true);
      return;
    }

    const live = getCurrentMarkInfo(editor.state, nodeId);
    const liveHref = (live?.attrs?.href as string | undefined) ?? '';
    if (liveHref) {
      setEditDialogOpen(false);
      return;
    }

    if (live) {
      editor.chain().focus().deleteRange({ from: live.from, to: live.to }).run();
    }
    onClose();
  }

  const editDialog = canEditDestination ? (
    <EditMarkdownLinkDialog
      open={editDialogOpen}
      href={href}
      classified={target?.kind === 'doc' ? { ...target, anchor: heading } : target}
      text={linkText}
      onOpenChange={href ? setEditDialogOpen : handleEmptyHrefDialogOpenChange}
      onSave={handleSave}
    />
  ) : null;

  if (!href) {
    return <>{editDialog}</>;
  }

  const displayHref =
    target?.kind === 'doc'
      ? `${pageLabelOf(target.documentPath)}${heading ? `#${heading}` : ''}`
      : target?.kind === 'anchor'
        ? `#${target.anchor}`
        : target?.kind === 'external'
          ? target.url
          : href;

  function updateMissingLinkHref(path: string) {
    const live = getCurrentMarkInfo(editor.state, nodeId);
    if (!live) return;
    const href = buildRelativeMarkdownHref(sourceDocumentPath, path, anchor);
    const { tr, schema } = editor.state;
    linkEveryPiece(tr, wholeLink(live), schema.marks.link.create({ ...live.attrs, href }));
    editor.view.dispatch(tr);
  }

  const isExternalLink =
    target?.kind === 'external' && (singleFileHost !== 'desktop' || target.url[1] !== ':');
  let stateLabel: { icon: React.ReactNode; text: string; className: string };
  let isUnresolved = false;
  let isFileBesideNote = false;
  let isFolder = false;
  let missingCreateSeed: CreatePageSeed | null = null;

  if (loading) {
    stateLabel = {
      icon: <Spinner className="size-3.5 shrink-0" />,
      text: t`Loading`,
      className: 'text-muted-foreground/80',
    };
  } else if (target?.kind === 'asset') {
    stateLabel = {
      icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Asset reference`,
      className: 'text-muted-foreground',
    };
  } else if (isExternalLink) {
    stateLabel = {
      icon: <Globe className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`External link`,
      className: 'text-muted-foreground',
    };
  } else if (target?.kind === 'anchor') {
    stateLabel = {
      icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Anchor in this page`,
      className: 'text-muted-foreground',
    };
  } else if (target?.kind === 'doc' && fileLink?.kind === 'checking') {
    stateLabel = {
      icon: <Spinner className="size-3.5 shrink-0" />,
      text: t`Loading`,
      className: 'text-muted-foreground/80',
    };
  } else if (target?.kind === 'doc' && fileLink?.kind === 'no-access') {
    stateLabel = {
      icon: <Lock className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`You don't have access to this page.`,
      className: 'text-muted-foreground',
    };
  } else if (target?.kind === 'doc' && fileLink?.kind === 'could-not-check') {
    stateLabel = {
      icon: <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Couldn't check this link.`,
      className: 'text-muted-foreground',
    };
  } else if (target?.kind === 'doc' && fileLink?.kind === 'open') {
    stateLabel = {
      icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Page link`,
      className: 'text-muted-foreground',
    };
  } else if (target?.kind === 'doc') {
    isFolder = docIntent?.kind === 'navigate' && docIntent.displayState === 'folder';
    isUnresolved = docIntent?.kind === 'create' && singleFileHost === null;
    isFileBesideNote = docIntent?.kind === 'create' && singleFileHost !== null;
    missingCreateSeed =
      docIntent?.kind === 'create'
        ? { initialDir: docIntent.initialDir, suggestedName: docIntent.suggestedName }
        : null;
    if (isFolder) {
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
    } else {
      stateLabel = {
        icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
        text: t`Page link`,
        className: 'text-muted-foreground',
      };
    }
  } else if (
    singleFileHost !== null &&
    linksToAnotherFile({ text: href, kind: 'markdown' }, sourceDocumentPath)
  ) {
    isFileBesideNote = true;
    stateLabel = {
      icon: <File className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Page link`,
      className: 'text-muted-foreground',
    };
  } else {
    stateLabel = {
      icon: <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />,
      text: t`Unrecognized link`,
      className: 'text-muted-foreground/80',
    };
  }

  const linkHref =
    target?.kind === 'doc' && fileLink?.kind === 'open'
      ? routeHref(
          hashFromDocPath(
            fileLink.path,
            target.anchor === null ? null : decodeHrefAnchor(target.anchor),
          ),
        )
      : target?.kind === 'doc'
        ? hrefOfRoute(
            toMarkdownTargetHashHref({
              documentPath:
                docIntent?.kind === 'navigate' ? docIntent.hashPath : target.documentPath,
              anchor: target.anchor,
            }),
          )
        : target?.kind === 'anchor'
          ? hrefOfRoute(sectionHashHref(target.anchor, sourceDocumentPath))
          : target?.kind === 'external' &&
              (isSafeNavigationUrl(target.url) ||
                (editorOpensFileUrlLinks(editor) && opensFileUrlLink(target.url)))
            ? target.url
            : null;
  const opensFileBesideNote =
    singleFileHost === 'desktop' && (isFileBesideNote || target?.kind === 'asset');
  const chipHref = linkHref ?? (opensFileBesideNote ? href : null);
  const navigable =
    !loading &&
    chipHref !== null &&
    (opensFileBesideNote ||
      target?.kind === 'anchor' ||
      target?.kind === 'external' ||
      (target?.kind === 'doc' &&
        !isUnresolved &&
        !isFileBesideNote &&
        !isFolder &&
        fileLink?.kind !== 'checking' &&
        fileLink?.kind !== 'no-access' &&
        fileLink?.kind !== 'could-not-check'));

  const triggerReference = {
    getBoundingClientRect: () => {
      const live = getCurrentMarkInfo(editor.state, nodeId);
      if (!live) return new DOMRect();
      try {
        return posToDOMRect(editor.view, live.from, live.to);
      } catch {
        return new DOMRect();
      }
    },
    contextElement: editor.view.dom,
  };

  async function handleCreatePage() {
    if (!missingCreateSeed || isCreating) return;
    setIsCreating(true);
    const createStartedInScopeGeneration = getBrainScopeGeneration();
    const openPage = openerOfPageBeingMade();
    try {
      await createPageFromSeedAndUpdate(missingCreateSeed, {
        addPage,
        create: typeIntoPageBeingMade,
        onCreated(path) {
          if (getBrainScopeGeneration() !== createStartedInScopeGeneration) return;
          if (editor.isEditable && !editor.isDestroyed) updateMissingLinkHref(path);
          openPage(path);
          onClose();
        },
      });
      setIsCreating(false);
    } catch (err) {
      showCreatePageFailure(err);
      setIsCreating(false);
    }
  }

  const iconNode = (
    <span className={cn('flex shrink-0', stateLabel.className)}>{stateLabel.icon}</span>
  );
  const showsBrowserNote =
    !loading && singleFileHost === 'browser' && (isFileBesideNote || target?.kind === 'asset');
  const iconElement =
    isUnresolved || isFileBesideNote ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <span className="flex shrink-0" data-slot="internal-link-prop-panel-icon-trigger" />
          }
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
      {editDialog}

      <InteractionPropPanel
        kind="internal-link"
        nodeId={nodeId}
        ariaLabel={`${stateLabel.text}: ${displayHref}`}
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
                      {...chipLinkActivation(onNavigate, onClose, chipHref)}
                      data-slot="internal-link-prop-panel-text"
                      className="block truncate text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
                    >
                      {displayHref}
                    </a>
                  ) : (
                    <span
                      data-slot="internal-link-prop-panel-text"
                      className={cn(
                        'block truncate text-sm font-medium',
                        isUnresolved ? 'text-muted-foreground' : 'text-foreground',
                      )}
                    >
                      {displayHref}
                    </span>
                  )
                }
              />
              <TooltipContent className="max-w-80 break-all">{displayHref}</TooltipContent>
            </Tooltip>
          </div>

          <div className="flex shrink-0 items-center gap-0.5">
            {isUnresolved && !readOnly ? (
              <Button
                type="button"
                size="sm"
                variant="link"
                {...heldControlProps(hold)}
                pending={isCreating}
                onClick={() => {
                  if (hold === null) void handleCreatePage();
                }}
                data-slot="internal-link-prop-panel-create"
                className="flex items-center text-foreground aria-disabled:opacity-50"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {isCreating ? <Trans>Creating...</Trans> : <Trans>Create page</Trans>}
              </Button>
            ) : null}
            {canEditDestination && !readOnly ? (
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
                      data-slot="internal-link-prop-panel-edit"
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
            ) : null}
            <CopyButton text={href} label={t`Copy link`} size="icon-sm" />
            {readOnly || inHtmlTag ? null : (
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
                      data-slot="internal-link-prop-panel-remove"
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

        {target?.kind === 'doc' && fileLink?.kind === 'no-access' ? (
          <p className="mt-1 text-sm text-muted-foreground">{stateLabel.text}</p>
        ) : null}
        {target?.kind === 'doc' && fileLink?.kind === 'could-not-check' ? (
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
        {target?.kind === 'external' ? <CloudPagePreview key={nodeId} href={target.url} /> : null}
        {docPreview ? <InternalDocPreviewCard preview={docPreview} /> : null}
      </InteractionPropPanel>
    </>
  );
}
