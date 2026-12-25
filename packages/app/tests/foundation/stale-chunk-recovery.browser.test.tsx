import { cleanup } from '@testing-library/react';
import { lazy, type ReactElement, type ReactNode, Suspense } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { CommentsBoundary } from '@/comments/CommentsBoundary';
import { CommentsPanelBoundary } from '@/comments/CommentsPanelBoundary';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { DocumentErrorBoundary } from '@/components/DocumentErrorBoundary';
import { LazyOverlay, LazyPanel } from '@/components/LazySurface';
import { LazyTextViewer } from '@/components/LazyTextViewer';
import { RegionErrorBoundary } from '@/components/RegionErrorBoundary';
import { BaseToaster } from '@/components/ui/base-toast';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { showLocaleLoadFailureNotice } from '@/lib/locale-load-failure-notice';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { toast } from '@/lib/toast';
import {
  AFTER_EMPTY_FRAME,
  arrivalOf,
  recordLiveRegions,
} from '@/test-utils/live-region-frames.test-helper';
import { renderWithI18n } from './render-with-i18n.test-helper';

const viewer = vi.hoisted(() => ({ error: undefined as Error | undefined }));

vi.mock('@/components/TextViewer', () => ({
  TextViewer: () => {
    throw viewer.error;
  },
}));

const NOT_FETCHED = "Couldn't load part of the app";
const APP_BROKE = "Couldn't display this tab";
const OFFLINE = /offline/;

const staleChunk = () =>
  new TypeError(
    'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/part-BrwZkGdG.js',
  );
const crash = () => new Error("Cannot read properties of undefined (reading 'rows')");

function Broken({ error }: { error: Error }): never {
  throw error;
}

const PLACES: readonly {
  readonly place: string;
  readonly mount: (error: Error) => ReactElement;
  readonly notFetched: string | RegExp;
  readonly broke: string;
  readonly reloads: boolean;
  readonly knowsOffline: boolean;
}[] = [
  {
    place: 'the whole app',
    mount: (error) => <Broken error={error} />,
    notFetched: NOT_FETCHED,
    broke: APP_BROKE,
    reloads: true,
    knowsOffline: false,
  },
  {
    place: 'an open page',
    mount: (error) => (
      <DocumentErrorBoundary activePath="alpha.md" onRecycle={() => {}}>
        <Broken error={error} />
      </DocumentErrorBoundary>
    ),
    notFetched: NOT_FETCHED,
    broke: "Couldn't open this document",
    reloads: true,
    knowsOffline: false,
  },
  {
    place: 'a part of the window',
    mount: (error) => (
      <RegionErrorBoundary title="Couldn't display this panel">
        <Broken error={error} />
      </RegionErrorBoundary>
    ),
    notFetched: NOT_FETCHED,
    broke: "Couldn't display this panel",
    reloads: true,
    knowsOffline: true,
  },
  {
    place: 'a dialog',
    mount: (error) => (
      <LazyOverlay open onDismiss={() => {}}>
        <Broken error={error} />
      </LazyOverlay>
    ),
    notFetched: NOT_FETCHED,
    broke: APP_BROKE,
    reloads: true,
    knowsOffline: true,
  },
  {
    place: 'a panel',
    mount: (error) => (
      <LazyPanel>
        <Broken error={error} />
      </LazyPanel>
    ),
    notFetched: NOT_FETCHED,
    broke: APP_BROKE,
    reloads: true,
    knowsOffline: true,
  },
  {
    place: 'the text viewer',
    mount: (error) => {
      viewer.error = error;
      return (
        <LazyTextViewer
          fileName="notes.txt"
          extension=".txt"
          loadText={async () => ({ ok: true, text: '' })}
        />
      );
    },
    notFetched: NOT_FETCHED,
    broke: APP_BROKE,
    reloads: true,
    knowsOffline: true,
  },
  {
    place: 'the comments beside a page',
    mount: (error) => (
      <CommentsPanelBoundary>
        <Broken error={error} />
      </CommentsPanelBoundary>
    ),
    notFetched: /^Comments could not load\. .* a newer version of OpenKnowledge/,
    broke: 'Comments could not be loaded.',
    reloads: true,
    knowsOffline: true,
  },
  {
    place: 'the comments inside a page',
    mount: (error) => (
      <CommentsBoundary>
        <Broken error={error} />
      </CommentsBoundary>
    ),
    notFetched: 'A newer version may have been deployed since this tab opened.',
    broke: 'Comments could not be loaded.',
    reloads: false,
    knowsOffline: false,
  },
];

function show(content: ReactNode) {
  cleanup();
  return renderWithI18n(<AppErrorBoundary>{content}</AppErrorBoundary>);
}

const shown = (text: string | RegExp) => page.getByText(text).first();

beforeEach(() => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test.each(PLACES)(
  '$place whose code can no longer be fetched says so, reloads only when asked, and does not blame a crash on it',
  async ({ place, mount, notFetched, broke, reloads, knowsOffline }) => {
    const navigations = catchPageNavigations();

    show(mount(staleChunk()));
    await expect.element(shown(notFetched)).toBeVisible();
    expect(shown(broke).query()).toBeNull();
    const wholeAppGone = document.querySelector('[data-slot="app-error-boundary"]') !== null;
    expect(wholeAppGone).toBe(place === 'the whole app');
    const reload = page.getByRole('button', { name: 'Reload', exact: true });
    expect(navigations).toEqual([]);
    if (reloads) await reload.click();
    else expect(reload.query()).toBeNull();
    expect(navigations.map(({ navigationType }) => navigationType)).toEqual(
      reloads ? ['reload'] : [],
    );

    show(mount(crash()));
    await expect.element(shown(broke)).toBeVisible();
    expect(shown(notFetched).query()).toBeNull();

    if (!knowsOffline) return;
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    show(mount(staleChunk()));
    await expect.element(shown(OFFLINE)).toBeVisible();
    expect(shown(/newer version/).query()).toBeNull();
  },
);

test.each([
  {
    place: 'dialog',
    mount: (children: ReactNode) => (
      <LazyOverlay open onDismiss={() => {}}>
        {children}
      </LazyOverlay>
    ),
  },
  { place: 'panel', mount: (children: ReactNode) => <LazyPanel>{children}</LazyPanel> },
])(
  'a $place still downloading is announced by a region that was there before its text',
  async ({ mount }) => {
    const Downloading = lazy(() => new Promise<never>(() => {}));
    const events = recordLiveRegions();

    show(mount(<Downloading />));

    const region = page.getByRole('status').filter({ hasText: /^Loading$/ });
    await expect.element(region).toBeInTheDocument();
    expect(arrivalOf(events(), region.element(), 'Loading')).toBe(AFTER_EMPTY_FRAME);
  },
);

test('a language that could not be fetched is asked for again by the Reload in its notice', async () => {
  onTestFinished(() => toast.clearAll());
  const navigations = catchPageNavigations();
  show(<BaseToaster />);

  showLocaleLoadFailureNotice({ locale: 'es' });
  await page.getByRole('button', { name: 'Reload', exact: true }).click();

  expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload']);
});

test('a surface whose download failed when it was pointed at still opens when it is pressed', async () => {
  const downloads = [
    () => Promise.reject(staleChunk()),
    () => Promise.resolve({ default: () => <p>Opened</p> }),
  ];
  const Surface = lazyWithPreload(() => {
    const download = downloads.shift();
    if (download === undefined) throw new Error('The surface was downloaded a third time');
    return download();
  });
  await expect(Surface.preload()).rejects.toThrow('Failed to fetch');

  show(
    <Suspense>
      <Surface />
    </Suspense>,
  );

  await expect.element(shown('Opened')).toBeVisible();
});
