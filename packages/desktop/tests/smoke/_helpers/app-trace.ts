import type { ElectronApplication, TestInfo } from '@playwright/test';

const TRACE_SAVE_BOUND_MS = 20_000;

export interface AppTrace {
  readonly saveTo: (path: string) => Promise<void>;
}

export function recordAppTrace(app: ElectronApplication): AppTrace {
  const { tracing } = app.context();
  const started = tracing.start({ snapshots: true });
  started.catch(() => {});
  return {
    saveTo: async (path) => {
      await started;
      await tracing.stop({ path });
    },
  };
}

function withinSaveBound(work: Promise<void>): Promise<void> {
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => reject(new Error(`the app did not hand it over within ${TRACE_SAVE_BOUND_MS} ms`)),
    TRACE_SAVE_BOUND_MS,
  );
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

export async function attachAppTraces(
  testInfo: Pick<TestInfo, 'attach' | 'outputPath'>,
  traces: readonly AppTrace[],
): Promise<void> {
  for (const [slot, trace] of traces.entries()) {
    const path = testInfo.outputPath(`app-trace-${slot}.zip`);
    try {
      await withinSaveBound(trace.saveTo(path));
      await testInfo.attach('trace', { path, contentType: 'application/zip' });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[smoke-test] no page trace of app ${slot}: ${reason}`);
    }
  }
}
