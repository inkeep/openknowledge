import { useQuery } from '@tanstack/react-query';
import { useOptionalPageList } from '@/components/PageListContext';
import { useHasLinkGraph } from '@/lib/brain-capabilities';
import { useBrainReadScope } from '@/lib/data/brain-read-scope';
import { backlinkCountReadOptions } from '@/lib/data/graph-reads';
import { queryClient } from '@/lib/data/query-client';
import {
  deriveContentFields,
  deriveFolderPath,
  type InternalDocPreview,
  previewTextReadOptions,
} from './internal-doc-preview.ts';

interface UseInternalDocPreviewParams {
  documentPath: string | null;
  anchor: string | null;
  enabled: boolean;
}

export function useInternalDocPreview({
  documentPath,
  anchor,
  enabled,
}: UseInternalDocPreviewParams): InternalDocPreview | null {
  const pageList = useOptionalPageList();
  const scope = useBrainReadScope();
  const linkGraph = useHasLinkGraph();
  const shownPath = enabled && documentPath ? documentPath : null;
  const text = useQuery(previewTextReadOptions(scope, shownPath), queryClient);
  const { data: backlinkCount } = useQuery(
    backlinkCountReadOptions(scope, linkGraph ? shownPath : null),
    queryClient,
  );
  if (shownPath === null) return null;

  const contentFields =
    text.isSuccess && text.data !== null ? deriveContentFields(shownPath, text.data, anchor) : null;

  return {
    documentPath: shownPath,
    title: pageList?.pageTitles.get(shownPath) ?? shownPath,
    folderPath: deriveFolderPath(shownPath),
    lastEditedAt: pageList?.pageMeta.get(shownPath)?.modified ?? null,
    tags: contentFields?.tags,
    excerpt: contentFields?.excerpt,
    backlinkCount: backlinkCount ?? undefined,
  };
}
