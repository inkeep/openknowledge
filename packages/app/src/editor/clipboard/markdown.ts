import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';

export function createClipboardMarkdownManager(): MarkdownManager {
  return new MarkdownManager({
    extensions: coreExtensions,
    unknownComponents: 'source',
    deriveStructuralFreshness: true,
  });
}
