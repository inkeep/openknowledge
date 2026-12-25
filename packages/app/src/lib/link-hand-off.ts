import type { OkOpenExternalOptions } from '@inkeep/openknowledge-core/desktop-bridge';
import { isIdeNavigationLink } from '@inkeep/openknowledge-core/utils/link-targets';
import { isSafeNavigationUrl } from '@/editor/safe-navigation-url';

export type OpenExternal = (url: string, options?: OkOpenExternalOptions) => Promise<void>;

export interface ClickGesture {
  readonly button?: number;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
}

const RELATIVE_REFERENCE_BASE = 'https://relative-reference.invalid/';

export function isAllowedExternalLink(url: string): boolean {
  const resolved = URL.parse(url, RELATIVE_REFERENCE_BASE)?.href ?? url;
  return isSafeNavigationUrl(resolved) || isIdeNavigationLink(url);
}

export function warnBlockedScheme(url: string): void {
  const scheme = URL.parse(url)?.protocol;
  console.warn(
    scheme === undefined
      ? '[external-link] blocked an address without a scheme'
      : `[external-link] blocked non-safe scheme (${scheme})`,
  );
}

export function asksForNewWindow({ button, metaKey, ctrlKey, shiftKey }: ClickGesture): boolean {
  return button === 1 || metaKey === true || ctrlKey === true || shiftKey === true;
}

export function openInDesktop(
  openExternal: OpenExternal,
  url: string,
  newWindow: boolean,
): Promise<void> {
  return newWindow ? openExternal(url, { newWindow }) : openExternal(url);
}

export function handToDesktop(
  openExternal: OpenExternal,
  url: string,
  newWindow: boolean,
): Promise<boolean> {
  return openInDesktop(openExternal, url, newWindow).then(
    () => true,
    (err: unknown) => {
      console.warn(
        `[external-link] openExternal failed (${err instanceof Error ? err.name : typeof err})`,
      );
      return false;
    },
  );
}
