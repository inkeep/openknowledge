import * as z from 'zod';

export const URL_PATH_SAFE_VERSION_RE = /^[A-Za-z0-9._~-]+$/;

export function isUrlPathSafeVersionId(value: string): boolean {
  return URL_PATH_SAFE_VERSION_RE.test(value);
}

export const VersionIdSchema = z.string().regex(URL_PATH_SAFE_VERSION_RE, {
  error: 'version must be a non-empty, URL-path-safe identifier',
});

export const DOCUMENT_VERSION_RE = /^[^:.]+[.:][0-9]+$/;

export interface ShownDocumentVersion {
  readonly epoch: string;
  readonly seq: number;
  readonly shownThrough?: number;
  readonly unshown?: boolean;
}

const SHOWN_LIMIT_RE = /~(u?)([0-9]+)$/;

export function formatDocumentVersion(
  epoch: string,
  seq: number,
  {
    shownThrough = seq,
    unshown = false,
  }: Pick<ShownDocumentVersion, 'shownThrough' | 'unshown'> = {},
): string {
  const limit = unshown || shownThrough < seq ? `~${unshown ? 'u' : ''}${shownThrough}` : '';
  return `${epoch}${limit}.${seq}`;
}

export function parseDocumentVersion(token: string): ShownDocumentVersion | undefined {
  if (!DOCUMENT_VERSION_RE.test(token)) return undefined;
  const cut = Math.max(token.lastIndexOf('.'), token.lastIndexOf(':'));
  const seq = Number(token.slice(cut + 1));
  if (!Number.isSafeInteger(seq)) return undefined;
  const id = token.slice(0, cut);
  const limit = SHOWN_LIMIT_RE.exec(id);
  if (limit === null) return { epoch: id, seq };
  const shownThrough = Number(limit[2]);
  if (shownThrough > seq) return undefined;
  return {
    epoch: id.slice(0, limit.index),
    seq,
    shownThrough,
    ...(limit[1] === 'u' ? { unshown: true } : {}),
  };
}
