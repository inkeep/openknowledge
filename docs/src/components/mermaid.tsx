'use client';

import type { RenderResult } from 'mermaid';
import { catchError } from 'next/error';
import { useTheme } from 'next-themes';
import {
  Suspense,
  use,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

const IDLE_MOUNT_TIMEOUT_MS = 300;

export function scheduleMermaid(container: Element, mount: () => void) {
  if (typeof IntersectionObserver === 'undefined') {
    mount();
    return;
  }

  let watching = true;
  let cancel: (() => void) | undefined;
  const observer = new IntersectionObserver(
    (entries) => {
      if (!watching || !entries.some((entry) => entry.isIntersecting)) return;
      watching = false;
      observer.disconnect();
      if (typeof window.requestIdleCallback === 'function') {
        const id = window.requestIdleCallback(mount, { timeout: IDLE_MOUNT_TIMEOUT_MS });
        cancel = () => window.cancelIdleCallback(id);
      } else {
        const id = window.setTimeout(mount, 0);
        cancel = () => window.clearTimeout(id);
      }
    },
    { rootMargin: '200px' },
  );
  observer.observe(container);
  return () => {
    watching = false;
    observer.disconnect();
    cancel?.();
  };
}

export function Mermaid({ chart }: { chart: string }) {
  const [mounted, setMounted] = useState(false);
  const [failed, setFailed] = useState(false);

  const container = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (container.current) return scheduleMermaid(container.current, () => setMounted(true));
  }, []);

  return (
    <figure ref={container} aria-label="Diagram" tabIndex={-1} className="not-prose min-h-[70px]">
      <span role="status" className="sr-only">
        {failed ? failureMessage : ''}
      </span>
      {mounted ? (
        <MermaidBoundary
          key={chart}
          reportFailure={setFailed}
          onRetry={() => {
            cachePromise.forgetRejected();
            container.current?.focus();
          }}
        >
          <MermaidDiagram chart={chart} />
        </MermaidBoundary>
      ) : (
        placeholder
      )}
    </figure>
  );
}

const placeholder = <div className="min-h-[70px]" aria-busy="true" />;

const failureMessage = 'Diagram couldn’t load.';

const FAILURE_ANNOUNCE_DELAY_MS = 400;

type BoundaryProps = { onRetry: () => void; reportFailure: (failed: boolean) => void };

const MermaidBoundary = catchError(({ onRetry, reportFailure }: BoundaryProps, { reset }) => (
  <div className="flex min-h-[70px] items-center justify-center gap-3 rounded-lg border border-fd-border bg-fd-card px-3 text-fd-foreground text-sm">
    <ReportFailure report={reportFailure} />
    <span aria-hidden="true">{failureMessage}</span>
    <button
      type="button"
      className="rounded-md border border-fd-border bg-fd-background px-3 py-2 font-medium hover:border-fd-foreground focus-visible:outline-2 focus-visible:outline-fd-ring focus-visible:outline-offset-2"
      onClick={() => {
        onRetry();
        reset();
      }}
    >
      Retry
    </button>
  </div>
));

function ReportFailure({ report }: { report: (failed: boolean) => void }) {
  useEffect(() => announceFailure(report), [report]);
  return null;
}

function announceFailure(report: (failed: boolean) => void) {
  const announce = setTimeout(() => report(true), FAILURE_ANNOUNCE_DELAY_MS);
  return () => {
    clearTimeout(announce);
    report(false);
  };
}

function createPromiseCache<T>() {
  const cache = new Map<string, Promise<T>>();
  const rejected = new Set<string>();
  const read = (key: string, load: () => Promise<T>) => {
    const cached = cache.get(key);
    if (cached) return cached;
    const promise = load();
    cache.set(key, promise);
    promise.catch(() => rejected.add(key));
    return promise;
  };
  return Object.assign(read, {
    forgetRejected() {
      for (const key of rejected) cache.delete(key);
      rejected.clear();
    },
  });
}

const cachePromise = createPromiseCache<RenderResult>();
let renderCount = 0;
let previousRender: Promise<unknown> = Promise.resolve();

async function importMermaid() {
  const [{ default: mermaid }, { registerMermaidPlugins }] = await Promise.all([
    import('mermaid'),
    import('./mermaid-plugins'),
  ]);
  await registerMermaidPlugins(mermaid);
  return mermaid;
}

let loadedMermaid: ReturnType<typeof importMermaid> | undefined;

function loadMermaid() {
  loadedMermaid ??= importMermaid().catch((error) => {
    loadedMermaid = undefined;
    throw error;
  });
  return loadedMermaid;
}

function renderDiagram(chart: string, theme: string | undefined) {
  const render = async () => {
    const mermaid = await loadMermaid();
    mermaid.initialize({
      startOnLoad: false,
      suppressErrorRendering: true,
      securityLevel: 'loose',
      fontFamily: getComputedStyle(document.body).fontFamily,
      theme: theme === 'dark' ? 'dark' : 'default',
    });

    renderCount += 1;
    return mermaid.render(`_mermaid_${renderCount}_`, chart.replaceAll('\\n', '\n'));
  };
  const next = previousRender.then(render, render);
  previousRender = next;
  return next;
}

function MermaidDiagram({ chart }: { chart: string }) {
  'use no memo';
  const resolvedTheme = useDeferredValue(useTheme().resolvedTheme);
  const diagram = cachePromise(`${chart}-${resolvedTheme}`, () =>
    renderDiagram(chart, resolvedTheme),
  );

  return (
    <Suspense fallback={placeholder}>
      <MermaidContent diagram={diagram} />
    </Suspense>
  );
}

function MermaidContent({ diagram }: { diagram: Promise<RenderResult> }) {
  const { svg, bindFunctions } = use(diagram);

  return (
    <div
      ref={(container) => {
        if (container) bindFunctions?.(container);
      }}
      // oxlint-disable-next-line react/no-danger -- mermaid renders trusted SVG
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

export {
  announceFailure as __test_announceFailure,
  createPromiseCache as __test_createPromiseCache,
  renderDiagram as __test_renderDiagram,
};
