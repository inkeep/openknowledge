import { SLIDE_IMAGE_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import { wikiLinkHoldsTarget } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { encodeHrefPath } from '@inkeep/openknowledge-core/utils/resolve-internal-href';
import { wikiLinkTargetForPage } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import type { JSONContent } from '@tiptap/core';
import { isUndrawableSkillFile } from '@/lib/asset-view';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { getPageListCache } from '../page-list-cache.ts';
import { mediaSrcOfAssetPath } from '../utils/media-src.ts';
import {
  buildMediaJsxNodeData,
  fileCardHoldsPath,
  pickInsertShape,
  shapeInHiddenNote,
  shortestImageRef,
  wikiEmbedHoldsPath,
} from './index.ts';

export type ExistingPathReference =
  | { kind: 'page'; documentPath: string }
  | { kind: 'file'; path: string };

type InsertShape = ReturnType<typeof pickInsertShape>;
type InsertKind = InsertShape['kind'];

function isMediaDecksRefuse({ kind, ext }: InsertShape): boolean {
  if (kind === 'jsx-img') return !SLIDE_IMAGE_EXTENSIONS.some((admitted) => admitted === ext);
  return kind === 'jsx-video' || kind === 'jsx-audio';
}

export function existingPathInsertContent(
  reference: ExistingPathReference,
  fromDocumentPath: string,
  destination: 'page' | 'slideDeck' | 'tableCell' | 'hiddenNote' = 'page',
): JSONContent {
  const path = reference.kind === 'page' ? reference.documentPath : reference.path;
  const wikiTarget =
    reference.kind === 'page'
      ? wikiLinkTargetForPage(reference.documentPath, getPageListCache()?.pages ?? [])
      : reference.path;
  const resolvedSrc = `/${path}`;
  const picked = pickInsertShape(path);
  const shape = destination === 'hiddenNote' ? shapeInHiddenNote(picked) : picked;
  const cannotBeDrawn =
    shape.kind === 'jsx-img' &&
    isCloudBrain() &&
    isUndrawableSkillFile(path, getPageListCache()?.assetClasses?.get(path));
  const wanted =
    destination === 'slideDeck' && isMediaDecksRefuse(shape) ? 'wikiembed' : shape.kind;
  const kind = insertKindFor(
    cannotBeDrawn ? 'markdown-link' : wanted,
    wikiTarget,
    fromDocumentPath,
  );
  switch (kind) {
    case 'wiki-link':
      return {
        type: 'wikiLink',
        attrs: { target: wikiTarget, alias: null, anchor: null },
      };
    case 'jsx-img':
      return destination !== 'page'
        ? { type: 'image', attrs: { src: mediaSrcOfAssetPath(path), alt: fileStem(path) } }
        : buildMediaJsxNodeData(kind, mediaSrcOfAssetPath(path));
    case 'jsx-video':
    case 'jsx-audio':
      return buildMediaJsxNodeData(kind, mediaSrcOfAssetPath(path));
    case 'jsx-file':
      return {
        type: 'jsxComponent',
        attrs: {
          componentName: 'WikiEmbedFile',
          kind: 'element',
          attributes: [],
          sourceRaw: '',
          sourceDirty: true,
          props: { src: resolvedSrc, target: path, alias: null, anchor: null, size: null },
        },
      };
    case 'wikiembed':
      return {
        type: 'wikiLinkEmbed',
        attrs: { target: path, alias: null, anchor: null, resolvedSrc },
      };
    case 'markdown-link':
      return {
        type: 'text',
        text: basename(wikiTarget),
        marks: [
          {
            type: 'link',
            attrs: { href: encodeHrefPath(shortestImageRef(path, fromDocumentPath)) },
          },
        ],
      };
  }
}

function insertKindFor(kind: InsertKind, wikiTarget: string, fromDocumentPath: string): InsertKind {
  switch (kind) {
    case 'wiki-link':
      return wikiLinkHoldsTarget(wikiTarget) ? kind : 'markdown-link';
    case 'jsx-file':
      return fileCardHoldsPath(wikiTarget, fromDocumentPath) ? kind : 'markdown-link';
    case 'wikiembed':
      return wikiEmbedHoldsPath(wikiTarget) ? kind : 'markdown-link';
    case 'jsx-img':
    case 'jsx-video':
    case 'jsx-audio':
    case 'markdown-link':
      return kind;
  }
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function fileStem(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}
