// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { foldCase } from '@inkeep/openknowledge-core/case-fold';
import { parseCloudPageLink } from '@inkeep/openknowledge-core/cloud-desktop-link';
import { isExcalidrawDocFile } from '@inkeep/openknowledge-core/constants/upload';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { resolveLinkPath } from '@inkeep/openknowledge-core/link-resolution';
import { knownRows } from '@inkeep/openknowledge-core/public-api';
import type { ForwardLinkAssetReference } from '@inkeep/openknowledge-core/schemas/api';
import { decodeHrefAnchor } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { plural, t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { type QueryKey, useQuery } from '@tanstack/react-query';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  File,
  Folder,
  Image as ImageIcon,
  TriangleAlert,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { renderFilePath } from '@/components/entity-name';
import { useLinkedFilePath } from '@/components/linked-document-path';
import { usePageList } from '@/components/PageListContext';
import { isKnownPageOrTextPath } from '@/components/page-membership';
import { BareButton } from '@/components/ui/bare-button';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import { Separator } from '@/components/ui/base-separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  Panel,
  PanelBody,
  PanelCount,
  PanelEmpty,
  PanelError,
  PanelTitle,
} from '@/components/ui/panel';
import { Spinner } from '@/components/ui/spinner';
import { emitLintNav, type LintNavDetail } from '@/editor/lint-nav';
import { rememberPendingSourceNavigation } from '@/editor/source-editor-navigation';
import { typeIntoPageBeingMade } from '@/editor/type-into-page-being-made';
import { pageHistory, routeHref } from '@/lib/app-route';
import { isDesktopPage } from '@/lib/brain-capabilities';
import {
  getBrainScopeGeneration,
  getBrainScopeLeaveCount,
  getBrainScopeSignal,
  registerBrainScopeReset,
} from '@/lib/brain-scope';
import { cloudLoadErrorMessage } from '@/lib/cloud-network-error';
import {
  type AddCreatedPage,
  CreatePageFailure,
  createPagePathFromSeed,
  registerCreatedPage,
  showCreatePageFailure,
  writeInPageCreatedFromLink,
} from '@/lib/create-page';
import { useBrainReadScope } from '@/lib/data/brain-read-scope';
import { backlinksReadOptions, forwardLinksReadOptions } from '@/lib/data/graph-reads';
import { heldReadFailure, queryClient } from '@/lib/data/query-client';
import { hashFromDocPath, hashFromFolderPath } from '@/lib/doc-hash';
import { missingTargetDialogSeed } from '@/lib/doc-paths';
import { dispatchExternalLinkClick, isPageSchemeAddress } from '@/lib/external-link';
import { isAllowedExternalLink } from '@/lib/link-hand-off';
import { isLinkIndexBuilding } from '@/lib/link-index-building';
import { isShownBrainFileAddress } from '@/lib/own-link-hand-off';
import { pageEvent } from '@/lib/page-event';
import { renderOnLocaleChange } from '@/lib/render-localized-message';
import type { NoticeGroup } from '@/lib/toast';
import { UNCONFIRMED_CHANGES } from '@/lib/unconfirmed-change-toast';
import { cn } from '@/lib/utils';

const INITIAL_VISIBLE = 5;
const COLLAPSE_AT = INITIAL_VISIBLE + 2;

function visibleRows<T>(rows: readonly T[], expanded: boolean): readonly T[] {
  return expanded || rows.length < COLLAPSE_AT ? rows : rows.slice(0, INITIAL_VISIBLE);
}

function compactDocPath(documentPath: string): string {
  const segments = documentPath.split('/');
  if (segments.length <= 2) return documentPath;
  return `…/${segments.slice(-2).join('/')}`;
}

function SectionTrigger({
  title,
  count,
  isLoading,
}: {
  title: string;
  count: number | null;
  isLoading: boolean;
}) {
  return (
    <CollapsibleTrigger className="group flex w-full cursor-pointer items-center px-5 py-3 text-left transition-colors hover:bg-muted/40">
      <span className="flex items-center gap-2.5">
        <ChevronDown className="size-3.5 -rotate-90 text-muted-foreground transition-transform group-data-[panel-open]:rotate-0" />
        <PanelTitle>{title}</PanelTitle>
        {!isLoading && count !== null && <PanelCount>{count}</PanelCount>}
      </span>
    </CollapsibleTrigger>
  );
}

function ListingFailedNotice({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2 px-3">
      <PanelError>{message}</PanelError>
      <Button variant="outline" size="xs" onClick={onRetry}>
        <Trans>Try again</Trans>
      </Button>
    </div>
  );
}

function ShowMoreButton({
  total,
  expanded,
  onToggle,
}: {
  total: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  if (total < COLLAPSE_AT) return null;
  const hidden = total - INITIAL_VISIBLE;
  return (
    <Button
      variant="link-muted"
      size="xs"
      aria-expanded={expanded}
      className="mt-1 px-3"
      onClick={onToggle}
    >
      {expanded ? <ChevronDown /> : <ChevronRight />}
      <span>{expanded ? <Trans>Show fewer</Trans> : <Trans>Show {hidden} more</Trans>}</span>
    </Button>
  );
}

interface LinkRowProps {
  icon: ReactNode;
  iconColorClass?: string;
  rowTooltip?: string;
  title: string;
  path?: string;
  anchor?: string | null;
  titleHover?: string;
  ariaLabel?: string;
  href?: string;
  external?: boolean;
  opensLocally?: boolean;
  busy?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  trailing?: ReactNode;
}

function LinkRow({
  icon,
  iconColorClass,
  rowTooltip,
  title,
  path,
  anchor,
  titleHover,
  ariaLabel,
  href,
  external,
  opensLocally = false,
  busy,
  disabled,
  onClick,
  trailing,
}: LinkRowProps) {
  const showPath = path !== undefined && path !== title;
  const iconNode = (
    <span className={cn('mt-0.5 shrink-0', iconColorClass ?? 'text-muted-foreground')}>{icon}</span>
  );

  const overlayClassName =
    'block w-full truncate text-left font-medium text-foreground no-underline outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-ring';
  const primaryInteractive = href ? (
    <a
      href={href}
      target={external ? '_blank' : undefined}
      rel={external ? 'noopener noreferrer' : undefined}
      aria-label={ariaLabel}
      translate="no"
      title={titleHover}
      onClick={
        external
          ? (event) => {
              if (parseCloudPageLink(href) !== null && !isShownBrainFileAddress(href))
                dispatchExternalLinkClick(event, href, true);
            }
          : (event) => {
              if (
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey
              )
                return;
              onClick?.();
            }
      }
      className={overlayClassName}
    >
      {title}
      {external ? (
        <span translate="yes" className="sr-only">
          {' '}
          {opensLocally ? (
            <Trans>(opens in its default app or shows it in its folder)</Trans>
          ) : (
            <Trans>(opens in a new tab or window)</Trans>
          )}
        </span>
      ) : null}
    </a>
  ) : (
    <BareButton
      aria-label={ariaLabel}
      aria-busy={busy}
      translate="no"
      title={titleHover}
      disabled={disabled}
      focusableWhenDisabled={busy}
      onClick={onClick}
      className={cn(
        overlayClassName,
        'focus-visible:ring-0 data-disabled:cursor-not-allowed data-disabled:opacity-60',
      )}
    >
      {title}
    </BareButton>
  );

  const row = (
    <div className="group relative flex items-start gap-2.5 rounded-md px-3 py-2.5 transition-colors hover:bg-muted/80">
      <div className="mt-px flex items-center">{iconNode}</div>
      <div className="min-w-0 flex-1 space-y-0.5 text-1sm">
        {primaryInteractive}
        {showPath ? (
          <div translate="no" className="truncate font-mono text-xs text-muted-foreground">
            {path}
            {anchor ? <span className="ml-1">· #{decodeHrefAnchor(anchor)}</span> : null}
          </div>
        ) : null}
      </div>
      {trailing ? <div className="mt-0.5 flex shrink-0 items-center">{trailing}</div> : null}
    </div>
  );

  if (rowTooltip) {
    return (
      <Tooltip>
        <TooltipTrigger render={row} />
        <TooltipContent side="top">{rowTooltip}</TooltipContent>
      </Tooltip>
    );
  }
  return row;
}

function BacklinksSection({
  documentPath,
  onScreen,
  onDestinationRequested,
}: {
  documentPath: string;
  onScreen: boolean;
  onDestinationRequested?: (documentPath: string) => void;
}) {
  const { t } = useLingui();
  const {
    pages,
    documentIndex,
    filePaths,
    assetPaths,
    loading,
    error: pageListError,
    refetch: refetchListing,
  } = usePageList();
  const known = isKnownPageOrTextPath({ pages, filePaths, assetPaths }, documentPath);
  const linkedPath = useLinkedFilePath(documentPath, { documentIndex, assetPaths });
  const scope = useBrainReadScope();
  const linksRead = backlinksReadOptions(scope, linkedPath ?? '');
  const read = useQuery(
    {
      ...linksRead,
      refetchInterval: onScreen ? linksRead.refetchInterval : false,
      enabled: !loading && known && linkedPath !== undefined,
    },
    queryClient,
  );
  const { data } = read;
  const failure = heldReadFailure(read, linksRead.queryKey);
  const listingError = linkedPath === undefined ? pageListError : null;
  const isLoading =
    (read.isLoading && failure === undefined) ||
    (known && linkedPath === undefined && listingError === null);
  const building = isLinkIndexBuilding(failure);
  const backlinks = data?.items ?? [];
  const isUnresolvable = !loading && pageListError === null && !known && data !== undefined;
  const [expanded, setExpanded] = useState(false);
  const [prevPath, setPrevPath] = useState(documentPath);
  if (prevPath !== documentPath) {
    setPrevPath(documentPath);
    setExpanded(false);
  }
  const visible = visibleRows(backlinks, expanded);

  return (
    <Collapsible defaultOpen>
      <SectionTrigger
        title={t`Backlinks`}
        count={
          listingError !== null || failure !== undefined || isUnresolvable ? null : backlinks.length
        }
        isLoading={isLoading}
      />
      <CollapsibleContent>
        <div className="px-2 pb-3" aria-busy={isLoading}>
          {listingError !== null ? (
            <ListingFailedNotice message={listingError} onRetry={() => void refetchListing()} />
          ) : isUnresolvable ? (
            <div className="px-3">
              <PanelEmpty role="status">
                <Trans>This page is no longer at this path.</Trans>
              </PanelEmpty>
            </div>
          ) : building ? (
            <div className="px-3">
              <PanelEmpty role="status" className="flex items-center gap-2">
                <Spinner aria-hidden="true" className="size-3.5" />
                <Trans>Preparing links</Trans>
              </PanelEmpty>
            </div>
          ) : failure !== undefined ? (
            <div className="px-3">
              <PanelError>{cloudLoadErrorMessage(failure, t`Failed to load backlinks`)}</PanelError>
            </div>
          ) : backlinks.length === 0 && !isLoading ? (
            <div className="px-3">
              <PanelEmpty>
                <Trans>No pages link here yet.</Trans>
              </PanelEmpty>
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1">
                {visible.map((backlink) => {
                  const backlinkPath = DocumentPathSchema.parse(backlink.path);
                  const backlinkDocumentPath = documentIndex.listedPath(backlinkPath);
                  return (
                    <LinkRow
                      key={backlink.id}
                      icon={<File className="size-3.5" />}
                      title={backlink.title}
                      path={compactDocPath(backlink.path)}
                      titleHover={backlink.path}
                      anchor={backlink.anchor}
                      href={routeHref(hashFromDocPath(backlinkPath))}
                      onClick={() => {
                        if (backlinkDocumentPath !== undefined)
                          onDestinationRequested?.(backlinkDocumentPath);
                      }}
                    />
                  );
                })}
              </div>
              <ShowMoreButton
                total={backlinks.length}
                expanded={expanded}
                onToggle={() => setExpanded((prev) => !prev)}
              />
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

let pendingTargets: ReadonlySet<string> = new Set();
const targetsChanged = pageEvent('openknowledge:pending-link-targets');

registerBrainScopeReset(() => {
  pendingTargets = new Set();
  targetsChanged.emit();
});

const LINK_CREATE_FAILURES: NoticeGroup = {
  kind: 'link-create-failed',
  summary: (count) =>
    renderOnLocaleChange(
      () =>
        t`${plural(count, { one: "# file change couldn't be made", other: "# file changes couldn't be made" })}`,
    ),
};

function untilLinksRefresh(queryKey: QueryKey) {
  const cache = queryClient.getQueryCache();
  const links = cache.find({ queryKey, exact: true });
  if (!links?.isActive()) return;
  const signal = getBrainScopeSignal();
  const updates = links.state.dataUpdateCount;
  return new Promise<void>((resolve) => {
    function finish() {
      stop();
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const stop = cache.subscribe((event) => {
      if (event.query !== links) return;
      if (event.type === 'removed' || !links.isActive() || links.state.dataUpdateCount !== updates)
        finish();
    });
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function createMissingPage(
  path: string,
  target: string,
  queryKey: QueryKey,
  addPage: AddCreatedPage,
  onCreated: (path: DocumentPath, generation: number) => void,
) {
  const generation = getBrainScopeGeneration();
  pendingTargets = new Set(pendingTargets).add(target);
  targetsChanged.emit();
  try {
    const result = await typeIntoPageBeingMade({ path });
    if (generation !== getBrainScopeGeneration()) return;
    if (!result.ok) throw new CreatePageFailure(result.error);
    registerCreatedPage(result.path, addPage);
    onCreated(result.path, generation);
    await untilLinksRefresh(queryKey);
  } catch (err) {
    if (generation !== getBrainScopeGeneration()) return;
    showCreatePageFailure(err, {
      scope: 'brain',
      description: renderFilePath(path),
      group:
        err instanceof CreatePageFailure && err.error.kind === 'unconfirmed'
          ? UNCONFIRMED_CHANGES
          : LINK_CREATE_FAILURES,
    });
  } finally {
    if (generation === getBrainScopeGeneration()) {
      const remaining = new Set(pendingTargets);
      remaining.delete(target);
      pendingTargets = remaining;
      targetsChanged.emit();
    }
  }
}

function ForwardLinksSection({
  documentPath,
  onScreen,
  beginNavigation,
  onDestinationRequested,
}: {
  documentPath: string;
  onScreen: boolean;
  beginNavigation: () => () => boolean;
  onDestinationRequested?: (documentPath: string) => void;
}) {
  const { t } = useLingui();
  const {
    addPage,
    links: listedLinks,
    pages,
    documentIndex,
    filePaths,
    assetPaths,
    loading: pagesLoading,
    error: pageListError,
    refetch: refetchListing,
  } = usePageList();
  const known = isKnownPageOrTextPath({ pages, filePaths, assetPaths }, documentPath);
  const linkedPath = useLinkedFilePath(documentPath, { documentIndex, assetPaths });
  const scope = useBrainReadScope();
  const linksRead = forwardLinksReadOptions(scope, linkedPath ?? '');
  const read = useQuery(
    {
      ...linksRead,
      refetchInterval: onScreen ? linksRead.refetchInterval : false,
      enabled: !pagesLoading && known && linkedPath !== undefined,
    },
    queryClient,
  );
  const { data } = read;
  const failure = heldReadFailure(read, linksRead.queryKey);
  const listingError = linkedPath === undefined ? pageListError : null;
  const isLoading =
    (read.isLoading && failure === undefined) ||
    (known && linkedPath === undefined && listingError === null);
  const building = isLinkIndexBuilding(failure);
  const items = data?.items ?? [];
  const links = knownRows(items);
  const hasOnlyUnsupportedLinks = items.length > 0 && links.length === 0;
  const isUnresolvable = !pagesLoading && pageListError === null && !known && data !== undefined;
  const creating = useSyncExternalStore(targetsChanged.subscribe, () => pendingTargets);
  const [expanded, setExpanded] = useState(false);
  const [prevPath, setPrevPath] = useState(documentPath);
  if (prevPath !== documentPath) {
    setPrevPath(documentPath);
    setExpanded(false);
  }
  const visible = visibleRows(links, expanded);

  function handleCreatePage(path: string, target: string) {
    if (pendingTargets.has(target)) return;
    const stillRequested = beginNavigation();
    void createMissingPage(path, target, linksRead.queryKey, addPage, (createdPath, generation) => {
      if (stillRequested() && writeInPageCreatedFromLink(createdPath, generation)) {
        onDestinationRequested?.(createdPath);
      }
    });
  }

  function renderRow(link: (typeof links)[number]) {
    if (link.kind === 'external') {
      const titleIsUrl = link.title === link.url;
      if (!isAllowedExternalLink(link.url) && !isPageSchemeAddress(link.url)) {
        return (
          <LinkRow
            key={`ext:${link.url}`}
            icon={<ArrowUpRight className="size-3.5" />}
            title={link.title}
            path={titleIsUrl ? undefined : link.url}
            titleHover={link.url}
            disabled
          />
        );
      }
      const opensLocally = isShownBrainFileAddress(link.url);
      return (
        <LinkRow
          key={`ext:${link.url}`}
          icon={<ArrowUpRight className="size-3.5" />}
          rowTooltip={
            opensLocally
              ? t`Opens in its default app or shows it in its folder`
              : t`Opens in a new tab or window`
          }
          title={link.title}
          path={titleIsUrl ? undefined : link.url}
          titleHover={link.url}
          href={link.url}
          external
          opensLocally={opensLocally}
        />
      );
    }

    const path = compactDocPath(link.target);

    if (link.kind === 'folder') {
      const linkTitle = compactDocPath(link.path);
      return (
        <LinkRow
          key={`folder:${link.target}`}
          icon={<Folder className="size-3.5" />}
          iconColorClass="text-info"
          ariaLabel={t`Folder target: ${linkTitle}. Click to open the overview.`}
          title={linkTitle}
          titleHover={link.path}
          href={routeHref(hashFromFolderPath(link.path))}
          onClick={() => onDestinationRequested?.(link.path)}
        />
      );
    }

    const key = `doc:${link.target}:${link.anchor ?? ''}`;

    if (link.kind === 'missing_document' && isExcalidrawDocFile(link.target)) {
      const linkTitle = path;
      return (
        <LinkRow
          key={key}
          icon={<TriangleAlert className="size-3.5" />}
          iconColorClass="text-warning"
          rowTooltip={t`Missing board`}
          ariaLabel={t`Missing board: ${linkTitle}.`}
          title={linkTitle}
          path={path}
          titleHover={link.target}
          anchor={link.anchor}
          disabled
        />
      );
    }

    if (link.kind === 'missing_document') {
      const linkTitle = path;
      const requestedPath = createPagePathFromSeed(missingTargetDialogSeed(link.target));
      const resolved = resolveLinkPath(
        {
          linkTarget: (at) => {
            const link = listedLinks.get(at);
            return link?.targetKind === 'folder' && !link.broken ? link.target : undefined;
          },
          exists: () => true,
        },
        requestedPath,
        { final: 'nofollow' },
      );
      const target = foldCase(
        resolved.kind === 'resolved' ? resolved.path : requestedPath,
      ).normalize('NFC');
      const pending = creating.has(target);
      return (
        <LinkRow
          key={key}
          icon={pending ? <Spinner className="size-3.5" /> : <TriangleAlert className="size-3.5" />}
          iconColorClass={pending ? undefined : 'text-warning'}
          busy={pending}
          rowTooltip={pending ? t`Creating page` : t`Missing page — click to create`}
          ariaLabel={
            pending
              ? t`Creating page: ${linkTitle}.`
              : t`Missing page: ${linkTitle}. Click to create.`
          }
          title={linkTitle}
          path={path}
          titleHover={link.target}
          anchor={link.anchor}
          disabled={pending || pagesLoading}
          onClick={() => handleCreatePage(requestedPath, target)}
        />
      );
    }

    const linkedPath = DocumentPathSchema.parse(link.path);
    const linkedDocumentPath = documentIndex.listedPath(linkedPath);
    return (
      <LinkRow
        key={key}
        icon={<File className="size-3.5" />}
        title={link.title === link.target ? compactDocPath(link.path) : link.title}
        path={compactDocPath(link.path)}
        titleHover={link.path}
        anchor={link.anchor}
        href={routeHref(hashFromDocPath(linkedPath, link.anchor && decodeHrefAnchor(link.anchor)))}
        onClick={() => {
          if (linkedDocumentPath !== undefined) onDestinationRequested?.(linkedDocumentPath);
        }}
      />
    );
  }

  return (
    <Collapsible defaultOpen>
      <SectionTrigger
        title={t`Outgoing`}
        count={
          listingError !== null ||
          failure !== undefined ||
          isUnresolvable ||
          hasOnlyUnsupportedLinks
            ? null
            : links.length
        }
        isLoading={isLoading}
      />
      <CollapsibleContent>
        <div className="px-2 pb-3" aria-busy={isLoading}>
          {listingError !== null ? (
            <ListingFailedNotice message={listingError} onRetry={() => void refetchListing()} />
          ) : isUnresolvable ? (
            <div className="px-3">
              <PanelEmpty role="status">
                <Trans>This page is no longer at this path.</Trans>
              </PanelEmpty>
            </div>
          ) : building ? (
            <div className="px-3">
              <PanelEmpty role="status" className="flex items-center gap-2">
                <Spinner aria-hidden="true" className="size-3.5" />
                <Trans>Preparing links</Trans>
              </PanelEmpty>
            </div>
          ) : failure !== undefined ? (
            <div className="px-3">
              <PanelError>
                {cloudLoadErrorMessage(failure, t`Failed to load outgoing links`)}
              </PanelError>
            </div>
          ) : links.length === 0 && !isLoading ? (
            <div className="px-3">
              {hasOnlyUnsupportedLinks ? (
                <UnsupportedLinks />
              ) : (
                <PanelEmpty>
                  <Trans>This page doesn't link to anything yet.</Trans>
                </PanelEmpty>
              )}
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1">{visible.map(renderRow)}</div>
              <ShowMoreButton
                total={links.length}
                expanded={expanded}
                onToggle={() => setExpanded((prev) => !prev)}
              />
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function UnsupportedLinks() {
  const { t } = useLingui();
  return (
    <PanelEmpty>
      {isDesktopPage()
        ? t`This version of OpenKnowledge can't show these links. Update the app, then try again.`
        : t`This version of OpenKnowledge can't show these links. Reload the page to get the latest version.`}
    </PanelEmpty>
  );
}

function LocalFilesSection({
  documentPath,
  onScreen,
  onReferenceRequested,
  onDestinationComplete,
}: {
  documentPath: string;
  onScreen: boolean;
  onReferenceRequested: () => void;
  onDestinationComplete?: (target?: HTMLElement) => void;
}) {
  const { t } = useLingui();
  const {
    pages,
    documentIndex,
    filePaths,
    assetPaths,
    loading: pagesLoading,
    error: pageListError,
    refetch: refetchListing,
  } = usePageList();
  const known = isKnownPageOrTextPath({ pages, filePaths, assetPaths }, documentPath);
  const linkedPath = useLinkedFilePath(documentPath, { documentIndex, assetPaths });
  const scope = useBrainReadScope();
  const linksRead = forwardLinksReadOptions(scope, linkedPath ?? '');
  const read = useQuery(
    {
      ...linksRead,
      refetchInterval: onScreen ? linksRead.refetchInterval : false,
      enabled: !pagesLoading && known && linkedPath !== undefined,
    },
    queryClient,
  );
  const { data } = read;
  const failure = heldReadFailure(read, linksRead.queryKey);
  const listingError = linkedPath === undefined ? pageListError : null;
  const isLoading =
    (read.isLoading && failure === undefined) ||
    (known && linkedPath === undefined && listingError === null);
  const building = isLinkIndexBuilding(failure);
  const isUnresolvable = !pagesLoading && pageListError === null && !known && data !== undefined;
  const [expanded, setExpanded] = useState(false);
  const [prevPath, setPrevPath] = useState(documentPath);
  if (prevPath !== documentPath) {
    setPrevPath(documentPath);
    setExpanded(false);
  }
  const assets = data?.assets;
  const supported = knownRows(assets ?? []);
  const hasOnlyUnsupportedAssets =
    assets !== undefined && assets.length > 0 && supported.length === 0;
  const rows = supported.flatMap((asset) =>
    asset.references.map((reference) => ({ asset, reference })),
  );
  const visible = visibleRows(rows, expanded);

  function navigateToReference(reference: ForwardLinkAssetReference): void {
    onReferenceRequested();
    const detail: LintNavDetail = {
      documentPath,
      line: reference.line + 1,
      column: reference.column + 1,
      onNavigated: onDestinationComplete,
    };
    rememberPendingSourceNavigation(documentPath, { kind: 'lint', detail });
    emitLintNav(detail);
  }

  function renderAssetRow({
    asset,
    reference,
  }: {
    asset: (typeof supported)[number];
    reference: ForwardLinkAssetReference;
  }) {
    const isImage = reference.role === 'image';
    const exists = asset.kind === 'resolved' || asset.kind === 'untracked';
    const identity = exists ? asset.path : asset.target;
    const excluded = !exists && asset.reason === 'excluded';
    const missing = asset.kind === 'missing';
    const statusWord = excluded ? t`Excluded` : missing ? t`Missing` : t`Unresolvable`;
    const line = reference.line + 1;
    const ariaLabel = exists
      ? isImage
        ? t`Image ${identity}, line ${line}. Go to reference.`
        : t`File ${identity}, line ${line}. Go to reference.`
      : excluded
        ? isImage
          ? t`Excluded image ${identity}, line ${line}. Go to reference.`
          : t`Excluded file ${identity}, line ${line}. Go to reference.`
        : missing
          ? isImage
            ? t`Missing image ${identity}, line ${line}. Go to reference.`
            : t`Missing file ${identity}, line ${line}. Go to reference.`
          : isImage
            ? t`Unresolvable image ${identity}, line ${line}. Go to reference.`
            : t`Unresolvable file ${identity}, line ${line}. Go to reference.`;
    return (
      <LinkRow
        key={`asset:${asset.kind}:${asset.target}:${reference.line}:${reference.column}`}
        icon={isImage ? <ImageIcon className="size-3.5" /> : <File className="size-3.5" />}
        iconColorClass={exists ? undefined : 'text-warning'}
        title={compactDocPath(identity)}
        titleHover={identity}
        ariaLabel={ariaLabel}
        trailing={
          exists ? undefined : (
            <Badge variant="outline" className="font-normal text-muted-foreground">
              {statusWord}
            </Badge>
          )
        }
        onClick={() => navigateToReference(reference)}
      />
    );
  }

  return (
    <Collapsible defaultOpen>
      <SectionTrigger
        title={t`Assets`}
        count={
          listingError !== null ||
          failure !== undefined ||
          isUnresolvable ||
          hasOnlyUnsupportedAssets
            ? null
            : rows.length
        }
        isLoading={isLoading}
      />
      <CollapsibleContent>
        <div className="px-2 pb-3" aria-busy={isLoading}>
          {listingError !== null ? (
            <ListingFailedNotice message={listingError} onRetry={() => void refetchListing()} />
          ) : isUnresolvable ? (
            <div className="px-3">
              <PanelEmpty role="status">
                <Trans>This page is no longer at this path.</Trans>
              </PanelEmpty>
            </div>
          ) : building ? (
            <div className="px-3">
              <PanelEmpty role="status" className="flex items-center gap-2">
                <Spinner aria-hidden="true" className="size-3.5" />
                <Trans>Preparing links</Trans>
              </PanelEmpty>
            </div>
          ) : failure !== undefined ? (
            <div className="px-3">
              <PanelError>{cloudLoadErrorMessage(failure, t`Failed to load assets`)}</PanelError>
            </div>
          ) : assets === undefined && !isLoading ? (
            <div className="px-3">
              <PanelEmpty>
                <Trans>Asset details aren't available yet.</Trans>
              </PanelEmpty>
            </div>
          ) : rows.length === 0 && !isLoading ? (
            <div className="px-3">
              {hasOnlyUnsupportedAssets ? (
                <UnsupportedLinks />
              ) : (
                <PanelEmpty>
                  <Trans>This page references no assets.</Trans>
                </PanelEmpty>
              )}
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1">{visible.map(renderAssetRow)}</div>
              <ShowMoreButton
                total={rows.length}
                expanded={expanded}
                onToggle={() => setExpanded((prev) => !prev)}
              />
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function LinksPanel({
  documentPath,
  className = '',
  onScreen = true,
  onCreateStarted,
  onDestinationRequested,
  onDestinationComplete,
}: {
  documentPath: string;
  className?: string;
  onScreen?: boolean;
  onCreateStarted?: () => void;
  onDestinationRequested?: (documentPath: string) => void;
  onDestinationComplete?: (target?: HTMLElement) => void;
}) {
  const panel = useRef<{ documentPath: string; choice: number } | null>(null);
  useLayoutEffect(() => {
    panel.current = onScreen ? { documentPath, choice: 0 } : null;
    return () => {
      panel.current = null;
    };
  }, [documentPath, onScreen]);

  function abandonCreateDestination() {
    if (panel.current) panel.current.choice += 1;
  }

  function beginNavigation() {
    onCreateStarted?.();
    abandonCreateDestination();
    const source = panel.current;
    const choice = source?.choice;
    const entry = pageHistory.location;
    const address = window.location.href;
    const leaves = getBrainScopeLeaveCount();
    return () =>
      source !== null &&
      panel.current === source &&
      source.choice === choice &&
      pageHistory.location === entry &&
      window.location.href === address &&
      getBrainScopeLeaveCount() === leaves;
  }

  function requestDestination(path: string) {
    abandonCreateDestination();
    onDestinationRequested?.(path);
  }

  return (
    <Panel className={className}>
      <PanelBody className="px-0 py-0">
        <ForwardLinksSection
          documentPath={documentPath}
          onScreen={onScreen}
          beginNavigation={beginNavigation}
          onDestinationRequested={requestDestination}
        />
        <Separator />
        <LocalFilesSection
          documentPath={documentPath}
          onScreen={onScreen}
          onReferenceRequested={abandonCreateDestination}
          onDestinationComplete={onDestinationComplete}
        />
        <Separator />
        <BacklinksSection
          documentPath={documentPath}
          onScreen={onScreen}
          onDestinationRequested={requestDestination}
        />
      </PanelBody>
    </Panel>
  );
}
