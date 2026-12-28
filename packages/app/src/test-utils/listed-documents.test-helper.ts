import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { documentIndexOf } from '@/editor/document-index';
import {
  buildPagesByBasenameIndex,
  buildPagesBySlugIndex,
  pageListRefreshInFlightAttempt,
  setPageListCache,
} from '@/editor/page-list-cache';
import { brainDirectoryScope } from '@/lib/brain-directory-scope';

export function publishListedDocuments(
  paths: readonly string[],
  options: {
    readonly authoritative?: boolean;
    readonly pending?: readonly string[];
    readonly files?: readonly string[];
  } = {},
): void {
  const documentPaths = new Set(paths.map(storedDocumentPath));
  const pages = new Set([...documentPaths, ...(options.pending ?? [])]);
  const inFlight = pageListRefreshInFlightAttempt();
  setPageListCache(
    {
      pages,
      folderPaths: new Set(),
      ...(options.files === undefined ? {} : { assetPaths: new Set(options.files) }),
      pagesBySlug: buildPagesBySlugIndex(pages, toWikiLinkSlug),
      pagesByBasename: buildPagesByBasenameIndex(pages, toWikiLinkSlug),
      documentIndex: documentIndexOf(documentPaths, options.authoritative ?? true),
      scope: brainDirectoryScope(),
    },
    inFlight === null ? [] : [inFlight],
  );
}
