import { resolveLinkPath } from '@inkeep/openknowledge-core/link-resolution';
import type { DirectoryLexicographicOrder } from '@inkeep/openknowledge-core/namespace/order';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  asTargetNamespace,
  type TargetNamespace,
} from '@inkeep/openknowledge-core/utils/target-namespace';
import { folderIndexPaths } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { pageLabelOf, pageTitleOf } from '@/lib/listed-entry';
import { compareTimes } from '@/lib/time';
import { fileEntryToTreePath } from './file-tree-adapter';
import { compareFileNames } from './file-tree-order';
import {
  type FileEntry,
  type FileTreeLink,
  filterVisibleEntries,
  isAssetEntry,
  isDocumentEntry,
  linkLookup,
  synthesizeFileAssetExt,
} from './file-tree-utils';
import type { ListedLink, PageListContextValue, PageMeta } from './PageListContext';

interface EntryTarget {
  kind: 'folder' | 'file' | 'asset';
  path: string;
}

export type FolderOverviewEntry =
  | { kind: 'folder'; path: string; name: string; title: string; fileName?: string }
  | {
      kind: 'file';
      path: string;
      name: string;
      title: string;
      fileName?: string;
      size: number;
      modified: string;
    }
  | {
      kind: 'asset';
      path: string;
      treePath: string;
      name: string;
      title: string;
      fileName?: never;
      size: number;
      modified: string;
    }
  | {
      kind: 'link';
      path: string;
      name: string;
      title: string;
      fileName?: never;
      link: FileTreeLink;
      opens: EntryTarget | null;
    };

export function entryTarget(entry: FolderOverviewEntry): EntryTarget | null {
  return entry.kind === 'link' ? entry.opens : entry;
}

function foldersFirst(a: FolderOverviewEntry, b: FolderOverviewEntry): number {
  return Number(entryTarget(b)?.kind === 'folder') - Number(entryTarget(a)?.kind === 'folder');
}

interface FolderOverviewData {
  title: string;
  children: FolderOverviewEntry[];
}

function getFolderTitle(
  folderPath: string,
  pages: TargetNamespace<'document'>,
  pageTitles: ReadonlyMap<string, string>,
): string {
  for (const link of folderIndexPaths(folderPath)) {
    const notePath = pages.resolve(link);
    const title = notePath === undefined ? undefined : pageTitles.get(notePath);
    if (title) return title;
  }
  return folderPath.split('/').pop() ?? folderPath;
}

function resolveTitle(
  documentPathOrPath: string,
  leafName: string,
  pageTitles: ReadonlyMap<string, string>,
): string {
  const raw = pageTitles.get(documentPathOrPath);
  if (raw && raw !== documentPathOrPath && raw !== pageLabelOf(documentPathOrPath)) return raw;
  return leafName;
}

function fileNameUnlessTitleShowsIt(
  title: string,
  fileName: string,
  shownName = fileName,
): string | undefined {
  const label = title.toLocaleLowerCase();
  if (label === shownName.toLocaleLowerCase() || label === fileName.toLocaleLowerCase()) {
    return undefined;
  }
  return fileName;
}

function nameInFolder(folderPath: string, path: string): string | null {
  const prefix = folderPath === '' ? '' : `${folderPath}/`;
  if (!path.startsWith(prefix)) return null;
  const name = path.slice(prefix.length);
  return name === '' || name.includes('/') ? null : name;
}

function shownChildren(
  folderPath: string,
  paths: Iterable<string>,
  visibility: { readonly showHiddenFiles: boolean },
) {
  const children = [...paths].flatMap((childPath) => {
    const name = nameInFolder(folderPath, childPath);
    return name === null ? [] : [{ childPath, path: name }];
  });
  return filterVisibleEntries(children, visibility);
}

function linkFileEntry(
  path: string,
  { target, targetKind, broken }: ListedLink,
  linkAt: (path: string) => ListedLink | undefined,
): FileEntry {
  const resolved = resolveLinkPath(
    { linkTarget: (at) => linkAt(at)?.target, exists: () => true },
    path,
  );
  const unsupported = !broken && targetKind === 'unknown';
  const row = {
    path,
    size: 0,
    modified: '',
    targetPath: !broken && !unsupported && resolved.kind === 'resolved' ? resolved.path : null,
    link: { target, broken, unsupported },
  };
  if (targetKind === 'folder') return { kind: 'folder', ...row };
  if (targetKind === 'document') return { kind: 'document', documentPath: path, ...row };
  return { kind: 'asset', assetExt: synthesizeFileAssetExt(path), mediaKind: null, ...row };
}

export function listedFolderFiles(
  folderPath: string,
  listing: Pick<
    PageListContextValue,
    'assetPaths' | 'filePaths' | 'assetSizes' | 'assetModified' | 'uploadStates' | 'links'
  >,
  visibility: { readonly showHiddenFiles: boolean },
): FileEntry[] {
  const files = [...listing.assetPaths, ...listing.filePaths]
    .filter((path) => nameInFolder(folderPath, path) !== null)
    .map((path): FileEntry => {
      const uploadState = listing.uploadStates.get(path);
      return {
        kind: 'asset',
        path,
        assetExt: synthesizeFileAssetExt(path),
        mediaKind: null,
        size: listing.assetSizes.get(path) ?? 0,
        modified: listing.assetModified.get(path) ?? '',
        ...(uploadState === undefined ? {} : { uploadState }),
      };
    });
  const linkAt = linkLookup(listing.links);
  const links = [...listing.links]
    .filter(([path]) => nameInFolder(folderPath, path) !== null)
    .map(([path, link]) => linkFileEntry(path, link, linkAt));
  return filterVisibleEntries([...files, ...links], visibility);
}

export function buildFolderOverviewData(
  folderPath: string,
  options: {
    pages: ReadonlySet<string>;
    pageTitles: ReadonlyMap<string, string>;
    pageMeta: ReadonlyMap<string, PageMeta>;
    folderPaths: ReadonlySet<string>;
    files: readonly FileEntry[];
    showHiddenFiles: boolean;
    sort?: {
      key: 'name' | 'modified';
      direction: 'asc' | 'desc';
      nameOrder: DirectoryLexicographicOrder;
    };
  },
): FolderOverviewData {
  const pages = asTargetNamespace('document', options.pages);

  const folders: FolderOverviewEntry[] = shownChildren(
    folderPath,
    options.folderPaths,
    options,
  ).map(({ childPath: path, path: rel }) => {
    const title = getFolderTitle(path, pages, options.pageTitles);
    return {
      kind: 'folder' as const,
      path,
      name: rel,
      title,
      fileName: fileNameUnlessTitleShowsIt(title, rel),
    };
  });

  const files: FolderOverviewEntry[] = shownChildren(folderPath, pages, options).map(
    ({ childPath: path, path: rel }) => {
      const meta = options.pageMeta.get(path);
      const shownName = pageTitleOf(rel);
      const title = resolveTitle(path, shownName, options.pageTitles);
      return {
        kind: 'file' as const,
        path,
        name: rel,
        title,
        fileName: fileNameUnlessTitleShowsIt(title, rel, shownName),
        size: meta?.size ?? 0,
        modified: meta?.modified ?? '',
      };
    },
  );

  const assetsAndLinks = options.files.flatMap((entry): FolderOverviewEntry[] => {
    const path = isDocumentEntry(entry) ? entry.documentPath : entry.path;
    const name = nameInFolder(folderPath, path);
    if (name === null || pages.has(path)) return [];
    const row = { path, name, title: escapeNameForDisplay(name) };
    if (entry.link) {
      const opens: EntryTarget | null = entry.targetPath
        ? { kind: isDocumentEntry(entry) ? 'file' : entry.kind, path: entry.targetPath }
        : null;
      return [{ kind: 'link', ...row, link: entry.link, opens }];
    }
    if (!isAssetEntry(entry)) return [];
    return [
      {
        kind: 'asset',
        ...row,
        treePath: fileEntryToTreePath(entry),
        size: entry.size,
        modified: entry.modified,
      },
    ];
  });

  const linkPaths = new Set(
    assetsAndLinks.filter(({ kind }) => kind === 'link').map(({ path }) => path),
  );
  const unlinkedFolders = folders.filter(({ path }) => !linkPaths.has(path));

  const { key, direction, nameOrder } = options.sort ?? {
    key: 'name',
    direction: 'asc',
    nameOrder: 'default',
  };
  const order = nameOrder === 'default' ? 'natural' : nameOrder;
  const sign = direction === 'asc' ? 1 : -1;
  const shownName = (entry: FolderOverviewEntry) => (entry.fileName ? entry.title : entry.name);
  const byName = (a: FolderOverviewEntry, b: FolderOverviewEntry) =>
    compareFileNames(shownName(a), shownName(b), order) || compareFileNames(a.name, b.name, order);
  const modifiedOf = (entry: FolderOverviewEntry) => ('modified' in entry ? entry.modified : null);
  const children = [...unlinkedFolders, ...files, ...assetsAndLinks].sort(
    (a, b) =>
      foldersFirst(a, b) ||
      (key === 'modified'
        ? sign * compareTimes(modifiedOf(a), modifiedOf(b)) || byName(a, b)
        : sign * byName(a, b)),
  );

  return {
    title: getFolderTitle(folderPath, pages, options.pageTitles),
    children,
  };
}
