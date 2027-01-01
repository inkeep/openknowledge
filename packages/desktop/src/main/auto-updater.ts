import type { OutgoingHttpHeaders } from 'node:http';
import { inspect } from 'node:util';
import { MANUAL_CHECK_WATCHDOG_MS } from '@inkeep/openknowledge-core';
import { NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core/constants/native-menu-labels';
import {
  currentDesktopProduct,
  ISOLATED_PROFILE,
} from '@inkeep/openknowledge-core/constants/product';
import type {
  OkUpdateCheckFailure,
  OkUpdateCheckOutcome,
  OkUpdateCheckSource,
  OkUpdateRelaunchAgents,
  OkUpdateRelaunchBlockedReason,
  OkUpdateRelaunchResult,
  OkUpdateStatus,
  OkUpdateWaitingChat,
  OkUpdateWaitingForAgentsInfo,
  OkWhatsNewInfo,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { AppUpdateReport } from '@inkeep/openknowledge-core/server';
import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { DESKTOP_VARIANTS } from '../shared/desktop-variant.ts';
import type { OkUpdateDispatchRequest, OkUpdateDispatchResult } from '../shared/ipc-channels.ts';
import type { EventChannels } from '../shared/ipc-events.ts';
import { createHandler } from '../shared/ipc-handler.ts';
import { type SendableWebContents, sendToRenderer } from '../shared/ipc-send.ts';
import { isReleaseFile } from '../shared/release-files.ts';
import { PUBLIC_RELEASES_URL, releaseUrlFor } from '../shared/release-links.ts';
import {
  classifyInstallFailure,
  type LinuxManualInstallContext,
  manualInstallPlanFor,
} from './linux-install-fallback.ts';
import { translateEnglish } from './menu-translator.ts';
import { createNativeUpdateRisk } from './native-update-risk.ts';
import type { createMainPersonalSettings } from './personal-settings.ts';
import type { AppState, UpdateChannel } from './state-store.ts';
import type { AgentHold } from './update-agent-hold.ts';
import type { WindowsUpdateSurvivorSweepResult } from './windows-update-survivor-sweep.ts';

const GITHUB_OWNER = 'inkeep';
const GITHUB_REPO = 'openknowledge';

interface UpdateOffer {
  version?: string;
  files?: unknown;
  path?: unknown;
  packages?: unknown;
  tag?: unknown;
}

function namesOnlyReleaseFiles({ version, files, packages, tag }: UpdateOffer): boolean {
  return (
    packages == null &&
    (tag === undefined || tag === `v${version}`) &&
    Array.isArray(files) &&
    files.length > 0 &&
    files.every((file) => isReleaseFile(file?.url))
  );
}

export interface UpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  channel: string | null;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  forceDevUpdateConfig: boolean;
  setFeedURL(
    urlOrOptions:
      | string
      | { provider: 'generic'; url: string; useMultipleRangeRequest: false }
      | {
          provider: 'github';
          owner: string;
          repo: string;
          channel?: string;
        },
  ): void;
  requestHeaders: OutgoingHttpHeaders | null;
  on(event: 'checking-for-update', listener: () => void): this;
  on(event: 'update-available', listener: (info: UpdateOffer) => void): this;
  on(event: 'update-not-available', listener: (info: { version?: string }) => void): this;
  on(
    event: 'download-progress',
    listener: (info: { percent?: number; bytesPerSecond?: number }) => void,
  ): this;
  on(
    event: 'update-downloaded',
    listener: (info: { version?: string; downloadedFile?: string }) => void,
  ): this;
  on(event: 'error', listener: (err: Error & { code?: string }) => void): this;
  off(event: string, listener: (...args: never[]) => void): this;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(): void;
  quitAndInstallCalled?: boolean;
}

type QuitHandoffOutcome =
  | { outcome: 'handed-off' }
  | { outcome: 'timed-out' }
  | { outcome: 'installer-error' | 'threw'; err: unknown };

export interface NativeUpdaterLike {
  checkForUpdates(): void;
  once(event: 'update-downloaded', listener: () => void): unknown;
  once(event: 'error', listener: (err: Error) => void): unknown;
  listeners(event: 'update-downloaded'): readonly unknown[];
  removeListener(event: 'update-downloaded', listener: unknown): unknown;
}

export interface IpcMainLike extends Pick<IpcMain, 'handle' | 'removeHandler'> {}

interface Clock {
  setTimeout(cb: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export type DispatchKind =
  | 'update-downloaded-toast-a'
  | 'update-downloaded-deduped'
  | 'update-downloaded-empty-version'
  | 'whats-new-toast-b'
  | 'whats-new-dismiss-broadcast'
  | 'stuck-hint-toast-c'
  | 'check-success'
  | 'error-classified'
  | 'error-unclassified'
  | 'relaunch-now'
  | 'relaunching-broadcast'
  | 'relaunch-failed-rearm'
  | 'relaunch-error-event'
  | 'relaunch-watchdog-fired'
  | 'relaunch-withdrawn'
  | 'skipped-dev-mode'
  | 'stale-pending-cleared'
  | 'attempted-install-reconciled'
  | 'install-in-flight-deferred'
  | 'install-never-committed-reoffered'
  | 'install-failed-on-boot'
  | 'install-failed-giveup'
  | 'attempted-install-cross-channel'
  | 'attempted-install-foreign-build'
  | 'relaunch-not-staged'
  | 'cross-channel-blocked'
  | 'staged-cache-reclaimed'
  | 'linux-manual-fallback-no-auth'
  | 'linux-manual-fallback-after-error'
  | 'download-skipped-already-staged'
  | 'update-downloaded-install-committed'
  | 'staged-install-rebind'
  | 'download-skipped-install-armed'
  | 'relaunch-refresh-found-newer'
  | 'relaunch-refresh-up-to-date'
  | 'relaunch-refresh-timed-out'
  | 'relaunch-awaited-in-flight-staging'
  | 'relaunch-double-invoke-blocked'
  | 'relaunch-cancelled'
  | 'check-now-already-pending'
  | 'check-now-watchdog-fired'
  | 'check-now-relaunch-chosen'
  | 'check-now-ready-reoffered'
  | 'check-now-download-failed-shown'
  | 'toast-a-deferred-post-update-quiet'
  | 'toast-a-quiet-window-elapsed'
  | 'skipped-updates-off'
  | 'download-skipped-updates-off'
  | 'update-downloaded-quiet'
  | 'install-giveup-reconciled'
  | 'install-failed-after-giveup'
  | 'install-failed-notice-skipped-updates-off'
  | 'stuck-hint-skipped-updates-off'
  | 'downloaded-dismiss-recorded'
  | 'update-mode-changed'
  | 'relaunch-preparation-blocked'
  | 'quit-handoff'
  | 'quit-handoff-failed';

const BETA_MANIFEST_CHANNEL = DESKTOP_VARIANTS.beta.feedChannel;

export type ProxyFeedSlug = 'stable' | 'beta-product' | 'v1-stable' | 'v1-beta-product';

export const UPDATE_PROXY_BASE = 'https://openknowledge.com/updates';

export interface ProxyFeedConfig {
  base: string;
  channels: ReadonlySet<UpdateChannel>;
}

interface StartAutoUpdaterOpts {
  personalSettings: Pick<ReturnType<typeof createMainPersonalSettings>, 'read' | 'subscribe'>;
  updater: UpdaterLike;
  ipcMain: IpcMainLike;
  readState: () => AppState;
  writeState: (next: AppState) => void;
  getPrimaryWindow: () => { webContents: SendableWebContents } | null;
  getAllWindows?: () => readonly { webContents: SendableWebContents }[];
  getAppVersion: () => string;
  buildChannel?: UpdateChannel;
  isPackaged: boolean;
  platform?: NodeJS.Platform;
  nativeUpdateRisk?: ReturnType<typeof createNativeUpdateRisk>;
  nativeUpdater?: NativeUpdaterLike;
  quit?: {
    onQuit(listener: (exitCode: number) => void): void;
    preparedQuit(): 'app' | 'icon' | null;
    startedAgain(): boolean;
    showIcon(): boolean;
    openMenuBar(version: string): void;
  };
  forceDevBypass?: boolean;
  feedUrl?: string;
  proxyFeed?: ProxyFeedConfig;
  manualDownloadUrl?: string;
  productName?: string;
  hasMcpEntry?: () => boolean;
  whenRendererReady?: (fn: () => void) => void;
  agentHold?: AgentHold;
  prepareForInstall?: () => Promise<OkUpdateRelaunchBlockedReason | undefined>;
  cancelInstallPreparation?: () => void;
  captureInstallPreparation?: () => () => boolean;
  prepareForRelaunch?: () => void | Promise<void>;
  sweepUpdateSurvivors?: (
    stillWanted: () => boolean,
  ) => Promise<WindowsUpdateSurvivorSweepResult | undefined>;
  hideWindowsForInstaller?: () => void;
  reclaimStagedUpdateCache?: () => undefined | Promise<unknown>;
  linuxInstallSupport?: {
    hasGraphicalAuth: () => boolean;
    showManualInstallFallback: (ctx: LinuxManualInstallContext) => undefined | Promise<unknown>;
    stagedInstallerExists?: (path: string) => boolean;
  };
  showCheckNowResult?: (result: CheckNowResult) => undefined | Promise<CheckNowResultResponse>;
  clock?: Clock;
  now?: () => Date;
  random?: () => number;
  onDispatch?: (kind: DispatchKind) => void;
  onUpdateStatusChanged?: () => void;
  logger?: Logger;
}

export type CheckNowResultResponse = 'relaunch' | 'dismiss';

type StagedRelaunch = 'available' | 'waiting-for-agents' | 'installing' | 'not-pending';

export type CheckNowResult =
  | {
      kind: 'available';
      currentVersion: string;
      latestVersion: string;
      download: 'background' | 'manual' | 'paused' | 'unconfirmed';
    }
  | {
      kind: 'ready-to-install';
      currentVersion: string;
      stagedVersion: string;
      relaunch: StagedRelaunch;
      installOnQuit?: 'paused';
    }
  | { kind: 'not-available'; currentVersion: string }
  | { kind: 'release-not-listed'; currentVersion: string }
  | { kind: 'updater-inactive' }
  | { kind: 'download-failed'; latestVersion: string; message: string }
  | {
      kind: 'relaunch-failed';
      stagedVersion: string;
      reason: OkUpdateRelaunchBlockedReason | 'no-longer-pending';
    }
  | { kind: 'waiting-for-agents'; stagedVersion: string }
  | {
      kind: 'error';
      reason: Exclude<OkUpdateCheckFailure, 'download-failed'>;
      message: string;
    };

type ManualCheckResult = Exclude<
  CheckNowResult,
  { kind: 'relaunch-failed' | 'waiting-for-agents' }
>;

type ManualCheckReport = 'dialog' | 'page';

export interface StartAutoUpdaterHandle {
  destroy(): void;
  checkForUpdatesNow(): Promise<unknown>;
  updateFromCli(install: boolean): Promise<AppUpdateReport>;
  getActiveWhatsNew(): OkWhatsNewInfo | null;
  getPendingUpdate(): { version: string } | null;
  getUpdateStatus(): OkUpdateStatus;
  getWaitingForAgents(): OkUpdateWaitingForAgentsInfo | null;
  installsOnQuit(): boolean;
  handOffForQuit(): Promise<void>;
  suppressAutoInstallOnQuit(reason?: 'uninstall' | OkUpdateRelaunchBlockedReason): void;
  pauseRelaunchWatchdog(): void;
  resumeRelaunchWatchdog(): void;
  withdrawRelaunch(): void;
  recordInstallHandoffOnQuit(): void;
}

interface Logger {
  info(msg: string, ctx?: object): void;
  warn(msg: string, ctx?: object): void;
  error(msg: string, ctx?: object): void;
  debug(msg: string, ctx?: object): void;
}

const DEFAULT_CLOCK: Clock = {
  setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: (h) => {
    globalThis.clearTimeout(h);
  },
};

const DEFAULT_LOGGER: Logger = {
  info: (msg, ctx) => console.info('[updater]', msg, ctx ?? ''),
  warn: (msg, ctx) => console.warn('[updater]', msg, ctx ?? ''),
  error: (msg, ctx) => console.error('[updater]', msg, ctx ?? ''),
  debug: (msg, ctx) => console.debug('[updater]', msg, ctx ?? ''),
};

export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export const UPDATE_CHECK_JITTER_MS = 5 * 60 * 1000;

export const UPDATE_CHECK_DEADLINE_MS = 90_000;

export const RELAUNCH_WATCHDOG_MS = 15_000;

export const MACOS_RELAUNCH_WATCHDOG_MS = 120_000;

export const MACOS_QUIT_HANDOFF_MS = 30_000;

export const MANUAL_CHECK_TIMED_OUT_MESSAGE = NATIVE_MENU_LABELS.updateCheckTimedOutDetail;

export const STUCK_HINT_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;

export const INSTALL_FAILURE_MAX_SURFACES = 3;

const UPDATE_FEED_CACHE_GRACE_MS = 15 * 60 * 1000;

const INSTALL_IN_FLIGHT_GRACE_MS = 30 * 60 * 1000;

const INSTALL_DEFER_MAX_BOOTS = 3;

export const STUCK_HINT_DOWNLOAD_URL = PUBLIC_RELEASES_URL;

const CLI_UPDATE_CHECK_MS = 45_000;

const CLI_UPDATE_DOWNLOAD_MS = 30 * 60 * 1000;

export function cliUpdateUnsupportedMessage(productName: string, downloadUrl: string): string {
  return `This build of ${productName} does not update itself. Download the latest version from ${downloadUrl}.`;
}

export function cliUpdateNotReadyMessage(productName: string, downloadUrl: string): string {
  return `${productName} is still starting or its updater did not start. Try again in a minute. If this keeps happening, download the latest version from ${downloadUrl}.`;
}

export function cliUpdateNotDownloadedMessage(productName: string, version: string): string {
  return `${productName} ${version} could not be downloaded. Try again in a few minutes.`;
}

export const UPDATE_CHECK_FAILED_MESSAGE = NATIVE_MENU_LABELS.updateCheckFailedDetail;

export function releaseNotListedMessage(productName: string, downloadUrl: string): string {
  return `No ${productName} release is listed among the newest releases, so this check cannot tell whether a newer build exists. Download the latest version from ${downloadUrl}.`;
}

export const UPDATE_DOWNLOAD_FAILED_MESSAGE = NATIVE_MENU_LABELS.updateDownloadFailedDetail;

function updateCheckWedgedMessage(downloadUrl: string): string {
  return translateEnglish(NATIVE_MENU_LABELS.updateCheckRestartDetail, {
    releasesUrl: downloadUrl,
  });
}

export const UPDATE_CHECK_WEDGED_MESSAGE = updateCheckWedgedMessage(STUCK_HINT_DOWNLOAD_URL);

export const RELAUNCH_REFRESH_CHECK_MS = 4_000;

const DOWNLOAD_PROGRESS_MIN_INTERVAL_MS = 200;
export const RELAUNCH_REFRESH_DOWNLOAD_MS = 120_000;

export const POST_UPDATE_QUIET_MS = 10 * 60 * 1000;

const WHATS_NEW_LIVE_WINDOW_MS = 60_000;

export { releaseUrlFor };

function errorCode(err: unknown): string | undefined {
  if (!(err instanceof Error) || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

export function isClassifiedUpdaterError(err: unknown): err is Error & { code: string } {
  const code = errorCode(err);
  if (code === undefined) return false;
  return code.startsWith('ERR_UPDATER_') || code.startsWith('HTTP_ERROR_');
}

export function shouldFallBackFromProxy(err: unknown): boolean {
  const code = errorCode(err);
  if (code === undefined) return false;
  // UPSTREAM(electron-updater@6.8.4): a proxy check surfaces a channel-file 404 as ERR_UPDATER_CHANNEL_FILE_NOT_FOUND, unparseable channel YAML as ERR_UPDATER_INVALID_UPDATE_INFO, and a manifest version that fails semver as ERR_UPDATER_INVALID_VERSION.
  return (
    /^HTTP_ERROR_5\d{2}$/.test(code) ||
    code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' ||
    code === 'ERR_UPDATER_INVALID_UPDATE_INFO' ||
    code === 'ERR_UPDATER_INVALID_VERSION'
  );
}

function isReleaseNotListed(err: unknown): boolean {
  return errorCode(err) === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS';
}

export function applyChannelSettings(
  updater: Pick<UpdaterLike, 'channel' | 'allowPrerelease' | 'allowDowngrade'>,
  channel: UpdateChannel,
): void {
  updater.channel = channel;
  updater.allowPrerelease = channel !== 'latest';
  updater.allowDowngrade = false;
}

export function channelFromVersion(version: string): UpdateChannel {
  if (typeof version !== 'string' || version === '') return 'latest';
  const stripped = version.split('+', 1)[0] ?? version;
  const match = /^\d+\.\d+\.\d+(?:-([\w.-]+))?$/.exec(stripped);
  if (!match) return 'latest';
  if (!match[1]) return 'latest';
  return match[1].split('.')[0] === 'cloud' ? 'cloud' : 'beta';
}

export function majorFromVersion(version: string): number | null {
  if (typeof version !== 'string' || version === '') return null;
  const stripped = version.split('+', 1)[0] ?? version;
  const match = /^(\d+)\.\d+\.\d+(?:-[\w.-]+)?$/.exec(stripped);
  if (!match) return null;
  return Number(match[1]);
}

export function proxyFeedSlugFor(
  buildChannel: UpdateChannel,
  appVersion: string,
): ProxyFeedSlug | null {
  if (buildChannel === 'cloud') return null;
  const major = majorFromVersion(appVersion);
  const isV1OrLater = major !== null && major >= 1;
  if (buildChannel === 'latest') return isV1OrLater ? 'v1-stable' : 'stable';
  return isV1OrLater ? 'v1-beta-product' : 'beta-product';
}

export function proxyFeedConfig(base: string = UPDATE_PROXY_BASE): ProxyFeedConfig {
  return { base, channels: new Set<UpdateChannel>(['beta', 'latest']) };
}

const OFFLINE_ERROR = /net::ERR_INTERNET_DISCONNECTED\b/;

const CONNECTION_TIMED_OUT_ERROR = /net::ERR_(?:CONNECTION_)?TIMED_OUT\b/;

function checkFailureReason(message: string): 'offline' | 'timed-out' | 'other' {
  if (OFFLINE_ERROR.test(message)) return 'offline';
  return CONNECTION_TIMED_OUT_ERROR.test(message) ? 'timed-out' : 'other';
}

function outcomeOfManualCheck(result: ManualCheckResult): OkUpdateCheckOutcome {
  switch (result.kind) {
    case 'available':
      return {
        kind: result.download === 'background' ? 'downloading' : 'manual-download',
        version: result.latestVersion,
      };
    case 'ready-to-install':
      return {
        kind: result.relaunch === 'not-pending' ? 'manual-download' : 'ready',
        version: result.stagedVersion,
      };
    case 'not-available':
      return { kind: 'none-newer' };
    case 'release-not-listed':
      return { kind: 'failed', reason: 'other' };
    case 'updater-inactive':
      return { kind: 'manual-download', version: null };
    case 'download-failed':
      return { kind: 'failed', reason: 'download-failed' };
    case 'error':
      return { kind: 'failed', reason: result.reason };
  }
}

export function buildCheckNowResultFromError(
  err: unknown,
  currentVersion: string,
): ManualCheckResult {
  const code = errorCode(err);
  if (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND') {
    return { kind: 'not-available', currentVersion };
  }
  if (isReleaseNotListed(err)) {
    return { kind: 'release-not-listed', currentVersion };
  }
  const message =
    err instanceof Error
      ? err.message || UPDATE_CHECK_FAILED_MESSAGE
      : typeof err === 'string'
        ? err || UPDATE_CHECK_FAILED_MESSAGE
        : UPDATE_CHECK_FAILED_MESSAGE;
  return { kind: 'error', reason: checkFailureReason(message), message };
}

export function installReached(running: string, attempted: string): boolean {
  const parse = (v: string): { mmp: [number, number, number]; pre: string[] } | null => {
    if (typeof v !== 'string') return null;
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v);
    if (!m) return null;
    return {
      mmp: [Number(m[1]), Number(m[2]), Number(m[3])],
      pre: m[4] ? m[4].split('.') : [],
    };
  };
  const r = parse(running);
  const a = parse(attempted);
  if (!r || !a) return true;
  for (let i = 0; i < 3; i++) {
    if (r.mmp[i] !== a.mmp[i]) return (r.mmp[i] as number) > (a.mmp[i] as number);
  }
  if (r.pre.length === 0) return true;
  if (a.pre.length === 0) return false;
  const len = Math.min(r.pre.length, a.pre.length);
  for (let i = 0; i < len; i++) {
    const ri = r.pre[i] as string;
    const ai = a.pre[i] as string;
    if (ri === ai) continue;
    const rNum = /^\d+$/.test(ri);
    const aNum = /^\d+$/.test(ai);
    if (rNum && aNum) return Number(ri) > Number(ai);
    if (rNum !== aNum) return aNum;
    return ri > ai;
  }
  return r.pre.length >= a.pre.length;
}

const CLEARED_PENDING_INSTALL = {
  versionPendingInstall: null,
  stagedInstallerPath: null,
  versionPendingInstallStagedAt: null,
} satisfies Partial<AppState>;

const CLEARED_INSTALL_ATTEMPT = {
  attemptedInstall: null,
  attemptedInstallStagedAt: null,
  attemptedInstallSurfacedCount: 0,
  attemptedInstallStagingAgeMs: null,
  attemptedInstallHandoffAt: null,
  attemptedInstallDeferredBoots: 0,
} satisfies Partial<AppState>;

function stagingAgeAt(stagedAt: number | null, atMs: number): number | null {
  if (stagedAt === null) return null;
  const age = atMs - stagedAt;
  return age > 0 ? age : null;
}

function elapsedMsSince(at: number | null, nowMs: number): number | null {
  if (at === null) return null;
  const elapsed = nowMs - at;
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : null;
}

function resolveInstallHandoffMoment(state: AppState): number | null {
  return state.attemptedInstallHandoffAt ?? state.attemptedInstallStagedAt;
}

interface InstallInFlightVerdict {
  attemptedVersion: string;
  handoffAt: number;
  recordedHandoff: boolean;
}

function hasRecordedHandoff(state: AppState): boolean {
  return state.attemptedInstallHandoffAt !== null;
}

function installInFlightAt(
  state: AppState,
  nowMs: number,
  enforceDeferBudget: boolean,
): InstallInFlightVerdict | null {
  const attempted = state.attemptedInstall;
  if (attempted === null) return null;
  const handoffAt = resolveInstallHandoffMoment(state);
  const handoffAgeMs = elapsedMsSince(handoffAt, nowMs);
  if (
    handoffAt === null ||
    handoffAgeMs === null ||
    handoffAgeMs > INSTALL_IN_FLIGHT_GRACE_MS ||
    (enforceDeferBudget && state.attemptedInstallDeferredBoots >= INSTALL_DEFER_MAX_BOOTS)
  ) {
    return null;
  }
  return {
    attemptedVersion: attempted,
    handoffAt,
    recordedHandoff: hasRecordedHandoff(state),
  };
}

export function installMayStillBeRunning(
  state: AppState,
  nowMs: number,
): InstallInFlightVerdict | null {
  return installInFlightAt(state, nowMs, true);
}

export function installWasInFlightDuring(
  state: AppState,
  span: { deathFromMs: number; deathToMs: number },
): InstallInFlightVerdict | null {
  const { deathFromMs, deathToMs } = span;
  if (!Number.isFinite(deathToMs)) return null;
  const spanStartMs =
    hasRecordedHandoff(state) && Number.isFinite(deathFromMs)
      ? Math.min(deathFromMs, deathToMs)
      : deathToMs;
  const spanCollapsed = spanStartMs === deathToMs;
  const handoffAt = resolveInstallHandoffMoment(state);
  const anchorMs =
    handoffAt === null ? deathToMs : Math.min(Math.max(handoffAt, spanStartMs), deathToMs);
  return installInFlightAt(state, anchorMs, spanCollapsed);
}

export function startAutoUpdater(opts: StartAutoUpdaterOpts): StartAutoUpdaterHandle {
  const {
    updater,
    personalSettings,
    ipcMain,
    readState: readSavedState,
    writeState,
    getPrimaryWindow,
    getAllWindows,
    getAppVersion,
    buildChannel: configuredBuildChannel,
    isPackaged,
    platform = process.platform,
    forceDevBypass = false,
    feedUrl,
    proxyFeed,
    manualDownloadUrl = STUCK_HINT_DOWNLOAD_URL,
    productName = currentDesktopProduct().productName,
    whenRendererReady,
    reclaimStagedUpdateCache,
    linuxInstallSupport,
    showCheckNowResult,
    clock = DEFAULT_CLOCK,
    now = () => new Date(),
    random = Math.random,
    onDispatch,
    logger = DEFAULT_LOGGER,
  } = opts;

  const updateModeOf = (
    reading: ReturnType<typeof personalSettings.read<'updates.mode'>>,
  ): DeviceSettingValue<'updates.mode'> | 'paused' | 'unconfirmed' => {
    if (reading.state === 'answered' || reading.state === 'last-known') return reading.value;
    return reading.state === 'unreadable' ? 'paused' : 'unconfirmed';
  };
  let mode = updateModeOf(personalSettings.read('updates.mode'));
  let noticesEnabled = mode === 'automatic';
  const automationPaused = (): boolean => mode !== 'automatic';
  let withdrawnTransfer: string | null = null;
  let withdrawnVersion: string | null = null;
  const readState = (): AppState => {
    const state = readSavedState();
    if (withdrawnVersion === null || state.versionPendingInstall !== withdrawnVersion) return state;
    return {
      ...state,
      ...CLEARED_PENDING_INSTALL,
      ...(state.attemptedInstall === withdrawnVersion ? CLEARED_INSTALL_ATTEMPT : {}),
    };
  };
  let autoInstallSuppressed = false;
  let uninstalling = false;
  const installOnQuitWanted = (): boolean =>
    !autoInstallSuppressed && platform !== 'linux' && !automationPaused();
  // UPSTREAM(electron-updater@6.8.4): with autoInstallOnAppQuit set, MacUpdater hands every finished download to Squirrel, which arms a ShipIt that cannot be withdrawn; unset, quitAndInstall hands over the newest download instead.
  const applyAutoInstallOnQuit = (): void => {
    updater.autoInstallOnAppQuit =
      platform !== 'darwin' && withdrawnVersion === null && installOnQuitWanted();
  };
  const endWithdrawal = (): void => {
    withdrawnVersion = null;
    applyAutoInstallOnQuit();
  };

  updater.autoDownload = false;
  applyAutoInstallOnQuit();
  const appVersion = getAppVersion();
  const buildChannel = configuredBuildChannel ?? channelFromVersion(appVersion);
  applyChannelSettings(updater, buildChannel);

  updater.forceDevUpdateConfig = forceDevBypass;
  const proxyChannelPath = proxyFeedSlugFor(buildChannel, appVersion);
  if (buildChannel === 'beta' && proxyFeed) {
    updater.channel = BETA_MANIFEST_CHANNEL;
    updater.allowDowngrade = false;
  }
  const configuredProxyFeed =
    !feedUrl && proxyChannelPath !== null && proxyFeed?.channels.has(buildChannel)
      ? {
          url: `${proxyFeed.base}/${proxyChannelPath}`,
          channel: proxyChannelPath,
        }
      : null;
  // UPSTREAM(electron-updater@6.8.4): with allowPrerelease, GitHub's Atom lookup returns the newest tag regardless of channel.
  const githubFallbackEnabled = buildChannel === 'latest';
  let usingProxyFeed = false;
  let proxyFallbackTried = false;
  let fallbackRetryPending = false;
  let proxyIneligibleLogged = false;
  let destroyed = false;
  type TrackedCheck = {
    promise: Promise<unknown>;
    startedAt: number;
    deadline: ReturnType<typeof setTimeout>;
    timedOut: boolean;
  };
  let checkInFlight: TrackedCheck | null = null;

  const prepareConfiguredFeedForCheck = (): void => {
    if (!configuredProxyFeed) return;
    proxyFallbackTried = false;
    fallbackRetryPending = false;
    proxyIneligibleLogged = false;
    if (!usingProxyFeed) {
      // UPSTREAM(electron-updater@6.8.4): a generic feed defaults to multi-range requests, which GitHub's release asset host answers with 501, so every macOS differential download fell back to the full zip.
      updater.setFeedURL({
        provider: 'generic',
        url: configuredProxyFeed.url,
        useMultipleRangeRequest: false,
      });
      usingProxyFeed = true;
    }
    updater.requestHeaders = { 'openknowledge-from-version': appVersion };
  };

  if (feedUrl) {
    updater.setFeedURL(feedUrl);
    logger.info('setFeedURL (dev override) — updater will pull manifest from local mock', {
      feedUrl,
    });
  } else if (configuredProxyFeed) {
    prepareConfiguredFeedForCheck();
    logger.info('setFeedURL (proxy) — updater feed pointed at the openknowledge.com proxy', {
      channel: configuredProxyFeed.channel,
    });
  } else if (buildChannel === 'cloud' && isPackaged) {
    updater.setFeedURL({
      provider: 'github',
      owner: GITHUB_OWNER,
      repo: GITHUB_REPO,
      channel: buildChannel,
    });
    logger.info('setFeedURL (GitHub) — updater reads the repository releases feed', {
      channel: buildChannel,
      repository: `${GITHUB_OWNER}/${GITHUB_REPO}`,
    });
  }

  const updatesEnabled = isPackaged || forceDevBypass;

  const trackCheck = (checkPromise: Promise<unknown>): TrackedCheck => {
    const startedAt = now().getTime();
    const deadline = clock.setTimeout(() => {
      const ageMs = now().getTime() - startedAt;
      entry.timedOut = true;
      recordCheckFailure('timed-out');
      logger.warn('update check exceeded its deadline', {
        ms: UPDATE_CHECK_DEADLINE_MS,
        ageMs,
        menuCheckPending: menuCheck !== null,
        fallbackRetryPending,
        usingProxyFeed,
        proxyFallbackTried,
      });
      maybeFireStuckHint();
      startPeriodicChecks();
    }, UPDATE_CHECK_DEADLINE_MS);
    const entry = { promise: checkPromise, startedAt, deadline, timedOut: false };
    checkInFlight = entry;
    const clearCheck = (): void => {
      clock.clearTimeout(entry.deadline);
      if (checkInFlight === entry) checkInFlight = null;
    };
    void checkPromise.then(clearCheck, clearCheck);
    return entry;
  };

  const checkForUpdatesFromConfiguredFeed = (): Promise<unknown> => {
    if (checkInFlight !== null) {
      const ageMs = now().getTime() - checkInFlight.startedAt;
      const logFn = checkInFlight.timedOut ? logger.warn : logger.info;
      logFn('check already in flight, reusing the pending promise', {
        ageMs,
        timedOut: checkInFlight.timedOut,
        menuCheckPending: menuCheck !== null,
        fallbackRetryPending,
        usingProxyFeed,
        proxyFallbackTried,
      });
      if (checkInFlight.timedOut) {
        maybeFireStuckHint();
        settleMenuCheck({
          kind: 'error',
          reason: 'restart-needed',
          message: updateCheckWedgedMessage(manualDownloadUrl),
        });
      }
      return checkInFlight.promise;
    }
    try {
      prepareConfiguredFeedForCheck();
      return trackCheck(updater.checkForUpdates()).promise;
    } catch (err) {
      return Promise.reject(err);
    }
  };

  const revertToGithubFeed = (err: unknown): boolean => {
    if (destroyed) return false;
    if (!usingProxyFeed || proxyFallbackTried) return false;
    if (automationPaused() && menuCheck === null && cliRequest === null) return false;
    const cause = errorCode(err);
    if (!shouldFallBackFromProxy(err)) {
      if (proxyIneligibleLogged) return false;
      proxyIneligibleLogged = true;
      const logFn = isClassifiedUpdaterError(err) ? logger.warn : logger.debug;
      logFn('proxy check failed, not fallback-eligible, staying on proxy', { code: cause, err });
      return false;
    }
    if (!githubFallbackEnabled) {
      proxyFallbackTried = true;
      logger.warn(
        'proxy-feed fallback skipped for beta build (beta has no GitHub fallback by design)',
        { cause },
      );
      return false;
    }
    proxyFallbackTried = true;
    usingProxyFeed = false;
    updater.requestHeaders = null;
    try {
      updater.setFeedURL({ provider: 'github', owner: GITHUB_OWNER, repo: GITHUB_REPO });
    } catch (err) {
      logger.error('proxy-feed fallback setFeedURL threw', {
        cause,
        err,
      });
      return false;
    }
    logger.warn('proxy feed failed, reverted to GitHub provider for this check', { cause });
    let retryPromise: Promise<unknown>;
    try {
      retryPromise = trackCheck(updater.checkForUpdates()).promise;
    } catch (dispatchErr) {
      logger.error('proxy-feed fallback checkForUpdates threw', { cause, err: dispatchErr });
      return false;
    }
    fallbackRetryPending = true;
    let retrySettled = false;
    const settleRetry = (outcome: 'resolved' | { rejected: unknown }): void => {
      if (retrySettled || destroyed) return;
      retrySettled = true;
      fallbackRetryPending = false;
      const owedDownloadFailure = menuDownloadFailureOwed;
      menuDownloadFailureOwed = null;
      if (outcome !== 'resolved') {
        const ctx = {
          code: errorCode(outcome.rejected),
          err: outcome.rejected,
          menuCheckPending: menuCheck !== null,
        };
        const logFn = isClassifiedUpdaterError(outcome.rejected) ? logger.warn : logger.debug;
        logFn('post-fallback checkForUpdates rejected', ctx);
        settleFailedCheck(outcome.rejected);
      } else {
        logger.info('post-fallback checkForUpdates resolved', {
          menuCheckPending: menuCheck !== null,
        });
        settleMenuCheck({ kind: 'not-available', currentVersion: getAppVersion() });
      }
      if (owedDownloadFailure !== null) {
        reportMenuDownloadFailure(owedDownloadFailure.version, owedDownloadFailure.report);
      }
    };
    void retryPromise.then(
      () => settleRetry('resolved'),
      (e: unknown) => settleRetry({ rejected: e }),
    );
    return true;
  };

  const broadcast = <K extends keyof EventChannels>(
    channel: K,
    payload: EventChannels[K]['payload'],
  ): void => {
    const target = getPrimaryWindow();
    if (!target) {
      logger.debug('broadcast skipped — no primary window');
      return;
    }
    sendToRenderer(target.webContents, channel, payload);
  };

  const broadcastToAllWindows = <K extends keyof EventChannels>(
    channel: K,
    payload: EventChannels[K]['payload'],
  ): void => {
    const all = getAllWindows?.();
    if (!all || all.length === 0) {
      broadcast(channel, payload);
      return;
    }
    for (const win of all) {
      sendToRenderer(win.webContents, channel, payload);
    }
  };

  const onRendererReady = (fire: () => void): void => {
    if (whenRendererReady) whenRendererReady(fire);
    else fire();
  };

  const persistSafely = (next: AppState, ctx: string): boolean => {
    try {
      writeState(next);
      return true;
    } catch (err) {
      logger.error('writeState failed — state gate not armed', {
        ctx,
        err,
      });
      return false;
    }
  };

  const maybeFireStuckHint = (): void => {
    const state = readState();
    if (state.stuckHintShown) return;
    if (automationPaused()) {
      onDispatch?.('stuck-hint-skipped-updates-off');
      return;
    }
    if (!state.lastSuccessfulCheckAt) return;
    const last = Date.parse(state.lastSuccessfulCheckAt);
    if (Number.isNaN(last)) return;
    const elapsedMs = now().getTime() - last;
    if (elapsedMs < STUCK_HINT_THRESHOLD_MS) return;

    if (!persistSafely({ ...state, stuckHintShown: true }, 'stuck-hint')) return;

    const fireToastC = () => {
      broadcast('ok:update:stuck-hint', { downloadUrl: manualDownloadUrl });
      logger.warn('stuck-hint dispatched', {
        lastSuccessfulCheckAt: state.lastSuccessfulCheckAt,
        elapsedDays: Math.floor(elapsedMs / (24 * 60 * 60 * 1000)),
      });
      onDispatch?.('stuck-hint-toast-c');
    };
    onRendererReady(fireToastC);
  };

  const checkHistory = readState();
  let lastSuccessfulCheckAt = checkHistory.lastUpdateCheckAt ?? checkHistory.lastSuccessfulCheckAt;
  let lastOutcome: OkUpdateCheckOutcome | null = null;
  const statusChanged = () => {
    if (opts.onUpdateStatusChanged) queueMicrotask(opts.onUpdateStatusChanged);
  };
  const recordCheckFailure = (reason: OkUpdateCheckFailure): void => {
    lastOutcome = { kind: 'failed', reason };
    statusChanged();
  };
  const settleFailedCheck = (err: unknown): void => {
    const failure = buildCheckNowResultFromError(err, getAppVersion());
    lastOutcome = failure.kind === 'not-available' ? null : outcomeOfManualCheck(failure);
    settleMenuCheck(failure);
    statusChanged();
  };
  const markCheckSucceeded = (version?: string): void => {
    lastSuccessfulCheckAt = now().toISOString();
    lastOutcome = version ? { kind: 'manual-download', version } : { kind: 'none-newer' };
    statusChanged();
    if (mode !== 'automatic' && mode !== 'manual') return;
    const state = readState();
    if (
      !persistSafely(
        {
          ...state,
          lastSuccessfulCheckAt: mode === 'automatic' ? lastSuccessfulCheckAt : null,
          lastUpdateCheckAt: lastSuccessfulCheckAt,
          stuckHintShown: false,
        },
        'check-success',
      )
    )
      return;
    onDispatch?.('check-success');
  };

  const onCheckingForUpdate = (): void => {
    logger.info('checking-for-update');
  };

  let menuCheck: { watchdog: ReturnType<typeof setTimeout>; report: ManualCheckReport } | null =
    null;

  let lastProgressSent: { version: string; percent: number; at: number } | null = null;

  const broadcastManualCheckSettled = (outcome?: OkUpdateCheckOutcome): void => {
    const runningDownload = currentStaging()?.version;
    broadcastToAllWindows('ok:update:manual-check', {
      phase: 'settled',
      ...(outcome && { outcome }),
      ...(runningDownload && { runningDownload }),
    });
  };

  const broadcastManualCheckOutcome = (result: ManualCheckResult): void => {
    const outcome = outcomeOfManualCheck(result);
    broadcastManualCheckSettled(
      outcome.kind === 'downloading' && lastProgressSent?.version === outcome.version
        ? { ...outcome, percent: lastProgressSent.percent }
        : outcome,
    );
  };

  const settleMenuCheck = (result: ManualCheckResult | null): void => {
    if (menuCheck === null) return;
    const { watchdog, report } = menuCheck;
    clock.clearTimeout(watchdog);
    menuCheck = null;
    if (result === null) {
      broadcastManualCheckSettled();
      return;
    }
    if (
      result.kind === 'error' &&
      (result.reason === 'restart-needed' || result.reason === 'timed-out')
    ) {
      recordCheckFailure(result.reason);
    }
    broadcastManualCheckOutcome(result);
    if (result.kind === 'ready-to-install') reofferStagedForMenuCheck(result, report);
    if (report === 'dialog') presentCheckNowResult(result);
  };

  const presentCheckNowResult = (result: CheckNowResult): void => {
    let response: ReturnType<NonNullable<typeof showCheckNowResult>>;
    try {
      response = showCheckNowResult?.(result);
    } catch (err) {
      logger.error('showCheckNowResult threw, check-now result dialog not shown', {
        err,
        result,
      });
      return;
    }
    if (response === undefined) return;
    void Promise.resolve(response).then(
      (choice) => {
        logger.info('check-now result dialog answered', { kind: result.kind, choice });
        if (result.kind !== 'ready-to-install' || result.relaunch !== 'available') return;
        if (choice !== 'relaunch' || destroyed) return;
        onDispatch?.('check-now-relaunch-chosen');
        return relaunchAndExplain(result.stagedVersion).catch((err: unknown) => {
          logger.error('check-now Update Ready dialog Quit and Restart failed', {
            err,
            stagedVersion: result.stagedVersion,
          });
        });
      },
      (err: unknown) => {
        logger.error('check-now result dialog failed', { err, kind: result.kind });
      },
    );
  };

  const relaunchAndExplain = (stagedVersion: string): Promise<void> => {
    let held: Promise<OkUpdateRelaunchResult> | undefined;
    const unexplained = () => !destroyed && getPrimaryWindow() === null;
    return relaunchNow(stagedVersion, 'wait', (install) => {
      held = install;
    })
      .then((answer) => {
        if (!answer.ok || answer.status !== 'waiting-for-agents') return answer;
        if (unexplained()) presentCheckNowResult({ kind: 'waiting-for-agents', stagedVersion });
        return held ?? answer;
      })
      .then((outcome) => {
        const reason = outcome.ok
          ? outcome.status === 'not-pending'
            ? 'no-longer-pending'
            : null
          : outcome.reason === 'already-installing' || outcome.reason === 'settings-unreadable'
            ? null
            : outcome.reason;
        if (reason !== null && unexplained())
          presentCheckNowResult({ kind: 'relaunch-failed', stagedVersion, reason });
      });
  };

  const relaunchableVersion = (): string | null => {
    if (install !== 'idle') return null;
    const pending = readState().versionPendingInstall;
    if (pending !== null && pending === unboundStagedVersion && !automationPaused()) return null;
    return pending;
  };

  const stagedRelaunchFor = (version: string): StagedRelaunch => {
    if (relaunchableVersion() === version) return 'available';
    if (install === 'waiting' && waitingNotice?.phase === 'waiting') return 'waiting-for-agents';
    return install !== 'idle' ? 'installing' : 'not-pending';
  };

  const toastASilencedFor = (version: string): 'updates-off' | 'dismissed' | 'gave-up' | null => {
    if (!noticesEnabled) return 'updates-off';
    const state = readState();
    if (state.gaveUpOnVersion === version) return 'gave-up';
    if (state.dismissedUpdateVersion === version) return 'dismissed';
    return null;
  };

  const pendingToastA = (): { version: string } | null => {
    if (withinPostUpdateQuietWindow()) return null;
    const version = relaunchableVersion();
    if (version === null || toastASilencedFor(version) !== null) return null;
    return { version };
  };

  const reofferStagedForMenuCheck = (
    { stagedVersion: version, relaunch }: Extract<ManualCheckResult, { kind: 'ready-to-install' }>,
    report: ManualCheckReport,
  ): void => {
    const offered =
      report === 'page' ? relaunch === 'available' : pendingToastA()?.version === version;
    if (!offered) return;
    if (report === 'page') endPostUpdateQuietWindow();
    broadcastToAllWindows('ok:update:downloaded', { version });
    logger.info('check-now found the staged build ready — re-offered Toast A', { version });
    onDispatch?.('check-now-ready-reoffered');
  };

  let relaunchInFlight: {
    version: string;
    watchdog: ReturnType<typeof setTimeout>;
    nativeQuit: { updater: NativeUpdaterLike; listenersBefore: readonly unknown[] } | null;
  } | null = null;

  let stagingInFlight: { version: string } | null = null;

  let awaitedDownload: { download: Promise<unknown>; report: ManualCheckReport } | null = null;

  let menuDownloadFailureOwed: { version: string; report: ManualCheckReport } | null = null;

  const downloadFailedResult = (version: string): ManualCheckResult => ({
    kind: 'download-failed',
    latestVersion: version,
    message: UPDATE_DOWNLOAD_FAILED_MESSAGE,
  });

  const reportMenuDownloadFailure = (version: string, report: ManualCheckReport): void => {
    if (destroyed) return;
    const result = downloadFailedResult(version);
    if (menuCheck === null) broadcastManualCheckOutcome(result);
    if (report === 'page') return;
    onDispatch?.('check-now-download-failed-shown');
    presentCheckNowResult(result);
  };

  let stagedThisSession: { version: string; unsavedAt?: number } | null = null;
  const nativeUpdateRisk = opts.nativeUpdateRisk ?? createNativeUpdateRisk(platform);
  let unboundStagedVersion: string | null = null;
  let cliRequest: 'check' | 'install' | null = null;
  let latestOffer: string | null = null;

  let handedToSquirrel: string | null = null;
  let quitHandedOff: string | null = null;

  const olderFeedAnswer = (version: string | undefined) => {
    const state = readState();
    const pending = stagedThisSession?.version ?? state.versionPendingInstall;
    if (
      !pending ||
      !version ||
      channelFromVersion(version) !== buildChannel ||
      majorFromVersion(version) !== majorFromVersion(pending) ||
      installReached(version, pending)
    )
      return null;
    const stagedAt = stagedThisSession?.unsavedAt ?? state.versionPendingInstallStagedAt;
    const age = elapsedMsSince(stagedAt, now().getTime());
    return { pending, withinGrace: age !== null && age < UPDATE_FEED_CACHE_GRACE_MS };
  };

  const declinedForStagedVersion = (offeredVersion: string | undefined): string | null => {
    if (handedToSquirrel !== null) return handedToSquirrel;
    if (stagedThisSession === null) return null;
    const { version, unsavedAt } = stagedThisSession;
    if (olderFeedAnswer(offeredVersion)?.withinGrace) return version;
    return unsavedAt === undefined && version === offeredVersion ? version : null;
  };

  const currentStaging = (): { version: string } | null => stagingInFlight;

  let checkOutcomeWaiters: Array<(outcome: 'available' | 'settled') => void> = [];
  let stagingWaiters: Array<(ok: boolean) => void> = [];

  const settleCheckWaiters = (outcome: 'available' | 'settled'): void => {
    const waiters = checkOutcomeWaiters;
    checkOutcomeWaiters = [];
    for (const resolve of waiters) resolve(outcome);
  };

  const settleStagingWaiters = (ok: boolean): void => {
    const waiters = stagingWaiters;
    stagingWaiters = [];
    for (const resolve of waiters) resolve(ok);
  };

  let postUpdateQuietUntil: number | null = null;

  let quietWindowTimer: ReturnType<typeof setTimeout> | null = null;

  const withinPostUpdateQuietWindow = (): boolean =>
    postUpdateQuietUntil !== null && now().getTime() < postUpdateQuietUntil;

  const endPostUpdateQuietWindow = (): void => {
    postUpdateQuietUntil = null;
    if (quietWindowTimer === null) return;
    clock.clearTimeout(quietWindowTimer);
    quietWindowTimer = null;
  };

  type InstallPhase = 'idle' | 'waiting' | 'committed' | 'relaunching';
  let install: InstallPhase = 'idle';
  const setInstall = (phase: InstallPhase) => {
    install = phase;
    statusChanged();
  };
  let startingInstaller = false;

  let waitingNotice: OkUpdateWaitingForAgentsInfo | null = null;

  const showWaitingNotice = (
    phase: 'waiting' | 'stopping',
    chats: readonly OkUpdateWaitingChat[],
    fallbackVersion: string,
  ): void => {
    waitingNotice = { version: readState().versionPendingInstall ?? fallbackVersion, phase, chats };
    statusChanged();
    broadcastToAllWindows('ok:update:waiting-for-agents', waitingNotice);
  };

  const endWaitingNotice = (): void => {
    if (waitingNotice === null) return;
    const { version } = waitingNotice;
    waitingNotice = null;
    statusChanged();
    broadcastToAllWindows('ok:update:waiting-for-agents', { version, phase: 'ended', chats: [] });
  };

  let stagedInstaller: { version: string; path: string } | null = null;

  const usableStagedInstaller = (): { version: string; path: string } | null => {
    if (stagedInstaller === null) return null;
    const exists = linuxInstallSupport?.stagedInstallerExists;
    if (exists && !exists(stagedInstaller.path)) return null;
    return stagedInstaller;
  };

  const offerManualInstallFallback = (requestedVersion: string, kind: DispatchKind): boolean => {
    if (platform !== 'linux' || !linuxInstallSupport) return false;
    const staged = usableStagedInstaller();
    const plan = manualInstallPlanFor(staged?.path ?? null);
    if (!plan || staged === null) return false;
    const { version, path: installerPath } = staged;
    logger.warn('offering manual-install fallback', {
      version,
      requestedVersion,
      packageKind: plan.packageKind,
      trigger: kind,
    });
    onDispatch?.(kind);
    void Promise.resolve(
      linuxInstallSupport.showManualInstallFallback({
        version,
        installerPath,
        ...plan,
      }),
    ).catch((err: unknown) => {
      logger.error('manual-install fallback dialog failed', { err });
    });
    return true;
  };

  const failRelaunch = (
    version: string,
    message: string | undefined,
    kind: DispatchKind,
    cause?: { code?: string; stack?: string },
  ): void => {
    if (relaunchInFlight) {
      clock.clearTimeout(relaunchInFlight.watchdog);
      const { nativeQuit } = relaunchInFlight;
      if (nativeQuit) {
        for (const listener of nativeQuit.updater.listeners('update-downloaded')) {
          if (!nativeQuit.listenersBefore.includes(listener)) {
            nativeQuit.updater.removeListener('update-downloaded', listener);
          }
        }
      }
      relaunchInFlight = null;
    }
    // UPSTREAM(electron-updater@6.8.4): NsisUpdater leaves quitAndInstallCalled set when Setup cannot start or the quit is cancelled, and ignores the next install while it is set.
    if (platform === 'win32') updater.quitAndInstallCalled = false;
    setInstall('idle');
    opts.agentHold?.release();
    opts.cancelInstallPreparation?.();
    const restored = persistSafely(
      { ...readState(), versionPendingInstall: version },
      'relaunch-failed-restore',
    );
    const calledOff = restored && kind === 'relaunch-withdrawn';
    if (restored) {
      broadcastToAllWindows('ok:update:downloaded', {
        version,
        ...(calledOff && { relaunchEnded: true }),
      });
    } else if (platform !== 'darwin') {
      logger.warn(
        stagedThisSession === null
          ? 'relaunch-failed restore did not persist — no single-flight arm was held'
          : 'relaunch-failed restore did not persist — releasing the single-flight arm',
        { version, kind, armedVersion: stagedThisSession?.version },
      );
      stagedThisSession = null;
    } else {
      logger.warn(
        handedToSquirrel === null
          ? 'relaunch-failed restore did not persist — no single-flight arm was held'
          : 'relaunch-failed restore did not persist — keeping the single-flight arm (darwin: ShipIt may still be waiting)',
        { version, kind, armedVersion: handedToSquirrel },
      );
    }
    if (calledOff) {
      broadcastToAllWindows('ok:update:waiting-for-agents', { version, phase: 'ended', chats: [] });
    } else {
      broadcastToAllWindows('ok:update:relaunch-failed', {
        version,
        message,
        ...(restored ? {} : { dismissPending: true }),
      });
    }
    logger.warn(
      restored
        ? 'relaunch failed — restored pending install and re-armed windows'
        : 'relaunch failed — pending install NOT restored',
      {
        version,
        kind,
        message,
        causeCode: cause?.code,
        causeStack: cause?.stack,
      },
    );
    onDispatch?.(kind);
  };

  let activeWhatsNew: { info: OkWhatsNewInfo; firedAt: number } | null = null;

  const clearDismissalOnManualCheck = (): void => {
    const state = readState();
    if (state.dismissedUpdateVersion === null) return;
    const cleared = state.dismissedUpdateVersion;
    if (!persistSafely({ ...state, dismissedUpdateVersion: null }, 'manual-check-dismissal')) {
      return;
    }
    logger.info('manual check cleared the recorded card dismissal', { cleared });
  };

  const runMenuDrivenCheck = (
    from: OkUpdateCheckSource | 'menu',
    report: ManualCheckReport,
  ): Promise<unknown> => {
    logger.info('check-now invoked', { from, report });
    if (destroyed) return Promise.resolve(undefined);
    clearDismissalOnManualCheck();
    broadcastToAllWindows('ok:update:manual-check', { phase: 'started' });
    if (menuCheck !== null) {
      if (report === 'dialog') menuCheck.report = 'dialog';
      logger.info('check-now already pending, re-acknowledged');
      onDispatch?.('check-now-already-pending');
      return Promise.resolve(undefined);
    }
    menuCheck = {
      report,
      watchdog: clock.setTimeout(() => {
        if (menuCheck === null) return;
        logger.warn('check-now did not settle within the watchdog window', {
          ms: MANUAL_CHECK_WATCHDOG_MS,
        });
        onDispatch?.('check-now-watchdog-fired');
        settleMenuCheck({
          kind: 'error',
          reason: 'timed-out',
          message: MANUAL_CHECK_TIMED_OUT_MESSAGE,
        });
      }, MANUAL_CHECK_WATCHDOG_MS),
    };
    const checkPromise = checkForUpdatesFromConfiguredFeed();
    void checkPromise
      .then((result) => {
        // UPSTREAM(electron-updater@6.8.4): checkForUpdates emits its verdict event before its promise resolves, and resolves null without any event only when the updater is inactive.
        if (menuCheck === null) return;
        if (result === null) {
          logger.info('check-now resolved null, updater inactive');
          settleMenuCheck({ kind: 'updater-inactive' });
          return;
        }
        logger.info('check-now resolved without a verdict');
        settleMenuCheck(null);
      })
      .catch((err: unknown) => {
        const retrying = revertToGithubFeed(err);
        const code = errorCode(err);
        const logFn = isClassifiedUpdaterError(err) ? logger.warn : logger.debug;
        logFn('check-now checkForUpdates rejected', {
          code,
          err,
          timestamp: now().toISOString(),
        });
        if (!retrying && !fallbackRetryPending) {
          settleMenuCheck(buildCheckNowResultFromError(err, getAppVersion()));
        }
      });
    return checkPromise;
  };

  const classifyOffer = (
    offer: UpdateOffer,
  ): 'same-channel' | 'empty-version' | 'channel-mismatch' | 'unrecognized-offer' => {
    const offeredVersion = offer.version;
    if (typeof offeredVersion !== 'string' || offeredVersion === '') {
      return 'empty-version';
    }
    if (channelFromVersion(offeredVersion) !== buildChannel) return 'channel-mismatch';
    return namesOnlyReleaseFiles(offer) ? 'same-channel' : 'unrecognized-offer';
  };

  const reportedDownloadFailures = new WeakSet<Promise<unknown>>();
  const downloadVersions = new WeakMap<Promise<unknown>, string>();

  const startDownload = (): { download: Promise<unknown>; threwSynchronously: boolean } => {
    try {
      if (platform === 'linux') {
        if (
          readSavedState().stagedInstallerPath !== null &&
          !persistSafely({ ...readState(), stagedInstallerPath: null }, 'linux-installer-clear')
        ) {
          const message =
            'skipping Linux update download because the old installer path could not be cleared';
          logger.warn(message);
          throw new Error(message);
        }
        stagedInstaller = null;
        stagedThisSession = null;
      }
      return { download: updater.downloadUpdate(), threwSynchronously: false };
    } catch (err) {
      return { download: Promise.reject(err), threwSynchronously: true };
    }
  };

  const reportNoLongerPending = (version: string): OkUpdateRelaunchResult => {
    broadcastToAllWindows('ok:update:relaunch-failed', {
      version,
      reason: 'no-longer-pending',
      dismissPending: true,
    });
    return { ok: true, status: 'not-pending' };
  };

  const withdrawSupersededUpdate = (version: string | undefined): void => {
    if (handedToSquirrel !== null || relaunchInFlight !== null) return;
    const older = olderFeedAnswer(version);
    if (!older || older.withinGrace) return;
    const { pending } = older;
    if (stagingInFlight?.version === pending) withdrawnTransfer = pending;
    withdrawnVersion = readSavedState().versionPendingInstall ?? pending;
    stagedThisSession = null;
    stagedInstaller = null;
    unboundStagedVersion = null;
    applyAutoInstallOnQuit();
    persistSafely(readState(), 'update-withdrawn');
    if (install === 'waiting' && opts.agentHold?.cancel()) {
      setInstall('idle');
      endWaitingNotice();
      reportNoLongerPending(pending);
    }
    broadcastToAllWindows('ok:update:downloaded', { version: null });
    logger.info('feed no longer offers the staged build', { pending, version });
  };

  const onUpdateAvailable = (info: UpdateOffer): void => {
    logger.info('update-available', { version: info.version });
    const offeredVersion = info.version;
    const offerClass = classifyOffer(info);
    if (offerClass !== 'same-channel') {
      logger.warn('update-available vetoed', {
        reason: offerClass,
        buildChannel,
        offeredVersion: info.version,
        offeredChannel:
          offerClass === 'channel-mismatch' ? channelFromVersion(info.version ?? '') : null,
        ...(offerClass === 'unrecognized-offer' && {
          offered: inspect(
            { files: info.files, path: info.path, packages: info.packages, tag: info.tag },
            { depth: 2, maxArrayLength: 5, maxStringLength: 120, breakLength: Infinity },
          ),
        }),
      });
      markCheckSucceeded();
      settleCheckWaiters('settled');
      onDispatch?.('cross-channel-blocked');
      return;
    }
    markCheckSucceeded(offeredVersion);
    if (offeredVersion === withdrawnTransfer) withdrawnTransfer = null;
    const armedVersion = declinedForStagedVersion(offeredVersion);
    if (armedVersion !== null) {
      const reOffer = armedVersion === offeredVersion;
      const logFn = reOffer ? logger.debug : logger.warn;
      logFn(
        reOffer
          ? 'update-available for the already-staged version — skipping re-download'
          : 'keeping the staged build instead of downloading a different offer',
        { version: offeredVersion, armedVersion },
      );
      settleCheckWaiters('settled');
      onDispatch?.(reOffer ? 'download-skipped-already-staged' : 'download-skipped-install-armed');
      return;
    }
    withdrawSupersededUpdate(offeredVersion);
    latestOffer = offeredVersion ?? null;
    if (automationPaused() && cliRequest !== 'install') {
      logger.info('skipping automatic update download', {
        mode,
        version: offeredVersion,
      });
      settleCheckWaiters('settled');
      onDispatch?.('download-skipped-updates-off');
      return;
    }
    const offered = offeredVersion ?? 'unknown';
    const report = (menuCheck ?? menuDownloadFailureOwed)?.report ?? null;
    menuDownloadFailureOwed = null;
    stagingInFlight = { version: offered };
    settleCheckWaiters('available');
    const { download, threwSynchronously } = startDownload();
    // UPSTREAM(electron-updater@6.8.4): downloadUpdate returns the running transfer's promise and starts nothing, whichever version was offered since.
    const running = downloadVersions.get(download);
    if (running === undefined) lastProgressSent = null;
    const version = running ?? offered;
    downloadVersions.set(download, version);
    if (currentStaging() !== null) stagingInFlight = { version };
    if (report === 'page' || (report === 'dialog' && awaitedDownload?.download !== download))
      awaitedDownload = { download, report };
    void download.catch((err: unknown) => {
      const logFn = isClassifiedUpdaterError(err) ? logger.warn : logger.debug;
      logFn('downloadUpdate rejected', {
        code: errorCode(err),
        err,
        timestamp: now().toISOString(),
      });
      if (stagingInFlight) {
        stagingInFlight = null;
        recordCheckFailure('download-failed');
        settleStagingWaiters(false);
      }
      if (withdrawnTransfer === version) withdrawnTransfer = null;
      if (awaitedDownload?.download === download) awaitedDownload = null;
      if (report === null || destroyed) return;
      if (reportedDownloadFailures.has(download)) return;
      if (report === 'dialog') reportedDownloadFailures.add(download);
      if (fallbackRetryPending) {
        menuDownloadFailureOwed = { version, report };
        logger.info('menu-offered download failure deferred to the GitHub retry', {
          version,
        });
        return;
      }
      reportMenuDownloadFailure(version, report);
    });
    if (threwSynchronously && menuCheck !== null) {
      reportedDownloadFailures.add(download);
      if (menuCheck.report === 'dialog') onDispatch?.('check-now-download-failed-shown');
      settleMenuCheck(downloadFailedResult(version));
    }
  };

  const quitPausedFields = (): { installOnQuit?: 'paused' } =>
    mode === 'paused' && !nativeUpdateRisk.mayInstall() ? { installOnQuit: 'paused' } : {};

  const onUpdateAvailableForMenuCheck = (info: UpdateOffer): void => {
    if (menuCheck === null) return;
    const offerClass = classifyOffer(info);
    if (offerClass !== 'same-channel') {
      settleMenuCheck({ kind: 'not-available', currentVersion: getAppVersion() });
      return;
    }
    const armedVersion = declinedForStagedVersion(info.version);
    if (armedVersion !== null) {
      const relaunch = stagedRelaunchFor(armedVersion);
      if (relaunch !== 'available') {
        logger.info('check-now found the staged build but withholds Quit and Restart', {
          stagedVersion: armedVersion,
          reason: relaunch,
          pendingVersion: readState().versionPendingInstall,
        });
      }
      settleMenuCheck({
        kind: 'ready-to-install',
        currentVersion: getAppVersion(),
        stagedVersion: armedVersion,
        relaunch,
        ...quitPausedFields(),
      });
      return;
    }
    const downloading = mode === 'automatic' ? currentStaging() : null;
    settleMenuCheck({
      kind: 'available',
      currentVersion: getAppVersion(),
      latestVersion: downloading?.version ?? info.version ?? 'unknown',
      download: mode === 'automatic' ? 'background' : mode,
    });
  };

  const onUpdateNotAvailable = (info: { version?: string }): void => {
    logger.info('update-not-available', { version: info.version });
    if (info.version && installReached(appVersion, info.version))
      withdrawSupersededUpdate(info.version);
    markCheckSucceeded();
    settleCheckWaiters('settled');
    settleMenuCheck({
      kind: 'not-available',
      currentVersion: getAppVersion(),
    });
  };

  const onDownloadProgress = (info: { percent?: number; bytesPerSecond?: number }): void => {
    logger.debug('download-progress', {
      percent: info.percent,
      bytesPerSecond: info.bytesPerSecond,
    });
    const staging = stagingInFlight;
    if (!staging || typeof info.percent !== 'number' || !Number.isFinite(info.percent)) return;
    const percent = Math.min(100, Math.max(0, Math.floor(info.percent)));
    const at = now().getTime();
    const last = lastProgressSent?.version === staging.version ? lastProgressSent : null;
    if (
      last &&
      (percent === last.percent ||
        (percent < 100 && at - last.at < DOWNLOAD_PROGRESS_MIN_INTERVAL_MS))
    )
      return;
    lastProgressSent = { version: staging.version, percent, at };
    broadcastToAllWindows('ok:update:download-progress', { version: staging.version, percent });
  };

  const answerCheckWithStaged = (version: string, askedBy: ManualCheckReport | null): boolean => {
    if (askedBy === null) return false;
    const result = {
      kind: 'ready-to-install',
      currentVersion: getAppVersion(),
      stagedVersion: version,
      relaunch: stagedRelaunchFor(version),
    } as const;
    if (menuCheck === null) broadcastManualCheckOutcome(result);
    if (askedBy === 'dialog') return false;
    reofferStagedForMenuCheck(result, 'page');
    return result.relaunch === 'available';
  };

  const onUpdateDownloaded = (info: { version?: string; downloadedFile?: string }): void => {
    statusChanged();
    logger.info('update-downloaded', { version: info.version });
    const askedBy = awaitedDownload?.report ?? null;
    awaitedDownload = null;
    stagingInFlight = null;
    const version = typeof info.version === 'string' ? info.version : '';
    if (version === withdrawnTransfer) {
      withdrawnTransfer = null;
      settleStagingWaiters(false);
      if (askedBy !== null) reportMenuDownloadFailure(version, askedBy);
      return;
    }
    settleStagingWaiters(true);
    if (typeof info.downloadedFile === 'string' && info.downloadedFile !== '') {
      stagedInstaller = version ? { version, path: info.downloadedFile } : null;
    }
    if (!version) {
      logger.warn('update-downloaded with empty version — skipping dispatch');
      onDispatch?.('update-downloaded-empty-version');
      return;
    }
    const state = readState();
    const installCommittedAtDownload = installOnQuitWanted();
    const stagedAt = now().getTime();
    stagedThisSession = { version };
    const installCommitment = {
      attemptedInstall: version,
      attemptedInstallStagedAt:
        state.versionPendingInstall === version
          ? (state.versionPendingInstallStagedAt ?? stagedAt)
          : stagedAt,
      attemptedInstallStagingAgeMs: null,
      attemptedInstallHandoffAt: null,
      attemptedInstallSurfacedCount:
        state.attemptedInstall === version ? state.attemptedInstallSurfacedCount : 0,
      attemptedInstallDeferredBoots:
        state.attemptedInstall === version ? state.attemptedInstallDeferredBoots : 0,
    };
    const rebound = unboundStagedVersion === version && installCommittedAtDownload;
    unboundStagedVersion = platform === 'win32' && !installCommittedAtDownload ? version : null;
    if (state.versionPendingInstall === version) {
      if (
        platform === 'linux' &&
        stagedInstaller?.version === version &&
        state.stagedInstallerPath !== stagedInstaller.path
      )
        persistSafely(
          { ...state, stagedInstallerPath: stagedInstaller.path },
          'linux-installer-restaged',
        );
      if (
        installCommittedAtDownload &&
        state.attemptedInstall !== version &&
        state.gaveUpOnVersion !== version &&
        persistSafely({ ...state, ...installCommitment }, 'update-downloaded-install-committed')
      ) {
        logger.info('staged build is now installable on quit — recording the install commitment', {
          version,
        });
        onDispatch?.('update-downloaded-install-committed');
      }
      const offeredOnPage = answerCheckWithStaged(version, askedBy);
      if (!offeredOnPage && rebound) {
        const staged = pendingToastA();
        if (staged) broadcastToAllWindows('ok:update:downloaded', staged);
      }
      logger.info('update-downloaded re-fired for same pending version — deduped', { version });
      onDispatch?.('update-downloaded-deduped');
      return;
    }
    if (state.gaveUpOnVersion === version) {
      logger.info('update-downloaded for a given-up version — staying quiet', { version });
      onDispatch?.('update-downloaded-quiet');
      if (withdrawnVersion === version) endWithdrawal();
      answerCheckWithStaged(version, askedBy);
      return;
    }
    if (
      !persistSafely(
        {
          ...state,
          versionPendingInstall: version,
          stagedInstallerPath: stagedInstaller?.version === version ? stagedInstaller.path : null,
          versionPendingInstallStagedAt: stagedAt,
          gaveUpOnVersion: null,
          dismissedUpdateVersion: null,
          ...(platform === 'linux' ? CLEARED_INSTALL_ATTEMPT : {}),
          ...(installCommittedAtDownload ? installCommitment : {}),
        },
        'update-downloaded',
      )
    ) {
      stagedThisSession.unsavedAt = stagedAt;
      answerCheckWithStaged(version, askedBy);
      return;
    }
    if (withdrawnVersion !== null) endWithdrawal();
    if (answerCheckWithStaged(version, askedBy)) return;
    const fireToastA = () => {
      const silenced =
        readState().versionPendingInstall === version ? toastASilencedFor(version) : 'superseded';
      if (silenced !== null) {
        logger.info('update-downloaded staged without Toast A', { version, reason: silenced });
        onDispatch?.('update-downloaded-quiet');
        return;
      }
      broadcastToAllWindows('ok:update:downloaded', { version });
      logger.info('update-downloaded dispatched Toast A (all windows)', { version });
      onDispatch?.('update-downloaded-toast-a');
    };
    if (withinPostUpdateQuietWindow()) {
      const remainingMs = (postUpdateQuietUntil ?? 0) - now().getTime();
      logger.info('update-downloaded within post-update quiet window — deferring Toast A', {
        version,
        remainingMs,
      });
      onDispatch?.('toast-a-deferred-post-update-quiet');
      if (quietWindowTimer) clock.clearTimeout(quietWindowTimer);
      quietWindowTimer = clock.setTimeout(
        () => {
          quietWindowTimer = null;
          postUpdateQuietUntil = null;
          onDispatch?.('toast-a-quiet-window-elapsed');
          onRendererReady(fireToastA);
        },
        Math.max(0, remainingMs),
      );
      return;
    }
    onRendererReady(fireToastA);
  };

  // UPSTREAM(electron-updater@6.8.4): checkForUpdates emits 'error' before its promise rejects, so onError runs before the caller's catch.
  const onError = (err: Error & { code?: string }): void => {
    if (isClassifiedUpdaterError(err)) {
      logger.warn('error (classified)', {
        code: err.code,
        err,
        timestamp: now().toISOString(),
      });
      onDispatch?.('error-classified');
    } else {
      logger.error('error (unclassified)', {
        err,
        timestamp: now().toISOString(),
      });
      onDispatch?.('error-unclassified');
    }
    settleCheckWaiters('settled');
    const downloading = stagingInFlight !== null;
    if (downloading && checkInFlight === null) {
      stagingInFlight = null;
      recordCheckFailure('download-failed');
      settleStagingWaiters(false);
    }
    const fromCheckOrDownload = checkInFlight !== null || downloading;
    const retrying = revertToGithubFeed(err);
    if (relaunchInFlight && (startingInstaller || !(platform === 'win32' && fromCheckOrDownload))) {
      const failedVersion = relaunchInFlight.version;
      const failureClass = platform === 'linux' ? classifyInstallFailure(err.message) : null;
      failRelaunch(
        failedVersion,
        failureClass === 'cancelled'
          ? 'authorization was cancelled'
          : err.message || 'update error during relaunch',
        'relaunch-error-event',
        { code: err.code, stack: err.stack },
      );
      if (failureClass === 'infrastructure') {
        offerManualInstallFallback(failedVersion, 'linux-manual-fallback-after-error');
      }
    }
    if (retrying || fallbackRetryPending) {
      if (menuCheck !== null) {
        logger.warn('menu check verdict deferred to the GitHub retry', {
          code: errorCode(err),
          err,
        });
      }
    } else if (!downloading) {
      settleFailedCheck(err);
    }
    maybeFireStuckHint();
  };

  const quit = opts.quit;
  if (quit && (platform === 'win32' || platform === 'darwin')) {
    if (platform === 'win32') {
      delete process.env.OK_UPDATE_RESUME_TRAY;
      delete process.env.OK_UPDATE_OPEN_APP;
    }
    const versionToResume = (): string | null => {
      if (platform === 'win32')
        return updater.autoInstallOnAppQuit && !updater.quitAndInstallCalled
          ? (stagedThisSession?.version ?? null)
          : null;
      if (quitHandedOff !== null) return quitHandedOff;
      return (install === 'idle' || install === 'waiting') && nativeUpdateRisk.mayInstall()
        ? handedToSquirrel
        : null;
    };
    quit.onQuit((exitCode) => {
      const source = quit.preparedQuit();
      if (source === null) {
        if (platform === 'win32') updater.autoInstallOnAppQuit = false;
        return;
      }
      const installs = exitCode === 0 && isPackaged && !uninstalling;
      const opensApp = installs && platform === 'win32' && quit.startedAgain();
      const wanted = installs && source === 'app' && quit.showIcon();
      const version = opensApp || wanted ? versionToResume() : null;
      logger.info('quit finished with an update prepared', {
        source,
        exitCode,
        iconShouldReturn: wanted,
        appShouldOpen: opensApp,
        returnsWith: version,
      });
      if (version === null) return;
      if (platform === 'darwin') quit.openMenuBar(version);
      else if (opensApp) process.env.OK_UPDATE_OPEN_APP = version;
      else process.env.OK_UPDATE_RESUME_TRAY = version;
    });
  }

  updater.on('checking-for-update', onCheckingForUpdate);
  updater.on('update-available', onUpdateAvailable);
  updater.on('update-available', onUpdateAvailableForMenuCheck);
  updater.on('update-not-available', onUpdateNotAvailable);
  updater.on('download-progress', onDownloadProgress);
  updater.on('update-downloaded', onUpdateDownloaded);
  updater.on('error', onError);

  const firstOf = <T>(
    register: (finish: (value: T) => void) => void,
    timeoutMs: number,
    onTimeout: T,
  ): Promise<T> =>
    new Promise<T>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (value: T): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clock.clearTimeout(timer);
        resolve(value);
      };
      timer = clock.setTimeout(() => finish(onTimeout), timeoutMs);
      register(finish);
    });

  const refreshBeforeInstall = async (): Promise<void> => {
    if (automationPaused()) return;
    if (stagingInFlight) {
      logger.info('relaunch-now waiting on in-flight staging before install', {
        version: stagingInFlight.version,
      });
      onDispatch?.('relaunch-awaited-in-flight-staging');
      await firstOf<boolean>(
        (finish) => stagingWaiters.push(finish),
        RELAUNCH_REFRESH_DOWNLOAD_MS,
        false,
      );
      return;
    }
    const result = await firstOf<'available' | 'settled' | 'timeout'>(
      (finish) => {
        checkOutcomeWaiters.push(finish);
        void checkForUpdatesFromConfiguredFeed().then(
          () => finish('settled'),
          (err: unknown) => {
            revertToGithubFeed(err);
            logger.debug('relaunch-now refresh checkForUpdates rejected', { err });
            finish('settled');
          },
        );
      },
      RELAUNCH_REFRESH_CHECK_MS,
      'timeout',
    );
    if (result === 'timeout') {
      logger.info('relaunch-now refresh check timed out — installing the staged build');
      onDispatch?.('relaunch-refresh-timed-out');
      return;
    }
    const staging = currentStaging();
    if (result !== 'available' || !staging) {
      onDispatch?.('relaunch-refresh-up-to-date');
      return;
    }
    logger.info('relaunch-now found a different build to fetch before installing', {
      version: staging.version,
    });
    onDispatch?.('relaunch-refresh-found-newer');
    await firstOf<boolean>(
      (finish) => stagingWaiters.push(finish),
      RELAUNCH_REFRESH_DOWNLOAD_MS,
      false,
    );
  };

  const armRelaunchWatchdog = (version: string) =>
    clock.setTimeout(
      () => failRelaunch(version, 'the update timed out', 'relaunch-watchdog-fired'),
      platform === 'darwin' ? MACOS_RELAUNCH_WATCHDOG_MS : RELAUNCH_WATCHDOG_MS,
    );

  const WAITING_FOR_AGENTS: OkUpdateRelaunchResult = { ok: true, status: 'waiting-for-agents' };

  const relaunchNow = async (
    requestedVersion?: string,
    how: OkUpdateRelaunchAgents = 'wait',
    onHeld?: (install: Promise<OkUpdateRelaunchResult>) => void,
  ): Promise<OkUpdateRelaunchResult> => {
    if (install === 'waiting') {
      if (how === 'stop') opts.agentHold?.escalate();
      if (waitingNotice !== null)
        broadcastToAllWindows('ok:update:waiting-for-agents', waitingNotice);
      return WAITING_FOR_AGENTS;
    }
    if (install === 'committed' || install === 'relaunching') {
      logger.warn('relaunch-now invoked while an install is already committed — ignoring');
      onDispatch?.('relaunch-double-invoke-blocked');
      return { ok: false, reason: 'already-installing' };
    }
    const preRefresh = readState();
    if (!preRefresh.versionPendingInstall) {
      logger.warn('relaunch-now invoked without versionPendingInstall — ignoring', {
        requestedVersion,
      });
      return reportNoLongerPending(requestedVersion ?? stagedThisSession?.version ?? '');
    }
    const hold = opts.agentHold;
    if (hold === undefined) {
      setInstall('committed');
      return installStagedUpdate(preRefresh.versionPendingInstall);
    }
    const answered = Promise.withResolvers<OkUpdateRelaunchResult>();
    const run = holdThenInstall(hold, preRefresh.versionPendingInstall, how, () =>
      answered.resolve(WAITING_FOR_AGENTS),
    );
    void run.catch((err: unknown) => logger.warn('relaunch after the agent hold failed', { err }));
    onHeld?.(run);
    return Promise.race([run, answered.promise]);
  };

  const holdThenInstall = async (
    hold: AgentHold,
    version: string,
    how: OkUpdateRelaunchAgents,
    answerWaiting: () => void,
  ): Promise<OkUpdateRelaunchResult> => {
    if (how === 'wait') {
      setInstall('waiting');
      const waited = await hold.untilQuiet({
        onWaiting: (chats) => {
          if (chats.length === 0 && waitingNotice === null) return;
          showWaitingNotice('waiting', chats, version);
          answerWaiting();
        },
      });
      logger.info('agent hold settled before relaunch', { waited });
      if (waited === 'cancelled')
        return readState().versionPendingInstall === null
          ? { ok: true, status: 'not-pending' }
          : WAITING_FOR_AGENTS;
      if (waited === 'escalated') {
        if (waitingNotice !== null) showWaitingNotice('stopping', [], version);
      } else {
        endWaitingNotice();
      }
    }
    setInstall('committed');
    let result: OkUpdateRelaunchResult;
    try {
      result = await installStagedUpdate(version, hold);
    } catch (err) {
      releaseAgentHold(hold);
      throw err;
    }
    if (!result.ok || result.status !== 'installing') releaseAgentHold(hold);
    return result;
  };

  const releaseAgentHold = (hold: AgentHold): void => {
    hold.release();
    endWaitingNotice();
  };

  const cancelRelaunch = (): void => {
    const hold = opts.agentHold;
    if (install !== 'waiting' || waitingNotice === null || hold === undefined || !hold.cancel()) {
      logger.info('relaunch cancel refused: no relaunch is waiting on agents', { install });
      return;
    }
    setInstall('idle');
    const { version } = waitingNotice;
    endWaitingNotice();
    broadcastToAllWindows('ok:update:downloaded', { version });
    onDispatch?.('relaunch-cancelled');
  };

  const installStagedUpdate = async (
    version: string,
    hold?: AgentHold,
  ): Promise<OkUpdateRelaunchResult> => {
    broadcastToAllWindows('ok:update:fetching-latest', { version });
    const refreshHeldBySettingsFile = mode === 'paused';
    await refreshBeforeInstall();
    let snapshot = readState();
    if (!snapshot.versionPendingInstall) {
      logger.warn('relaunch-now lost its staged build during the freshness check — ignoring');
      setInstall('idle');
      return reportNoLongerPending(version);
    }
    const pending = snapshot.versionPendingInstall;
    if (platform === 'darwin' && stagedThisSession?.version !== pending) {
      setInstall('idle');
      if (refreshHeldBySettingsFile) {
        logger.warn('relaunch-now cannot re-stage while the device settings file is unreadable', {
          pending,
        });
        broadcastToAllWindows('ok:update:relaunch-failed', {
          version: pending,
          reason: 'settings-unreadable',
        });
        return { ok: false, reason: 'settings-unreadable' };
      }
      persistSafely(
        { ...snapshot, ...CLEARED_PENDING_INSTALL, ...CLEARED_INSTALL_ATTEMPT },
        'relaunch-not-staged',
      );
      logger.warn('relaunch-now found no update staged by this session — dropping the offer', {
        pending,
        stagedThisSession: stagedThisSession?.version,
      });
      broadcastToAllWindows('ok:update:relaunch-failed', {
        version: pending,
        message: 'the update stopped being available',
        dismissPending: true,
      });
      onDispatch?.('relaunch-not-staged');
      return { ok: true, status: 'not-pending' };
    }
    if (
      platform === 'linux' &&
      linuxInstallSupport &&
      manualInstallPlanFor(usableStagedInstaller()?.path ?? null) !== null &&
      !linuxInstallSupport.hasGraphicalAuth()
    ) {
      setInstall('idle');
      broadcastToAllWindows('ok:update:downloaded', { version: pending, relaunchEnded: true });
      offerManualInstallFallback(pending, 'linux-manual-fallback-no-auth');
      return { ok: true, status: 'manual' };
    }

    if (hold !== undefined) {
      if (waitingNotice !== null) showWaitingNotice('stopping', [], pending);
      const stopped = await hold.stopped();
      logger.info('agent chats settled for relaunch', { stopped });
    }

    const dropSupersededRelaunch = (): OkUpdateRelaunchResult => {
      opts.cancelInstallPreparation?.();
      setInstall('idle');
      reportNoLongerPending(pending);
      const staged = pendingToastA();
      if (staged) broadcastToAllWindows('ok:update:downloaded', staged);
      return { ok: true, status: 'not-pending' };
    };
    let preparationIsCurrent: (() => boolean) | undefined;
    const blockPreparation = (reason: OkUpdateRelaunchBlockedReason): OkUpdateRelaunchResult => {
      setInstall('idle');
      broadcastToAllWindows('ok:update:downloaded', { version: pending });
      broadcastToAllWindows('ok:update:relaunch-failed', { version: pending, reason });
      logger.warn('Cloud sync blocked update preparation', { reason });
      onDispatch?.('relaunch-preparation-blocked');
      return { ok: false, reason };
    };
    if (opts.prepareForInstall) {
      let blockedReason: OkUpdateRelaunchBlockedReason | undefined;
      try {
        blockedReason = await opts.prepareForInstall();
      } catch {
        logger.error('update preparation rejected unexpectedly', {
          phase: 'install-preflight',
          cause: 'unexpected',
        });
        blockedReason = 'cloud-drain-incomplete';
      }
      snapshot = readState();
      if (snapshot.versionPendingInstall !== pending) return dropSupersededRelaunch();
      if (blockedReason !== undefined) return blockPreparation(blockedReason);
      preparationIsCurrent = opts.captureInstallPreparation?.();
      if (preparationIsCurrent?.() === false) return blockPreparation('cloud-drain-incomplete');
    }

    waitingNotice = null;
    setInstall('relaunching');
    broadcastToAllWindows('ok:update:relaunching', { version: pending });
    onDispatch?.('relaunching-broadcast');
    if (opts.prepareForRelaunch) {
      try {
        await opts.prepareForRelaunch();
      } catch (err) {
        logger.warn('prepareForRelaunch threw — proceeding to quitAndInstall anyway', {
          err,
        });
      }
    }
    if (opts.sweepUpdateSurvivors) {
      try {
        const result = await opts.sweepUpdateSurvivors(() => preparationIsCurrent?.() !== false);
        if (result && (result.scanFailed || result.revalidationFailed || result.failedCount > 0)) {
          logger.warn('update survivor sweep incomplete — proceeding to quitAndInstall anyway', {
            result,
          });
        }
      } catch (err) {
        logger.warn('update survivor sweep threw — proceeding to quitAndInstall anyway', { err });
      }
    }
    if (preparationIsCurrent?.() === false) return blockPreparation('cloud-drain-incomplete');
    snapshot = readState();
    if (snapshot.versionPendingInstall !== pending) return dropSupersededRelaunch();
    const stagingAgeMs = stagingAgeAt(snapshot.versionPendingInstallStagedAt, now().getTime());
    if (
      !persistSafely(
        {
          ...snapshot,
          versionPendingInstall: null,
          attemptedInstallStagingAgeMs: stagingAgeMs,
          attemptedInstallHandoffAt: now().getTime(),
          attemptedInstall: pending,
          attemptedInstallStagedAt: snapshot.versionPendingInstallStagedAt,
          attemptedInstallSurfacedCount:
            snapshot.attemptedInstall === pending ? snapshot.attemptedInstallSurfacedCount : 0,
          attemptedInstallDeferredBoots:
            snapshot.attemptedInstall === pending ? snapshot.attemptedInstallDeferredBoots : 0,
        },
        'relaunch-now',
      )
    ) {
      setInstall('idle');
      broadcastToAllWindows('ok:update:downloaded', { version: pending });
      broadcastToAllWindows('ok:update:relaunch-failed', {
        version: pending,
        message: 'could not save the update state',
      });
      opts.cancelInstallPreparation?.();
      throw new Error('could not save the update state');
    }
    logger.info('relaunch-now invoked — calling autoUpdater.quitAndInstall', {
      pending,
      stagingAgeMs,
    });
    onDispatch?.('relaunch-now');
    if (isPackaged) {
      const { nativeUpdater } = opts;
      relaunchInFlight = {
        version: pending,
        watchdog: armRelaunchWatchdog(pending),
        // UPSTREAM(electron-updater@6.8.4): MacUpdater.quitAndInstall leaves a persistent update-downloaded listener that quits once Squirrel finishes; a failed relaunch withdraws it.
        nativeQuit:
          platform === 'darwin' && nativeUpdater
            ? {
                updater: nativeUpdater,
                listenersBefore: nativeUpdater.listeners('update-downloaded'),
              }
            : null,
      };
    }
    if (platform === 'darwin') handedToSquirrel = pending;
    try {
      if (platform === 'win32' && isPackaged) opts.hideWindowsForInstaller?.();
      startingInstaller = true;
      updater.quitAndInstall();
    } catch (err) {
      failRelaunch(
        pending,
        err instanceof Error ? err.message : String(err),
        'relaunch-failed-rearm',
      );
      throw err;
    } finally {
      startingInstaller = false;
    }
    return { ok: true, status: 'installing' };
  };

  const dismissWhatsNew = (version: string): void => {
    if (activeWhatsNew?.info.version === version) {
      activeWhatsNew = null;
    }
    broadcastToAllWindows('ok:update:whats-new-dismissed', { version });
    onDispatch?.('whats-new-dismiss-broadcast');
  };

  const updateFromCli = async (install: boolean): Promise<AppUpdateReport> => {
    const current = getAppVersion();
    const report = (
      action: AppUpdateReport['action'],
      available: string | null,
      message?: string,
    ): AppUpdateReport => ({
      current,
      available,
      action,
      channel: buildChannel,
      ...(message === undefined ? {} : { message }),
    });
    if (destroyed || !updatesEnabled)
      return report('failed', null, cliUpdateUnsupportedMessage(productName, manualDownloadUrl));
    const staged = (): string | null => {
      const pending = readState().versionPendingInstall;
      return pending && stagedThisSession?.version === pending ? pending : null;
    };
    if (staged() === null && stagingInFlight === null) {
      latestOffer = null;
      cliRequest = install ? 'install' : 'check';
      let checkError: unknown = null;
      const outcome = await firstOf<'settled' | 'failed'>(
        (finish) => {
          void checkForUpdatesFromConfiguredFeed().then(
            () => finish('settled'),
            (err: unknown) => {
              checkError = err;
              revertToGithubFeed(err);
              finish('failed');
            },
          );
        },
        CLI_UPDATE_CHECK_MS,
        'failed',
      ).finally(() => {
        cliRequest = null;
      });
      if (outcome === 'failed') {
        return report(
          'failed',
          null,
          isReleaseNotListed(checkError)
            ? releaseNotListedMessage(productName, manualDownloadUrl)
            : UPDATE_CHECK_FAILED_MESSAGE,
        );
      }
    }
    const pending = staged();
    const available = pending ?? stagingInFlight?.version ?? latestOffer;
    if (available === null) return report('up-to-date', null);
    if (!install) return report(pending === null ? 'available' : 'ready', available);
    if (pending === null && stagingInFlight === null)
      return report('failed', available, cliUpdateNotDownloadedMessage(productName, available));
    void (async () => {
      if (
        pending === null &&
        !(await firstOf<boolean>(
          (finish) => stagingWaiters.push(finish),
          CLI_UPDATE_DOWNLOAD_MS,
          false,
        ))
      ) {
        logger.warn('cli update download did not finish, not relaunching', { available });
        return;
      }
      await relaunchAndExplain(available);
    })().catch((err: unknown) => logger.warn('cli update relaunch failed', { err }));
    return report('installing', available);
  };

  const dismissDownloaded = (version: string): void => {
    if (version === '') return;
    const state = readState();
    if (state.dismissedUpdateVersion === version) return;
    if (!persistSafely({ ...state, dismissedUpdateVersion: version }, 'downloaded-dismiss')) return;
    logger.info('recorded dismissal of the ready-to-install card', { version });
    if (state.versionPendingInstall === version) {
      broadcastToAllWindows('ok:update:downloaded', { version: null });
    }
    onDispatch?.('downloaded-dismiss-recorded');
  };

  let timerHandle: ReturnType<typeof setTimeout> | null = null;

  const cancelPeriodicChecks = (): void => {
    if (timerHandle === null) return;
    clock.clearTimeout(timerHandle);
    timerHandle = null;
  };

  const runBackgroundCheck = (): void => {
    void checkForUpdatesFromConfiguredFeed().catch((err: unknown) => {
      revertToGithubFeed(err);
      logger.debug('checkForUpdates rejected', {
        err,
      });
    });
  };

  const dispatchUpdate = async (
    request: OkUpdateDispatchRequest,
  ): Promise<OkUpdateDispatchResult> => {
    switch (request?.kind) {
      case 'relaunch-now': {
        const result = await relaunchNow(undefined, request.agents === 'stop' ? 'stop' : 'wait');
        return { kind: 'relaunch-now', ...result };
      }
      case 'relaunch-cancel':
        cancelRelaunch();
        return { kind: 'relaunch-cancel' };
      case 'check-now':
        void runMenuDrivenCheck(request.from, request.report === 'page' ? 'page' : 'dialog');
        return { kind: 'check-now' };
      case 'whats-new-dismiss':
        dismissWhatsNew(typeof request.version === 'string' ? request.version : '');
        return { kind: 'whats-new-dismiss' };
      case 'downloaded-dismiss':
        dismissDownloaded(typeof request.version === 'string' ? request.version : '');
        return { kind: 'downloaded-dismiss' };
      default: {
        const unhandled: never = request;
        logger.warn('ok:update:dispatch received an unrecognized kind', {
          kind: (unhandled as { kind?: unknown } | null)?.kind,
        });
        return { kind: 'unknown', ok: false, reason: 'unrecognized-kind' };
      }
    }
  };

  const register = createHandler(ipcMain as IpcMain);
  register(
    'ok:update:dispatch',
    (
      _event: IpcMainInvokeEvent,
      request: OkUpdateDispatchRequest,
    ): Promise<OkUpdateDispatchResult> => dispatchUpdate(request),
  );

  const currentVersion = getAppVersion();
  let state = readState();

  if (state.versionPendingInstall && installReached(currentVersion, state.versionPendingInstall)) {
    const cleared = state.versionPendingInstall;
    const next = { ...state, ...CLEARED_PENDING_INSTALL };
    if (persistSafely(next, 'stale-pending-cleared')) {
      state = next;
      logger.info('cleared stale versionPendingInstall — running has caught up', {
        cleared,
        running: currentVersion,
      });
      onDispatch?.('stale-pending-cleared');
    }
  }

  if (state.gaveUpOnVersion && installReached(currentVersion, state.gaveUpOnVersion)) {
    const cleared = state.gaveUpOnVersion;
    const next = { ...state, gaveUpOnVersion: null };
    if (persistSafely(next, 'install-giveup-reconciled')) {
      state = next;
      logger.info('cleared give-up tombstone — running reached the version', {
        cleared,
        running: currentVersion,
      });
      onDispatch?.('install-giveup-reconciled');
    }
  }

  let installGaveUpThisBoot = false;
  if (state.attemptedInstall) {
    const attempted = state.attemptedInstall;
    if (installReached(currentVersion, attempted)) {
      const next = { ...state, ...CLEARED_INSTALL_ATTEMPT };
      if (persistSafely(next, 'attempted-install-reconciled')) {
        state = next;
        onDispatch?.('attempted-install-reconciled');
      } else {
        logger.warn('failed to persist attempted-install-reconciled', {
          attempted,
          running: currentVersion,
        });
      }
    } else if (state.lastSeenVersion !== null && state.lastSeenVersion !== currentVersion) {
      const stagedBy = state.lastSeenVersion;
      const next = { ...state, ...CLEARED_PENDING_INSTALL, ...CLEARED_INSTALL_ATTEMPT };
      if (persistSafely(next, 'attempted-install-foreign-build')) {
        state = next;
        logger.info('cleared attemptedInstall staged by a different build', {
          attempted,
          stagedBy,
          running: currentVersion,
        });
        onDispatch?.('attempted-install-foreign-build');
      }
    } else if (channelFromVersion(attempted) !== channelFromVersion(currentVersion)) {
      const next = { ...state, ...CLEARED_PENDING_INSTALL, ...CLEARED_INSTALL_ATTEMPT };
      if (persistSafely(next, 'attempted-install-cross-channel')) {
        state = next;
        logger.info('cleared cross-channel attemptedInstall residue', {
          attempted,
          running: currentVersion,
        });
        onDispatch?.('attempted-install-cross-channel');
      }
    } else if (state.gaveUpOnVersion === attempted) {
      const next = { ...state, ...CLEARED_INSTALL_ATTEMPT, versionPendingInstall: attempted };
      if (persistSafely(next, 'install-failed-after-giveup')) {
        state = next;
        installGaveUpThisBoot = true;
        logger.warn('given-up version failed to install again — staying quiet', {
          attempted,
          running: currentVersion,
        });
        onDispatch?.('install-failed-after-giveup');
      }
    } else if (updatesEnabled) {
      const reconciledAtMs = now().getTime();
      const handoffStampedAt = state.attemptedInstallHandoffAt;
      const handoffAt = resolveInstallHandoffMoment(state);
      const handoffAgeMs = elapsedMsSince(handoffAt, reconciledAtMs);
      if (installMayStillBeRunning(state, reconciledAtMs) !== null) {
        const next = {
          ...state,
          attemptedInstallDeferredBoots: state.attemptedInstallDeferredBoots + 1,
        };
        if (persistSafely(next, 'install-in-flight-deferred')) {
          state = next;
        } else {
          logger.warn('failed to persist install-in-flight-deferred', {
            attempted,
            running: currentVersion,
          });
        }
        logger.info('attempted install may still be running — deferring the failure verdict', {
          attempted,
          running: currentVersion,
          handoffAgeMs,
          handoffAt,
          recordedHandoff: state.attemptedInstallHandoffAt !== null,
          stagingAgeMs: state.attemptedInstallStagingAgeMs,
          surfaced: state.attemptedInstallSurfacedCount,
          deferredBoots: state.attemptedInstallDeferredBoots,
        });
        onDispatch?.('install-in-flight-deferred');
      } else if (handoffStampedAt === null) {
        const next = {
          ...state,
          versionPendingInstall: attempted,
        };
        if (persistSafely(next, 'install-never-committed-reoffered')) {
          state = next;
          logger.info('no commit point ran for the staged install — re-offering it', {
            attempted,
            running: currentVersion,
            stagedAgeMs: handoffAgeMs,
          });
          const fireReoffer = (): void => {
            if (readState().versionPendingInstall !== attempted) return;
            if (toastASilencedFor(attempted) !== null) return;
            broadcastToAllWindows('ok:update:downloaded', { version: attempted });
          };
          onRendererReady(fireReoffer);
          onDispatch?.('install-never-committed-reoffered');
        } else {
          logger.warn('failed to persist install-never-committed-reoffered', {
            attempted,
            running: currentVersion,
          });
        }
      } else if (state.attemptedInstallSurfacedCount >= INSTALL_FAILURE_MAX_SURFACES) {
        const next = {
          ...state,
          ...CLEARED_INSTALL_ATTEMPT,
          gaveUpOnVersion: attempted,
          versionPendingInstall: attempted,
        };
        if (persistSafely(next, 'install-failed-giveup')) {
          state = next;
          installGaveUpThisBoot = true;
          logger.warn('attempted install exhausted its retry budget — tombstoning version', {
            attempted,
            running: currentVersion,
            surfaced: INSTALL_FAILURE_MAX_SURFACES,
            handoffAgeMs,
          });
          onDispatch?.('install-failed-giveup');
        }
      } else {
        const next = {
          ...state,
          versionPendingInstall: attempted,
          attemptedInstallSurfacedCount: state.attemptedInstallSurfacedCount + 1,
        };
        if (persistSafely(next, 'install-failed-on-boot')) {
          state = next;
          logger.warn('attempted install did not take — surfacing failure notice', {
            attempted,
            running: currentVersion,
            surfaced: next.attemptedInstallSurfacedCount,
            stagingAgeMs: state.attemptedInstallStagingAgeMs,
            handoffAt,
            handoffAgeMs,
          });
          const fireInstallFailed = (): void => {
            if (readState().versionPendingInstall !== attempted) return;
            if (mode === 'manual') {
              onDispatch?.('install-failed-notice-skipped-updates-off');
              return;
            }
            broadcastToAllWindows('ok:update:relaunch-failed', {
              version: attempted,
              downloadUrl: manualDownloadUrl,
            });
          };
          onRendererReady(fireInstallFailed);
          onDispatch?.('install-failed-on-boot');
        }
      }
    }
  }

  const shouldShowVersionNotice =
    state.lastSeenVersion !== null && state.lastSeenVersion !== currentVersion;
  const needsStateAdvance = state.lastSeenVersion !== currentVersion;

  if (shouldShowVersionNotice && installOnQuitWanted()) {
    postUpdateQuietUntil = now().getTime() + POST_UPDATE_QUIET_MS;
    logger.info('post-update quiet window armed', {
      from: state.lastSeenVersion,
      to: currentVersion,
      untilMs: postUpdateQuietUntil,
    });
  }

  if (needsStateAdvance) {
    const advanced = persistSafely(
      { ...state, lastSeenVersion: currentVersion },
      'lastSeenVersion-advance',
    );
    if (advanced && shouldShowVersionNotice && updatesEnabled) {
      const fireToastB = (): void => {
        let info: OkWhatsNewInfo = {
          version: currentVersion,
          releaseUrl: releaseUrlFor(currentVersion),
        };
        try {
          if (platform === 'win32' && opts.hasMcpEntry?.()) {
            info = { ...info, reconnectAiTools: true };
          }
        } catch (err) {
          logger.warn('Could not check AI tool connections after the update', { err });
        }
        activeWhatsNew = { info, firedAt: now().getTime() };
        broadcastToAllWindows('ok:update:whats-new', info);
        logger.info('whats-new dispatched Toast B (all windows)', {
          from: state.lastSeenVersion,
          to: currentVersion,
          reconnectAiTools: info.reconnectAiTools ?? false,
        });
        onDispatch?.('whats-new-toast-b');
      };
      onRendererReady(fireToastB);
    }
  }

  stagedInstaller =
    state.versionPendingInstall !== null && state.stagedInstallerPath !== null
      ? { version: state.versionPendingInstall, path: state.stagedInstallerPath }
      : null;

  let reclaimSettled: Promise<void> | null = null;
  if (
    reclaimStagedUpdateCache &&
    state.versionPendingInstall === null &&
    state.attemptedInstall === null &&
    !installGaveUpThisBoot
  ) {
    try {
      reclaimSettled = Promise.resolve(reclaimStagedUpdateCache()).then(
        () => undefined,
        (err: unknown) => {
          logger.warn('staged-update cache reclaim failed', { err });
        },
      );
      onDispatch?.('staged-cache-reclaimed');
    } catch (err) {
      logger.warn('staged-update cache reclaim threw synchronously', { err });
    }
  }

  const nextCheckDelayMs = (): number =>
    UPDATE_CHECK_INTERVAL_MS + Math.floor(random() * UPDATE_CHECK_JITTER_MS);

  const scheduleNextCheck = (): void => {
    const delayMs = nextCheckDelayMs();
    timerHandle = clock.setTimeout(() => {
      timerHandle = null;
      if (automationPaused()) return;
      runBackgroundCheck();
      scheduleNextCheck();
    }, delayMs);
    logger.debug('next update check scheduled', { delayMs });
  };

  const startPeriodicChecks = (): void => {
    if (destroyed || !updatesEnabled || timerHandle || automationPaused()) return;
    scheduleNextCheck();
  };

  const runLaunchCheck = (): void => {
    if (automationPaused()) {
      logger.info('skipping automatic update check', { mode });
      onDispatch?.('skipped-updates-off');
      return;
    }
    void checkForUpdatesFromConfiguredFeed()
      .then(() => {
        startPeriodicChecks();
      })
      .catch((err: unknown) => {
        logger.debug('first-launch checkForUpdates rejected', {
          err,
        });
        revertToGithubFeed(err);
        startPeriodicChecks();
      });
  };

  const stopFollowingMode = personalSettings.subscribe('updates.mode', (reading) => {
    const previous = mode;
    mode = updateModeOf(reading);
    if (mode === previous) return;
    statusChanged();
    applyAutoInstallOnQuit();
    const noticesWere = noticesEnabled;
    if (mode === 'automatic' || mode === 'manual') noticesEnabled = mode === 'automatic';
    logger.info('device update setting changed', { from: previous, to: mode });
    onDispatch?.('update-mode-changed');
    if (automationPaused()) {
      cancelPeriodicChecks();
      if (noticesWere && !noticesEnabled) {
        persistSafely(
          {
            ...readState(),
            lastUpdateCheckAt: lastSuccessfulCheckAt,
            lastSuccessfulCheckAt: null,
            stuckHintShown: false,
          },
          'manual-update-mode',
        );
        broadcastToAllWindows('ok:update:downloaded', { version: null });
      }
      return;
    }
    if (!updatesEnabled || destroyed) return;
    if (
      unboundStagedVersion !== null &&
      unboundStagedVersion === readState().versionPendingInstall
    ) {
      stagedThisSession = null;
      onDispatch?.('staged-install-rebind');
    }
    if (!reclaimSettled) {
      startPeriodicChecks();
      runBackgroundCheck();
    }
    if (!noticesWere && noticesEnabled) {
      const staged = pendingToastA();
      if (staged) broadcastToAllWindows('ok:update:downloaded', staged);
    }
  });
  logger.info('update mode resolved', { mode });

  if (updatesEnabled) {
    if (reclaimSettled) {
      void reclaimSettled.then(() => {
        reclaimSettled = null;
        if (!destroyed) runLaunchCheck();
      });
    } else {
      runLaunchCheck();
    }
  } else {
    logger.info(
      'skipping checkForUpdates — app.isPackaged=false and OK_UPDATER_FORCE_DEV unset (handlers remain wired for tests + IPC)',
    );
    onDispatch?.('skipped-dev-mode');
  }

  return {
    checkForUpdatesNow(): Promise<unknown> {
      return runMenuDrivenCheck('menu', 'dialog');
    },
    updateFromCli,
    getActiveWhatsNew(): OkWhatsNewInfo | null {
      if (!activeWhatsNew) return null;
      if (
        !activeWhatsNew.info.reconnectAiTools &&
        now().getTime() - activeWhatsNew.firedAt >= WHATS_NEW_LIVE_WINDOW_MS
      ) {
        return null;
      }
      return activeWhatsNew.info;
    },
    getPendingUpdate(): { version: string } | null {
      return pendingToastA();
    },
    getUpdateStatus(): OkUpdateStatus {
      if (waitingNotice?.phase === 'stopping') {
        return { lastSuccessfulCheckAt, outcome: { kind: 'stopping-agents' } };
      }
      if (waitingNotice) {
        return {
          lastSuccessfulCheckAt,
          outcome: { kind: 'waiting-for-agents', version: waitingNotice.version },
        };
      }
      if (install === 'relaunching')
        return { lastSuccessfulCheckAt, outcome: { kind: 'relaunching' } };
      const ready = relaunchableVersion();
      if (ready && stagedThisSession?.version === ready)
        return { lastSuccessfulCheckAt, outcome: { kind: 'ready', version: ready } };
      if (stagingInFlight) {
        const { version } = stagingInFlight;
        return {
          lastSuccessfulCheckAt,
          outcome: {
            kind: 'downloading',
            version,
            ...(lastProgressSent?.version === version ? { percent: lastProgressSent.percent } : {}),
          },
        };
      }
      return {
        lastSuccessfulCheckAt,
        outcome: install === 'idle' ? lastOutcome : { kind: 'getting-latest' },
      };
    },
    getWaitingForAgents(): OkUpdateWaitingForAgentsInfo | null {
      return waitingNotice;
    },
    installsOnQuit(): boolean {
      return (
        nativeUpdateRisk.mayInstall() ||
        (stagedThisSession !== null && withdrawnVersion === null && installOnQuitWanted())
      );
    },
    pauseRelaunchWatchdog(): void {
      if (relaunchInFlight) clock.clearTimeout(relaunchInFlight.watchdog);
    },
    resumeRelaunchWatchdog(): void {
      if (!relaunchInFlight) return;
      clock.clearTimeout(relaunchInFlight.watchdog);
      relaunchInFlight.watchdog = armRelaunchWatchdog(relaunchInFlight.version);
    },
    withdrawRelaunch(): void {
      if (relaunchInFlight) {
        failRelaunch(relaunchInFlight.version, undefined, 'relaunch-withdrawn');
      }
    },
    suppressAutoInstallOnQuit(
      reason: 'uninstall' | OkUpdateRelaunchBlockedReason = 'uninstall',
    ): void {
      autoInstallSuppressed = true;
      if (reason === 'uninstall') uninstalling = true;
      applyAutoInstallOnQuit();
      logger.info('autoInstallOnAppQuit suppressed', { reason });
    },
    async handOffForQuit(): Promise<void> {
      const version = stagedThisSession?.version ?? null;
      const { nativeUpdater } = opts;
      if (
        platform !== 'darwin' ||
        !nativeUpdater ||
        handedToSquirrel !== null ||
        version === null ||
        readState().versionPendingInstall !== version ||
        !installOnQuitWanted()
      ) {
        return;
      }
      handedToSquirrel = version;
      const startedAt = now().getTime();
      const handoff = await firstOf<QuitHandoffOutcome>(
        (finish) => {
          nativeUpdater.once('update-downloaded', () => finish({ outcome: 'handed-off' }));
          nativeUpdater.once('error', (err) => finish({ outcome: 'installer-error', err }));
          try {
            nativeUpdater.checkForUpdates();
          } catch (err) {
            finish({ outcome: 'threw', err });
          }
        },
        MACOS_QUIT_HANDOFF_MS,
        { outcome: 'timed-out' },
      );
      const elapsedMs = now().getTime() - startedAt;
      if (handoff.outcome !== 'handed-off') {
        if (handoff.outcome !== 'timed-out') handedToSquirrel = null;
        logger.warn('quit did not hand the staged build to the installer — it is offered again', {
          version,
          outcome: handoff.outcome,
          elapsedMs,
          budgetMs: MACOS_QUIT_HANDOFF_MS,
          err: 'err' in handoff ? handoff.err : undefined,
        });
        onDispatch?.('quit-handoff-failed');
        return;
      }
      quitHandedOff = version;
      const state = readState();
      if (state.attemptedInstall !== version) {
        persistSafely(
          {
            ...state,
            ...CLEARED_INSTALL_ATTEMPT,
            attemptedInstall: version,
            attemptedInstallStagedAt: state.versionPendingInstallStagedAt,
          },
          'quit-handoff-commit',
        );
      }
      logger.info('quit handed the staged build to the installer', {
        version,
        elapsedMs,
        budgetMs: MACOS_QUIT_HANDOFF_MS,
      });
      onDispatch?.('quit-handoff');
    },
    recordInstallHandoffOnQuit(): void {
      if (platform === 'win32' && relaunchInFlight) clock.clearTimeout(relaunchInFlight.watchdog);
      const current = readState();
      if (current.attemptedInstall === null) return;
      if (
        platform === 'darwin' ? quitHandedOff !== current.attemptedInstall : !installOnQuitWanted()
      ) {
        return;
      }
      if (current.attemptedInstallHandoffAt !== null) return;
      const handoffAt = now().getTime();
      const stagingAgeMs = stagingAgeAt(current.attemptedInstallStagedAt, handoffAt);
      if (
        persistSafely(
          {
            ...current,
            attemptedInstallHandoffAt: handoffAt,
            attemptedInstallStagingAgeMs: stagingAgeMs,
          },
          'handoff-on-quit',
        )
      ) {
        logger.info('quit commits the staged install — recording the handoff moment', {
          attempted: current.attemptedInstall,
          handoffAt,
          stagingAgeMs,
        });
      } else {
        logger.warn('failed to persist install handoff moment — next boot will re-offer', {
          attempted: current.attemptedInstall,
          handoffAt,
          stagingAgeMs,
        });
      }
    },
    destroy(): void {
      if (destroyed) return;
      destroyed = true;
      stopFollowingMode();
      fallbackRetryPending = false;
      if (checkInFlight !== null) {
        clock.clearTimeout(checkInFlight.deadline);
        checkInFlight = null;
      }
      cancelPeriodicChecks();
      if (relaunchInFlight) {
        clock.clearTimeout(relaunchInFlight.watchdog);
        relaunchInFlight = null;
      }
      if (quietWindowTimer) {
        clock.clearTimeout(quietWindowTimer);
        quietWindowTimer = null;
      }
      settleMenuCheck(null);
      settleCheckWaiters('settled');
      stagingInFlight = null;
      awaitedDownload = null;
      menuDownloadFailureOwed = null;
      settleStagingWaiters(false);
      const detach = (event: string, handler: (...args: never[]) => void): void => {
        try {
          updater.off(event, handler);
        } catch (err) {
          logger.warn('updater.off failed during destroy', { event, err });
        }
      };
      detach('checking-for-update', onCheckingForUpdate);
      detach('update-available', onUpdateAvailable);
      detach('update-available', onUpdateAvailableForMenuCheck);
      detach('update-not-available', onUpdateNotAvailable);
      detach('download-progress', onDownloadProgress);
      detach('update-downloaded', onUpdateDownloaded);
      detach('error', onError);
      try {
        ipcMain.removeHandler('ok:update:dispatch');
      } catch (err) {
        logger.warn('ipcMain.removeHandler failed during destroy', {
          channel: 'ok:update:dispatch',
          err,
        });
      }
      logger.info('destroyed');
    },
  };
}

interface ElectronUpdaterModule {
  autoUpdater?: UpdaterLike;
  default?: { autoUpdater?: UpdaterLike };
}

export async function bootAutoUpdater(
  importUpdater: () => Promise<ElectronUpdaterModule>,
  opts: Omit<StartAutoUpdaterOpts, 'updater'>,
): Promise<StartAutoUpdaterHandle | null> {
  if (ISOLATED_PROFILE) return null;
  const logger = opts.logger ?? DEFAULT_LOGGER;
  try {
    const mod = await importUpdater();
    const autoUpdater = mod.default?.autoUpdater ?? mod.autoUpdater;
    if (!autoUpdater) {
      throw new Error(
        "electron-updater did not expose 'autoUpdater' on either the module namespace or .default — check electron-updater version + Node ESM-CJS interop",
      );
    }
    return startAutoUpdater({ updater: autoUpdater, ...opts });
  } catch (err) {
    logger.error('auto-updater boot failed — app will run without updates this session', {
      err,
    });
    return null;
  }
}
