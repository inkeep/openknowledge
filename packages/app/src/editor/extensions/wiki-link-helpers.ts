import { wikiLinkHoldsTarget } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { isValidPath } from '@inkeep/openknowledge-core/util/doc-name';
import { classifyWikiLinkTarget } from '@inkeep/openknowledge-core/utils/link-targets';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import {
  getWikiLinkResolutionCandidates,
  isResolvedWikiLinkTarget,
  resolveWikiLinkAssetTarget,
  resolveWikiLinkTargetPath,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';

export {
  getWikiLinkResolutionCandidates,
  isResolvedWikiLinkTarget,
  resolveWikiLinkAssetTarget,
  resolveWikiLinkTargetPath,
  toWikiLinkSlug,
};

function canNameNewPage(name: string): boolean {
  const isPage = classifyWikiLinkTarget(name, null)?.kind === 'doc';
  return isPage && wikiLinkHoldsTarget(name) && isValidPath(name);
}

export function buildUnresolvedWikiLinkAttrs(name: string): {
  target: string;
  alias: string | null;
  anchor: null;
} | null {
  const trimmed = name.trim();
  if (!trimmed) return null;

  const target = canNameNewPage(trimmed) ? trimmed : toWikiLinkSlug(trimmed);
  if (!target) return null;

  return { target, alias: target === trimmed ? null : trimmed, anchor: null };
}
