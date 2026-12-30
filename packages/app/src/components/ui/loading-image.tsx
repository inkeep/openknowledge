import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  unversionedAssetHref,
  versionedAssetHref,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { useLingui } from '@lingui/react/macro';
import { ImageOff } from 'lucide-react';
import type { CSSProperties, ImgHTMLAttributes, ReactNode } from 'react';
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from 'react';
import { OPT_OUT_ATTR } from '@/editor/clipboard/clipboard-sanitize';
import type { AssetVersion } from '@/editor/components/asset-upload-view';
import type { ImageTargetExistence } from '@/editor/components/image-target-existence';
import { cn } from '@/lib/utils';

type LoadingImageProps = ImgHTMLAttributes<HTMLImageElement> & {
  width?: number | string;
  height?: number | string;
  loadingTestId?: string;
  slotTestId?: string;
  slotClassName?: string;
  heldSize?: { readonly width: number; readonly height: number };
  targetExistence?: ImageTargetExistence;
  version?: AssetVersion;
  awaitingSource?: boolean;
  loadedOverlay?: ReactNode;
  overlay?: ReactNode;
  onSettled?: () => void;
  onUndisplayable?: () => void;
  selectLocalFile?: (
    selectedSrc: string,
  ) => { path: string; checkMissing: (signal: AbortSignal) => Promise<boolean> } | undefined;
};

type ImageState = {
  kind: 'loading' | 'loaded' | 'checking' | 'not-found' | 'undisplayable';
  localPath?: string;
};

function selectedSource(img: HTMLImageElement): string {
  return img.currentSrc || (img.srcset ? '' : img.src);
}

function hasIntrinsicDimensions(
  width: number | string | undefined,
  height: number | string | undefined,
): width is number {
  return typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0;
}

function computeSlotStyle(
  width: number | string | undefined,
  height: number | string | undefined,
  inherited: CSSProperties | undefined,
): CSSProperties | undefined {
  if (hasIntrinsicDimensions(width, height)) {
    return {
      ...inherited,
      width: `${width}px`,
      aspectRatio: `${width} / ${height}`,
    };
  }
  return inherited;
}

export function LoadingImage({
  width,
  height,
  loadingTestId = 'image-loading-skeleton',
  slotTestId = 'image-slot',
  slotClassName,
  heldSize,
  className,
  onClick,
  onLoad,
  onError,
  src,
  style,
  alt = '',
  targetExistence = 'unknown',
  version,
  awaitingSource = false,
  onUndisplayable,
  selectLocalFile,
  loadedOverlay,
  overlay,
  onSettled,
  ...imgProps
}: LoadingImageProps) {
  const { t } = useLingui();
  const errorTargetId = useId();
  const imgRef = useRef<HTMLImageElement>(null);
  const [state, setState] = useState<ImageState>({ kind: 'loading' });
  const loaded = state.kind === 'loaded';
  const checking = state.kind === 'checking';
  const [reloadNonce, setReloadNonce] = useState(0);
  const intrinsic = hasIntrinsicDimensions(width, height);
  const slotStyle = heldSize ?? computeSlotStyle(width, height, style);
  const awaitingListing = version?.kind === 'awaiting-listing';
  const saved = version?.kind === 'known' ? version.saved : undefined;
  const versionedSrc =
    src === undefined || version?.kind !== 'known' ? src : versionedAssetHref(src, version.version);
  const [failedSavedSrc, setFailedSavedSrc] = useState<string>();
  const savedFailed = failedSavedSrc !== undefined && failedSavedSrc === versionedSrc;
  const asksForCurrent = saved === 'listing-overdue' && savedFailed;
  const requestSrc = asksForCurrent ? unversionedAssetHref(failedSavedSrc) : versionedSrc;
  const unconfirmed = saved !== undefined && !asksForCurrent;
  const loading = state.kind === 'loading' || checking || (unconfirmed && !loaded);
  if (saved === undefined && failedSavedSrc !== undefined) {
    setFailedSavedSrc(undefined);
    if (savedFailed && !loaded) {
      setState({ kind: 'loading' });
      setReloadNonce((n) => n + 1);
    }
  }
  const askedUnconfirmedRef = useRef<string>(undefined);
  const selectFile = useEffectEvent((href: string) => selectLocalFile?.(href));
  const checkedSrc = selectLocalFile === undefined ? undefined : requestSrc;
  const checkedSrcSet = selectLocalFile === undefined ? undefined : imgProps.srcSet;
  const checkedSizes = selectLocalFile === undefined ? undefined : imgProps.sizes;
  const checkedCrossOrigin = selectLocalFile === undefined ? undefined : imgProps.crossOrigin;
  const checkedReferrerPolicy = selectLocalFile === undefined ? undefined : imgProps.referrerPolicy;

  // biome-ignore lint/correctness/useExhaustiveDependencies: a remount brings another image element to wait for.
  useLayoutEffect(() => {
    const image = imgRef.current;
    if (
      !onSettled ||
      !image ||
      awaitingListing ||
      awaitingSource ||
      (!requestSrc && !imgProps.srcSet)
    )
      return;
    const waiting = new AbortController();
    const { signal } = waiting;
    const settle = () => {
      if (!signal.aborted) onSettled();
    };
    const settleDecoded = () => void image.decode().then(settle, settle);
    if (image.complete) {
      settleDecoded();
    } else {
      image.addEventListener('load', settleDecoded, { signal });
      image.addEventListener('error', settle, { signal });
    }
    return () => waiting.abort();
  }, [onSettled, requestSrc, imgProps.srcSet, awaitingListing, awaitingSource, reloadNonce]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: source selection and remounts are observed through the image element.
  useLayoutEffect(() => {
    const img = imgRef.current;
    if (!img || (src === undefined && awaitingSource)) {
      setState({ kind: 'loading' });
      return;
    }

    if (unconfirmed) askedUnconfirmedRef.current = versionedSrc;
    let settled = false;
    let failedSrc: string | undefined;
    let pending: AbortController | undefined;
    const load = () => {
      settled = true;
      failedSrc = undefined;
      askedUnconfirmedRef.current = undefined;
      if (unconfirmed) setFailedSavedSrc(undefined);
      pending?.abort();
      setState({ kind: 'loaded', localPath: selectFile(selectedSource(img))?.path });
    };
    const fail = () => {
      settled = true;
      const href = selectedSource(img);
      if (failedSrc === href) return;
      failedSrc = href;
      pending?.abort();
      if (unconfirmed) setFailedSavedSrc(versionedSrc);
      else if (versionedSrc !== undefined && askedUnconfirmedRef.current === versionedSrc) {
        askedUnconfirmedRef.current = undefined;
        setState({ kind: 'loading' });
        setReloadNonce((n) => n + 1);
        return;
      }
      const file = selectFile(href);
      if (!file) {
        setState({ kind: 'undisplayable' });
        return;
      }
      const attempt = new AbortController();
      pending = attempt;
      setState({ kind: 'checking' });
      void file.checkMissing(attempt.signal).then((missing) => {
        if (!attempt.signal.aborted && selectedSource(img) === href)
          setState({ kind: missing ? 'not-found' : 'undisplayable', localPath: file.path });
      });
    };

    img.addEventListener('load', load);
    img.addEventListener('error', fail);
    setState(
      img.complete
        ? { kind: 'loaded', localPath: selectFile(selectedSource(img))?.path }
        : { kind: 'loading' },
    );
    if (img.complete && typeof img.decode === 'function') {
      const href = selectedSource(img);
      void img.decode().catch(() => {
        if (!settled && selectedSource(img) === href) fail();
      });
    }
    return () => {
      settled = true;
      pending?.abort();
      img.removeEventListener('load', load);
      img.removeEventListener('error', fail);
    };
  }, [
    src,
    checkedSrc,
    checkedSrcSet,
    checkedSizes,
    checkedCrossOrigin,
    checkedReferrerPolicy,
    awaitingListing,
    unconfirmed,
    awaitingSource,
    reloadNonce,
  ]);

  const useListing = selectLocalFile === undefined || (!loading && state.localPath === undefined);
  const listingMissing = useListing && targetExistence === 'missing';
  const previousTargetRef = useRef({ src, existence: targetExistence });
  useEffect(() => {
    const previous = previousTargetRef.current;
    previousTargetRef.current = { src, existence: targetExistence };
    if (
      previous.existence === 'missing' &&
      targetExistence !== 'missing' &&
      useListing &&
      (selectLocalFile === undefined || previous.src === src)
    ) {
      setState({ kind: 'loading' });
      setReloadNonce((n) => n + 1);
    }
  }, [selectLocalFile, src, targetExistence, useListing]);

  const errorKind = listingMissing ? 'not-found' : loading || loaded ? null : state.kind;
  const onUndisplayableRef = useRef(onUndisplayable);
  useEffect(() => {
    onUndisplayableRef.current = onUndisplayable;
  });
  useEffect(() => {
    if (errorKind === 'undisplayable') onUndisplayableRef.current?.();
  }, [errorKind]);

  const errorTarget = state.localPath === undefined ? src : escapeNameForDisplay(state.localPath);
  const errorLabel = alt || errorTarget || '';
  const describedBy =
    state.localPath !== undefined && alt && alt !== errorTarget ? errorTargetId : undefined;
  const errorMessage =
    errorKind === 'not-found' ? t`Image not found` : t`Image couldn't be displayed`;
  const errorAriaLabel =
    errorKind === 'not-found'
      ? t`Image not found: ${errorLabel}`
      : t`Image couldn't be displayed: ${errorLabel}`;

  return (
    <span
      data-testid={slotTestId}
      data-image-error={errorKind ? 'true' : undefined}
      data-image-error-kind={errorKind ?? undefined}
      className={cn(
        'ok-image-slot relative inline-block overflow-hidden',
        intrinsic && 'max-w-full',
        !intrinsic && !loaded && !errorKind && 'aspect-[16/9] w-full max-w-full',
        slotClassName,
      )}
      style={slotStyle}
    >
      {!loaded && !errorKind && (
        <span
          data-testid={loadingTestId}
          role="status"
          aria-busy="true"
          aria-label={t`Loading image`}
          className="absolute inset-0 animate-pulse rounded-md bg-foreground/10 motion-reduce:animate-none"
        />
      )}
      {awaitingListing ? null : (
        // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- a picture that opens on a click brings its button for the keyboard as loadedOverlay
        <img
          {...imgProps}
          key={reloadNonce}
          ref={imgRef}
          src={requestSrc}
          alt={alt}
          width={width}
          height={height}
          hidden={checking || errorKind ? true : undefined}
          className={cn(
            'block max-w-full transition-opacity motion-reduce:transition-none',
            intrinsic && 'my-0! align-top',
            loading && !intrinsic && 'pointer-events-none absolute inset-0 m-0! size-full!',
            loaded ? 'opacity-100' : 'opacity-0',
            className,
          )}
          onClick={loaded ? onClick : undefined}
          onLoad={onLoad}
          onError={onError}
        />
      )}
      {loaded && !errorKind ? loadedOverlay : null}
      {overlay}
      {errorKind && (
        <span
          role="img"
          aria-label={errorAriaLabel}
          aria-describedby={describedBy}
          {...{ [OPT_OUT_ATTR]: 'true' }}
          className="ok-image-error-placeholder box-border inline-grid max-w-full grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 rounded-md border border-dashed px-2 py-1 text-foreground"
        >
          <ImageOff aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0">
            <span className="ok-image-error-message block text-xs font-medium">{errorMessage}</span>
            {errorTarget ? (
              <span
                className="ok-image-error-target block max-w-[24ch] truncate font-mono text-xs"
                id={describedBy}
                title={errorTarget}
              >
                {errorTarget}
              </span>
            ) : null}
          </span>
        </span>
      )}
    </span>
  );
}
