import { detectFmRegion, readFmRegionWithError } from '@inkeep/openknowledge-core/bridge';
import {
  CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH,
  CLOUD_ASSET_WRITE_LINKED_PATHS_MAX,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { type Editor, getSchema } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import type { Doc as YDoc } from 'yjs';
import { pageCoverAssetPath } from '@/components/page-header-utils';
import { assetPathsReferencedBy } from '../asset-link-paths';
import { getEditorPath } from '../extensions/doc-context';
import { getSharedMarkdownManager } from '../utils/md-singleton';

const COVER_KEYS = ['cover', 'banner'] as const;

function coverAssetPaths(source: string): string[] {
  const { map } = readFmRegionWithError(source);
  return COVER_KEYS.flatMap((key) => {
    const path = pageCoverAssetPath(map[key]);
    return path === null ? [] : [path];
  });
}

function isSendable(path: string): boolean {
  return (
    path !== '' && path.length <= CLOUD_ASSET_WRITE_LINKED_PATH_MAX_LENGTH && !path.includes('\0')
  );
}

function linkedAssetPathsIn(
  page: ProseMirrorNode,
  source: string,
  documentPath: string | undefined,
): string[] {
  const paths = new Set<string>();
  page.descendants((node) => {
    for (const path of assetPathsReferencedBy(node, documentPath)) paths.add(path);
    return true;
  });
  for (const path of coverAssetPaths(source)) paths.add(path);
  return [...paths].filter(isSendable).slice(0, CLOUD_ASSET_WRITE_LINKED_PATHS_MAX);
}

export function pageLinkedAssetPaths(editor: Editor): string[] {
  const sync = ySyncPluginKey.getState(editor.state) as { doc?: YDoc } | null | undefined;
  const source = sync?.doc?.getText('source').toString() ?? '';
  return linkedAssetPathsIn(editor.state.doc, source, getEditorPath(editor) ?? undefined);
}

export function markdownLinkedAssetPaths(source: string, documentPath: string): string[] {
  const body = getSharedMarkdownManager().parseWithFallback(detectFmRegion(source).body);
  return linkedAssetPathsIn(getSchema(sharedExtensions).nodeFromJSON(body), source, documentPath);
}
