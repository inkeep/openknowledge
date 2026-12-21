'use client';

import { useTheme } from 'next-themes';
import { Suspense, use, useDeferredValue, useLayoutEffect, useRef, useState } from 'react';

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

  const container = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (container.current) return scheduleMermaid(container.current, () => setMounted(true));
  }, []);

  const placeholder = <div ref={container} className="min-h-[70px]" aria-busy="true" />;
  if (!mounted) return placeholder;
  return (
    <Suspense fallback={placeholder}>
      <MermaidContent chart={chart} />
    </Suspense>
  );
}

const cache = new Map<string, Promise<unknown>>();
let renderCount = 0;

function cachePromise<T>(key: string, setPromise: () => Promise<T>): Promise<T> {
  const cached = cache.get(key);
  if (cached) return cached as Promise<T>;
  const promise = setPromise();
  cache.set(key, promise);
  return promise;
}

function MermaidContent({ chart }: { chart: string }) {
  'use no memo';
  const resolvedTheme = useDeferredValue(useTheme().resolvedTheme);
  const { default: mermaid } = use(cachePromise('mermaid', () => import('mermaid')));

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'loose',
    fontFamily: 'inherit',
    themeCSS: 'margin: 1.5rem auto 0;',
    theme: resolvedTheme === 'dark' ? 'dark' : 'default',
  });

  const { svg, bindFunctions } = use(
    cachePromise(`${chart}-${resolvedTheme}`, () => {
      renderCount += 1;
      return mermaid.render(`_mermaid_${renderCount}_`, chart.replaceAll('\\n', '\n'));
    }),
  );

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
