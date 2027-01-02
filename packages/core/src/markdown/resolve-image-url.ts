import { encodeMediaSrcPathSegment } from '../utils/resolve-internal-href.ts';
import { isRelativeUrl } from './safe-url.ts';

function isDevDiagnosticContext(): boolean {
  if (typeof process === 'undefined' || !process.env) return false;
  return process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';
}

function posixDirname(path: string): string {
  const idx = path.lastIndexOf('/');
  if (idx === -1) return '';
  if (idx === 0) return '/';
  return path.slice(0, idx);
}

function posixNormalizeJoin(dir: string, rel: string): string {
  const combined = dir ? `${dir}/${rel}` : rel;
  const isAbsolute = combined.startsWith('/');
  const out: string[] = [];
  for (const seg of combined.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      const last = out[out.length - 1];
      if (out.length > 0 && last !== '..') out.pop();
      else if (!isAbsolute) out.push('..');
      continue;
    }
    out.push(seg);
  }
  const joined = out.join('/');
  return isAbsolute ? `/${joined}` : joined;
}

const WIKI_IMAGE_SIZE_RE = /^([1-9]\d*)(?:x[1-9]\d*)?$/;

interface WikiImageLabel {
  readonly alt?: string;
  readonly width?: number;
}

export function readWikiImageAlias(alias: unknown): WikiImageLabel {
  if (typeof alias !== 'string' || alias.trim() === '') return {};
  const width = WIKI_IMAGE_SIZE_RE.exec(alias.trim())?.[1];
  return width === undefined ? { alt: alias } : { width: Number(width) };
}

export function readWikiImageLabel(props: Readonly<Record<string, unknown>>): WikiImageLabel {
  const label = readWikiImageAlias(props.alias);
  const isWrittenAsTag = !('sourceTarget' in props);
  return isWrittenAsTag && typeof props.alt === 'string' ? { ...label, alt: props.alt } : label;
}

export function authoredImageUrl<Url>(src: Url, sourceUrl: Url | null | undefined): Url {
  return sourceUrl ?? src;
}

function startsAboveTopFolder(path: string): boolean {
  return path === '..' || path.startsWith('../');
}

export function climbsAboveTopFolder(url: string): boolean {
  return isRelativeUrl(url) && startsAboveTopFolder(posixNormalizeJoin('', url));
}

function escapeMalformedPercentSegment(segment: string): string {
  if (!segment.includes('%')) return segment;
  try {
    decodeURIComponent(segment);
    return segment;
  } catch {
    return segment.replaceAll('%', '%25');
  }
}

export function normalizeDocRelativeAssetUrl(rawUrl: string, sourcePath?: string): string {
  if (typeof rawUrl !== 'string' || rawUrl === '') return rawUrl;
  if (!sourcePath) return rawUrl;
  if (rawUrl.startsWith('/')) return rawUrl;
  if (!isRelativeUrl(rawUrl)) return rawUrl;
  const suffixAt = rawUrl.search(/[?#]/);
  if (suffixAt === 0) return rawUrl;
  const rawPath = suffixAt === -1 ? rawUrl : rawUrl.slice(0, suffixAt);
  const suffix = suffixAt === -1 ? '' : rawUrl.slice(suffixAt);
  const dir = posixDirname(sourcePath).split('/').map(encodeMediaSrcPathSegment).join('/');
  const authored = rawPath.split('/').map(escapeMalformedPercentSegment).join('/');
  const rel = posixNormalizeJoin(dir, authored);
  if (rel === '' || startsAboveTopFolder(rel)) {
    if (isDevDiagnosticContext()) {
      console.warn(
        `[resolve-image-url] doc-relative path escapes contentDir; emitting raw URL: ${rawUrl} (from sourcePath ${sourcePath})`,
      );
    }
    return rawUrl;
  }
  return `/${rel}${suffix}`;
}
