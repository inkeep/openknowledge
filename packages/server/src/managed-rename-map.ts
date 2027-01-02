import { randomUUID } from 'node:crypto';
import { prependFrontmatter, stripFrontmatter } from '@inkeep/openknowledge-core/rename-links';
import { wikiLinkStem } from './doc-extensions.ts';
import {
  type CanonicalPath,
  canonicalPathBeforeRename,
  canonicalPathOfLinkToChange,
  type FolderLinkDestination,
  type FolderLinkDestinations,
  type LinkRepairRule,
  type RenamedDocDestination,
  rebaseFileReferencesForSourceMove,
  rewriteJsxSrcRefsForDocumentRename,
  rewriteJsxSrcRefsForRenameMap,
  rewriteMarkdownLinksForDocumentRename,
  rewriteMarkdownLinksForRenameMap,
  rewriteOutboundMarkdownLinksForSourceMove,
  rewritePropertyLinks,
  rewriteWikiLinksForRenameMap,
  type WikiRenameContext,
} from './managed-rename-rewrite.ts';

interface ManagedRenameRewriteSummary {
  markdown: string;
  rewrites: number;
}
function rewriteSupportedLinksForRename(
  markdown: string,
  sourceDocumentPath: string,
  oldDocumentPath: string,
  newDocumentPath: string,
  canonical: CanonicalPath,
  folder: FolderLinkDestination | undefined,
  repair: LinkRepairRule | undefined,
): ManagedRenameRewriteSummary {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const markdownRewrite =
    repair === undefined
      ? rewriteMarkdownLinksForDocumentRename(
          body,
          sourceDocumentPath,
          oldDocumentPath,
          newDocumentPath,
          canonical,
          { rebaseContainingDocImages: false },
        )
      : { markdown: body, rewrites: 0 };
  const jsxRewrite = rewriteJsxSrcRefsForDocumentRename(
    markdownRewrite.markdown,
    sourceDocumentPath,
    oldDocumentPath,
    newDocumentPath,
    canonical,
    folder,
    repair,
  );
  return {
    markdown: prependFrontmatter(frontmatter, jsxRewrite.markdown),
    rewrites: markdownRewrite.rewrites + jsxRewrite.rewrites,
  };
}

function rewriteLinksToRenamedDocs(
  markdown: string,
  sourceDocumentPath: string,
  destination: RenamedDocDestination,
  canonical: CanonicalPath,
  markdownLinks: boolean,
  movedTo: RenamedDocDestination,
  folder?: FolderLinkDestination,
  pageAt?: LinkRepairRule['pageAt'],
): ManagedRenameRewriteSummary {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const markdownRewrite = markdownLinks
    ? rewriteMarkdownLinksForRenameMap(
        body,
        sourceDocumentPath,
        destination,
        canonical,
        folder,
        pageAt,
      )
    : { markdown: body, rewrites: 0 };
  const jsxRewrite = rewriteJsxSrcRefsForRenameMap(
    markdownRewrite.markdown,
    sourceDocumentPath,
    destination,
    canonical,
    movedTo,
    pageAt,
  );
  return {
    markdown: prependFrontmatter(frontmatter, jsxRewrite.markdown),
    rewrites: markdownRewrite.rewrites + jsxRewrite.rewrites,
  };
}

export function applyRenameMap(
  content: string,
  currentPath: string,
  wikiContext: WikiRenameContext,
  movedFiles: ReadonlyMap<string, string> = new Map(),
  folders?: FolderLinkDestinations,
  movedTo?: string,
  hasTargetBefore?: (path: string) => boolean,
): ManagedRenameRewriteSummary {
  const canonical = canonicalPathBeforeRename(wikiContext);
  let markdown = content;
  let rewrites = 0;

  const renamedTo = wikiContext.renames.get(currentPath) ?? movedTo;
  const selfRenamedTo =
    renamedTo !== undefined && renamedTo !== currentPath ? renamedTo : undefined;

  if (selfRenamedTo !== undefined) {
    const selfPass = rewriteSupportedLinksForRename(
      markdown,
      currentPath,
      currentPath,
      selfRenamedTo,
      canonical,
      folders?.holding,
      wikiContext.repair,
    );
    markdown = selfPass.markdown;
    rewrites += selfPass.rewrites;

    const targets = {
      hasTargetBefore,
      pages: wikiContext.renames,
      files: movedFiles,
      ...(folders === undefined ? {} : { folder: folders.holding }),
      canonical,
      repair: wikiContext.repair,
    };
    const { frontmatter, body } = stripFrontmatter(markdown);
    const outboundPass = rewriteOutboundMarkdownLinksForSourceMove(
      body,
      currentPath,
      selfRenamedTo,
      targets,
    );
    const filePass = rebaseFileReferencesForSourceMove(
      outboundPass.markdown,
      currentPath,
      selfRenamedTo,
      targets,
    );
    markdown = prependFrontmatter(frontmatter, filePass.markdown);
    rewrites += outboundPass.rewrites + filePass.rewrites;
  }

  const resolutionSourceName = selfRenamedTo ?? currentPath;
  const markdownLinks = selfRenamedTo === undefined;

  const placeholders = new Map<string, string>();
  const placeholderToFinal = new Map<string, string>();
  const toPlaceholder: RenamedDocDestination = (documentPath) => {
    if (documentPath === currentPath) return undefined;
    const to = wikiContext.renames.get(documentPath);
    if (to === undefined || to === documentPath) return undefined;
    let placeholder = placeholders.get(documentPath);
    if (placeholder === undefined) {
      const token = `__OK_RENAME_${randomUUID().replaceAll('-', '')}__`;
      placeholder = `${token}${to.slice(wikiLinkStem(to).length)}`;
      placeholders.set(documentPath, placeholder);
      placeholderToFinal.set(placeholder, to);
      placeholderToFinal.set(token, to);
    }
    return placeholder;
  };

  const phase1 = rewriteLinksToRenamedDocs(
    markdown,
    resolutionSourceName,
    toPlaceholder,
    canonicalPathOfLinkToChange(wikiContext),
    markdownLinks,
    (documentPath) => wikiContext.renames.get(documentPath),
    folders?.named,
  );
  if (phase1.rewrites > 0) {
    rewrites += phase1.rewrites;
    const toFinal: RenamedDocDestination = (documentPath) => placeholderToFinal.get(documentPath);
    markdown = rewriteLinksToRenamedDocs(
      phase1.markdown,
      resolutionSourceName,
      toFinal,
      canonical,
      markdownLinks,
      toFinal,
      undefined,
      wikiContext.repair?.pageAt,
    ).markdown;
  }

  const { frontmatter, body } = stripFrontmatter(markdown);
  const properties = rewritePropertyLinks(
    frontmatter,
    currentPath,
    resolutionSourceName,
    wikiContext,
    folders,
    { files: movedFiles, hasTargetBefore },
  );
  const wikiRewrite = rewriteWikiLinksForRenameMap(
    body,
    currentPath,
    wikiContext,
    resolutionSourceName,
  );
  return {
    markdown: prependFrontmatter(properties.markdown, wikiRewrite.markdown),
    rewrites: rewrites + properties.rewrites + wikiRewrite.rewrites,
  };
}
