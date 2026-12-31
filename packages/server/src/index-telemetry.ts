import type { Attributes, Counter, Histogram } from '@opentelemetry/api';
import { getMeter, withSpan } from './telemetry-api.ts';

export type IndexName = 'backlink';

export type IndexRebuildMode = 'full' | 'reconcile';

let _rebuildCounter: Counter | null = null;
function rebuildCounter(): Counter {
  _rebuildCounter ||= getMeter().createCounter('ok.index.rebuild_total', {
    description:
      'Count of derived-index rebuild passes. Bounded labels: index.name ∈ {backlink}, index.mode ∈ {full, reconcile}.',
  });
  return _rebuildCounter;
}

let _rebuildDurationHist: Histogram | null = null;
function rebuildDurationHist(): Histogram {
  _rebuildDurationHist ||= getMeter().createHistogram('ok.index.rebuild_duration_ms', {
    description:
      'Duration of derived-index rebuild passes in milliseconds. Same bounded label pair as ok.index.rebuild_total.',
    unit: 'ms',
  });
  return _rebuildDurationHist;
}

export async function instrumentIndexRebuild<T>(
  name: IndexName,
  mode: IndexRebuildMode,
  fn: () => Promise<T>,
  resultAttrs?: (result: T) => Attributes,
): Promise<T> {
  return withSpan(
    'ok.index.rebuild',
    { attributes: { 'index.name': name, 'index.mode': mode } },
    async (span) => {
      const start = performance.now();
      try {
        const result = await fn();
        if (resultAttrs) span.setAttributes(resultAttrs(result));
        return result;
      } finally {
        const attrs = { 'index.name': name, 'index.mode': mode };
        rebuildCounter().add(1, attrs);
        rebuildDurationHist().record(performance.now() - start, attrs);
      }
    },
  );
}

export function __resetIndexTelemetryForTests(): void {
  _rebuildCounter = null;
  _rebuildDurationHist = null;
}
