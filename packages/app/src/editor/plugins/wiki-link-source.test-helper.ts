import {
  addDocumentFolders,
  createTargetNamespace,
} from '@inkeep/openknowledge-core/utils/target-namespace';
import {
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import { toWikiLinkSlug } from '../extensions/wiki-link-helpers';
import type { PageItem } from '../extensions/wiki-link-suggestion';
import { indexSourceTargets } from './wiki-link-source';

export function buildSourceWikiLinkLookup(pages: PageItem[]) {
  const documentPaths = createTargetNamespace('document');
  const folders = createTargetNamespace('folder');
  const assetPaths = createTargetNamespace('file');
  for (const page of pages) {
    if (page.kind === 'asset') assetPaths.add(page.documentPath.replace(/^\//, ''));
    else if (page.kind === 'folder') folders.add(page.documentPath);
    else documentPaths.add(page.documentPath);
  }
  return indexSourceTargets({
    pages: documentPaths,
    folderPaths: addDocumentFolders(folders, documentPaths),
    assetPaths,
    pagesBySlug: buildPagesBySlugIndex(documentPaths, toWikiLinkSlug),
    pagesByBasename: buildPagesByBasenameIndex(documentPaths, toWikiLinkSlug),
  });
}
