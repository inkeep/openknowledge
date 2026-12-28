import {
  assetDownloadName,
  displayNameWithServedExtension,
} from '@inkeep/openknowledge-core/asset-type';
import { SIDEBAR_TEXT_ASSET_EXTENSIONS } from '@inkeep/openknowledge-core/constants/upload';
import type { SavedFileSource, SaveFileResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { ASSET_TEXT_MAX_BYTES } from '@inkeep/openknowledge-core/schemas/api';
import { stripNameForDownload } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  attachmentAssetHref,
  namedAttachmentAssetHref,
  toDesktopAssetHref,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { msg } from '@lingui/core/macro';
import type { ReactElement } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { getPageListCache } from '@/editor/page-list-cache';
import { isSafeNavigationUrl } from '@/editor/safe-navigation-url';
import { getControlPlane } from '@/lib/brain-capabilities';
import { openExternalUrl } from '@/lib/external-link';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';

export function attachmentHref(assetRequestHref: string): string {
  if (getControlPlane().kind !== 'cloud') return assetRequestHref;
  return attachmentAssetHref(assetRequestHref);
}

export function fileDownloadHref(src: string): string {
  if (!src.startsWith('/')) return src;
  if (/^\/[\t\r\n]*[\\/]/.test(src)) return src;
  return attachmentHref(toDesktopAssetHref(src));
}

function servedNameOf(suggestedName: string, assetPath: string | null | undefined): string {
  const assetClass =
    assetPath === undefined || assetPath === null
      ? undefined
      : getPageListCache()?.assetClasses?.get(assetPath);
  return assetClass === undefined ? suggestedName : assetDownloadName(suggestedName, assetClass);
}

export function displayedNameDownloadName(
  displayedName: string,
  storedName: string,
  assetPath: string | null,
): string {
  return displayNameWithServedExtension(displayedName, servedNameOf(storedName, assetPath));
}

function withRequestedDownloadName(href: string, served: string): string {
  if (getControlPlane().kind !== 'cloud') return href;
  if (new URL(href, window.location.href).origin !== window.location.origin) return href;
  return namedAttachmentAssetHref(href, served);
}

function savedFileSource(
  href: string,
  assetPath: string,
  version: string | undefined,
): SavedFileSource {
  if (getControlPlane().kind !== 'cloud') {
    return { host: 'device', address: new URL(href, window.location.href).href };
  }
  return version === undefined
    ? { host: 'cloud', path: assetPath }
    : { host: 'cloud', path: assetPath, version };
}

function showDownloadFailed(served: string, explanation?: ReactElement): void {
  toast.show({
    title: renderLocalizedMessage(msg({ message: "Couldn't download {name}" }), {
      name: renderEntityName(served),
    }),
    description: explanation,
    tone: 'error',
  });
}

function downloadFailureExplanation(
  reason: Extract<SaveFileResult, { status: 'failed' }>['reason'],
): ReactElement | undefined {
  switch (reason) {
    case 'source-not-found':
      return renderLocalizedMessage(msg`This file could not be found.`);
    case 'offline':
      return renderLocalizedMessage(
        msg`You appear to be offline. Check your connection and try again.`,
      );
    case 'cloud-unreachable':
      return renderLocalizedMessage(
        msg`Couldn't reach the cloud. Check your connection, then try again.`,
      );
    case 'cloud-unavailable':
      return renderLocalizedMessage(
        msg`The cloud service isn't available right now. Try again in a few minutes.`,
      );
    case 'access-refused':
      return renderLocalizedMessage(
        msg`Access was refused. Check your sign-in and brain permissions.`,
      );
    case 'brain-unavailable':
      return renderLocalizedMessage(
        msg`Your access was removed or this brain is no longer available. Ask a workspace administrator if you think this is a mistake.`,
      );
    case 'busy':
      return renderLocalizedMessage(
        msg`Too many requests are running right now. Try again in a moment.`,
      );
    case 'link-refused':
      return renderLocalizedMessage(msg`The cloud refused the download link. Try again.`);
    case 'interrupted':
      return renderLocalizedMessage(msg`The download was interrupted. Try again.`);
    case undefined:
      return undefined;
    default:
      reason satisfies never;
      return undefined;
  }
}

function saveThroughDesktop(
  desktop: NonNullable<typeof window.okDesktop>,
  served: string,
  source: SavedFileSource,
): void {
  const name = renderEntityName(served);
  const failed = () => showDownloadFailed(served);
  void desktop.shell.saveFile({ name: served, source }).then((result) => {
    if (result.status === 'failed') {
      showDownloadFailed(served, downloadFailureExplanation(result.reason));
    } else if (result.status === 'saved')
      toast.show({
        title: renderLocalizedMessage(msg({ message: 'Downloaded {name}' }), { name }),
        tone: 'success',
      });
  }, failed);
}

function showDownloadRefused(served: string): void {
  showDownloadFailed(
    served,
    renderLocalizedMessage(msg`This file's link isn't a web address, so it can't be downloaded.`),
  );
}

export function resolvesToWebAddress(href: string): boolean {
  const protocol = URL.parse(href, document.baseURI)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}

type DownloadArguments =
  | [outsideAddress: string, suggestedName: string, assetPath?: null]
  | [browserHref: string, suggestedName: string, assetPath: string, version?: string];

export function triggerDownload(
  ...[href, suggestedName, assetPath, version]: DownloadArguments
): void {
  const served = servedNameOf(suggestedName, assetPath);
  const desktop = window.okDesktop;
  if (desktop !== undefined) {
    if (assetPath === undefined || assetPath === null) {
      const address = URL.parse(href, window.location.href)?.href;
      if (address === undefined || !isSafeNavigationUrl(address)) {
        showDownloadRefused(served);
        return;
      }
      openExternalUrl(address);
      return;
    }
    saveThroughDesktop(desktop, served, savedFileSource(href, assetPath, version));
    return;
  }
  if (!resolvesToWebAddress(href)) {
    showDownloadRefused(served);
    return;
  }
  const link = document.createElement('a');
  link.href = withRequestedDownloadName(href, served);
  link.download = stripNameForDownload(served);
  link.rel = 'noopener noreferrer';
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function downloadsInsteadOfOpening(ext: string, byteLength: number | undefined): boolean {
  return (
    byteLength !== undefined &&
    byteLength > ASSET_TEXT_MAX_BYTES &&
    SIDEBAR_TEXT_ASSET_EXTENSIONS.has(ext.toLowerCase())
  );
}
