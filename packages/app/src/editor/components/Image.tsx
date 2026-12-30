import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { climbsAboveTopFolder } from '@inkeep/openknowledge-core/markdown/resolve-image-url';
import {
  formatSrcset,
  parseSrcset,
  toDesktopAssetHref,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { type ImgHTMLAttributes, use, useEffect, useState } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { AssetUploadPlaceholder, PendingLocalAsset } from '@/components/AssetUploadPlaceholder';
import { MediaNotShared, MediaUnavailable } from '@/components/MediaUnavailable';
import { SavedImage } from '@/components/SavedImage';
import { LoadingImage } from '@/components/ui/loading-image';
import { useShownCloudBrainOnDesktop } from '@/lib/asset-link';
import { isUndrawableSkillFile } from '@/lib/asset-view';
import { getBrainScopeGeneration, getBrainScopeSignal, useShownBrain } from '@/lib/brain-scope';
import { useLocalSingleFileHost } from '@/lib/local-single-file-host';
import { WIKI_EMBED_IMAGE_RENDER_SOURCE } from '../extensions/media-render-props';
import { viewerImageAttributes } from '../image-viewer/page-images';
import { ExpandImageButton, useImageViewer } from '../image-viewer/use-image-viewer';
import { useFramedAssetRender, useLocalCopyAttempt } from './asset-render-source';
import {
  useAssetFileName,
  useAssetRenderPath,
  useAssetRequest,
  useAssetRequestSrcset,
  useAssetVersion,
  useListedAssetClass,
  usePictureVersion,
  useSavedAssetHref,
} from './asset-upload-view';
import { basenameFromUrl, File } from './File';
import { loneFileImageSelection, useImageTargetExistence } from './image-target-existence';
import {
  PropImagePreview,
  PropImagePreviewContext,
  StandaloneImagePreview,
} from './PropImagePreview';

export interface ImageProps {
  src?: string;
  alt?: string;
  width?: number | string;
  height?: number | string;
  title?: string;
  loading?: 'eager' | 'lazy';
  srcset?: string;
  sizes?: string;
  decoding?: 'sync' | 'async' | 'auto';
  fetchpriority?: 'high' | 'low' | 'auto';
  crossorigin?: '' | 'anonymous' | 'use-credentials';
  referrerpolicy?: string;
}

function resolveLoading(loading: 'eager' | 'lazy' | undefined): 'eager' | 'lazy' {
  return loading ?? 'lazy';
}

function coerceDimension(value: number | string | undefined): number | string | undefined {
  if (typeof value !== 'string') return value;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : value;
}

type BareImgProps = ImageProps & { wiki?: boolean; caption?: string };

interface ExpandableImage {
  readonly fileName: string;
  readonly assetPath: string | null;
  readonly onExpand: (image: HTMLImageElement) => void;
}

export function BareImg({ src, ...rest }: BareImgProps) {
  const hasAddress = src !== undefined && !climbsAboveTopFolder(src);
  const props = { ...rest, src: hasAddress ? src : undefined };
  const { local, frame } = useFramedAssetRender(props.src);
  const fileName = useAssetFileName(props.src);
  const assetPath = useAssetRenderPath(props.src);
  const { openFrom, viewer } = useImageViewer();
  const preview = use(PropImagePreviewContext);
  const unavailable =
    frame.kind === 'refused' || frame.kind === 'not-shared' || frame.kind === 'placeholder';
  const desktop = useShownCloudBrainOnDesktop();
  const waitingForLocalCopy =
    desktop !== null &&
    frame.kind === 'placeholder' &&
    frame.view.kind === 'waiting-for-connection';
  useEffect(() => {
    if (!unavailable || !preview || preview.url !== src) return;
    if (!waitingForLocalCopy) {
      preview.dismiss();
      return;
    }
    const timeout = setTimeout(preview.dismiss, CLOUD_ASSET_LINK_WAIT_MS);
    return () => clearTimeout(timeout);
  }, [unavailable, waitingForLocalCopy, preview, src]);
  if (unavailable && preview && (preview.url === null || waitingForLocalCopy))
    return <StandaloneImagePreview preview={preview} />;
  if (frame.kind === 'refused') return null;
  if (frame.kind === 'not-shared') return <MediaNotShared className="ok-image-unavailable" />;
  const ready = (
    <>
      <ReadyImg {...props} local={local} expandable={{ fileName, assetPath, onExpand: openFrom }} />
      {viewer}
    </>
  );
  if (frame.kind === 'bare') return ready;
  if (frame.kind === 'placeholder')
    return (
      <AssetUploadPlaceholder
        className="ok-image-unavailable"
        view={frame.view}
        fileName={fileName}
      />
    );
  return (
    <PendingLocalAsset view={frame.view} fileName={fileName}>
      {ready}
    </PendingLocalAsset>
  );
}

const NO_FAILED_FALLBACKS: ReadonlySet<string> = new Set();

function withoutCandidates(
  srcset: string | undefined,
  failed: ReadonlySet<string>,
): string | undefined {
  if (srcset === undefined) return undefined;
  const kept = parseSrcset(srcset).filter(
    ({ url }) => !failed.has(URL.parse(url, document.baseURI)?.href ?? url),
  );
  return kept.length === 0 ? undefined : formatSrcset(kept);
}

function ReadyImg(
  props: BareImgProps & { local: string | undefined; expandable: ExpandableImage },
) {
  const requestScope = JSON.stringify([props.crossorigin ?? null, props.referrerpolicy ?? null]);
  const [fallbackFailures, setFallbackFailures] = useState(() => ({
    scope: requestScope,
    urls: NO_FAILED_FALLBACKS,
  }));
  const [undisplayableSrc, setUndisplayableSrc] = useState<string>();
  const failedFallbacks =
    fallbackFailures.scope === requestScope ? fallbackFailures.urls : NO_FAILED_FALLBACKS;
  const targetExistence = useImageTargetExistence(props.src);
  const shown = useShownBrain();
  const request = useAssetRequest(props.src);
  const fileAccess = useFileAccess();
  const { expandable } = props;
  const listedClass = useListedAssetClass(expandable.assetPath);
  const listedVersion = useAssetVersion(expandable.assetPath);
  const pictureVersion = usePictureVersion(expandable.assetPath);
  const version = props.srcset?.trim() ? listedVersion : pictureVersion;
  const savedHref = useSavedAssetHref(expandable.assetPath, version);
  const srcset = useAssetRequestSrcset(props.srcset, version);
  const localCopy = useLocalCopyAttempt(props.local);
  const local = localCopy.local;
  const link = local === undefined ? request.link : null;
  const singleFileHost = useLocalSingleFileHost();
  const loneFile = shown?.kind === 'lone-file' ? shown : undefined;
  const singleFileServer =
    loneFile?.server ?? (singleFileHost === 'browser' ? location.origin : undefined);
  const selectLocalFile =
    singleFileServer !== undefined &&
    !props.wiki &&
    fileAccess === null &&
    props.local === undefined
      ? loneFileImageSelection(singleFileServer, props.src, props.srcset)
      : undefined;
  const mainFailed = request.failed && local === undefined;
  const fallbackSrcSet = mainFailed ? withoutCandidates(srcset.srcSet, failedFallbacks) : undefined;
  const noSource = mainFailed && srcset.settled && fallbackSrcSet === undefined;
  const preview = use(PropImagePreviewContext);
  const handoff = preview?.url === props.src ? preview?.dismiss : undefined;
  const showFile =
    expandable.assetPath !== null &&
    local === undefined &&
    (noSource || undisplayableSrc === props.src) &&
    isUndrawableSkillFile(expandable.assetPath, listedClass);
  useEffect(() => {
    if (noSource || showFile) handoff?.();
  }, [noSource, showFile, handoff]);
  if (preview && (noSource || showFile)) return <StandaloneImagePreview preview={preview} />;
  if (showFile) {
    const alt = props.alt ?? '';
    return (
      <span className="inline-block max-w-full align-bottom in-data-link:pointer-events-none">
        <File
          src={props.src}
          name={expandable.assetPath.endsWith(alt) ? undefined : alt}
          title={props.title}
        />
      </span>
    );
  }
  const isGone =
    noSource && props.srcset === undefined && link?.gone === true && targetExistence === 'missing';
  const imageProps = {
    ...viewerImageAttributes({
      name: expandable.fileName || basenameFromUrl(props.src),
      authoredSrc: props.src,
      assetPath:
        fileAccess === null && fallbackSrcSet === undefined && !noSource
          ? expandable.assetPath
          : null,
      caption: props.caption,
    }),
    onClick: (event: { currentTarget: HTMLImageElement }) =>
      expandable.onExpand(event.currentTarget),
    className: 'cursor-zoom-in',
    overlay: preview && <PropImagePreview preview={preview} />,
    heldSize: preview?.size,
    slotClassName: preview ? 'min-h-32 min-w-[min(100%,10rem)]' : undefined,
    loadedOverlay: !preview && (
      <ExpandImageButton alt={props.alt ?? ''} onExpand={expandable.onExpand} />
    ),
    alt: props.alt ?? '',
    width: coerceDimension(props.width),
    height: coerceDimension(props.height),
    title: props.title,
    loading: resolveLoading(props.loading),
    sizes: props.sizes,
    decoding: props.decoding,
    fetchPriority: props.fetchpriority,
    crossOrigin: props.crossorigin,
    referrerPolicy: props.referrerpolicy as ImgHTMLAttributes<HTMLImageElement>['referrerPolicy'],
  };
  if (noSource && !isGone) {
    const retry = () => {
      setFallbackFailures({ scope: requestScope, urls: NO_FAILED_FALLBACKS });
      srcset.retry();
      void request.retry();
    };
    const unavailable = <MediaUnavailable className="ok-image-unavailable" onRetry={retry} />;
    if (link?.unreachable && savedHref !== undefined) {
      return (
        <SavedImage
          key={JSON.stringify([getBrainScopeGeneration(), savedHref, link.attempt])}
          href={savedHref}
          whileShown={getBrainScopeSignal()}
          unavailable={unavailable}
          imageProps={imageProps}
        />
      );
    }
    return unavailable;
  }
  const linkedSrc = srcset.settled ? request.href : undefined;
  return (
    <LoadingImage
      {...imageProps}
      key={
        request.link === null
          ? loneFile?.digest
          : `${request.link.attempt}:${srcset.attempt}:${failedFallbacks.size}`
      }
      src={
        local ??
        (mainFailed
          ? undefined
          : link
            ? linkedSrc
            : fileAccess
              ? request.href
              : props.src === undefined
                ? undefined
                : toDesktopAssetHref(props.src))
      }
      onSettled={handoff}
      onLoad={
        link ? (event) => link.loaded(event.currentTarget.src, event.currentTarget) : undefined
      }
      onError={(event) => {
        if (local !== undefined) localCopy.fail(local);
        else {
          const failedSrc = event.currentTarget.currentSrc;
          if (link !== null && failedSrc === link.src) link.loadFailed(failedSrc);
          srcset.loadFailed(failedSrc);
          if (mainFailed)
            setFallbackFailures((failures) => ({
              scope: requestScope,
              urls: new Set(failures.scope === requestScope ? failures.urls : []).add(failedSrc),
            }));
        }
      }}
      onUndisplayable={() => setUndisplayableSrc(props.src)}
      awaitingSource={
        local === undefined &&
        (mainFailed ? !srcset.settled : link !== null && linkedSrc === undefined)
      }
      version={local !== undefined || link ? undefined : version}
      srcSet={
        local !== undefined
          ? undefined
          : mainFailed
            ? fallbackSrcSet
            : link === null || linkedSrc !== undefined
              ? srcset.srcSet
              : undefined
      }
      targetExistence={link !== null && !isGone ? 'unknown' : targetExistence}
      selectLocalFile={selectLocalFile}
    />
  );
}

export function Image({
  imageRenderSource,
  ...props
}: ImageProps & { imageRenderSource?: typeof WIKI_EMBED_IMAGE_RENDER_SOURCE }) {
  return <BareImg {...props} wiki={imageRenderSource === WIKI_EMBED_IMAGE_RENDER_SOURCE} />;
}
