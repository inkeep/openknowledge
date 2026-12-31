import {
  CLOUD_PAGE_ESCAPE,
  CLOUD_PAGES_PATH,
  cloudPageAddress,
  isCloudBrainPath,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import { createBrowserHistory, createMemoryHistory } from '@tanstack/react-router';
import { useSyncExternalStore } from 'react';
import { isLocalBrainPath } from '@/cloud-web/this-computer-paths';
import { brainScopeFromPath, getBrainScope, subscribeBrainScope } from './brain-scope';
import {
  brainSettingsSectionOf,
  carryBrainSettings,
  searchWithoutBrainSettings,
} from './brain-settings-address';
import {
  ASSET_HASH_PREFIX,
  SKILL_FILE_HASH_PREFIX,
  SKILL_PREVIEW_HASH_PREFIX,
  SKILLS_HASH_PREFIX,
} from './hash-route-prefixes';

const ROUTE_STATE_KEY = '__okRoute';
const ROUTE_ADDRESS_STATE_KEY = '__okRouteAddress';
const BACK_SKIPS_STATE_KEY = '__okBackSkips';
export const HEADING_SCROLL_STATE_KEY = '__okHeadingScroll';
const SETTINGS_VIEW = 'settings';

const APP_VIEW_PATHS = [
  [SKILL_PREVIEW_HASH_PREFIX, 'skills/preview/'],
  [SKILL_FILE_HASH_PREFIX, 'skills/file/'],
  [SKILLS_HASH_PREFIX, 'skills'],
] as const;

interface RouteAddress {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

type HistoryState = Record<string, unknown>;

function isHistoryState(value: unknown): value is HistoryState {
  return typeof value === 'object' && value !== null;
}

function pagesBrainOf(brainPath: string | null): string | null {
  return brainPath === null || isCloudBrainPath(brainPath) || isLocalBrainPath(brainPath)
    ? null
    : brainPath;
}

function pagesBrain(): string | null {
  if (typeof window === 'undefined') return null;
  return pagesBrainOf(getBrainScope().brainPath);
}

function isPageRoute(route: string): boolean {
  return route === '' || route.startsWith('#/');
}

function addressWithoutHash(): string {
  return `${window.location.pathname}${window.location.search}`;
}

function cloudAddressOfRoute(brainPath: string, route: string): string {
  if (route === '') return `${brainPath}/`;
  if (!route.startsWith('#/')) return addressWithoutHash();
  for (const [prefix, path] of APP_VIEW_PATHS) {
    if (route.startsWith(prefix)) {
      return `${brainPath}${CLOUD_PAGES_PATH}${path}${route.slice(prefix.length)}`;
    }
  }
  const body = route.startsWith(ASSET_HASH_PREFIX)
    ? route.slice(ASSET_HASH_PREFIX.length)
    : route.slice(2);
  return cloudPageAddress(brainPath, `#/${body}`);
}

function appViewRoute(tail: string): string | null {
  const lower = tail.toLowerCase();
  for (const [prefix, path] of APP_VIEW_PATHS) {
    if (lower === path || lower.startsWith(path.endsWith('/') ? path : `${path}/`)) {
      return `${prefix}${tail.slice(path.length)}`;
    }
  }
  return null;
}

function isPagesPath(brainPath: string, pathname: string): boolean {
  return pathname === `${brainPath}/~` || pathname.startsWith(`${brainPath}${CLOUD_PAGES_PATH}`);
}

export function isSettingsTail(tail: string): boolean {
  return tail.split('/', 1)[0]?.toLowerCase() === SETTINGS_VIEW;
}

export function routeOfBrainAddress(brainPath: string, address: RouteAddress): string {
  const { pathname, hash } = address;
  const search = searchWithoutBrainSettings(address.search);
  if (pathname !== brainPath && !pathname.startsWith(`${brainPath}/`)) return '';
  const relative = pathname.slice(brainPath.length);
  if (relative === '' || relative === '/') {
    if (hash !== '') return hash;
    return search === '' ? '' : `#/${search}`;
  }
  if (!isPagesPath(brainPath, pathname)) return '';
  const tail = relative.slice(CLOUD_PAGES_PATH.length);
  const suffix = `${search}${hash}`;
  if (tail === '') return `#/${suffix}`;
  if (tail.startsWith(`${CLOUD_PAGE_ESCAPE}/`))
    return `#/${tail.slice(CLOUD_PAGE_ESCAPE.length + 1)}${suffix}`;
  const view = appViewRoute(tail);
  if (view !== null) return `${view}${suffix}`;
  if (isSettingsTail(tail)) return '';
  return `#/${tail}${suffix}`;
}

export function siteAddress(address: string): string {
  const url = new URL(address, window.location.href);
  return `${url.pathname}${url.search}${url.hash}`;
}

function withoutBrainSettings(address: string): string {
  const { pathname, search, hash } = new URL(address, window.location.href);
  return `${pathname}${searchWithoutBrainSettings(search)}${hash}`;
}

function stateRoute(): string | null {
  const state: unknown = window.history.state;
  if (!isHistoryState(state)) return null;
  const route = state[ROUTE_STATE_KEY];
  const address = state[ROUTE_ADDRESS_STATE_KEY];
  if (typeof route !== 'string' || typeof address !== 'string') return null;
  return withoutBrainSettings(address) === withoutBrainSettings(window.location.href)
    ? route
    : null;
}

export function settingsAddressShown(): boolean {
  const brainPath = pagesBrain();
  if (brainPath === null) return false;
  const { pathname } = window.location;
  const pagesPrefix = `${brainPath}${CLOUD_PAGES_PATH}`;
  return pathname.startsWith(pagesPrefix) && isSettingsTail(pathname.slice(pagesPrefix.length));
}

export function routeInBrain(brainPath: string | null): string {
  if (typeof window === 'undefined') return '';
  const pagesPath = pagesBrainOf(brainPath);
  if (pagesPath === null) return window.location.hash;
  return stateRoute() ?? routeOfBrainAddress(pagesPath, window.location);
}

export function currentRoute(): string {
  if (typeof window === 'undefined') return '';
  return routeInBrain(getBrainScope().brainPath);
}

export function useCurrentRoute(): string {
  return useSyncExternalStore(subscribeAddress, shownRoute, () => '');
}

export function routeHref(route: string): string {
  const brainPath = pagesBrain();
  return brainPath === null ? route : cloudAddressOfRoute(brainPath, route);
}

export function hrefOfRoute(route: string | null): string | null {
  return route === null ? null : routeHref(route);
}

export function brainAddressOfRoute(brainPath: string, route: string): string {
  return isPageRoute(route) ? cloudAddressOfRoute(brainPath, route) : `${brainPath}/${route}`;
}

export function routeOfLinkHref(href: string): string | null {
  if (href.startsWith('#/')) return href;
  const brainPath = pagesBrain();
  if (brainPath === null) return null;
  let url: URL;
  try {
    url = new URL(href, window.location.href);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin) return null;
  const inPages =
    isPagesPath(brainPath, url.pathname) ||
    ((url.pathname === brainPath || url.pathname === `${brainPath}/`) && url.search !== '');
  if (!inPages) return null;
  const route = routeOfBrainAddress(brainPath, url);
  return route === '' ? null : route;
}

function routeState(state: unknown, route: string | null, address: string): HistoryState {
  const next: HistoryState = isHistoryState(state) ? { ...state } : {};
  delete next[ROUTE_STATE_KEY];
  delete next[ROUTE_ADDRESS_STATE_KEY];
  delete next[BACK_SKIPS_STATE_KEY];
  delete next[HEADING_SCROLL_STATE_KEY];
  if (route === null) return next;
  return { ...next, [ROUTE_STATE_KEY]: route, [ROUTE_ADDRESS_STATE_KEY]: address };
}

function backSkipsShownEntry(): boolean {
  const state: unknown = window.history.state;
  if (!isHistoryState(state)) return false;
  const skipped = state[BACK_SKIPS_STATE_KEY];
  return skipped !== undefined && skipped === state.__TSR_index;
}

export function letBackSkipShownEntry(): void {
  const { state } = pageHistory.location;
  rewriteEntry({ ...state, [BACK_SKIPS_STATE_KEY]: state.__TSR_index });
}

export function repeatShownEntry(): void {
  pushEntry({ ...pageHistory.location.state }, siteAddress(window.location.href));
}

export function pushEntry(state: HistoryState, address: string): void {
  const write = backSkipsShownEntry() ? pageHistory.replace : pageHistory.push;
  write(address, state, { ignoreBlocker: true });
  pageHistory.flush();
}

export function rewriteEntry(state: HistoryState, address?: string): void {
  window.history.replaceState(state, '', address);
}

const SETTINGS_OPENED_HERE_STATE_KEY = 'brainSettingsOpenedHere';

function settingsNotOpenedHere(state: HistoryState): HistoryState {
  return { ...state, [SETTINGS_OPENED_HERE_STATE_KEY]: false };
}

function routeAsShown(route: string): string {
  return pagesBrain() === null ? new URL(route, window.location.href).hash : route;
}

function writeRoute(
  mode: 'push' | 'replace',
  route: string,
  state: unknown,
  navigates: boolean,
  keepsSettings = true,
): void {
  const brainPath = pagesBrain();
  if (brainPath !== null && brainScopeFromPath(window.location.pathname).brainPath !== brainPath)
    return;
  const previousRoute = currentRoute();
  const keepsPage = route === '' && !isPageRoute(previousRoute);
  const settingsOpen = brainSettingsSectionOf(window.location.search) !== null;
  const routeAddress =
    brainPath === null ? `${addressWithoutHash()}${route}` : cloudAddressOfRoute(brainPath, route);
  const address = siteAddress(
    keepsPage
      ? addressWithoutHash()
      : keepsSettings
        ? carryBrainSettings(routeAddress, window.location.search)
        : routeAddress,
  );
  const next = routeState(state, keepsPage || brainPath === null ? null : route, address);
  if (mode === 'push' && !historyTraversalPending()) {
    for (const { readScroll } of routeListeners) {
      const position = readScroll?.(previousRoute, route);
      if (position) next[HEADING_SCROLL_STATE_KEY] = position;
    }
  }
  if (mode === 'replace') {
    const showsAnother = settingsOpen && routeAsShown(route) !== previousRoute;
    rewriteEntry(showsAnother ? settingsNotOpenedHere(next) : next, address);
  } else if (settingsOpen && keepsSettings && !keepsPage) {
    closeBrainSettingsInAddress();
    pushEntry(settingsNotOpenedHere(next), address);
  } else pushEntry(next, address);
  if (!navigates) hearAddress(false);
}

export function pushRoute(route: string, state: HistoryState | null = null): void {
  if (routeAsShown(route) === currentRoute()) return;
  writeRoute('push', route, state, true);
}

export function closeBrainSettingsInAddress(): void {
  if (typeof window === 'undefined' || brainSettingsSectionOf(window.location.search) === null)
    return;
  const state: unknown = window.history.state;
  rewriteEntry(
    settingsNotOpenedHere(isHistoryState(state) ? state : {}),
    withoutBrainSettings(window.location.href),
  );
}

export function pushRouteClosingSettings(route: string): void {
  if (pagesBrain() === null) closeBrainSettingsInAddress();
  writeRoute('push', route, null, true, false);
}

export function replaceRoute(route: string): void {
  if (routeAsShown(route) === currentRoute()) return;
  writeRoute('replace', route, window.history.state, true);
}

export function writeRouteWithoutNavigation(
  mode: 'push' | 'replace',
  route: string,
  state: HistoryState,
): void {
  writeRoute(mode, route, state, false);
}

export function dropDialogRoute(): void {
  if (isPageRoute(currentRoute())) return;
  writeRoute('replace', '', window.history.state, false);
}

type HeadingScrollReader = (from: string, to: string) => Record<string, number> | undefined;
type RouteListener = (from: string, traversed: boolean, scroll?: HistoryState) => void;

export const pageHistory =
  typeof document === 'undefined' ? createMemoryHistory() : createBrowserHistory();

const addressListeners = new Set<() => void>();
const routeListeners = new Set<{ listener: RouteListener; readScroll?: HeadingScrollReader }>();
// precedent #project-scope-as-one-unit app-wide: the route the listeners last heard, which every scope switch brings up to date.
let heardRoute = '';

function nobodyListens(): boolean {
  return addressListeners.size + routeListeners.size === 0;
}

export function historyTraversalPending(): boolean {
  const state: unknown = window.history.state;
  const entry = isHistoryState(state) ? state.__TSR_key : undefined;
  return entry !== undefined && entry !== pageHistory.location.state.__TSR_key;
}

export function shownRoute(): string {
  return historyTraversalPending() ? heardRoute : currentRoute();
}

function listen<Listener>(listeners: Set<Listener>, listener: Listener): () => void {
  if (nobodyListens()) heardRoute = currentRoute();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function hearAddress(navigates: boolean, traversed = false, returnScroll?: HistoryState): void {
  if (nobodyListens()) return;
  const previousRoute = heardRoute;
  heardRoute = currentRoute();
  if (heardRoute === previousRoute) return;
  for (const listener of addressListeners) listener();
  if (!navigates) return;
  for (const { listener } of routeListeners) listener(previousRoute, traversed, returnScroll);
}

// precedent #project-scope-as-one-unit app-wide: the history's last location, which a refused Back announces again unchanged.
let heardLocation = pageHistory.location;
pageHistory.subscribe(({ action, location }) => {
  if (location === heardLocation) return;
  const previous: unknown = heardLocation.state;
  const scroll =
    action.type === 'BACK' && isHistoryState(previous) && previous[HEADING_SCROLL_STATE_KEY];
  heardLocation = location;
  const traversed = action.type !== 'PUSH' && action.type !== 'REPLACE';
  queueMicrotask(() => hearAddress(true, traversed, isHistoryState(scroll) ? scroll : undefined));
});
subscribeBrainScope(() => hearAddress(false));

export function subscribeAddress(listener: () => void): () => void {
  return listen(addressListeners, listener);
}

export function subscribeRoute(
  listener: RouteListener,
  readScroll?: HeadingScrollReader,
): () => void {
  return listen(routeListeners, { listener, readScroll });
}
