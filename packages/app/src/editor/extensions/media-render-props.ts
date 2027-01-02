import { normalizeDocRelativeAssetUrl } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import { mapSrcsetUrls } from '@inkeep/openknowledge-core/utils/asset-href';
import { htmlAttributeUrl } from '@inkeep/openknowledge-core/utils/link-targets';
import type { ListingAuthority } from '../listed-file-targets.ts';
import {
  effectiveWikiEmbedSrc,
  listedWikiEmbedSize,
  type TrackedFileListing,
  WIKI_EMBED_COMPONENTS,
} from '../wiki-embed-target.ts';
import { wikiEmbedFileTargetState } from '../wiki-file-target-state.ts';

export const DOC_RELATIVE_SRC_COMPONENTS = new Set([
  'img',
  'CommonMarkImage',
  'video',
  'audio',
  'Pdf',
  'File',
  'Excalidraw',
]);

export function normalizeDocRelativeMediaRenderProps(
  descriptorName: string,
  renderProps: Record<string, unknown>,
  sourceDocumentPath: string | null | undefined,
): Record<string, unknown> {
  if (!DOC_RELATIVE_SRC_COMPONENTS.has(descriptorName)) return renderProps;
  const { src, srcset, poster } = renderProps;
  const normalizedSrc =
    typeof src === 'string'
      ? normalizeDocRelativeAssetUrl(src, sourceDocumentPath ?? undefined)
      : undefined;
  const textSrcset = typeof srcset === 'string' ? srcset : undefined;
  const normalizedSrcset =
    textSrcset !== undefined && sourceDocumentPath
      ? normalizeDocRelativeSrcset(textSrcset, sourceDocumentPath)
      : textSrcset;
  const textPoster = typeof poster === 'string' ? poster : undefined;
  const normalizedPoster =
    textPoster !== undefined && sourceDocumentPath
      ? normalizeDocRelativeAssetUrl(htmlAttributeUrl(textPoster), sourceDocumentPath)
      : textPoster;
  if (normalizedSrc === src && normalizedSrcset === srcset && normalizedPoster === poster) {
    return renderProps;
  }

  return {
    ...renderProps,
    src: normalizedSrc,
    srcset: normalizedSrcset,
    ...(poster === undefined ? {} : { poster: normalizedPoster }),
  };
}

export function normalizeDocRelativeSrcset(srcset: string, sourceDocumentPath: string): string {
  return mapSrcsetUrls(srcset, (url) =>
    normalizeDocRelativeAssetUrl(url, sourceDocumentPath).replaceAll(' ', '%20'),
  );
}

export type WikiEmbedListing = (TrackedFileListing & ListingAuthority) | null;
export const WIKI_EMBED_IMAGE_RENDER_SOURCE = Symbol('wiki embed image');

function withoutAuthoredTargetState(props: Record<string, unknown>): Record<string, unknown> {
  if (!Object.hasOwn(props, 'targetState')) return props;
  return Object.fromEntries(Object.entries(props).filter(([key]) => key !== 'targetState'));
}

export function resolveWikiEmbedRenderProps(
  descriptorName: string,
  renderProps: Record<string, unknown>,
  storedProps: Record<string, unknown>,
  sourceDocumentPath: string | null | undefined,
  listing: WikiEmbedListing,
): Record<string, unknown> {
  const authored = withoutAuthoredTargetState(renderProps);
  if (!WIKI_EMBED_COMPONENTS.has(descriptorName)) return authored;
  const src = effectiveWikiEmbedSrc(descriptorName, storedProps, sourceDocumentPath ?? '', listing);
  if (descriptorName === 'WikiEmbedImage')
    return { ...authored, src, imageRenderSource: WIKI_EMBED_IMAGE_RENDER_SOURCE };
  const listedSize =
    descriptorName === 'WikiEmbedFile' && authored.size === undefined
      ? listedWikiEmbedSize(src, listing)
      : undefined;
  const targetState = wikiEmbedFileTargetState(descriptorName, storedProps, src, listing);
  if (targetState !== undefined) return { ...authored, src, targetState };
  if (listedSize !== undefined) return { ...authored, src, size: listedSize };
  return src === authored.src ? authored : { ...authored, src };
}
