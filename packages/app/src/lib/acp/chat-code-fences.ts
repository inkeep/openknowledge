import { createCodeFenceTracker } from '@inkeep/openknowledge-core/utils/code-fence-tracker';

const TOP_LEVEL_FENCE = /^ {0,3}(?:`{3}|~{3})/;

export function createChatCodeFenceTracker(): (line: string) => boolean {
  const isFenced = createCodeFenceTracker();
  return (line) => isFenced(TOP_LEVEL_FENCE.test(line) ? line : '');
}
