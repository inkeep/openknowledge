import { normalizeBridge } from '@inkeep/openknowledge-core';

export interface BridgeNormalizer {
  normalized(text: string): string;
  forgetAllBut(texts: readonly string[]): void;
}

export function createBridgeNormalizer(): BridgeNormalizer {
  let known = new Map<string, string>();
  return {
    normalized(text) {
      const answer = known.get(text) ?? normalizeBridge(text);
      known.set(text, answer);
      return answer;
    },
    forgetAllBut(texts) {
      const kept = new Map<string, string>();
      for (const text of texts) {
        const answer = known.get(text);
        if (answer !== undefined) kept.set(text, answer);
      }
      known = kept;
    },
  };
}
