import { docExtensionOf } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { newPagePath } from '@inkeep/openknowledge-core/document-path';
import { useLingui } from '@lingui/react/macro';
import { FilePlus2, Link } from 'lucide-react';
import { viewerExtensionOfPath } from '@/lib/asset-view';
import { pageLabelOf } from '@/lib/listed-entry';
import type { WikiLinkSuggestionItem } from '../extensions/wiki-link-suggestion';
import { getFileIcon } from '../registry/file-icons';
import { MAX_SUGGESTIONS, SuggestionList } from '../suggestion-menu/SuggestionList';
import type { SuggestionMenuProps } from '../suggestion-menu/suggestion-menu';
import { parseQuery } from './wiki-link-query';

type PageSuggestion = Extract<WikiLinkSuggestionItem, { kind: 'page' }>;
type TargetSuggestion = Exclude<WikiLinkSuggestionItem, { kind: 'anchor' }>;

function iconOf(item: TargetSuggestion) {
  if (item.kind === 'create') return FilePlus2;
  if (item.kind === 'link') return Link;
  const assetExt = item.kind === 'asset' ? viewerExtensionOfPath(item.path) : undefined;
  return getFileIcon({ kind: item.kind, assetExt });
}

function sharedPageTitles(items: readonly WikiLinkSuggestionItem[]): ReadonlySet<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const item of items) {
    if (item.kind !== 'page') continue;
    if (seen.has(item.title)) shared.add(item.title);
    seen.add(item.title);
  }
  return shared;
}

function pageDetail(item: PageSuggestion, sharedTitles: ReadonlySet<string>): string | null {
  if (sharedTitles.has(item.title)) return item.documentPath;
  const label = pageLabelOf(item.documentPath);
  return item.title === label ? null : label;
}

function detailOf(item: TargetSuggestion, sharedTitles: ReadonlySet<string>): string | null {
  switch (item.kind) {
    case 'page':
      return pageDetail(item, sharedTitles);
    case 'asset':
      return item.path;
    case 'create':
      return docExtensionOf(item.documentPath) ? item.documentPath : newPagePath(item.documentPath);
    case 'link':
      return null;
  }
}

function SuggestionRow({
  item,
  sharedTitles,
}: {
  item: WikiLinkSuggestionItem;
  sharedTitles: ReadonlySet<string>;
}) {
  if (item.kind === 'anchor') {
    return (
      <>
        <span
          className="shrink-0 font-mono text-[10px] text-muted-foreground"
          style={{ paddingInlineStart: `${(item.level - 1) * 10}px` }}
        >
          H{item.level}
        </span>
        <span translate="no" className="truncate font-medium">
          {item.text}
        </span>
      </>
    );
  }
  const Icon = iconOf(item);
  const detail = detailOf(item, sharedTitles);
  return (
    <>
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span
          translate={item.kind === 'create' || item.kind === 'link' ? undefined : 'no'}
          className="truncate font-medium"
        >
          {item.kind === 'create' || item.kind === 'link' ? item.actionLabel : item.title}
        </span>
        {detail !== null && (
          <span translate="no" className="line-clamp-2 break-all text-xs text-muted-foreground">
            {detail}
          </span>
        )}
      </span>
    </>
  );
}

export function WikiLinkSuggestionMenu({
  items,
  query,
  loading,
  notice,
  ...list
}: SuggestionMenuProps<WikiLinkSuggestionItem>) {
  const { t } = useLingui();
  const { mode, pageTarget, anchorQuery } = parseQuery(query);
  const listsHeadings = mode === 'anchor';

  function status() {
    if (notice !== undefined) return notice;
    if (loading) {
      return listsHeadings ? t`Loading headings for ${pageTarget}` : t`Loading pages`;
    }
    if (items.length > 0) return null;
    const trimmedAnchorQuery = anchorQuery.trim();
    const trimmedQuery = query.trim();
    if (listsHeadings) {
      if (trimmedAnchorQuery) return t`No headings match "${trimmedAnchorQuery}"`;
      return pageTarget ? t`No headings in ${pageTarget}` : t`No headings yet.`;
    }
    return trimmedQuery ? t`No pages found for "${trimmedQuery}"` : t`No pages found`;
  }

  const matches = items.filter((item) => item.kind !== 'create' && item.kind !== 'link');
  const sharedTitles = sharedPageTitles(matches);
  return (
    <SuggestionList
      {...list}
      items={items}
      label={listsHeadings ? t`Heading suggestions` : t`Wiki link suggestions`}
      status={status()}
      heading={
        listsHeadings &&
        pageTarget && (
          <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {pageTarget}
          </div>
        )
      }
      renderItem={(item) => <SuggestionRow item={item} sharedTitles={sharedTitles} />}
      footer={
        matches.length >= MAX_SUGGESTIONS && (
          <div className="mt-1 border-t border-border px-2 py-1.5 text-xs text-muted-foreground">
            {listsHeadings
              ? t`Showing top ${items.length} headings — keep typing to narrow`
              : t`Showing top ${matches.length} matches — keep typing to narrow`}
          </div>
        )
      }
    />
  );
}
