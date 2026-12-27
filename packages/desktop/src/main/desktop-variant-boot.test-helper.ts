import { EventEmitter } from 'node:events';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DesktopProductName, InstalledDesktopProductName } from '@inkeep/openknowledge-core';
import { startAtLoginArgument } from './background/login/start-at-login.ts';
import type { runBootstrap } from './bootstrap.ts';
import {
  createRecursiveProxy,
  type MainImportEntry,
  registerMainImportFacades,
} from './main-facade-loader.test-helper.ts';
import { APP_HEADER_TRAFFIC_LIGHT_POSITION } from './window-chrome.ts';
import type { WindowZoom } from './window-zoom.ts';

declare const __MAIN_IMPORTS__: MainImportEntry[];

declare global {
  var __OK_DESKTOP_VARIANT__: import('../shared/desktop-variant.ts').DesktopVariantName | undefined;
}

export interface VariantBootObservation {
  readonly variant: InstalledDesktopProductName;
  readonly agentHostCreated: boolean;
  readonly personalSettingsHasDeviceAuthority: boolean | null;
  readonly backgroundHostChannel: DesktopProductName | null;
  readonly receiveIconQuitsCalled: boolean;
  readonly quitBeforeCloseGuard: { readonly windows: string; readonly appQuits: number };
  readonly protocolScheme: string | null;
  readonly protocolCloudProjects: boolean | null;
  readonly shellWindowMainInstalled: boolean;
  readonly landingInstalled: boolean;
  readonly windowsSaved: Record<'whileAsking' | 'atSessionEnd', readonly number[]>;
  readonly accessibilityToldToLoadedPage: readonly unknown[];
  readonly macWindowButtonTops: Record<'pageLoad' | 'zoom' | 'leaveFullScreen', number>;
}

export async function runDesktopVariantBoot(
  variant: InstalledDesktopProductName,
  home: string,
  indexPath: string,
): Promise<VariantBootObservation> {
  globalThis.__OK_DESKTOP_VARIANT__ = variant;
  if (variant === 'oss') {
    const { compile } = await import('@inkeep/openknowledge-core/desktop-build');
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const build = compile('self', {
      command: 'build',
      purpose: 'local',
      sourceVersion: '1.0.0',
      buildId: 'a'.repeat(64),
    });
    if (build.kind !== 'checked') throw new Error(build.message);
    mkdirSync(join(home, 'resources'));
    writeFileSync(join(home, 'resources', 'desktop-build.json'), build.bytes);
    Object.assign(globalThis, { __OK_UPDATE_ELIGIBILITY__: build.manifest.updates });
    process.env.OPENKNOWLEDGE_CHANNEL = 'oss';
  }
  globalThis.__dirname = dirname(indexPath);
  Object.assign(process, { resourcesPath: join(home, 'resources') });
  const { DESKTOP_PRODUCTS } = await import('../../../core/src/constants/product.ts');
  const coreServer = await import('../../../core/src/server.ts');
  const stageRoots = await import('../../../daemon/src/bindings/staging-roots.ts');
  const { appHostLaunchFor, hostEnvWithCloudOrigin } = await import(
    './background/client/app-host.ts'
  );
  const bootstrap = Promise.withResolvers<Parameters<typeof runBootstrap>[0]>();
  const scheduled: Promise<unknown>[] = [];

  let agentHostCreated = false;
  let personalSettingsHasDeviceAuthority: boolean | null = null;
  let backgroundHostChannel: DesktopProductName | null = null;
  let receiveIconQuitsCalled = false;
  let appQuits = 0;
  let windowsBeforeCloseGuard = Promise.resolve('not asked');
  let protocolScheme: string | null = null;
  let protocolCloudBrains: boolean | null = null;
  let shellWindowMainInstalled = false;
  let landingInstalled = false;
  const savedWindowCounts: number[] = [];

  const proxy = createRecursiveProxy();

  const app = new EventEmitter();
  Object.assign(app, {
    isPackaged: true,
    commandLine: { hasSwitch: () => false, appendSwitch() {} },
    getPath: (n: string) => (n === 'exe' ? process.execPath : join(home, 'app-paths', n)),
    getVersion: () => '1.0.0',
    getName: () => DESKTOP_PRODUCTS[variant].productName,
    getLocale: () => 'en-US',
    requestSingleInstanceLock: () => true,
    whenReady: () =>
      new Proxy(Promise.resolve(), {
        get(target, property) {
          if (property === 'then')
            return (...args: Parameters<typeof target.then>) => {
              const work = target.then(...args);
              scheduled.push(work);
              return work;
            };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      }),
    setName() {},
    quit() {
      appQuits += 1;
    },
    setAboutPanelOptions() {},
    setPath() {},
    setAppLogsPath() {},
    isAccessibilitySupportEnabled: () => false,
    getAccessibilitySupportFeatures: () => ['nativeAPIs', 'webContents', 'inlineTextBoxes'],
    getGPUFeatureStatus: () => ({}),
    getAppMetrics: () => [],
    enableSandbox() {},
    disableHardwareAcceleration() {},
    setDesktopName() {},
    getLoginItemSettings: () => ({ openAtLogin: false }),
  });
  const appProxy = new Proxy(app, {
    get(t, p) {
      const v = Reflect.get(t, p);
      return v === undefined ? proxy : typeof v === 'function' ? v.bind(t) : v;
    },
  });
  const windows: BootWindow[] = [];
  class BrowserWindow extends EventEmitter {
    static getAllWindows() {
      return windows;
    }
    static getFocusedWindow() {
      return null;
    }
    static fromWebContents(webContents: unknown) {
      return windows.find((win) => win.webContents === webContents) ?? null;
    }
    static fromId() {
      return null;
    }
  }
  class BootWindow extends BrowserWindow {
    zoomLevel = 0;
    fullScreen = false;
    readonly toldAccessibility: unknown[] = [];
    buttonPosition: { x: number; y: number } = APP_HEADER_TRAFFIC_LIGHT_POSITION;
    readonly webContents = Object.assign(new EventEmitter(), {
      getZoomFactor: () => 1.2 ** this.zoomLevel,
      getZoomLevel: () => this.zoomLevel,
      setZoomLevel: (level: number) => {
        this.zoomLevel = level;
      },
      send: (channel: string, payload: unknown) => {
        if (channel === 'ok:accessibility:changed') this.toldAccessibility.push(payload);
      },
    });
    isDestroyed = () => false;
    isFullScreen = () => this.fullScreen;
    getWindowButtonPosition = () => this.buttonPosition;
    setWindowButtonPosition = (position: { x: number; y: number }) => {
      this.buttonPosition = position;
    };
  }
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcMain = {
    handle(channel: string, handler: (...args: unknown[]) => unknown) {
      ipcHandlers.set(channel, handler);
    },
    removeHandler() {},
    on() {},
  };
  const electron = { app: appProxy, BrowserWindow, ipcMain, nativeTheme: new EventEmitter() };

  const importFacades = new Map<string, Record<string, unknown>>([
    ['../shared/ipc-handler.ts', await import('../shared/ipc-handler.ts')],
    ['../shared/ipc-send.ts', await import('../shared/ipc-send.ts')],
    ['./accessibility-posture.ts', await import('./accessibility-posture.ts')],
    ['./ipc-handlers.ts', await import('./ipc-handlers.ts')],
    ['../shared/desktop-variant.ts', await import('../shared/desktop-variant.ts')],
    ['./dev-channel.ts', await import('./dev-channel.ts')],
    ['./state-store.ts', await import('./state-store.ts')],
    ['./resolve-detached-spawn-args.ts', await import('./resolve-detached-spawn-args.ts')],
    ['./app-windows/renderer-dev-url.ts', await import('./app-windows/renderer-dev-url.ts')],
    ['./menu-dispatch-role.ts', await import('./menu-dispatch-role.ts')],
    ['./shutdown-latches.ts', await import('./shutdown-latches.ts')],
    ['./single-instance.ts', await import('./single-instance.ts')],
    ['./update-preparation.ts', await import('./update-preparation.ts')],
    ['./window-chrome.ts', await import('./window-chrome.ts')],
    ['./window-zoom.ts', await import('./window-zoom.ts')],
  ]);
  for (const { spec, names } of __MAIN_IMPORTS__) {
    if (spec.startsWith('node:')) continue;
    if (importFacades.has(spec)) continue;
    const values: Record<string, unknown> = Object.fromEntries(
      names.map(([name]) => [name, proxy]),
    );
    if (spec === 'electron')
      for (const [name] of names)
        values[name] = (electron as Record<string, unknown>)[name] ?? proxy;
    if (spec === '@inkeep/openknowledge-daemon/bindings')
      values.STAGING_ROOTS_DIR = stageRoots.STAGING_ROOTS_DIR;
    if (spec === './local-dev.ts') values.localDesktopIsolation = () => ({ isolated: false });
    if (spec === './instance-isolation.ts')
      Object.assign(values, {
        deriveInstanceUserDataDir: () => null,
        updaterFeedOverrideUserDataDir: () => null,
      });
    if (spec === './instance-identity.ts')
      Object.assign(values, {
        resolveInstanceLabel: () => null,
        resolveWindowInstanceLabels: () => ({ title: null }),
      });
    if (spec === './auto-instance.ts')
      values.resolveEffectiveInstanceName = () => ({ name: null, source: null });
    if (spec === './driver-boot-smoke.ts') values.isDriverBootSmokeMode = () => false;
    if (spec === './agents/agent-host.ts')
      values.createAgentHost = () => {
        agentHostCreated = true;
        return proxy;
      };
    if (spec === './desktop-personal-settings.ts')
      values.createDesktopPersonalSettings = (deps: { readonly hasDeviceAuthority: boolean }) => {
        personalSettingsHasDeviceAuthority = deps.hasDeviceAuthority;
        return proxy;
      };
    if (spec === './background/client/app-host.ts')
      Object.assign(values, {
        appHostLaunchFor,
        hostEnvWithCloudOrigin,
        reopenBackgroundUiOnAppFocus() {},
        startCloudBackgroundHost: (deps: {
          readonly launch: { readonly channel: DesktopProductName };
          readonly onQuit: () => void;
          readonly answers: { readonly quitWindows: () => Promise<string> };
        }) => {
          backgroundHostChannel = deps.launch.channel;
          windowsBeforeCloseGuard = deps.answers.quitWindows();
          deps.onQuit();
          return {
            attached: Promise.resolve({
              kind: 'service',
              service: variant === 'oss' ? { kind: 'device' } : undefined,
            }),
            activeService: () => (variant === 'oss' ? { kind: 'device' } : undefined),
            frontDoor: {
              ensure: async () => false,
              accountStatus: async () => ({ status: 'signed-out' }),
              close: async () => undefined,
            },
            folderBindings: proxy,
            stagingRoots: proxy,
            stagingBase: join(home, 'staging'),
            ensureUi: async () => undefined,
            showIcon: () => false,
            onStatus: () => () => undefined,
            onPersonalSettingsChanged: () => () => undefined,
            status: () => 'running',
            ask: async () => null,
            close() {},
          };
        },
      });
    if (spec === './background/login/start-at-login.ts')
      values.startAtLoginArgument = startAtLoginArgument;
    if (spec === './background/tray/tray-mode.ts')
      Object.assign(values, {
        isBackgroundTrayMode: () => false,
      });
    if (spec === './background/client/icon-quit.ts')
      Object.assign(values, {
        iconAskedToQuit: () => false,
        receiveIconQuits: () => {
          receiveIconQuitsCalled = true;
        },
      });
    if (spec === './url-scheme.ts')
      values.registerProtocolHandler = (deps: {
        readonly protocolScheme?: string;
        readonly cloudProjects?: boolean;
      }) => {
        protocolScheme = deps.protocolScheme ?? null;
        protocolCloudBrains = deps.cloudProjects ?? null;
        return proxy;
      };
    if (spec === './window-states/install.ts')
      values.installShellWindowMain = () => {
        shellWindowMainInstalled = true;
        return {
          states: {
            onChange: () => () => undefined,
            onBrainShown: () => () => undefined,
            window: () => undefined,
            windows: () => [],
            showing: () => [],
          },
          mainEndpoint: {
            current: () => null,
            subscribe: () => () => undefined,
          },
          statusForWindows: () => 'running',
          onStatusForWindows: () => () => undefined,
          locateBrainFolder: async () => null,
          startBrainByFolder() {},
          shownBrainFolder: () => null,
          brainFolder: () => null,
          dispose() {},
        };
      };
    if (spec === './landing/install.ts')
      values.installLanding = () => {
        landingInstalled = true;
        return { saveWindows: () => savedWindowCounts.push(windows.length) };
      };
    if (spec === './endpoint-client/account-read.ts')
      values.createAccountRead = () => ({
        current: () => ({ status: 'unknown' }),
        onChange: () => () => undefined,
        accountChanged() {},
      });
    if (spec === './bootstrap.ts')
      values.runBootstrap = async (options: Parameters<typeof runBootstrap>[0]) => {
        bootstrap.resolve(options);
        await new Promise(() => {});
      };
    if (spec === '@inkeep/openknowledge-core/server')
      for (const [name] of names)
        if ((coreServer as Record<string, unknown>)[name] !== undefined)
          values[name] = (coreServer as Record<string, unknown>)[name];
    if (spec === './cloud/agent-sign-in.ts')
      Object.assign(values, {
        configuredCloudOrigin: () =>
          variant === 'oss' ? undefined : 'https://app.openknowledge.example',
        createAgentSignIn: () => proxy,
        hostedCloudRelease: async () => null,
        launcherAccountOrigin: () => 'https://app.openknowledge.example',
      });
    if (spec === './main-i18n.ts')
      values.createMenuTranslator = () => ({ t: (s: string) => s, locale: 'en' });
    if (spec === '@inkeep/openknowledge-core')
      Object.assign(values, {
        AGENTS_SKILLS_ROOT: '.agents/skills',
        DESKTOP_PRODUCTS,
        TERMINAL_CLIS: [],
        USER_SKILL_HOSTS: [],
        RETIRED_DESKTOP_ENV_VARS: [],
        findSetRetiredEnvVars: () => [],
      });
    if (spec === './cloud/slidev-toolchain.ts')
      values.slidevPluginFiles = () => ({
        manifest: join(home, 'manifest'),
        verifyScript: join(home, 'verify'),
      });
    importFacades.set(spec, values);
  }

  const hook = registerMainImportFacades({
    indexPath,
    scheme: 'variant-boot-facade',
    globalKey: '__variantBootFacades',
    facades: importFacades,
  });

  try {
    await import(pathToFileURL(indexPath).href);
    const options = await Promise.race([
      bootstrap.promise,
      ...scheduled.map((work) =>
        work.then(() => {
          throw new Error('Main boot completed without the bootstrap seam');
        }),
      ),
    ]);
    options.publishAppState(options.loadAppState());
    await options.registerIpcHandlers();

    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const win = new BootWindow();
    windows.push(win);
    app.emit('browser-window-created', {}, win);
    const zoom = (role: WindowZoom) =>
      ipcHandlers.get('ok:menu:dispatch')?.({ sender: win.webContents }, { kind: 'role', role });
    win.zoomLevel = 1;
    win.webContents.emit('dom-ready');
    win.webContents.emit('did-finish-load');
    const pageLoad = win.buttonPosition.y;
    zoom('zoomIn');
    const zoomed = win.buttonPosition.y;
    win.fullScreen = true;
    zoom('resetZoom');
    win.fullScreen = false;
    win.emit('leave-full-screen');
    const leaveFullScreen = win.buttonPosition.y;

    Object.defineProperty(process, 'platform', { value: 'win32' });
    const end = { reasons: ['logoff'] };
    win.emit('query-session-end', end);
    const second = new BootWindow();
    windows.push(second);
    app.emit('browser-window-created', {}, second);
    for (const window of windows) window.emit('query-session-end', end);
    const whileAsking = [...savedWindowCounts];
    for (const window of windows) window.emit('session-end', end);
    const atSessionEnd = [...savedWindowCounts];

    return {
      variant,
      agentHostCreated,
      personalSettingsHasDeviceAuthority,
      backgroundHostChannel,
      receiveIconQuitsCalled,
      quitBeforeCloseGuard: { windows: await windowsBeforeCloseGuard, appQuits },
      protocolScheme,
      protocolCloudProjects: protocolCloudBrains,
      shellWindowMainInstalled,
      landingInstalled,
      windowsSaved: { whileAsking, atSessionEnd },
      accessibilityToldToLoadedPage: win.toldAccessibility,
      macWindowButtonTops: { pageLoad, zoom: zoomed, leaveFullScreen },
    };
  } finally {
    hook.deregister();
  }
}
