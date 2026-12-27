import {
  type CloudDiagnosticsBridge,
  cloudDiagnosticsBridge,
} from '@inkeep/openknowledge-core/bug-report-consent';
import type { OkBugReportScreenshot } from '@inkeep/openknowledge-core/logger-types';
import { use, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { getBrainsLeftCount, subscribeBrainScope } from '@/lib/brain-scope';
import type { OkMenuActionOrigin } from '@/lib/desktop-bridge-types';
import { mcpConsentStore } from '@/lib/mcp-consent-store';
import {
  hasAccountSessionEnded,
  pageAccountChangeNoted,
  pageAccountSigningOut,
  subscribeAccountSession,
} from '@/lib/page-account';
import { PinnedPlaceContext } from '@/lib/pinned-place';
import { getLastPointerPosition } from '@/lib/pointer-position';

export interface BugReportCapture {
  readonly screenshot: OkBugReportScreenshot | null;
  readonly pointerMarked: boolean;
}

export const BUG_REPORT_NO_CAPTURE: BugReportCapture = Object.freeze({
  screenshot: null,
  pointerMarked: false,
});

const CAPTURING_ATTRIBUTE = 'data-bug-report-capturing';

let launcherHides = 0;

function hideLaunchers(): () => void {
  launcherHides += 1;
  document.documentElement.setAttribute(CAPTURING_ATTRIBUTE, '');
  return () => {
    launcherHides -= 1;
    if (launcherHides === 0) document.documentElement.removeAttribute(CAPTURING_ATTRIBUTE);
  };
}

const LAUNCHER_SELECTOR = '[data-bug-report-launcher]';
const LAUNCHER_LEAVE_TIMEOUT_MS = 1000;

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

export async function launchersLeft(): Promise<void> {
  await nextFrame();
  await nextFrame();
  const leaving = Array.from(document.querySelectorAll<HTMLElement>(LAUNCHER_SELECTOR)).flatMap(
    (launcher) => launcher.getAnimations?.({ subtree: true }) ?? [],
  );
  await Promise.race([
    Promise.allSettled(leaving.map((animation) => animation.finished)),
    new Promise((resolve) => setTimeout(resolve, LAUNCHER_LEAVE_TIMEOUT_MS)),
  ]);
}

async function showLaunchersOnceTheyLeave(show: () => void): Promise<void> {
  try {
    await launchersLeft();
  } finally {
    show();
  }
}

const CAPTURE_REVEAL_TIMEOUT_MS = 1200;

function markPointerPosition(): (() => void) | null {
  const position = getLastPointerPosition();
  if (position === null) return null;
  const marker = document.createElement('div');
  marker.className = 'ok-pointer-marker';
  marker.setAttribute('aria-hidden', 'true');
  marker.style.left = `${position.x}px`;
  marker.style.top = `${position.y}px`;
  document.body.append(marker);
  return () => marker.remove();
}

function createDesktopReportSlot() {
  let holds = 0;
  const listeners = new Set<() => void>();
  function notify() {
    for (const listener of listeners) listener();
  }
  return {
    busy: () => holds !== 0,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    hold() {
      holds++;
      if (holds === 1) notify();
      return () => {
        holds--;
        if (holds === 0) notify();
      };
    },
  };
}

const openReports = createDesktopReportSlot();
const shownCrashInvites = createDesktopReportSlot();
const stagedScreenshot = createDesktopReportSlot();

export function useCrashInviteTurn(onScreen: boolean): boolean {
  useLayoutEffect(() => (onScreen ? shownCrashInvites.hold() : undefined), [onScreen]);
  const reporting = useSyncExternalStore(openReports.subscribe, openReports.busy);
  const settingUp = useSyncExternalStore(
    mcpConsentStore.subscribe,
    () => mcpConsentStore.getSnapshot() !== null,
  );
  return !reporting && (onScreen || !settingUp);
}

export async function holdDesktopScreenshotThrough<T>(operation: () => Promise<T>): Promise<T> {
  const release = stagedScreenshot.hold();
  try {
    return await operation();
  } finally {
    release();
  }
}

interface ScreenshotSource {
  readonly capture: () => Promise<OkBugReportScreenshot | null>;
  readonly framesOnCall: boolean;
}

interface FramedShot {
  readonly screenshot: OkBugReportScreenshot | null;
  readonly landing: Promise<OkBugReportScreenshot | null> | null;
}

function shootAfterPaintedFrame(source: ScreenshotSource): Promise<FramedShot> {
  return new Promise((resolve) => {
    let settled = false;
    let framed: Promise<OkBugReportScreenshot | null> | null = null;
    const settle = (shot: OkBugReportScreenshot | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(revealTimer);
      resolve({ screenshot: shot, landing: null });
    };
    const revealTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (framed !== null) {
        console.warn(
          `[bug-report] screenshot capture did not settle within ${CAPTURE_REVEAL_TIMEOUT_MS}ms; revealing now and attaching it when it lands`,
        );
        resolve({ screenshot: null, landing: framed });
        return;
      }
      console.warn(
        `[bug-report] screenshot capture did not settle within ${CAPTURE_REVEAL_TIMEOUT_MS}ms; revealing without one`,
      );
      resolve({ screenshot: null, landing: null });
    }, CAPTURE_REVEAL_TIMEOUT_MS);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (settled) return;
        const shot = source.capture().then(
          (screenshot) => screenshot,
          (err: unknown) => {
            console.warn('[bug-report] screenshot capture failed:', err);
            return null;
          },
        );
        if (source.framesOnCall) framed = shot;
        void shot.then(settle);
      });
    });
  });
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function cloudScreenshot(
  bridge: CloudDiagnosticsBridge,
): Promise<OkBugReportScreenshot | null> {
  const blob = await bridge.capture();
  if (blob === null) return null;
  const bitmap = await createImageBitmap(blob);
  try {
    return { dataUrl: await readAsDataUrl(blob), width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
}

function screenshotSource(current: () => boolean): ScreenshotSource | null {
  const desktopCapture = window.okDesktop?.bugReport?.captureScreenshot;
  if (typeof desktopCapture === 'function')
    return {
      capture: async () =>
        current() && !stagedScreenshot.busy() ? holdDesktopScreenshotThrough(desktopCapture) : null,
      framesOnCall: false,
    };
  if (window.okDesktop != null) return null;
  const bridge = cloudDiagnosticsBridge(window);
  return bridge === null ? null : { capture: () => cloudScreenshot(bridge), framesOnCall: true };
}

interface StartedCapture {
  readonly capture: BugReportCapture;
  readonly landing: Promise<BugReportCapture> | null;
}

async function startCapture(
  origin: OkMenuActionOrigin,
  current: () => boolean,
): Promise<StartedCapture> {
  const source = screenshotSource(current);
  if (source === null) return { capture: BUG_REPORT_NO_CAPTURE, landing: null };
  let showLaunchers: (() => void) | null = null;
  let removePointerMarker: (() => void) | null = null;
  try {
    if (origin.launcherBorne) showLaunchers = hideLaunchers();
    else removePointerMarker = markPointerPosition();
    const marked = removePointerMarker !== null;
    const { screenshot, landing } = await shootAfterPaintedFrame(source);
    return {
      capture: { screenshot, pointerMarked: screenshot !== null && marked },
      landing:
        landing === null
          ? null
          : landing.then((late) => ({ screenshot: late, pointerMarked: late !== null && marked })),
    };
  } finally {
    removePointerMarker?.();
    if (showLaunchers !== null) void showLaunchersOnceTheyLeave(showLaunchers);
  }
}

export async function captureBugReport(origin: OkMenuActionOrigin): Promise<BugReportCapture> {
  return (await startCapture(origin, () => true)).capture;
}

export interface BugReportController {
  start(origin: OkMenuActionOrigin, beforeOpen?: () => void, onFailure?: () => void): boolean;
  close(): void;
}

export function createBugReportController(
  onChange: (capture: BugReportCapture | null) => void,
): BugReportController {
  let active: { release?: () => void } | null = null;
  function close() {
    const previous = active;
    active = null;
    previous?.release?.();
    onChange(null);
  }
  return {
    start(origin, beforeOpen, onFailure) {
      if (active !== null) return false;
      const desktop = window.okDesktop != null;
      if (desktop && (openReports.busy() || shownCrashInvites.busy())) return false;
      const attempt = { release: desktop ? openReports.hold() : undefined };
      active = attempt;
      const current = () => active === attempt;
      void startCapture(origin, current).then(
        ({ capture, landing }) => {
          if (!current()) return;
          beforeOpen?.();
          if (!current()) return;
          onChange(capture);
          if (landing === null) return;
          void landing.then((landed) => {
            if (current() && landed.screenshot !== null) onChange(landed);
          });
        },
        (error: unknown) => {
          if (!current()) return;
          close();
          console.warn('[bug-report] could not start capture', error);
          onFailure?.();
        },
      );
      return true;
    },
    close,
  };
}

export interface BugReportState extends BugReportController {
  readonly capture: BugReportCapture | null;
  readonly scope: string;
}

function reportScope(followsWindow: boolean) {
  return JSON.stringify([
    followsWindow ? getBrainsLeftCount() : null,
    pageAccountSigningOut(),
    hasAccountSessionEnded(),
    pageAccountChangeNoted(),
  ]);
}

function subscribeReportScope(listener: () => void) {
  const stopBrain = subscribeBrainScope(listener);
  const stopAccount = subscribeAccountSession(listener);
  return () => {
    stopBrain();
    stopAccount();
  };
}

export function useBugReport(): BugReportState {
  const followsWindow = use(PinnedPlaceContext) === null;
  const scope = useSyncExternalStore(subscribeReportScope, () => reportScope(followsWindow));
  const [capture, setCapture] = useState<BugReportCapture | null>(null);
  const [controller] = useState(() => createBugReportController(setCapture));
  useLayoutEffect(() => {
    const stop = subscribeReportScope(() => {
      if (scope !== reportScope(followsWindow)) controller.close();
    });
    return () => {
      stop();
      controller.close();
    };
  }, [controller, scope, followsWindow]);
  return { capture, scope, start: controller.start, close: controller.close };
}
