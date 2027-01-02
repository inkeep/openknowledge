import { docExtensionOf } from '@inkeep/openknowledge-core/constants/doc-extensions';
import {
  hasTextDocumentExtension,
  LINKABLE_ASSET_EXTENSIONS,
} from '@inkeep/openknowledge-core/constants/upload';
import { isAllowedLinkUri } from '@inkeep/openknowledge-core/extensions/link-fidelity';
import { extractAssetPathExtension } from '@inkeep/openknowledge-core/utils/link-targets';
import type { Mark, Slice } from '@tiptap/pm/model';
import { detectGfmLinkToken, splitUrl } from '../gfm-link-detector.ts';

const EXPLICIT_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const WEBSITE_HOST = /^(?:[\p{L}\p{M}\p{N}-]+\.)+(?:[\p{L}\p{M}]{2,}|xn--[a-z\d-]+)$/iu;
const NETWORK_ADDRESS = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const COUNTRIES_THAT_SHARE_A_CODE_FILE_ENDING = new Set(['cc', 'mm', 'pl', 'pm', 'py', 'rs', 'sh']);

function loneToken(raw: string): string | null {
  const token = raw.trim();
  if (!token || /\s/.test(token)) return null;
  return token;
}

export function detectLoneGfmUrl(raw: string): string | null {
  const token = loneToken(raw);
  if (!token) return null;
  return detectGfmLinkToken(token) ? token : null;
}

type SharedEndingsMean = 'file' | 'website';

export function endsLikeAFile(host: string, sharedEndingsMean: SharedEndingsMean): boolean {
  const extension = extractAssetPathExtension(host);
  if (extension === null || /^www\./i.test(host)) return false;
  if (COUNTRIES_THAT_SHARE_A_CODE_FILE_ENDING.has(extension)) {
    const isBelowParaguayItself = extension === 'py' && host.split('.').length === 2;
    return sharedEndingsMean === 'file' || isBelowParaguayItself;
  }
  return docExtensionOf(host) !== '' || hasTextDocumentExtension(host) || isAssetName(host);
}

function isAssetName(host: string): boolean {
  return LINKABLE_ASSET_EXTENSIONS.has(extractAssetPathExtension(host) ?? '');
}

export function detectLoneTrustedUrl(
  raw: string,
  sharedEndingsMean: SharedEndingsMean = 'file',
): string | null {
  const token = loneToken(raw);
  if (!token) return null;

  if (EXPLICIT_SCHEME.test(token)) {
    return isAllowedLinkUri(token) ? token : null;
  }

  const gfm = detectGfmLinkToken(token);
  if (gfm && gfm.text === token && gfm.href.startsWith('mailto:')) {
    return isAssetName(token) ? null : gfm.href;
  }

  const host = token.split(/[/?#]/, 1)[0] ?? '';
  if (!WEBSITE_HOST.test(host) && !NETWORK_ADDRESS.test(host)) return null;
  const hasPath = token.charAt(host.length) === '/';
  if (!hasPath && endsLikeAFile(host, sharedEndingsMean)) return null;

  const href = `https://${token}`;
  return isAllowedLinkUri(href) ? href : null;
}

interface CopiedLink {
  readonly label: string;
  readonly href: string;
}

export function detectCopiedLink(plain: string, html: string): CopiedLink | null {
  const token = loneToken(plain);
  if (!token || !html) return null;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (doc.body.textContent?.trim() !== token) return null;
  const anchors = doc.body.querySelectorAll('a[href]');
  const anchor = anchors.length === 1 ? anchors[0] : undefined;
  const href = detectClipboardPrefillUrl(anchor?.getAttribute('href') ?? '');
  if (!anchor || !href) return null;
  const label = anchor.textContent?.trim() ?? '';
  return labelCoversToken(label, token) ? { label, href } : null;
}

export function detectCopiedLinkHref(plain: string, html: string): string | null {
  const link = detectCopiedLink(plain, html);
  return link && labelSpellsHref(link.label, link.href) ? link.href : null;
}

export function isOnlyAddress(plain: string, slice: Slice | undefined): boolean {
  if (!slice || !detectLoneTrustedUrl(plain, 'website')) return false;
  let { content } = slice;
  while (content.childCount === 1 && !content.child(0).isInline) content = content.child(0).content;
  const words = content.content;
  return (
    words
      .map(({ text }) => text)
      .join('')
      .trim() === plain.trim() &&
    words.every(
      ({ isText, marks, text = '' }) => isText && !marks.some((mark) => leadsElsewhere(mark, text)),
    )
  );
}

function leadsElsewhere({ type, attrs }: Mark, label: string): boolean {
  if (type.name !== 'link') return false;
  const { href, title } = attrs;
  return !!title || !(href === detectLoneTrustedUrl(label) || labelSpellsHref(label, href));
}

function labelCoversToken(label: string, token: string): boolean {
  const [linked] = splitUrl(token);
  return token.startsWith(label) && label.length >= linked.length;
}

export function labelSpellsHref(label: string, href: string): boolean {
  if (!label || !URL.canParse(href)) return false;
  const target = new URL(href);
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
  const spelled = EXPLICIT_SCHEME.test(label) ? label : `${target.protocol}//${label}`;
  return URL.canParse(spelled) && new URL(spelled).href === target.href;
}

export function detectClipboardPrefillUrl(raw: string): string | null {
  const token = loneToken(raw);
  if (!token) return null;
  if (!EXPLICIT_SCHEME.test(token)) return null;
  return isAllowedLinkUri(token) ? token : null;
}
