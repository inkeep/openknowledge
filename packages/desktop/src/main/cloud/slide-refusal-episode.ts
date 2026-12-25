import type { slidePreviewFailure } from '@inkeep/openknowledge-core/slides-preview';

export interface SlideRefusalEpisode {
  failed(failure: ReturnType<typeof slidePreviewFailure>): boolean;
  succeeded(): boolean;
}

export function slideRefusalEpisode(): SlideRefusalEpisode {
  let failing = false;
  let rechecked: string | undefined;
  return {
    failed({ diagnostic, unreachable }) {
      const refusal =
        unreachable || diagnostic.clearedBy === 'image' ? JSON.stringify(diagnostic) : undefined;
      const recheck = refusal !== undefined && refusal === rechecked;
      failing = true;
      rechecked = refusal;
      return !recheck;
    },
    succeeded() {
      const recovered = failing;
      failing = false;
      rechecked = undefined;
      return recovered;
    },
  };
}
