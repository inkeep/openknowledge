import { resolveAssetBrainPath } from '@inkeep/openknowledge-core/utils/link-targets';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { isResolvedWikiLinkTarget } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import type { PageListContextValue } from '@/components/PageListContext';
import { detectLoneTrustedUrl, endsLikeAFile } from './clipboard/lone-url';
import { resolveLinkedFile } from './extensions/link-resolution';
import { currentLinkSourcePath } from './internal-link-helpers';
import { linkToListedPage } from './link-to-listed-page';
import { isAuthoritativeListing } from './listed-file-targets';

export function inferTypedLinkHref(
  value: string,
  listing: PageListContextValue,
  lookup: 'path' | 'name',
): string | null {
  if (!isAuthoritativeListing(listing)) return null;
  const page = lookup === 'path' ? linkToListedPage(value, currentLinkSourcePath()) : null;
  if (page) return page.href;
  const href = detectLoneTrustedUrl(value, 'website');
  if (!href || href === value) return null;

  const host = value.split(/[/?#]/, 1)[0] ?? '';
  const isMail = href.startsWith('mailto:');
  if (endsLikeAFile(host, 'website')) return null;
  if (!isMail && !/^(?:[\p{L}\p{N}-]+\.)+\p{L}{2,}$/u.test(host)) return null;

  const current = currentLinkSourcePath();
  const sources = lookup === 'path' || !current.includes('/') ? [current] : ['', current];
  for (const source of sources) {
    const path = resolveAssetBrainPath(value, source, { literal: false });
    const folder = resolveAssetBrainPath(host, source, { literal: false });
    if (!path || !folder || resolveName(listing.folderPaths, folder)) return null;
    const isHeld =
      lookup === 'path'
        ? resolveLinkedFile(value, source, listing, { literal: false }) !== null
        : isResolvedWikiLinkTarget(path, listing);
    if (isHeld) return null;
  }
  return href;
}
