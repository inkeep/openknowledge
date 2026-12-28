import { docExtensionOf } from '@inkeep/openknowledge-core/constants/doc-extensions';
import {
  hasTextDocumentExtension,
  LINKABLE_ASSET_EXTENSIONS,
} from '@inkeep/openknowledge-core/constants/upload';
import {
  extractAssetPathExtension,
  resolveAssetBrainPath,
} from '@inkeep/openknowledge-core/utils/link-targets';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { isResolvedWikiLinkTarget } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import type { PageListContextValue } from '@/components/PageListContext';
import { detectLoneTrustedUrl } from './clipboard/lone-url';
import { resolveLinkedFile } from './extensions/link-resolution';
import { currentLinkSourcePath } from './internal-link-helpers';
import { isAuthoritativeListing } from './listed-file-targets';

const COUNTRIES_THAT_SHARE_A_CODE_FILE_ENDING = new Set(['cc', 'mm', 'pl', 'pm', 'py', 'rs', 'sh']);

function endsLikeAFile(host: string): boolean {
  const extension = extractAssetPathExtension(host);
  if (extension === null || /^www\./i.test(host)) return false;
  if (COUNTRIES_THAT_SHARE_A_CODE_FILE_ENDING.has(extension)) return false;
  return (
    docExtensionOf(host) !== '' ||
    hasTextDocumentExtension(host) ||
    LINKABLE_ASSET_EXTENSIONS.has(extension)
  );
}

export function inferTypedLinkHref(
  value: string,
  listing: PageListContextValue,
  lookup: 'path' | 'name',
): string | null {
  if (!isAuthoritativeListing(listing)) return null;
  const href = detectLoneTrustedUrl(value);
  if (!href || href === value) return null;

  const host = value.split(/[/?#]/, 1)[0] ?? '';
  const isMail = href.startsWith('mailto:');
  if (endsLikeAFile(host)) return null;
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
