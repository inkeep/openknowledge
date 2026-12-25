import { createCodeFenceTracker, isMarkdownDocFile } from '@inkeep/openknowledge-core';

const BLOCK_START = /^<{7}(?: |$)/;
const BLOCK_SEPARATOR = /^={7}$/;
const BLOCK_END = /^>{7}(?: |$)/;

type BlockStage = 'outside' | 'opened' | 'separated';

export function containsConflictBlock(content: string): boolean {
  let stage: BlockStage = 'outside';
  for (const rawLine of content.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (stage === 'outside') {
      if (BLOCK_START.test(line)) stage = 'opened';
    } else if (stage === 'opened') {
      if (BLOCK_SEPARATOR.test(line)) stage = 'separated';
    } else if (BLOCK_END.test(line)) {
      return true;
    }
  }
  return false;
}

const OUTER_MARKER = /^(?:<{7}|>{7})(?:\s|$)/;

export function bringsConflictMarkers(relPath: string, synced: string, incoming: string): boolean {
  return countOuterMarkers(relPath, incoming) > countOuterMarkers(relPath, synced);
}

function countOuterMarkers(relPath: string, content: string): number {
  const lines = content.split('\n');
  if (!isMarkdownDocFile(relPath)) return lines.filter((line) => OUTER_MARKER.test(line)).length;
  const inCodeWithFirstSides = createCodeFenceTracker();
  const inCodeWithLastSides = createCodeFenceTracker();
  let stage: BlockStage = 'outside';
  let count = 0;
  for (const line of lines) {
    if (OUTER_MARKER.test(line)) {
      const isInCode = [inCodeWithFirstSides(line), inCodeWithLastSides(line)].every(Boolean);
      if (!isInCode) count++;
      stage = line.startsWith('<') ? 'opened' : 'outside';
    } else if (stage === 'opened' && BLOCK_SEPARATOR.test(line.trimEnd())) {
      stage = 'separated';
    } else {
      if (stage !== 'separated') inCodeWithFirstSides(line);
      if (stage !== 'opened') inCodeWithLastSides(line);
    }
  }
  return count;
}
