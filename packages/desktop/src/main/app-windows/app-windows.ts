import { APP_SHELL_ORIGIN, APP_SHELL_SCHEME, isAppShellAddress } from '@inkeep/openknowledge-core';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import type {
  BrowserWindowConstructorOptions,
  PermissionCheckHandlerHandlerDetails,
  PermissionRequest,
  WebPreferences,
} from 'electron';
import type { OkDesktopWindowKind } from '../../shared/bridge-contract.ts';
import { windowKindArg } from '../../shared/window-kind-arg.ts';
import {
  type DisplayCaptureFrame,
  type DisplayCaptureLogger,
  type DisplayCaptureSession,
  installOwnWindowDisplayCapture,
} from '../display-capture.ts';
import { EMBED_HOST_PATTERNS, rewriteEmbedRequestHeaders } from '../embed-referer.ts';
import {
  type CertificateErrorListener,
  type CertificateVerifyingSession,
  type DeliveredLocalEndpointCertificate,
  installLocalEndpointCertificatePin,
} from '../local-endpoint-certificate-pin.ts';
import type { AppAddressHandler } from './dev-server.ts';
import {
  type AppWindow,
  type AppWindowHandle,
  type AppWindowId,
  type AppWindowRegistry,
  createAppWindowRegistry,
} from './registry.ts';
import {
  attachWindowRule,
  type LocalServerShown,
  type WindowRuleContents,
  type WindowRuleDeps,
} from './window-rule-listeners.ts';

export const APP_SESSION_PARTITION = 'persist:ok-app';

export const APP_ROOT_URL = `${APP_SHELL_ORIGIN}/`;

const ERR_ABORTED = -3;

type RequestHeaders = Record<string, string | string[]>;

export interface AppAddressSession {
  readonly protocol: { handle(scheme: string, handler: AppAddressHandler): void };
}

interface EmbedRefererSession {
  readonly webRequest: {
    onBeforeSendHeaders(
      filter: { urls: string[] },
      listener: (
        details: { readonly requestHeaders: RequestHeaders },
        callback: (response: { requestHeaders: RequestHeaders }) => void,
      ) => void,
    ): void;
  };
}

type PermissionRequestHandler = (
  contents: unknown,
  permission: string,
  callback: (granted: boolean) => void,
  details: PermissionRequest,
) => void;

interface PermissionSession {
  setPermissionRequestHandler(handler: PermissionRequestHandler): void;
  setPermissionCheckHandler(
    handler: (
      contents: unknown,
      permission: string,
      requestingOrigin: string,
      details: PermissionCheckHandlerHandlerDetails,
    ) => boolean,
  ): void;
}

export type AppSession<Frame extends DisplayCaptureFrame> = AppAddressSession &
  CertificateVerifyingSession &
  EmbedRefererSession &
  PermissionSession &
  DisplayCaptureSession<Frame>;

export interface LoadableAppWindow extends AppWindowHandle {
  readonly webContents: AppWindowHandle['webContents'] & {
    once(event: 'did-finish-load', listener: () => void): unknown;
    on(
      event: 'did-fail-load',
      listener: (
        event: unknown,
        errorCode: number,
        errorDescription: string,
        url: string,
        isMainFrame: boolean,
      ) => void,
    ): unknown;
  };
  loadURL(url: string): Promise<void>;
  on(event: 'closed' | 'focus', listener: () => void): void;
}

export type AppWindowOptions = Omit<BrowserWindowConstructorOptions, 'show' | 'webPreferences'>;

export type AppWindowConstruction<S> = AppWindowOptions & {
  readonly show: false;
  readonly webPreferences: Omit<WebPreferences, 'session' | 'partition'> & { readonly session: S };
};

export interface AppWindowRequest<W> {
  readonly kind: OkDesktopWindowKind;
  readonly options: AppWindowOptions;
  readonly target?: WindowTarget;
  readonly prepare?: (window: W) => void;
}

export interface MadeAppWindow<W> {
  readonly id: AppWindowId;
  readonly window: W;
  readonly loaded: Promise<void>;
}

export interface AppWindows<W extends AppWindowHandle> {
  readonly registry: AppWindowRegistry<W>;
  createWindow(request: AppWindowRequest<W>): MadeAppWindow<W>;
}

interface RuleContents extends WindowRuleContents {
  readonly session: unknown;
}

export interface AppWindowsDeps<
  W extends LoadableAppWindow,
  S extends AppSession<Frame>,
  Frame extends DisplayCaptureFrame,
> {
  readonly session: S;
  readonly appAddress: AppAddressHandler;
  readonly onCertificateError: (listener: CertificateErrorListener) => void;
  readonly deliveredCertificate: () => DeliveredLocalEndpointCertificate;
  readonly displayCapture: {
    readonly ownsFrame: (frame: Frame) => boolean;
    readonly logger: DisplayCaptureLogger;
  };
  readonly onWebContentsCreated: (listener: (contents: RuleContents) => void) => void;
  readonly windowRule: Omit<WindowRuleDeps, 'shows'> & {
    readonly localServer: (appWindow: AppWindow<W>) => LocalServerShown | null;
  };
  readonly newWindow: (construction: AppWindowConstruction<S>) => W;
  readonly preload: string;
  readonly baseWebPreferences: Omit<WebPreferences, 'session' | 'partition' | 'preload'>;
  readonly runtimeArguments: () => readonly string[];
  readonly showGate: { register(window: W, opts: { kind: OkDesktopWindowKind }): () => void };
  readonly logLoadFailure: (kind: OkDesktopWindowKind, err: unknown) => void;
}

function firstPage(window: LoadableAppWindow): Promise<void> {
  const { webContents } = window;
  return new Promise((arrived, failed) => {
    webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
      if (isMainFrame && errorCode !== ERR_ABORTED) failed(new Error(errorDescription));
    });
    webContents.once('did-finish-load', () => arrived());
    window.on('closed', () => failed(new Error('The window closed before its page arrived.')));
  });
}

function installEmbedRefererRewriter(session: EmbedRefererSession): void {
  // STOP: the one blocking request listener on the app session. Which loads it lists decides which wait on main, so no listener here lists fetches; Electron keeps one listener per event per session, so a second onBeforeSendHeaders replaces this one and embeds lose their Referer.
  session.webRequest.onBeforeSendHeaders(
    { urls: [...EMBED_HOST_PATTERNS] },
    (details, callback) => {
      callback({ requestHeaders: rewriteEmbedRequestHeaders(details.requestHeaders) });
    },
  );
}

const APP_PAGE_PERMISSIONS: ReadonlySet<string> = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'display-capture',
  'fullscreen',
  'persistent-storage',
]);

function allowsAppPermission(
  permission: string,
  { isMainFrame, requestingUrl }: PermissionCheckHandlerHandlerDetails,
): boolean {
  if (requestingUrl === undefined) return false;
  if (!isMainFrame) return permission === 'fullscreen';
  return isAppShellAddress(requestingUrl) && APP_PAGE_PERMISSIONS.has(permission);
}

function installAppPermissions(session: PermissionSession): void {
  session.setPermissionRequestHandler((_contents, permission, callback, details) => {
    callback(allowsAppPermission(permission, details));
  });
  session.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) => {
    // UPSTREAM(electron@45.8.2): a fileSystem check names no frame or URL, so only its origin identifies the page.
    if (permission === 'fileSystem') return isAppShellAddress(requestingOrigin);
    if (details.isMainFrame && !isAppShellAddress(requestingOrigin)) return false;
    return allowsAppPermission(permission, details);
  });
}

export function installAppWindows<
  W extends LoadableAppWindow,
  S extends AppSession<Frame>,
  Frame extends DisplayCaptureFrame,
>(deps: AppWindowsDeps<W, S, Frame>): AppWindows<W> {
  const writer = createAppWindowRegistry<W>();
  const { registry } = writer;
  const { localServer, ...ruleDeps } = deps.windowRule;

  deps.onWebContentsCreated((contents) => {
    if (contents.session !== deps.session) return;
    attachWindowRule(contents, {
      ...ruleDeps,
      shows: (webContentsId) => {
        const appWindow = registry.byWebContents(webContentsId);
        return appWindow === undefined ? undefined : { localServer: localServer(appWindow) };
      },
    });
  });
  deps.session.protocol.handle(APP_SHELL_SCHEME, deps.appAddress);
  installLocalEndpointCertificatePin(deps);
  installEmbedRefererRewriter(deps.session);
  installAppPermissions(deps.session);
  installOwnWindowDisplayCapture(deps.session, deps.displayCapture);

  return {
    registry,
    createWindow(request) {
      const window = deps.newWindow({
        ...request.options,
        show: false,
        webPreferences: {
          ...deps.baseWebPreferences,
          session: deps.session,
          preload: deps.preload,
          additionalArguments: [windowKindArg(request.kind), ...deps.runtimeArguments()],
        },
      });
      const appWindow = writer.add(window, request.kind, request.target ?? null);
      window.on('focus', () => writer.focused(appWindow.id));
      window.on('closed', () => writer.closed(appWindow.id));
      request.prepare?.(window);
      window.on('closed', deps.showGate.register(window, { kind: request.kind }));
      const loaded = firstPage(window);
      loaded.catch(() => {});
      window.loadURL(APP_ROOT_URL).catch((err: unknown) => deps.logLoadFailure(request.kind, err));
      return { id: appWindow.id, window, loaded };
    },
  };
}
