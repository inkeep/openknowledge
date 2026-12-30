import type { Node as PmNode } from '@tiptap/pm/model';
import { registerBrainScopeReset } from '@/lib/brain-scope';

const MAX_RECENT_FAILURES = 64;
const MAX_CACHED_SOURCE_LENGTH = 8_192;
const failedSources = new Set<string>();
let failedBlocks = new WeakSet<PmNode>();

registerBrainScopeReset(() => {
  failedSources.clear();
  failedBlocks = new WeakSet();
});

export function noteRenderFailure(source: string, block: PmNode): void {
  failedBlocks.add(block);
  if (source.length > MAX_CACHED_SOURCE_LENGTH) return;
  failedSources.delete(source);
  failedSources.add(source);
  if (failedSources.size > MAX_RECENT_FAILURES) {
    const oldest = failedSources.values().next().value;
    if (oldest !== undefined) failedSources.delete(oldest);
  }
}

export function failedToRender(source: string, block: PmNode, opened = block): boolean {
  return (
    (failedBlocks.has(block) && block.textContent === source) ||
    (opened !== block && failedBlocks.has(opened) && opened.textContent === source) ||
    failedSources.has(source)
  );
}
