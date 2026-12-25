import { useActivityClock } from '@/lib/acp/activity-clock';
import { timeBefore } from '@/lib/time-display';
// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  File,
  Folder,
  FolderOpen,
  Link2,
  Link2Off,
  Plus,
} from 'lucide-react';
import { useState } from 'react';
import { FileEntryIcon } from '@/components/file-entry-icon';
import { fileStatusCopy, isReportableFileStatus } from '@/components/file-status-copy';
import { withPendingUploadRows } from '@/components/file-tree-pending-uploads';
import { type FileRowStatus, fileStatusesByTreePath } from '@/components/file-tree-status';
import type { FileTreeLink } from '@/components/file-tree-utils';
import {
  buildFolderOverviewData,
  entryTarget,
  type FolderOverviewEntry,
  foldersFirst,
  listedFolderFiles,
} from '@/components/folder-overview-data';
import { NewItemDialog } from '@/components/NewItemDialog';
import { usePageList } from '@/components/PageListContext';
import { usePendingUploadSources } from '@/components/pending-upload-sources';
import { Button } from '@/components/ui/base-button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useDocumentAccess } from '@/editor/document-access';
import { routeHref } from '@/lib/app-route';
import { hashFromAssetPath, hashFromDocOrArtifactName, hashFromFolderPath } from '@/lib/doc-hash';
import { showEditAccessRefusal } from '@/lib/edit-access-refusal';
import { refuseOverStorageLimit } from '@/lib/storage-limit-capability';
import { compareTimes } from '@/lib/time';
import { useUploadLimits } from '@/lib/upload-limits-store';
import { useSettingValue } from '@/settings/root/use-setting';

type SortKey = 'name' | 'modified';
type SortDir = 'asc' | 'desc';

function formatRelativeDate(iso: string, locale: string, now: number): string {
  return timeBefore(iso, locale, now, { within: 30 * 24 * 60 * 60 * 1000 }) ?? '—';
}

function sortEntries(
  entries: FolderOverviewEntry[],
  key: SortKey,
  dir: SortDir,
): FolderOverviewEntry[] {
  return [...entries].sort((a, b) => {
    const byKind = foldersFirst(a, b);
    if (byKind !== 0) return byKind;
    let cmp = 0;
    switch (key) {
      case 'name':
        cmp = a.title.localeCompare(b.title) || a.name.localeCompare(b.name);
        break;
      case 'modified': {
        const aM = 'modified' in a ? a.modified : null;
        const bM = 'modified' in b ? b.modified : null;
        cmp = compareTimes(aM, bM);
        break;
      }
    }
    return dir === 'asc' ? cmp : -cmp;
  });
}

function entryHref(entry: FolderOverviewEntry): string | undefined {
  const target = entryTarget(entry);
  switch (target?.kind) {
    case 'folder':
      return routeHref(hashFromFolderPath(target.path));
    case 'file':
      return routeHref(hashFromDocOrArtifactName(target.path));
    case 'asset':
      return routeHref(hashFromAssetPath(target.path));
  }
}

function EntryIcon({ entry }: { entry: FolderOverviewEntry }) {
  switch (entryTarget(entry)?.kind ?? 'file') {
    case 'folder':
      return <Folder className="size-4 shrink-0 text-muted-foreground" />;
    case 'file':
      return <File className="size-4 shrink-0 text-muted-foreground" />;
    case 'asset':
      return (
        <FileEntryIcon
          kind="file"
          path={entry.path}
          bodyIndexed={false}
          showExtensionBadge={false}
          className="size-4 text-muted-foreground"
        />
      );
  }
}

function LinkMark({ link }: { link: FileTreeLink }) {
  const { t } = useLingui();
  const targetPath = escapeNameForDisplay(link.target);
  const Icon = link.broken ? Link2Off : Link2;
  const label = link.unsupported
    ? t`This version of OpenKnowledge can't open this link.`
    : link.broken
      ? t`Broken symlink to ${targetPath}`
      : t`Symlink to ${targetPath}`;
  return (
    <span role="img" aria-label={label} title={label} className="shrink-0 text-muted-foreground">
      <Icon className="size-3.5" />
    </span>
  );
}

function UploadStatusLine({ status }: { status: FileRowStatus }) {
  const { i18n } = useLingui();
  const limits = useUploadLimits();
  const state = status.states.find(isReportableFileStatus);
  if (state === undefined) return null;
  const { title } = fileStatusCopy(state, limits);
  return (
    <span className="truncate text-xs text-muted-foreground">
      {i18n._({ ...title, values: { name: escapeNameForDisplay(status.fileName) } })}
    </span>
  );
}

function SortableHeader({
  label,
  sortKey,
  activeKey,
  activeDir,
  onSort,
}: {
  label: string;
  sortKey: SortKey;
  activeKey: SortKey;
  activeDir: SortDir;
  onSort: (key: SortKey) => void;
}) {
  const isActive = activeKey === sortKey;
  return (
    <Button
      variant="ghost"
      size="sm"
      className="-ml-3 h-8 uppercase font-mono"
      onClick={() => onSort(sortKey)}
    >
      {label}
      {isActive ? (
        activeDir === 'asc' ? (
          <ArrowUp className="ml-1 size-3" />
        ) : (
          <ArrowDown className="ml-1 size-3" />
        )
      ) : (
        <ArrowUpDown className="ml-1 size-3 text-muted-foreground/50" />
      )}
    </Button>
  );
}

const FOLDER_COLUMN_CLASS =
  'mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-8 max-sm:gap-4 max-sm:px-4 max-sm:py-3';

export function FolderOverview({ folderPath }: { folderPath: string }) {
  const { t, i18n } = useLingui();
  const now = useActivityClock();
  const pageList = usePageList();
  const { folderPaths, loading, pages, pageTitles, pageMeta } = pageList;
  const uploads = usePendingUploadSources();
  const showHiddenFiles = useSettingValue('files.showHidden');
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const { canEdit } = useDocumentAccess();
  const [sortKey, setSortKey] = useState<SortKey>('name');
  const [sortDir, setSortDir] = useState<SortDir>('asc');

  if (loading) {
    return (
      <div
        className="flex min-h-0 flex-1 items-start overflow-y-auto subtle-scrollbar"
        role="status"
        aria-busy="true"
        aria-label={t`Loading folder contents`}
      >
        <div className={FOLDER_COLUMN_CLASS}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Skeleton className="size-5 rounded" />
              <Skeleton className="h-7 w-48" />
            </div>
            <Skeleton className="h-9 w-20 rounded-md" />
          </div>
          <div className="rounded-lg border">
            <div className="flex items-center gap-4 border-b px-4 py-3">
              <Skeleton className="h-4 w-16" />
              <div className="ml-auto">
                <Skeleton className="h-4 w-20" />
              </div>
            </div>
            {['a', 'b', 'c', 'd'].map((id) => (
              <div key={id} className="flex items-center gap-3 border-b px-4 py-3 last:border-b-0">
                <Skeleton className="size-4 rounded" />
                <Skeleton className="h-4 w-40" />
                <div className="ml-auto">
                  <Skeleton className="h-4 w-16" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const fileRows = withPendingUploadRows(
    listedFolderFiles(folderPath, pageList, { showHiddenFiles }),
    uploads.statuses,
    uploads.waitingPaths,
    { showHiddenFiles },
    uploads,
  );
  const uploadStatuses = fileStatusesByTreePath(fileRows, {
    daemonStatuses: uploads.statuses,
    waitingPaths: uploads.waitingPaths,
    retryingPaths: uploads.retryingPaths,
  });
  const data = buildFolderOverviewData(folderPath, {
    pages,
    pageTitles,
    pageMeta,
    folderPaths,
    files: fileRows.documents,
    showHiddenFiles,
  });
  const sorted = sortEntries(data.children, sortKey, sortDir);
  const heading = data.title || (folderPath === '' ? t`All files` : data.title);

  function handleSort(key: SortKey) {
    if (key === sortKey) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortKey(key);
      setSortDir('asc');
    }
  }

  return (
    <>
      <div className="flex min-h-0 flex-1 items-start overflow-y-auto subtle-scrollbar">
        <div className={FOLDER_COLUMN_CLASS}>
          <div className="flex flex-col gap-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-center gap-2">
                <FolderOpen className="size-5 text-muted-foreground" />
                <h1 className="text-2xl font-normal tracking-tight">{heading}</h1>
              </div>
              <Button
                onClick={() => {
                  if (!canEdit) showEditAccessRefusal();
                  else if (!refuseOverStorageLimit(['createDocuments'])) setCreateDialogOpen(true);
                }}
              >
                <Plus className="size-4" />
                <Trans>New</Trans>
              </Button>
            </div>
          </div>
          <div className="rounded-lg border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead
                    aria-sort={
                      sortKey === 'name' ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none'
                    }
                  >
                    <SortableHeader
                      label={t`Name`}
                      sortKey="name"
                      activeKey={sortKey}
                      activeDir={sortDir}
                      onSort={handleSort}
                    />
                  </TableHead>
                  <TableHead
                    className="w-32"
                    aria-sort={
                      sortKey === 'modified'
                        ? sortDir === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                  >
                    <SortableHeader
                      label={t`Modified`}
                      sortKey="modified"
                      activeKey={sortKey}
                      activeDir={sortDir}
                      onSort={handleSort}
                    />
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sorted.length ? (
                  sorted.map((entry) => {
                    const uploadStatus =
                      entry.kind === 'asset' ? uploadStatuses.get(entry.treePath) : undefined;
                    return (
                      <TableRow key={entry.kind === 'asset' ? entry.treePath : entry.path}>
                        <TableCell>
                          <a
                            href={entryHref(entry)}
                            className="flex items-center gap-2 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <EntryIcon entry={entry} />
                            <span className="flex min-w-0 flex-col">
                              <span className="truncate">{entry.title}</span>
                              {entry.fileName && (
                                <span className="truncate text-xs text-muted-foreground">
                                  {entry.fileName}
                                </span>
                              )}
                              {uploadStatus && <UploadStatusLine status={uploadStatus} />}
                            </span>
                            {entry.kind === 'link' && <LinkMark link={entry.link} />}
                          </a>
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {'modified' in entry
                            ? formatRelativeDate(entry.modified, i18n.locale, now)
                            : '—'}
                        </TableCell>
                      </TableRow>
                    );
                  })
                ) : (
                  <TableRow>
                    <TableCell colSpan={2} className="h-24 text-center text-muted-foreground">
                      <Trans>This folder is empty.</Trans>
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </div>
      </div>
      <NewItemDialog
        open={createDialogOpen}
        onOpenChange={setCreateDialogOpen}
        kind="file"
        initialDir={folderPath}
        suggestedName="index"
      />
    </>
  );
}
