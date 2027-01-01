import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { getSchema } from '@tiptap/core';

export const mdManager = new MarkdownManager({
  extensions: sharedExtensions,
  deriveStructuralFreshness: true,
  unknownComponents: 'source',
});

let earlierManager: MarkdownManager | undefined;

export function mdManagerOfEarlierVersion(): MarkdownManager {
  earlierManager ??= new MarkdownManager({
    extensions: sharedExtensions,
    deriveStructuralFreshness: true,
    unknownComponents: 'source',
    asVersion: 'earlier',
  });
  return earlierManager;
}

export const structureMdManager = new MarkdownManager({ extensions: sharedExtensions });

export const schema = getSchema(sharedExtensions);
