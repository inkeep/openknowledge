export type WaterfallPhase =
  | 'appReady'
  | 'bootstrapDone'
  | 'serverSpawned'
  | 'windowCreated'
  | 'loadUrlResolved'
  | 'windowShown';

export interface RendererMarks {
  pageListReadyMs?: number;
  firstContentMs?: number;
}

export interface WaterfallLogger {
  info(payload: Record<string, unknown>, message: string): void;
}

export interface WaterfallPayload {
  appReadyToBootstrapMs?: number;
  bootstrapToSpawnMs?: number;
  rendererPageListMs?: number;
  rendererFirstContentMs?: number;
  totalLaunchToShownMs?: number;
  totalLaunchToFirstContentMs?: number;
  otelEnabled: boolean;
}

export interface StartupWaterfallOptions {
  otelEnabled: boolean;
  flushDeadlineMs?: number;
  onMark?: (mark: { phase: WaterfallPhase; elapsedMs: number }) => void;
  now?: () => number;
}

function round(n: number): number {
  return Math.round(n);
}

function finite(ms: number | undefined): number | undefined {
  return Number.isFinite(ms) ? ms : undefined;
}

function hasBothMarks({ pageListReadyMs, firstContentMs }: RendererMarks): boolean {
  return pageListReadyMs !== undefined && firstContentMs !== undefined;
}

function delta(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined || b === undefined) return undefined;
  return round(b - a);
}

const PHASE_SPANS: ReadonlyArray<{ name: string; from: WaterfallPhase; to: WaterfallPhase }> = [
  { name: 'ok.startup.bootstrap', from: 'appReady', to: 'bootstrapDone' },
  { name: 'ok.startup.spawn', from: 'bootstrapDone', to: 'serverSpawned' },
];

export class StartupWaterfall {
  private readonly marks = new Map<WaterfallPhase, number>();
  private readonly rendererMarks = new Map<number, RendererMarks>();
  private emitted = false;
  otelEnabled: boolean;
  readonly flushDeadlineMs: number;
  private readonly onMark:
    | ((mark: { phase: WaterfallPhase; elapsedMs: number }) => void)
    | undefined;
  private readonly startedAtMs: number;

  constructor(opts: StartupWaterfallOptions) {
    this.otelEnabled = opts.otelEnabled;
    this.flushDeadlineMs = opts.flushDeadlineMs ?? 1500;
    this.onMark = opts.onMark;
    this.startedAtMs = (opts.now ?? Date.now)();
  }

  get lastPhase(): WaterfallPhase | undefined {
    let latest: WaterfallPhase | undefined;
    let latestAt = Number.NEGATIVE_INFINITY;
    for (const [phase, at] of this.marks) {
      if (at >= latestAt) {
        latestAt = at;
        latest = phase;
      }
    }
    return latest;
  }

  mark(phase: WaterfallPhase, atMs: number = Date.now()): void {
    if (this.marks.has(phase)) return;
    this.marks.set(phase, atMs);
    const origin = this.marks.get('appReady') ?? this.startedAtMs;
    try {
      this.onMark?.({ phase, elapsedMs: round(atMs - origin) });
    } catch {}
  }

  ingestRendererMarks(pageId: number, marks: RendererMarks): void {
    const heard = this.rendererMarks.get(pageId);
    this.rendererMarks.set(pageId, {
      pageListReadyMs: finite(marks.pageListReadyMs) ?? heard?.pageListReadyMs,
      firstContentMs: finite(marks.firstContentMs) ?? heard?.firstContentMs,
    });
  }

  private get reportedPage(): RendererMarks {
    const pages = [...this.rendererMarks.values()];
    return pages.find(hasBothMarks) ?? pages[0] ?? {};
  }

  get canEmit(): boolean {
    return !this.emitted && this.marks.has('windowShown');
  }

  get readyToEmit(): boolean {
    return this.canEmit && hasBothMarks(this.reportedPage);
  }

  buildPayload(): WaterfallPayload {
    const appReady = this.marks.get('appReady');
    const bootstrapDone = this.marks.get('bootstrapDone');
    const serverSpawned = this.marks.get('serverSpawned');
    const windowShown = this.marks.get('windowShown');

    const payload: WaterfallPayload = {
      appReadyToBootstrapMs: delta(appReady, bootstrapDone),
      bootstrapToSpawnMs: delta(bootstrapDone, serverSpawned),
      totalLaunchToShownMs: delta(appReady, windowShown),
      otelEnabled: this.otelEnabled,
    };

    const { pageListReadyMs, firstContentMs } = this.reportedPage;
    if (appReady !== undefined && pageListReadyMs !== undefined)
      payload.rendererPageListMs = round(pageListReadyMs - appReady);
    if (appReady !== undefined && firstContentMs !== undefined) {
      payload.rendererFirstContentMs = round(firstContentMs - appReady);
      payload.totalLaunchToFirstContentMs = round(firstContentMs - appReady);
    }

    return payload;
  }

  mainPhaseIntervals(): Array<{ name: string; startMs: number; endMs: number }> {
    const out: Array<{ name: string; startMs: number; endMs: number }> = [];
    for (const { name, from, to } of PHASE_SPANS) {
      const startMs = this.marks.get(from);
      const endMs = this.marks.get(to);
      if (startMs !== undefined && endMs !== undefined && endMs >= startMs) {
        out.push({ name, startMs, endMs });
      }
    }
    return out;
  }

  emit(logger: WaterfallLogger): WaterfallPayload | undefined {
    if (this.emitted) return undefined;
    if (!this.marks.has('windowShown')) return undefined;
    this.emitted = true;
    const payload = this.buildPayload();
    logger.info(payload as unknown as Record<string, unknown>, 'desktop.startup-timeline');
    return payload;
  }
}
