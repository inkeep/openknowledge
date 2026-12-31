import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DESKTOP_PRODUCTS,
  type DesktopProductName,
  type InstalledDesktopProductName,
  OK_CHANNEL_ENV,
} from '@inkeep/openknowledge-core';
import type { BackgroundHostIconPlace } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  helperBundleStartArgs,
  resolveHelperBundle,
  resolveHelperBundleBinary,
  SYSTEM_APP_LAUNCHER,
} from '@inkeep/openknowledge-core/helper-bundle';
import {
  backgroundHostPaths,
  ControlError,
  desktopGatewayExpectation,
  GatewayConflictError,
  type GatewayDiscovery,
  type GatewayExpectation,
  ICON_CONNECTED_REQUEST,
  ICON_QUIT_ARGUMENT,
  IconConnectedReplySchema,
  isProcessAlive,
  readDesktopBuild,
  readOssServeBuild,
  readPendingLaunchRequest,
  writeLaunchRequest,
} from '@inkeep/openknowledge-core/server';
import { enrichedSpawnEnv, getMeter, readProcessLockDetailed } from '@inkeep/openknowledge-server';
import { withoutAppCrashHandler } from '../../app-crash-handler-env.ts';
import { bundledCliEntry } from '../../bundle-paths.ts';
import { desktopChannel } from '../../dev-channel.ts';
import { checkoutCliEntry } from '../../local-dev.ts';
import { resolveDetachedSqliteNativeRoot } from '../../resolve-detached-spawn-args.ts';
import { iconPlaceOn, sessionTrayProbe, trayHostPresent } from '../tray/tray-host-probe.ts';
import { menuBarAppPath } from '../update-menu-bar.ts';
import { type BrainServerClient, createBrainServerClient } from './brain-server.ts';
import { type DetachedLauncher, launchThroughUtility } from './detached-launch.ts';
import {
  type AppLaunchTrigger,
  type BackgroundHostClient,
  type BackgroundHostClientDeps,
  createBackgroundHostClient,
} from './host-client.ts';
import { type HostLog, spawnLoggedProcess } from './logged-spawn.ts';

export interface AppHostLaunch {
  readonly platform: NodeJS.Platform;
  readonly isPackaged: boolean;
  readonly expectation?: GatewayExpectation | undefined;
  readonly channel: DesktopProductName;
  readonly execPath: string;
  readonly cliMjsPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly buildId?: string | undefined;
}

export function hostEnvWithCloudOrigin(
  env: Readonly<Record<string, string | undefined>>,
  cloudOrigin: string | undefined,
): Readonly<Record<string, string | undefined>> {
  return cloudOrigin === undefined ? env : { ...env, OK_CLOUD_ORIGIN: cloudOrigin };
}

function packagedBuildId(resourcesPath: string, channel: DesktopProductName): string | undefined {
  if (!existsSync(join(resourcesPath, 'desktop-build.json'))) return undefined;
  return readDesktopBuild(resourcesPath, channel).buildId;
}

export function appHostLaunchFor(input: {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly mainDir: string;
  readonly execPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly variant: InstalledDesktopProductName;
  readonly explicitOrigin?: string | undefined;
}): AppHostLaunch {
  const channel =
    input.variant === 'oss' ? 'oss' : desktopChannel(input.isPackaged, input.variant, input.env);
  const device = channel === 'oss' && input.env.OK_DESKTOP_HOST_DEVICE === '1';
  if (device && input.explicitOrigin?.trim()) throw new GatewayConflictError();
  const buildId = input.isPackaged ? packagedBuildId(input.resourcesPath, channel) : undefined;
  return {
    platform: process.platform,
    isPackaged: input.isPackaged,
    channel,
    ...(channel === 'oss'
      ? {
          expectation: desktopGatewayExpectation(
            input.isPackaged
              ? readDesktopBuild(input.resourcesPath, channel)
              : readOssServeBuild(input.mainDir),
            device ? null : input.explicitOrigin,
          ),
        }
      : {}),
    execPath: input.execPath,
    cliMjsPath: input.isPackaged
      ? bundledCliEntry(input.resourcesPath)
      : checkoutCliEntry(input.mainDir),
    env: input.isPackaged
      ? input.env
      : { ...input.env, OK_SQLITE_NATIVE_ROOT: resolveDetachedSqliteNativeRoot(input) },
    ...(buildId === undefined ? {} : { buildId }),
  };
}

function menuBarApp(input: IconProgramLaunch): string | null {
  if (input.platform !== 'darwin' || !input.isPackaged) return null;
  const app = menuBarAppPath(input.execPath, DESKTOP_PRODUCTS[input.channel].productName);
  return existsSync(app) ? app : null;
}

type IconProgramLaunch = Pick<AppHostLaunch, 'platform' | 'isPackaged' | 'channel' | 'execPath'>;

export function loginItemTool(input: Pick<AppHostLaunch, 'execPath'>): string {
  return join(dirname(input.execPath), 'login-item');
}

export function hasIconProgram(input: IconProgramLaunch): boolean {
  return input.platform !== 'darwin' || !input.isPackaged || menuBarApp(input) !== null;
}

export const OPENED_BY_APP_ARGUMENT = '--opened-by-app';
export const TRAY_HOST_ENV = 'OK_DESKTOP_TRAY_HOST';

export function trayHostIdentity(host: Pick<GatewayDiscovery, 'pid' | 'startedAt'>): string {
  return `${host.pid}@${host.startedAt}`;
}

function serviceEnvironment(input: AppHostLaunch): Record<string, string> {
  const origin = input.expectation?.explicitOrigin;
  if (origin === null) return { OK_DESKTOP_HOST_DEVICE: '1', OK_CLOUD_ORIGIN: '' };
  return origin === undefined ? {} : { OK_CLOUD_ORIGIN: origin };
}

function launchRequester(input: AppHostLaunch, version: string): string | undefined {
  if (input.buildId === undefined) return undefined;
  const { OK_CLOUD_ORIGIN: server } = { ...input.env, ...serviceEnvironment(input) };
  return JSON.stringify([version, input.buildId, server ?? null]);
}

function trayProcessSpawnArgs(input: AppHostLaunch, extra: readonly string[] = []) {
  const { ELECTRON_RUN_AS_NODE: _asNode, ...env } = input.env;
  return {
    file: input.execPath,
    args: ['--background', ...extra],
    env: { ...env, ...serviceEnvironment(input) },
  };
}

export function trayQuitSpawnArgs(input: AppHostLaunch) {
  return trayProcessSpawnArgs(input, [ICON_QUIT_ARGUMENT]);
}

export function appHostSpawnArgs(
  input: AppHostLaunch,
  trigger: AppLaunchTrigger,
  logPath: string,
  launchRequestId?: string,
) {
  const origin = input.expectation?.explicitOrigin;
  const direct = directHostSpawnArgs(input, trigger);
  if (input.platform !== 'darwin' || !input.isPackaged) {
    if (launchRequestId === undefined) return direct;
    return { ...direct, args: [...direct.args, '--launch-request-id', launchRequestId] };
  }
  return {
    file: SYSTEM_APP_LAUNCHER,
    args: helperBundleStartArgs({
      bundle: resolveHelperBundle(input.execPath),
      channel: input.channel,
      cliEntry: input.cliMjsPath,
      cloudOrigin: origin === undefined ? input.env.OK_CLOUD_ORIGIN : origin,
      trigger,
      logPath,
      launchRequestId,
    }),
    env: direct.env,
  };
}

export function directHostSpawnArgs(
  input: AppHostLaunch,
  trigger: 'login' | 'app' | 'menu' | 'user',
) {
  return {
    file:
      input.platform === 'darwin' && input.isPackaged
        ? resolveHelperBundleBinary(input.execPath)
        : input.execPath,
    args: [input.cliMjsPath, 'host', '--host-kind', 'app', '--trigger', trigger],
    env: {
      ...enrichedSpawnEnv(input.platform, input.env),
      ...serviceEnvironment(input),
      ELECTRON_RUN_AS_NODE: '1',
      [OK_CHANNEL_ENV]: input.channel,
    },
  };
}

export type RunFile = (file: string, args: readonly string[]) => Promise<boolean>;

export type UiClientOutcome = 'launched' | 'running' | 'off' | 'unavailable';

export const BACKGROUND_UI_REOPEN_WAIT_MS = 5_000;

const runFile: RunFile = (file, args) =>
  new Promise((resolve) =>
    execFile(
      file,
      [...args],
      { timeout: BACKGROUND_UI_REOPEN_WAIT_MS, windowsHide: true },
      (error) => resolve(!error),
    ),
  );

interface SpawnSpec {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface BackgroundUiDeps {
  readonly run: RunFile;
  readonly spawnTray: (spec: SpawnSpec) => void;
  readonly showIcon: () => boolean;
  readonly activeTrayHost: BackgroundHostClient['activeTrayHost'];
  readonly ask: BackgroundHostClient['ask'];
}

async function trayConnected(ask: BackgroundUiDeps['ask']): Promise<boolean> {
  try {
    const answer = await ask(ICON_CONNECTED_REQUEST, {});
    return answer.answered && IconConnectedReplySchema.parse(answer.reply).connected;
  } catch (error) {
    if (error instanceof ControlError && error.code === 'unsupported') return false;
    throw error;
  }
}

export async function ensureBackgroundUiRunning(
  input: AppHostLaunch,
  deps: BackgroundUiDeps,
): Promise<UiClientOutcome> {
  if (!deps.showIcon()) return 'off';
  if (input.platform !== 'darwin') {
    if (!input.isPackaged) return 'unavailable';
    if (await trayConnected(deps.ask)) return 'running';
    if (!deps.showIcon()) return 'off';
    const host = deps.activeTrayHost();
    if (!host) return 'unavailable';
    deps.spawnTray(
      trayProcessSpawnArgs(
        { ...input, env: { ...input.env, [TRAY_HOST_ENV]: trayHostIdentity(host) } },
        [OPENED_BY_APP_ARGUMENT],
      ),
    );
    return 'launched';
  }
  const menuBar = menuBarApp(input);
  if (menuBar === null) return 'unavailable';
  const executables = `${menuBar}/Contents/MacOS/`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (await deps.run('/usr/bin/pgrep', ['-f', executables])) return 'running';
  if (
    !(await deps.run('/usr/bin/open', [
      '-g',
      ...Object.entries(serviceEnvironment(input)).flatMap(([key, value]) => [
        '--env',
        `${key}=${value}`,
      ]),
      menuBar,
    ]))
  )
    throw new Error(`The menu bar app at ${menuBar} could not be opened.`);
  return 'launched';
}

export function backgroundUiReopener(
  input: AppHostLaunch,
  deps: BackgroundUiDeps,
  warn: HostLog,
): () => Promise<void> {
  return () =>
    ensureBackgroundUiRunning(input, deps).then(
      () => undefined,
      (err: unknown) => warn({ err }, 'could not reopen the menu bar app or tray'),
    );
}

interface AppFocusEvents {
  on(
    event: 'second-instance',
    listener: (event: unknown, argv: readonly string[]) => void,
  ): unknown;
  on(event: 'activate', listener: () => void): unknown;
}

export function reopenBackgroundUiOnAppFocus(
  app: AppFocusEvents,
  ensureUi: () => Promise<void>,
): void {
  app.on('second-instance', (_event, argv) => {
    if (!argv.includes(ICON_QUIT_ARGUMENT)) void ensureUi();
  });
  app.on('activate', () => void ensureUi());
}

export interface IconSetting {
  read(): boolean | undefined;
  subscribe(listener: () => void): () => void;
}

export interface CloudBackgroundHost extends BackgroundHostClient {
  readonly attached: ReturnType<BackgroundHostClient['serviceAtStart']>;
  readonly brainServers: BrainServerClient;
  ensureUi(): Promise<void>;
  showIcon(): boolean;
  showLog(): void;
  openLoginItemsSettings(): Promise<void>;
  readonly hasIconProgram: boolean;
  iconPlace(): Promise<BackgroundHostIconPlace | null>;
}

export function startCloudBackgroundHost(
  deps: Omit<BackgroundHostClientDeps, 'paths' | 'launch'> & {
    readonly home: string;
    readonly launch: AppHostLaunch;
    readonly run?: RunFile;
    readonly forkDetachedLauncher: () => DetachedLauncher;
    readonly showItemInFolder: (path: string) => void;
    readonly iconSetting: IconSetting;
  },
): CloudBackgroundHost {
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS[deps.launch.channel], deps.home);
  const run = deps.run ?? runFile;
  const warn: HostLog = (fields, message) => deps.logger.warn(fields, message);
  const spawnLogged = (
    spec: SpawnSpec,
    failure: string,
    started?: (pid: number | undefined) => void,
  ) => {
    const childSpec = { ...spec, env: withoutAppCrashHandler(spec.env) };
    if (deps.launch.platform !== 'darwin') {
      launchThroughUtility(
        deps.forkDetachedLauncher,
        { ...childSpec, logPath: paths.logPath },
        { warn, failed: (fields) => deps.logger.warn(fields, failure), started },
      );
      return;
    }
    const child = spawnLoggedProcess(childSpec, paths.logPath, warn);
    child.on('error', (error) => deps.logger.warn({ err: error }, failure));
    child.unref();
    return child;
  };
  let lastStartedPid: number | undefined;
  const spawnHost = (
    trigger: AppLaunchTrigger,
    expectation: GatewayExpectation | undefined,
    launchRequestId: string | undefined,
  ) => {
    const spec = appHostSpawnArgs(
      { ...deps.launch, expectation },
      trigger,
      paths.logPath,
      launchRequestId,
    );
    lastStartedPid = undefined;
    const child = spawnLogged(spec, 'background host could not be started', (pid) => {
      lastStartedPid = pid;
    });
    if (child === undefined || spec.file !== SYSTEM_APP_LAUNCHER) return;
    child.on('exit', (code, signal) => {
      if (code === 0) return;
      deps.logger.warn(
        {
          code,
          signal,
          bundle: resolveHelperBundle(deps.launch.execPath),
          trigger,
          logPath: paths.logPath,
        },
        'the system app launcher refused to start the background host',
      );
    });
  };
  const ui: BackgroundUiDeps = {
    run,
    spawnTray: (spec) => spawnLogged(spec, 'tray could not be started'),
    showIcon: () => deps.iconSetting.read() ?? false,
    activeTrayHost: () => client.activeTrayHost(),
    ask: (kind, params) => client.ask(kind, params),
  };
  const requester = launchRequester(deps.launch, deps.version);
  const earlier = readPendingLaunchRequest(paths);
  let requestId =
    requester !== undefined && earlier?.requester === requester ? earlier.id : undefined;
  const requestPending = () =>
    requestId !== undefined && readPendingLaunchRequest(paths)?.id === requestId;
  const startingHostPid = (): number | undefined => {
    if (lastStartedPid !== undefined && isProcessAlive(lastStartedPid) && requestPending())
      return lastStartedPid;
    const holder = readProcessLockDetailed({ lockName: 'gateway', lockDir: paths.runDir });
    return holder.status === 'live' ? holder.lock.pid : undefined;
  };
  const client = createBackgroundHostClient({
    replaceOtherVersion: true,
    expectation: deps.launch.expectation,
    ...deps,
    paths,
    launch: (trigger, expectation) => {
      const hostPid = trigger === 'app' ? startingHostPid() : undefined;
      if (hostPid !== undefined) {
        deps.logger.info(
          { hostPid },
          'a background host is still starting; the app waits for it and starts no other',
        );
        return;
      }
      const pending = requestPending();
      if (!pending) requestId = randomUUID();
      if (trigger === 'user' || !pending) {
        try {
          writeLaunchRequest(paths, {
            trigger,
            id: requestId,
            ...(requester === undefined ? {} : { requester }),
            ...(trigger === 'user' ? { by: 'app' } : {}),
          });
        } catch (err) {
          deps.logger.warn({ err, trigger }, 'could not record the background host launch request');
          if (!pending) requestId = undefined;
        }
      }
      spawnHost(trigger, expectation, requestId);
    },
  });
  const iconProgram = hasIconProgram(deps.launch);
  const iconLaunch = {
    ...deps.launch,
    get expectation() {
      return client.gatewayExpectation();
    },
  };
  const reopenUi = backgroundUiReopener(iconLaunch, ui, warn);
  const brainServers = createBrainServerClient({
    connect: () => client.connectForOpen(),
    logger: deps.logger,
    meter: getMeter,
  });
  const attached = client.serviceAtStart();
  let closed = false;
  const serving = () =>
    new Promise<void>((resolve) => {
      if (client.status() === 'running') {
        resolve();
        return;
      }
      const stopWaitingToServe = client.onStatus((status) => {
        if (status !== 'running') return;
        stopWaitingToServe();
        resolve();
      });
    });
  let pendingEnsureUi: Promise<void> | undefined;
  const ensureUi = () => {
    pendingEnsureUi ??= serving().then(() => {
      pendingEnsureUi = undefined;
      if (!closed) return reopenUi();
    });
    return pendingEnsureUi;
  };
  let stopWaitingForIconSetting = () => {};
  const iconSettingRead = new Promise<void>((resolve) => {
    if (deps.iconSetting.read() !== undefined) {
      resolve();
      return;
    }
    stopWaitingForIconSetting = deps.iconSetting.subscribe(() => {
      if (deps.iconSetting.read() === undefined) return;
      stopWaitingForIconSetting();
      resolve();
    });
  });
  void Promise.all([serving(), iconSettingRead]).then(() => {
    if (closed) return;
    void ensureBackgroundUiRunning(iconLaunch, ui).then(
      (outcome) =>
        deps.logger.info({ outcome }, 'the app checked the menu bar app or tray at its start'),
      (err: unknown) => warn({ err }, 'could not reopen the menu bar app or tray'),
    );
  });
  return {
    ...client,
    attached,
    close: () => {
      closed = true;
      stopWaitingForIconSetting();
      client.close();
    },
    brainServers,
    ensureUi,
    showIcon: ui.showIcon,
    showLog: () => deps.showItemInFolder(paths.logPath),
    openLoginItemsSettings: async () => {
      if (!(await run(loginItemTool(deps.launch), ['open-settings'])))
        warn(
          { tool: loginItemTool(deps.launch) },
          'System Settings could not be opened at Login Items',
        );
    },
    hasIconProgram: iconProgram,
    iconPlace: () =>
      iconProgram
        ? iconPlaceOn(deps.launch.platform, () =>
            trayHostPresent(sessionTrayProbe({ home: deps.home, log: warn })),
          )
        : Promise.resolve(null),
  };
}
