import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  asTargetNamespace,
  type TargetNamespace,
} from '@inkeep/openknowledge-core/utils/target-namespace';
import { folderIndexPaths } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { pageLabelOf, pageTitleOf } from '@/lib/listed-entry';
import { fileEntryToTreePath } from './file-tree-adapter';
import {
  type FileEntry,
  filterVisibleEntries,
  isAssetEntry,
  synthesizeFileAssetExt,
} from './file-tree-utils';
import type { PageListContextValue, PageMeta } from './PageListContext';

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
    };

export function foldersFirst(a: FolderOverviewEntry, b: FolderOverviewEntry): number {
  return Number(b.kind === 'folder') - Number(a.kind === 'folder');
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

export function listedFolderFiles(
  folderPath: string,
  listing: Pick<
    PageListContextValue,
    'assetPaths' | 'filePaths' | 'assetSizes' | 'assetModified' | 'uploadStates'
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
  return filterVisibleEntries(files, visibility);
}

export function buildFolderOverviewData(
  folderPath: string,
  options: {
    pages: ReadonlySet<string>;
    pageTitles: ReadonlyMap<string, string>;
    pageMeta: ReadonlyMap<string, PageMeta>;
    folderPaths: ReadonlySet<string>;
    files: readonly FileEntry[];
  },
): FolderOverviewData {
  const prefix = folderPath === '' ? '' : `${folderPath}/`;
  const pages = asTargetNamespace('document', options.pages);

  const folders: FolderOverviewEntry[] = [...options.folderPaths]
    .filter((path) => path.startsWith(prefix))
    .map((path) => ({ path, rel: path.slice(prefix.length) }))
    .filter((e) => e.rel.length > 0 && !e.rel.includes('/'))
    .map(({ path, rel }) => {
      const title = getFolderTitle(path, pages, options.pageTitles);
      return {
        kind: 'folder' as const,
        path,
        name: rel,
        title,
        fileName: fileNameUnlessTitleShowsIt(title, rel),
      };
    });

  const files: FolderOverviewEntry[] = [...pages]
    .filter((path) => path.startsWith(prefix))
    .map((path) => ({ path, rel: path.slice(prefix.length) }))
    .filter((e) => e.rel.length > 0 && !e.rel.includes('/'))
    .map(({ path, rel }) => {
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
    });

  const assets: FolderOverviewEntry[] = options.files.flatMap((entry) => {
    if (!isAssetEntry(entry) || pages.has(entry.path)) return [];
    const name = nameInFolder(folderPath, entry.path);
    if (name === null) return [];
    return [
      {
        kind: 'asset' as const,
        path: entry.path,
        treePath: fileEntryToTreePath(entry),
        name,
        title: escapeNameForDisplay(name),
        size: entry.size,
        modified: entry.modified,
      },
    ];
  });

  const children = [...folders, ...files, ...assets].sort((a, b) => {
    const byKind = foldersFirst(a, b);
    if (byKind !== 0) return byKind;
    return a.title.localeCompare(b.title) || a.name.localeCompare(b.name);
  });

  return {
    title: getFolderTitle(folderPath, pages, options.pageTitles),
    children,
  };
}
