import {
  stripFrontmatter,
  unwrapFrontmatterFences,
} from '@inkeep/openknowledge-core/extensions/frontmatter';
import { extractFrontmatterTags } from '@inkeep/openknowledge-core/frontmatter/tags';
import { queryOptions, skipToken } from '@tanstack/react-query';
import { type BrainReadScope, brainReadKey } from '@/lib/data/brain-read-scope';
import { readDocumentContent } from '@/lib/document-content-client';
import { isPagePath } from '@/lib/listed-entry';
import { extractDocExcerpt, extractSourceExcerpt } from './doc-excerpt.ts';

export interface InternalDocPreview {
  documentPath: string;
  title: string;
  folderPath: string | null;
  lastEditedAt: string | null;
  tags?: string[];
  backlinkCount?: number;
  excerpt?: string;
  missingHeading?: string;
}

export function deriveFolderPath(documentPath: string): string | null {
  const slashIndex = documentPath.lastIndexOf('/');
  return slashIndex > 0 ? documentPath.slice(0, slashIndex) : null;
}

export function extractDocTags(content: string): string[] {
  const { frontmatter } = stripFrontmatter(content);
  if (!frontmatter) return [];
  return extractFrontmatterTags(unwrapFrontmatterFences(frontmatter));
}

export function deriveContentFields(
  documentPath: string,
  content: string,
  anchor: string | null,
): Pick<InternalDocPreview, 'excerpt' | 'missingHeading' | 'tags'> {
  if (!isPagePath(documentPath)) {
    return { tags: [], excerpt: extractSourceExcerpt(content) };
  }
  const excerpt = extractDocExcerpt(content, { anchor });
  return {
    tags: extractDocTags(content),
    ...(typeof excerpt === 'string' ? { excerpt } : excerpt),
  };
}

export function previewTextReadOptions(scope: BrainReadScope, documentPath: string | null) {
  return queryOptions({
    queryKey: brainReadKey(scope, ['brains', 'documents', 'content', 'lookup'], {
      brainId: scope.brainId,
      path: documentPath,
    }),
    queryFn:
      documentPath === null
        ? skipToken
        : ({ signal }) => readDocumentContent(documentPath, 'link-preview', { signal }),
    meta: { diagnostic: 'link-preview' },
  });
}
