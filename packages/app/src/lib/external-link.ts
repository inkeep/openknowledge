import { t } from '@lingui/core/macro';
import { isSafeNavigationUrl } from '@/editor/safe-navigation-url';
import {
  asksForNewWindow,
  type ClickGesture,
  handToDesktop,
  isAllowedExternalLink,
  type OpenExternal,
  warnBlockedScheme,
} from '@/lib/link-hand-off';
import { toast } from '@/lib/toast';

interface ExternalLinkClick extends ClickGesture {
  preventDefault(): void;
}

export function isPageSchemeAddress(url: string): boolean {
  return URL.parse(url)?.protocol === window.location.protocol;
}

export function sayLinkDidNotOpen(): void {
  toast.show({ title: t`Couldn't open the link.`, tone: 'error' });
}

export function claimUnopenableLinkClick(url: string, newTab: boolean): boolean {
  if (newTab) {
    warnBlockedScheme(url);
    sayLinkDidNotOpen();
  }
  return newTab;
}

function sayUnlessOpened(handedOver: Promise<boolean>): void {
  void handedOver.then((opened) => {
    if (!opened) sayLinkDidNotOpen();
  });
}

export function dispatchExternalLinkClick(
  e: ExternalLinkClick,
  url: string,
  newWindow?: boolean,
): void {
  if ((e.button ?? 0) > 1) return;
  const handedOver = handOverExternalLinkClick(e, url, newWindow);
  if (handedOver) sayUnlessOpened(handedOver);
}

export function handOverExternalLinkClick(
  e: ExternalLinkClick,
  url: string,
  newWindow = asksForNewWindow(e),
): Promise<boolean> | undefined {
  if (!isAllowedExternalLink(url)) {
    e.preventDefault();
    warnBlockedScheme(url);
    return Promise.resolve(false);
  }
  const openExternal = window.okDesktop?.shell?.openExternal;
  if (!openExternal) return;
  e.preventDefault();
  return handToDesktop(openExternal, url, newWindow);
}

interface OpenExternalUrlDeps {
  readonly okDesktop?: { shell?: { openExternal?: OpenExternal } };
  readonly openWindow?: (url: string, target: string, features: string) => unknown;
  readonly newWindow?: boolean;
}

export function openExternalUrl(url: string, deps: OpenExternalUrlDeps = {}): void {
  if (!isSafeNavigationUrl(url)) {
    warnBlockedScheme(url);
    sayLinkDidNotOpen();
    return;
  }
  const globalBridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const okDesktop = 'okDesktop' in deps ? deps.okDesktop : globalBridge;
  const openExternal = okDesktop?.shell?.openExternal;
  if (openExternal) {
    sayUnlessOpened(handToDesktop(openExternal, url, deps.newWindow === true));
    return;
  }
  const globalOpen = typeof window !== 'undefined' ? window.open.bind(window) : undefined;
  const openWindow = deps.openWindow ?? globalOpen;
  openWindow?.(url, '_blank', 'noopener,noreferrer');
}
