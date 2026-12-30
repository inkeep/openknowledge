import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg, t } from '@lingui/core/macro';
import { createElement } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { subscribeDocumentIndex } from '@/editor/page-list-cache';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { currentRoute, subscribeAddress } from './app-route';
import { assetFileName } from './asset-file-name';
import { registerBrainScopeReset } from './brain-scope';
import { hashNamesDocument } from './doc-hash';

export const FOLLOWED_RENAME_TOAST_ID = 'followed-rename';

const followedPages = new Set<string>();

export function beginFollowingRename(fromDocumentPath: string): void {
  followedPages.add(fromDocumentPath);
  watchNavigationWhileHolding();
}

export function endFollowingRename(fromDocumentPath: string): void {
  forgetUnlessShown([fromDocumentPath]);
}

export function holdsAddressOfFollowedRename(route: string): boolean {
  return [...followedPages].some((documentPath) => hashNamesDocument(route, documentPath));
}

function forgetUnlessShown(documentPaths: Iterable<string>): void {
  for (const documentPath of documentPaths)
    if (!hashNamesDocument(currentRoute(), documentPath)) followedPages.delete(documentPath);
  watchNavigationWhileHolding();
}

export interface AwaitedListedAddress {
  readonly route: string;
  readonly stop: () => void;
}

let awaitedListedAddress: AwaitedListedAddress | null = null;

export function forgetAwaitedListedAddress(): void {
  awaitedListedAddress?.stop();
  awaitedListedAddress = null;
  watchNavigationWhileHolding();
}

export function stillAwaits(write: AwaitedListedAddress): boolean {
  return awaitedListedAddress === write;
}

export function holdsAddressAwaitingListing(route: string): boolean {
  return awaitedListedAddress?.route === route;
}

export function writeAddressOnceListed(
  hashOf: () => string | null,
  write: (hash: string) => void,
): AwaitedListedAddress | null {
  forgetAwaitedListedAddress();
  const listed = hashOf();
  if (listed !== null) {
    write(listed);
    return null;
  }
  const routeWhenAsked = currentRoute();
  const stop = subscribeDocumentIndex(() => {
    if (currentRoute() !== routeWhenAsked) {
      forgetAwaitedListedAddress();
      return;
    }
    const hash = hashOf();
    if (hash === null) return;
    forgetAwaitedListedAddress();
    write(hash);
  });
  const awaited = { route: routeWhenAsked, stop };
  awaitedListedAddress = awaited;
  watchNavigationWhileHolding();
  return awaited;
}

function folderOf(documentPath: string): string {
  const slash = documentPath.lastIndexOf('/');
  return slash < 0 ? '' : documentPath.slice(0, slash);
}

export function followedRenameNotice(fromDocumentPath: string, toDocumentPath: string) {
  const toFolder = folderOf(toDocumentPath);
  if (folderOf(fromDocumentPath) === toFolder)
    return renderLocalizedMessage(msg({ message: 'Renamed to {0}' }), {
      0: renderEntityName(assetFileName(toDocumentPath)),
    });
  if (toFolder === '') return t`Moved to the top level`;
  return renderLocalizedMessage(msg({ message: 'Moved to {toDocumentPath}' }), {
    toDocumentPath: createElement(
      'code',
      { dir: 'auto', translate: 'no' },
      escapeNameForDisplay(toDocumentPath),
    ),
  });
}

export function removedElsewhereNotice(documentPath: string) {
  return renderLocalizedMessage(msg({ message: 'Closed {0} because it was deleted elsewhere.' }), {
    0: renderEntityName(assetFileName(documentPath)),
  });
}

function forgetOnNavigation(): void {
  forgetUnlessShown(followedPages);
  forgetAwaitedListedAddress();
}

let stopWatchingNavigation: (() => void) | null = null;

function watchNavigationWhileHolding(): void {
  if (followedPages.size === 0 && awaitedListedAddress === null) {
    stopWatchingNavigation?.();
    stopWatchingNavigation = null;
    return;
  }
  stopWatchingNavigation ??= subscribeAddress(forgetOnNavigation);
}

registerBrainScopeReset(() => {
  followedPages.clear();
  forgetAwaitedListedAddress();
});
