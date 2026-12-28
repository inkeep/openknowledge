import { createGithubSlugger, toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { mirrorSourceNameFromAnchor } from '@/lib/doc-hash';

function findById(root: ParentNode, id: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
}

function findMirrorSource(root: ParentNode, name: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-mirror-source-name="${CSS.escape(name)}"]`);
}

export function findAnchorTarget(root: ParentNode, anchor: string): HTMLElement | null {
  const sourceName = mirrorSourceNameFromAnchor(anchor);
  const linkedSource = sourceName === null ? null : findMirrorSource(root, sourceName);
  if (linkedSource) return linkedSource;
  const exact = findById(root, anchor) ?? findMirrorSource(root, anchor);
  if (exact) return exact;
  const slug = toWikiLinkSlug(anchor);
  const normalized = slug && slug !== anchor ? findById(root, slug) : null;
  if (normalized) return normalized;
  const githubSlug = createGithubSlugger();
  for (const heading of root.querySelectorAll<HTMLElement>(
    'h1[id],h2[id],h3[id],h4[id],h5[id],h6[id]',
  )) {
    if (githubSlug(heading.textContent) === anchor) return heading;
  }
  return null;
}
