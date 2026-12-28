import type { UploadListingState } from '@inkeep/openknowledge-core/uploads';
import { parsePdfAnchor } from '@inkeep/openknowledge-core/utils/pdf-anchor';
import { Trans, useLingui } from '@lingui/react/macro';
import { ChevronDown, PanelLeft, ZoomIn, ZoomOut } from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { AssetUploadPlaceholder, PendingLocalAsset } from '@/components/AssetUploadPlaceholder';
import { MediaNotShared, MediaUnavailable } from '@/components/MediaUnavailable';
import { ReportBugAction } from '@/components/ReportBugAction';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Input } from '@/components/ui/input';
import { CouldNotLoadFile } from '@/components/ViewerStatusPane';
import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';
import { OUT_OF_SCOPE_FILE_MESSAGE } from '@/lib/asset-read-refusal-copy';
import { forbiddenRefusal } from '@/lib/asset-text-client';
import { readOfflineAssetForUrl } from '@/lib/offline-assets';
import { pdfPrintPictures } from '@/lib/pdf-print-picture';
import { cn } from '@/lib/utils';
import { assetNotReadyState } from './asset-not-ready.ts';
import {
  type LocalCopy,
  useFramedAssetRender,
  useLocalCopyAttempt,
} from './asset-render-source.ts';
import {
  type AssetVersion,
  assetRequestHref,
  useAssetFileName,
  useAssetReadKey,
  useAssetRenderPath,
  useAssetRequest,
  useAssetVersion,
} from './asset-upload-view.ts';
import { MissingMediaFile } from './File.tsx';
import { InlinePropText } from './InlineTextEdit.tsx';
import { useMediaFileGone } from './image-target-existence.ts';
import { computeBaseScale, type PdfLayoutMode } from './pdf-layout.ts';

interface PdfViewerProps {
  url?: string;
  local?: LocalCopy;
  version?: AssetVersion;
  title?: string;
  anchor?: string;
  fillContainer?: boolean;
  openElsewhere?: ReactNode;
  onLinkLoaded?: (url: string) => void;
  onLinkFailed?: (url: string) => void;
  onRetry?: () => void;
}

type PdfProps = Omit<
  PdfViewerProps,
  'url' | 'local' | 'version' | 'openElsewhere' | 'onLinkLoaded' | 'onLinkFailed' | 'onRetry'
> & { src?: string };

const DEFAULT_HEIGHT_PX = 600;
const PRINTED_LONGER_SIDE_PX = 1650;

type LayoutMode = PdfLayoutMode;

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 3.0;
const ZOOM_STEP = 0.25;

type PdfJsModule = typeof import('pdfjs-dist');
let pdfjsPromise: Promise<PdfJsModule> | null = null;
function loadPdfjs(): Promise<PdfJsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const mod = await import('pdfjs-dist');
      if (!mod.GlobalWorkerOptions.workerSrc) {
        const workerUrl = (await import('./pdf.worker.ts?worker&url')).default;
        mod.GlobalWorkerOptions.workerSrc = workerUrl;
      }
      return mod;
    })();
    pdfjsPromise.catch(() => {
      pdfjsPromise = null;
    });
  }
  return pdfjsPromise;
}

interface PageInfo {
  pageNumber: number;
  naturalWidth: number;
  naturalHeight: number;
}

type PdfDoc = import('pdfjs-dist').PDFDocumentProxy;
type PdfLoadingTask = import('pdfjs-dist').PDFDocumentLoadingTask;

interface PdfFailure {
  readonly reason?: string;
  readonly final?: true;
  readonly needsPassword?: true;
}

type OutrightRefusal = 'refused' | 'out_of_scope';

class PdfAccessRefusedError extends Error {
  readonly refusal: OutrightRefusal;
  constructor(refusal: OutrightRefusal) {
    super('The server refused access to this PDF');
    this.name = 'PdfAccessRefusedError';
    this.refusal = refusal;
  }
}

async function refusedOutright(
  url: string,
  signal: AbortSignal,
): Promise<OutrightRefusal | undefined> {
  let response: Response;
  try {
    response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', signal });
  } catch {
    return undefined;
  }
  if (response.status !== 403) {
    await response.body?.cancel().catch(() => {});
    return undefined;
  }
  const refusal = await forbiddenRefusal(response);
  if (refusal === 'link_expired') return undefined;
  return refusal ?? 'refused';
}

async function openSavedCopy(
  pdfjs: PdfJsModule,
  url: string,
  task: PdfLoadingTask,
  onTask: (task: PdfLoadingTask) => void,
  error: unknown,
  signal: AbortSignal,
): Promise<PdfDoc> {
  const saved = await readOfflineAssetForUrl(url);
  if (saved === null) throw error;
  void task.destroy().catch(() => {});
  const data = new Uint8Array(await saved.arrayBuffer());
  signal.throwIfAborted();
  const fallback = pdfjs.getDocument({ data });
  onTask(fallback);
  return fallback.promise;
}

async function openPdfDocument(
  pdfjs: PdfJsModule,
  url: string,
  onTask: (task: PdfLoadingTask) => void,
  signal: AbortSignal,
): Promise<PdfDoc> {
  const task = pdfjs.getDocument({ url });
  onTask(task);
  try {
    return await task.promise;
  } catch (error) {
    if (task.destroyed) throw error;
    if (isRefusedLink(error)) {
      void task.destroy().catch(() => {});
      const refusal = await refusedOutright(url, signal);
      signal.throwIfAborted();
      if (refusal !== undefined) throw new PdfAccessRefusedError(refusal);
      const again = pdfjs.getDocument({ url });
      onTask(again);
      try {
        return await again.promise;
      } catch (retryError) {
        if (again.destroyed || isPdfAnswer(retryError)) throw retryError;
        return openSavedCopy(pdfjs, url, again, onTask, retryError, signal);
      }
    }
    if (isPdfAnswer(error)) throw error;
    return openSavedCopy(pdfjs, url, task, onTask, error, signal);
  }
}

const PDF_ANSWERS = new Set([
  'ResponseException',
  'PasswordException',
  'InvalidPDFException',
  'AbortException',
]);

function isPdfAnswer(err: unknown): boolean {
  return err instanceof Error && PDF_ANSWERS.has(err.name);
}

const LINK_PDF_ANSWERS = new Set(['PasswordException', 'InvalidPDFException', 'AbortException']);

function isLinkLoadFailure(err: unknown): boolean {
  return !(err instanceof Error && LINK_PDF_ANSWERS.has(err.name));
}

async function openLinkedPdfDocument(
  pdfjs: PdfJsModule,
  url: string,
  onTask: (task: PdfLoadingTask) => void,
): Promise<PdfDoc> {
  const task = pdfjs.getDocument({ url });
  onTask(task);
  return task.promise;
}

function isNamedError(err: unknown, name: string): boolean {
  return err instanceof Error && err.name === name;
}

function isRenderingCancelledError(err: unknown): boolean {
  return isNamedError(err, 'RenderingCancelledException');
}

function isRefusedLink(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === 'ResponseException' &&
    'status' in err &&
    err.status === 403
  );
}

function isConflictResponse(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.name === 'ResponseException' &&
    'status' in err &&
    err.status === 409
  );
}

interface ReadingPlace {
  page: HTMLCanvasElement;
  into: number;
  picked: boolean;
  moving: boolean;
}

function scrollTopAt(container: HTMLElement, { page, into }: ReadingPlace): number {
  return Math.min(
    page.offsetTop - container.offsetTop + into * page.offsetHeight,
    container.scrollHeight - container.clientHeight,
  );
}

function isAt(container: HTMLElement, place: ReadingPlace): boolean {
  return Math.abs(container.scrollTop - scrollTopAt(container, place)) <= 1;
}

function isAtEnd({ scrollTop, scrollHeight, clientHeight }: HTMLElement): boolean {
  return scrollTop > 0 && scrollHeight - clientHeight - scrollTop <= 1;
}

function focusedWithin(container: HTMLElement | null): Element | null {
  const focused = document.activeElement;
  return focused !== null && container?.contains(focused) ? focused : null;
}

async function notReadyStateOf(
  url: string,
  signal: AbortSignal,
): Promise<UploadListingState | undefined> {
  try {
    return await assetNotReadyState(await fetch(url, { credentials: 'same-origin', signal }));
  } catch {
    return undefined;
  }
}

export function Pdf({ src, ...rest }: PdfProps) {
  const { href, local: localUrl, frame } = useFramedAssetRender(src);
  const path = useAssetRenderPath(src);
  const readKey = useAssetReadKey(path);
  const version = useAssetVersion(path);
  const fileName = useAssetFileName(src);
  if (frame.kind === 'refused') return null;
  if (frame.kind === 'not-shared') return <MediaNotShared className="my-2" />;
  const viewer = (
    <PdfSource
      key={readKey}
      {...rest}
      src={src}
      fileName={fileName}
      url={href}
      localUrl={localUrl}
      version={version}
    />
  );
  if (frame.kind === 'bare') return viewer;
  if (frame.kind === 'placeholder')
    return <AssetUploadPlaceholder view={frame.view} fileName={fileName} />;
  return (
    <PendingLocalAsset view={frame.view} fileName={fileName} block>
      {viewer}
    </PendingLocalAsset>
  );
}

function PdfSource({
  src,
  localUrl,
  ...props
}: Omit<PdfViewerProps, 'local'> & { src?: string; localUrl?: string; fileName: string }) {
  const access = useFileAccess();
  const request = useAssetRequest(src);
  const { gone, askAgain } = useMediaFileGone(src, request);
  const localCopy = useLocalCopyAttempt(localUrl);
  const local =
    localCopy.local === undefined ? undefined : { url: localCopy.local, fail: localCopy.fail };
  if (gone) return <MissingMediaFile fileName={props.fileName} title={props.title} />;
  if (request.failed && local === undefined)
    return (
      <MediaUnavailable
        className="my-2"
        onRetry={request.retry}
        message={props.fileName === '' ? undefined : <CouldNotLoadFile fileName={props.fileName} />}
      />
    );
  const link = request.link;
  if (link !== null) {
    return (
      <PdfViewer
        key={link.attempt}
        {...props}
        local={local}
        url={request.href}
        version={undefined}
        onLinkLoaded={link.loaded}
        onLinkFailed={link.loadFailed}
      />
    );
  }
  if (access === null) return <PdfViewer {...props} local={local} onRetry={askAgain} />;
  return <PdfViewer {...props} local={local} url={request.href} />;
}

const FILE_ADDRESS = /\b[a-z][a-z\d+.-]*:\/\/\S+/gi;

function loadFailureOf(err: unknown): string {
  if (typeof err !== 'object' || err === null) return typeof err;
  const name = 'name' in err && typeof err.name === 'string' ? err.name : 'unknown error';
  if ('status' in err && typeof err.status === 'number') return `${name} (status ${err.status})`;
  return 'message' in err && typeof err.message === 'string'
    ? `${name}: ${err.message.replace(FILE_ADDRESS, '[address]')}`
    : name;
}

export function PdfViewer(props: PdfViewerProps & { fileName: string }) {
  const localUrl = props.local?.url;
  const awaitingListing = props.version?.kind === 'awaiting-listing';
  const requestUrl =
    localUrl ?? (props.url === undefined ? undefined : assetRequestHref(props.url, props.version));
  const { height: anchorHeight, viewerFragment } = parsePdfAnchor(props.anchor);
  const heightStyle: string =
    anchorHeight !== null
      ? `${anchorHeight}px`
      : props.fillContainer
        ? '100%'
        : `${DEFAULT_HEIGHT_PX}px`;

  const targetPage = parseTargetPage(viewerFragment);

  const containerRef = useRef<HTMLDivElement>(null);
  const placeRef = useRef<ReadingPlace | null>(null);
  const pageRefs = useRef<Array<HTMLCanvasElement | null>>([]);
  const thumbRefs = useRef<Array<HTMLCanvasElement | null>>([]);
  const docRef = useRef<PdfDoc | null>(null);
  const viewerRef = useRef<HTMLDivElement>(null);
  const failureRef = useRef<HTMLDivElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const focusBeforeFailure = useRef<Element | null>(null);

  const [pages, setPages] = useState<PageInfo[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [failure, setFailure] = useState<PdfFailure | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [notReady, setNotReady] = useState<UploadListingState | null>(null);
  const [currentPage, setCurrentPage] = useState<number>(targetPage ?? 1);
  const [pageInputValue, setPageInputValue] = useState<string>(String(targetPage ?? 1));
  const [zoomScale, setZoomScale] = useState<number>(1);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('fit-width');
  const [showThumbs, setShowThumbs] = useState<boolean>(false);
  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [containerHeight, setContainerHeight] = useState<number>(0);
  const { t } = useLingui();
  const linked = props.onLinkFailed !== undefined;
  const localFailed = useEffectEvent((url: string) => props.local?.fail(url));
  const linkLoaded = useEffectEvent((url: string) => props.onLinkLoaded?.(url));
  const linkFailed = useEffectEvent((url: string) => props.onLinkFailed?.(url));

  const totalPages = pages.length;

  const showNumber = (page: number) => {
    setCurrentPage(page);
    setPageInputValue(String(page));
  };

  const pageRead = (container: HTMLElement) => {
    const edge = container.scrollTop + container.offsetTop + 40;
    const isInView = (canvas: HTMLCanvasElement | null) =>
      canvas !== null && canvas.offsetTop + canvas.offsetHeight > edge;
    const first = pageRefs.current.find(isInView);
    const selected = pageRefs.current[(isAtEnd(container) ? pages.length : currentPage) - 1];
    const inSameRow = selected?.offsetTop === first?.offsetTop;
    return selected && inSameRow && isInView(selected) ? selected : first;
  };

  const countPage = (container: HTMLElement, { page }: ReadingPlace) =>
    showNumber(isAtEnd(container) ? pages.length : pageRefs.current.indexOf(page) + 1);

  const holdPlace = useEffectEvent(() => {
    const container = containerRef.current;
    const place = placeRef.current;
    if (!container || !place) return;
    place.moving = false;
    container.scrollTop = scrollTopAt(container, place);
    if (!place.picked) countPage(container, place);
  });

  const goToPage = (page: number, behavior: ScrollBehavior = smoothScrollBehavior()) => {
    const clamped = Math.max(1, Math.min(totalPages || 1, page));
    showNumber(clamped);
    const container = containerRef.current;
    const canvas = pageRefs.current[clamped - 1];
    if (container && canvas) {
      const place = { page: canvas, into: 0, picked: true, moving: false };
      placeRef.current = place;
      place.moving = !isAt(container, place);
      container.scrollTo({
        top: scrollTopAt(container, place),
        behavior: 'onscrollend' in container ? behavior : 'instant',
      });
    }
  };
  const followAnchor = useEffectEvent((page: number) => goToPage(page, 'instant'));

  // biome-ignore lint/correctness/useExhaustiveDependencies: loadAttempt restarts the load when the member retries.
  useEffect(() => {
    const docUrl = requestUrl;
    if (!docUrl) {
      setLoading(awaitingListing || linked);
      return;
    }
    let cancelled = false;
    let loadingTask: PdfLoadingTask | null = null;
    const lifetime = new AbortController();
    const focusedAtStart = focusedWithin(viewerRef.current);
    setLoading(true);
    setFailure(null);
    setNotReady(null);

    (async () => {
      try {
        const pdfjs = await loadPdfjs();
        if (cancelled) return;
        /*
         * UPSTREAM(mozilla/pdf.js#18015): the `new Function` font/operator
         * compilation path and its `isEvalSupported` opt-out are both gone, so
         * there is no eval left here to harden.
         */
        const onTask = (task: PdfLoadingTask) => {
          loadingTask = task;
        };
        const doc =
          linked && localUrl === undefined
            ? await openLinkedPdfDocument(pdfjs, docUrl, onTask)
            : await openPdfDocument(pdfjs, docUrl, onTask, lifetime.signal);
        if (cancelled) {
          await doc.loadingTask.destroy();
          return;
        }
        docRef.current = doc;

        const meta: PageInfo[] = [];
        for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
          if (cancelled) return;
          const page = await doc.getPage(pageNumber);
          const v = page.getViewport({ scale: 1 });
          meta.push({ pageNumber, naturalWidth: v.width, naturalHeight: v.height });
        }
        if (cancelled) return;
        setPages(meta);
        setLoading(false);
        if (localUrl === undefined) linkLoaded(docUrl);
      } catch (err) {
        if (cancelled) return;
        if (localUrl !== undefined) {
          localFailed(localUrl);
          return;
        }
        if (linked && isLinkLoadFailure(err)) {
          console.warn(`[Pdf] linked document load failed: ${loadFailureOf(err)}`);
          linkFailed(docUrl);
          return;
        }
        const uploadState = isConflictResponse(err)
          ? await notReadyStateOf(docUrl, lifetime.signal)
          : undefined;
        if (cancelled) return;
        const focused =
          focusedWithin(viewerRef.current) ??
          (document.activeElement === document.body ? focusedAtStart : null);
        if (focused !== null) focusBeforeFailure.current = focused;
        setPages([]);
        if (uploadState !== undefined) setNotReady(uploadState);
        else if (err instanceof PdfAccessRefusedError && err.refusal === 'out_of_scope')
          setFailure({ reason: t(OUT_OF_SCOPE_FILE_MESSAGE), final: true });
        else if (err instanceof PdfAccessRefusedError)
          setFailure({
            reason: t`This file could not be opened because access to it was refused.`,
          });
        else if (isRefusedLink(err))
          setFailure({ reason: t`The link to this file expired before it finished loading.` });
        else {
          console.warn(`[Pdf] load failed: ${loadFailureOf(err)}`);
          if (isNamedError(err, 'PasswordException'))
            setFailure({
              reason: t`OpenKnowledge can't open a PDF that needs a password.`,
              final: true,
              needsPassword: true,
            });
          else if (isNamedError(err, 'InvalidPDFException'))
            setFailure({ reason: t`This file isn't a valid PDF.` });
          else setFailure({});
        }
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      lifetime.abort();
      void loadingTask?.destroy().catch(() => {});
      loadingTask = null;
      docRef.current = null;
    };
  }, [requestUrl, localUrl, awaitingListing, linked, t, loadAttempt]);

  useLayoutEffect(() => {
    const focused = focusBeforeFailure.current;
    if (focused === null) return;
    focusBeforeFailure.current = null;
    if (!focused.isConnected) (retryRef.current ?? failureRef.current)?.focus();
  });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientWidth === 0) return;
      setContainerWidth(el.clientWidth);
      setContainerHeight(el.clientHeight);
      holdPlace();
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (pages.length > 0 && targetPage) followAnchor(targetPage);
  }, [pages, targetPage]);

  useEffect(() => {
    const doc = docRef.current;
    const container = containerRef.current;
    if (!doc || !container || pages.length === 0 || containerWidth === 0) return;
    let cancelled = false;
    let activeRenderTask: import('pdfjs-dist').RenderTask | null = null;

    (async () => {
      const dpr = window.devicePixelRatio || 1;
      const undrawn = pages.flatMap((info) => {
        const canvas = pageRefs.current[info.pageNumber - 1];
        if (!canvas) return [];
        const scale =
          computeBaseScale(layoutMode, info, containerWidth, containerHeight) * zoomScale;
        canvas.style.width = `${info.naturalWidth * scale}px`;
        canvas.style.height = `${info.naturalHeight * scale}px`;
        return [{ pageNumber: info.pageNumber, canvas, scale }];
      });
      holdPlace();
      while (undrawn.length > 0) {
        try {
          if (cancelled) return;
          const edge = container.scrollTop + container.offsetTop;
          const inView = undrawn.findIndex(
            (p) => p.canvas.offsetTop + p.canvas.offsetHeight > edge,
          );
          const [{ pageNumber, canvas, scale }] = undrawn.splice(Math.max(inView, 0), 1);
          const page = await doc.getPage(pageNumber);
          if (cancelled) return;
          const viewport = page.getViewport({ scale });
          canvas.width = Math.floor(viewport.width * dpr);
          canvas.height = Math.floor(viewport.height * dpr);
          const ctx = canvas.getContext('2d');
          if (!ctx) continue;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          activeRenderTask = page.render({ canvas, canvasContext: ctx, viewport });
          await activeRenderTask.promise;
          activeRenderTask = null;
        } catch (err) {
          if (cancelled || isRenderingCancelledError(err) || docRef.current !== doc) return;
          console.warn('[Pdf] page render failed:', err);
          setFailure((shown) => shown ?? {});
        }
      }
    })();

    return () => {
      cancelled = true;
      if (activeRenderTask) {
        try {
          activeRenderTask.cancel();
        } catch {}
        activeRenderTask = null;
      }
    };
  }, [pages, layoutMode, zoomScale, containerWidth, containerHeight]);

  useEffect(() => {
    if (!showThumbs) return;
    const doc = docRef.current;
    if (!doc || pages.length === 0) return;
    let cancelled = false;
    let activeRenderTask: import('pdfjs-dist').RenderTask | null = null;
    (async () => {
      try {
        const dpr = window.devicePixelRatio || 1;
        for (const info of pages) {
          if (cancelled) return;
          const canvas = thumbRefs.current[info.pageNumber - 1];
          if (!canvas) continue;
          const thumbScale = 120 / info.naturalWidth;
          const page = await doc.getPage(info.pageNumber);
          if (cancelled) return;
          const viewport = page.getViewport({ scale: thumbScale });
          canvas.width = Math.floor(viewport.width * dpr);
          canvas.height = Math.floor(viewport.height * dpr);
          canvas.style.width = `${viewport.width}px`;
          canvas.style.height = `${viewport.height}px`;
          const ctx = canvas.getContext('2d');
          if (!ctx) continue;
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          activeRenderTask = page.render({ canvas, canvasContext: ctx, viewport });
          await activeRenderTask.promise;
          activeRenderTask = null;
        }
      } catch (err) {
        if (!isRenderingCancelledError(err)) {
          console.warn('[Pdf] thumbnail render failed:', err);
        }
      }
    })();
    return () => {
      cancelled = true;
      if (activeRenderTask) {
        try {
          activeRenderTask.cancel();
        } catch {}
        activeRenderTask = null;
      }
    };
  }, [showThumbs, pages]);

  const followScroll = useEffectEvent((container: HTMLElement, event: Event) => {
    const place = placeRef.current;
    if (place?.moving && event.type === 'scroll' && 'onscrollend' in container) return;
    if (place) {
      place.moving = false;
      if (isAt(container, place)) return;
    }
    const page = pageRead(container);
    if (!page) return;
    const into = (container.scrollTop + container.offsetTop - page.offsetTop) / page.offsetHeight;
    placeRef.current = { page, into, picked: false, moving: false };
    countPage(container, placeRef.current);
  });
  useEffect(() => {
    const container = containerRef.current;
    if (!container || pages.length === 0) return;
    const onScroll = (event: Event) => followScroll(container, event);
    container.addEventListener('scroll', onScroll, { passive: true });
    container.addEventListener('scrollend', onScroll);
    return () => {
      placeRef.current = null;
      container.removeEventListener('scroll', onScroll);
      container.removeEventListener('scrollend', onScroll);
    };
  }, [pages]);

  const drawForPrint = useEffectEvent(async () => {
    const pageNumber = Math.min(currentPage, totalPages);
    const page = await docRef.current?.getPage(pageNumber);
    if (!page) throw new Error('The PDF is not loaded');
    const { width, height } = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: PRINTED_LONGER_SIDE_PX / Math.max(width, height) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', t`Page ${pageNumber}`);
    await page.render({ canvas, viewport, intent: 'print' }).promise;
    return canvas;
  });
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    pdfPrintPictures.set(viewer, () => drawForPrint());
    return () => {
      pdfPrintPictures.delete(viewer);
    };
  }, []);

  const submitPageInput = () => {
    const n = Number.parseInt(pageInputValue, 10);
    if (Number.isNaN(n)) {
      setPageInputValue(String(currentPage));
      return;
    }
    goToPage(n);
  };

  const zoomIn = () => setZoomScale((z) => Math.min(ZOOM_MAX, +(z + ZOOM_STEP).toFixed(2)));
  const zoomOut = () => setZoomScale((z) => Math.max(ZOOM_MIN, +(z - ZOOM_STEP).toFixed(2)));
  const selectLayout = (mode: LayoutMode) => {
    setLayoutMode(mode);
    setZoomScale(1);
  };

  return (
    <div
      className="ok-pdf"
      data-pdf-name={props.title || props.fileName}
      aria-busy={loading}
      ref={viewerRef}
      style={{ height: heightStyle }}
    >
      <div className="ok-pdf-toolbar" contentEditable={false}>
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={() => setShowThumbs((v) => !v)}
          aria-label={showThumbs ? t`Hide thumbnails` : t`Show thumbnails`}
          aria-pressed={showThumbs}
          className="aria-pressed:bg-muted aria-pressed:text-foreground"
          title={t`Toggle thumbnails`}
        >
          <PanelLeft aria-hidden="true" />
        </Button>
        <InlinePropText
          propName="title"
          value={props.title}
          fallback="PDF"
          className="ok-pdf-title"
          ariaLabel={t`Title`}
        />
        {totalPages > 0 && (
          <div className="ok-pdf-controls">
            <form
              className="ok-pdf-page-form"
              onSubmit={(e) => {
                e.preventDefault();
                submitPageInput();
              }}
            >
              <Input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                className="h-6 w-10 rounded-md px-1 text-center tabular-nums pointer-coarse:h-9 md:text-xs"
                value={pageInputValue}
                onChange={(e) => setPageInputValue(e.target.value.replace(/[^0-9]/g, ''))}
                onBlur={() =>
                  Number(pageInputValue) === currentPage
                    ? setPageInputValue(String(currentPage))
                    : submitPageInput()
                }
                aria-label={t`Page number`}
              />
            </form>
            <span className="ok-pdf-page-of">
              <Trans>of {totalPages}</Trans>
            </span>

            <span className="ok-pdf-divider" aria-hidden="true" />

            <Button
              variant="ghost"
              size="icon-xs"
              onClick={zoomOut}
              disabled={zoomScale <= ZOOM_MIN}
              aria-label={t`Zoom out`}
              title={t`Zoom out`}
            >
              <ZoomOut aria-hidden="true" />
            </Button>
            <span className="ok-pdf-zoom-display" aria-live="polite">
              {Math.round(zoomScale * 100)}%
            </span>
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={zoomIn}
              disabled={zoomScale >= ZOOM_MAX}
              aria-label={t`Zoom in`}
              title={t`Zoom in`}
            >
              <ZoomIn aria-hidden="true" />
            </Button>

            <span className="ok-pdf-divider" aria-hidden="true" />

            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t`Layout options`}
                    title={t`Layout`}
                  />
                }
              >
                <ChevronDown aria-hidden="true" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuRadioGroup value={layoutMode} onValueChange={selectLayout}>
                  <DropdownMenuRadioItem value="fit-width" closeOnClick>
                    <Trans>Fit width</Trans>
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="fit-height" closeOnClick>
                    <Trans>Fit height</Trans>
                  </DropdownMenuRadioItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuRadioItem value="single" closeOnClick>
                    <Trans>Single page</Trans>
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="two-odd" closeOnClick>
                    <Trans>Two-page (odd)</Trans>
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="two-even" closeOnClick>
                    <Trans>Two-page (even)</Trans>
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        )}
      </div>

      <div className="ok-pdf-body">
        {showThumbs && (
          <aside className="ok-pdf-sidebar" aria-label={t`Page thumbnails`}>
            {pages.map((info, i) => {
              const { pageNumber } = info;
              return (
                <Button
                  key={pageNumber}
                  variant="ghost"
                  size={null}
                  className="flex-col gap-0.5 p-1 text-2xs font-normal tabular-nums aria-[current=page]:border-ring aria-[current=page]:bg-muted"
                  aria-current={currentPage === pageNumber ? 'page' : undefined}
                  onClick={() => goToPage(pageNumber)}
                  aria-label={t`Jump to page ${pageNumber}`}
                >
                  <canvas
                    ref={(el) => {
                      thumbRefs.current[i] = el;
                    }}
                    className="ok-pdf-thumb-canvas"
                  />
                  <span>{pageNumber}</span>
                </Button>
              );
            })}
          </aside>
        )}
        <div className="ok-pdf-pages" ref={containerRef} data-layout={layoutMode}>
          {loading && (
            <div className="ok-pdf-loading">
              <Trans>Loading PDF</Trans>
            </div>
          )}
          {notReady && (
            <div ref={failureRef} tabIndex={-1}>
              <AssetUploadPlaceholder
                view={notReady === 'incomplete' ? { kind: 'unfinished' } : { kind: 'uploading' }}
                fileName={props.fileName}
              />
            </div>
          )}
          {failure && (
            <div
              className={cn(
                'flex w-full flex-col items-center p-4 text-center',
                props.fillContainer && 'my-auto',
              )}
            >
              <div
                className="flex max-w-full flex-col gap-2 wrap-anywhere"
                role="alert"
                ref={failureRef}
                tabIndex={-1}
              >
                <div className="font-medium text-sm **:data-[slot=entity-name]:font-semibold">
                  {props.fileName === '' ? (
                    <span>
                      <Trans>This PDF couldn't be loaded.</Trans>
                    </span>
                  ) : (
                    <CouldNotLoadFile fileName={props.fileName} />
                  )}
                </div>
                {failure.reason && (
                  <div className="text-muted-foreground text-xs">{failure.reason}</div>
                )}
              </div>
              {!failure.final && (
                <Button
                  ref={retryRef}
                  variant={props.fillContainer ? 'default' : 'outline'}
                  size="sm"
                  className="mt-4"
                  onClick={() => {
                    setLoadAttempt((attempt) => attempt + 1);
                    props.onRetry?.();
                  }}
                >
                  <Trans>Retry</Trans>
                </Button>
              )}
              {failure.needsPassword && props.openElsewhere && (
                <div className="mt-4">{props.openElsewhere}</div>
              )}
              {props.fillContainer && <ReportBugAction request={{ kind: 'page' }} />}
            </div>
          )}
          {Array.from({ length: totalPages }, (_, i) => {
            const pageNumber = i + 1;
            return (
              <canvas
                key={pageNumber}
                ref={(el) => {
                  pageRefs.current[i] = el;
                }}
                className="ok-pdf-page"
                aria-label={t`Page ${pageNumber}`}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}

function parseTargetPage(viewerFragment: string): number | null {
  if (!viewerFragment) return null;
  for (const segment of viewerFragment.split('&')) {
    const eq = segment.indexOf('=');
    if (eq < 0) continue;
    if (segment.slice(0, eq) === 'page') {
      const n = Number.parseInt(segment.slice(eq + 1), 10);
      if (!Number.isNaN(n) && n >= 1) return n;
    }
  }
  return null;
}
