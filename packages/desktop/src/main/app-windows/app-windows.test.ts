import { EventEmitter } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, it } from 'vitest';
import { windowKindOf } from '../../shared/window-kind-arg.ts';
import type { DisplayCaptureFrame } from '../display-capture.ts';
import { EMBED_REFERER } from '../embed-referer.ts';
import {
  APP_ROOT_URL,
  type AppSession,
  type AppWindowConstruction,
  installAppWindows,
  type LoadableAppWindow,
} from './app-windows.ts';
import type { AppAddressHandler } from './dev-server.ts';
import type { WindowRuleContents } from './window-rule-listeners.ts';

type Frame = DisplayCaptureFrame;

interface SessionRecord {
  readonly handlers: Map<string, AppAddressHandler>;
  readonly verifyProcs: unknown[];
  readonly beforeSendHeaders: Array<{
    urls: string[];
    listener: Parameters<AppSession<Frame>['webRequest']['onBeforeSendHeaders']>[1];
  }>;
  readonly displayHandlers: unknown[];
  readonly permissionHandlers: Array<
    Parameters<AppSession<Frame>['setPermissionRequestHandler']>[0]
  >;
  readonly permissionChecks: Array<Parameters<AppSession<Frame>['setPermissionCheckHandler']>[0]>;
}

function sessionStandIn(): { session: AppSession<Frame>; record: SessionRecord } {
  const record: SessionRecord = {
    handlers: new Map(),
    verifyProcs: [],
    beforeSendHeaders: [],
    displayHandlers: [],
    permissionHandlers: [],
    permissionChecks: [],
  };
  const session: AppSession<Frame> = {
    protocol: { handle: (scheme, handler) => record.handlers.set(scheme, handler) },
    setCertificateVerifyProc: (proc) => record.verifyProcs.push(proc),
    webRequest: {
      onBeforeSendHeaders: (filter, listener) =>
        record.beforeSendHeaders.push({ urls: filter.urls, listener }),
    },
    setDisplayMediaRequestHandler: (handler) => record.displayHandlers.push(handler),
    setPermissionRequestHandler: (handler) => record.permissionHandlers.push(handler),
    setPermissionCheckHandler: (handler) => record.permissionChecks.push(handler),
  };
  return { session, record };
}

interface WindowStandIn extends LoadableAppWindow {
  readonly webContents: LoadableAppWindow['webContents'] & EventEmitter;
  readonly construction: AppWindowConstruction<AppSession<Frame>>;
  readonly loads: Array<{ url: string; registeredAtLoad: boolean }>;
  readonly emit: (event: 'closed' | 'focus') => void;
}

function rig() {
  const { session, record } = sessionStandIn();
  const created: Array<(contents: WindowRuleContents & { session: unknown }) => void> = [];
  const windows: WindowStandIn[] = [];
  const gate: Array<{ id: number; kind: string; disposed: boolean }> = [];
  const loadFailures: unknown[] = [];
  const handed: string[] = [];
  let nextId = 1;
  const appAddress: AppAddressHandler = async () => new Response('page');
  const appWindows = installAppWindows<WindowStandIn, AppSession<Frame>, Frame>({
    session,
    appAddress,
    onCertificateError: () => {},
    deliveredCertificate: () => null,
    displayCapture: { ownsFrame: () => true, logger: { info: () => {}, warn: () => {} } },
    onWebContentsCreated: (listener) => created.push(listener),
    windowRule: {
      localServer: () => null,
      openFile: async () => ({ ok: true }),
      handToSystem: async (url) => {
        handed.push(url);
      },
      log: { warn: () => {} },
    },
    newWindow: (construction) => {
      const id = nextId++;
      const listeners = new Map<string, Array<() => void>>();
      const standIn: WindowStandIn = {
        id,
        construction,
        loads: [],
        isDestroyed: () => false,
        webContents: Object.assign(new EventEmitter(), {
          id: id * 10,
          getURL: () => APP_ROOT_URL,
          isDestroyed: () => false,
          send: () => {},
        }),
        on: (event, listener) => {
          listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        },
        emit: (event) => {
          for (const listener of listeners.get(event) ?? []) listener();
        },
        loadURL: async (url) => {
          standIn.loads.push({
            url,
            registeredAtLoad: appWindows.registry
              .windows()
              .some((appWindow) => appWindow.window === standIn),
          });
        },
      };
      windows.push(standIn);
      return standIn;
    },
    preload: '/app/out/preload/index.js',
    baseWebPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    runtimeArguments: () => ['--ok-app-version=1.2.3'],
    showGate: {
      register: (window, opts) => {
        const entry = { id: window.id, kind: opts.kind, disposed: false };
        gate.push(entry);
        return () => {
          entry.disposed = true;
        };
      },
    },
    logLoadFailure: (_kind, err) => loadFailures.push(err),
  });
  return { appWindows, session, record, created, windows, gate, loadFailures, handed };
}

describe('the app session and the one way to make an app window', () => {
  it('has every attachment on the session before any window exists', async () => {
    const { record, created, windows } = rig();
    expect(windows).toEqual([]);
    expect([...record.handlers.keys()]).toEqual(['ok-app']);
    expect(record.verifyProcs).toHaveLength(1);
    expect(record.displayHandlers).toHaveLength(1);
    expect(record.permissionHandlers).toHaveLength(1);
    expect(record.permissionChecks).toHaveLength(1);
    expect(created).toHaveLength(1);
    expect(record.beforeSendHeaders.map((entry) => entry.urls)).toEqual([
      [
        'https://*.youtube.com/*',
        'https://youtube.com/*',
        'https://*.youtube-nocookie.com/*',
        'https://youtube-nocookie.com/*',
      ],
    ]);
    const rewritten = await new Promise((resolveRewritten) =>
      record.beforeSendHeaders[0]?.listener(
        { requestHeaders: { referer: 'ok-app://localhost/', Accept: '*/*' } },
        resolveRewritten,
      ),
    );
    expect(rewritten).toEqual({ requestHeaders: { Accept: '*/*', Referer: EMBED_REFERER } });
  });

  it.for([
    {
      isMainFrame: true,
      requestingOrigin: 'ok-app://localhost/',
      requestingUrl: `${APP_ROOT_URL}acme/handbook`,
      allowAppPageOnly: true,
      allowFullscreen: true,
    },
    {
      isMainFrame: false,
      requestingOrigin: 'https://example.com/',
      requestingUrl: 'https://example.com/video',
      allowAppPageOnly: false,
      allowFullscreen: true,
    },
    {
      isMainFrame: false,
      requestingOrigin: 'ok-app://localhost/',
      requestingUrl: APP_ROOT_URL,
      allowAppPageOnly: false,
      allowFullscreen: true,
    },
    {
      isMainFrame: true,
      requestingOrigin: 'ok-app://localhost.example/',
      requestingUrl: 'ok-app://localhost.example/video',
      allowAppPageOnly: false,
      allowFullscreen: false,
    },
  ])(
    'limits permission requests and checks from $requestingUrl (main frame: $isMainFrame)',
    ({ requestingOrigin, allowAppPageOnly, allowFullscreen, ...details }) => {
      const { record } = rig();
      const expectPermission = (permission: string, granted: boolean) => {
        const decisions: boolean[] = [];
        for (const handler of record.permissionHandlers) {
          handler({}, permission, (result) => decisions.push(result), details);
        }
        expect(decisions, `request ${permission}`).toEqual([granted]);
        const checks = record.permissionChecks.map((check) =>
          check({}, permission, requestingOrigin, {
            ...details,
            embeddingOrigin: details.isMainFrame ? requestingOrigin : 'ok-app://localhost/',
          }),
        );
        expect(checks, `check ${permission}`).toEqual([granted]);
      };

      expectPermission('openExternal', false);
      expectPermission('notifications', false);
      expectPermission('fullscreen', allowFullscreen);
      expectPermission('clipboard-read', allowAppPageOnly);
      expectPermission('clipboard-sanitized-write', allowAppPageOnly);
      expectPermission('display-capture', allowAppPageOnly);
      expectPermission('persistent-storage', allowAppPageOnly);
      expectPermission('media', false);
      expectPermission('geolocation', false);
      expectPermission('hid', false);
      expectPermission('serial', false);
      expectPermission('usb', false);
      expectPermission('midi', false);
      expectPermission('pointerLock', false);
      expectPermission('window-management', false);
      expectPermission('unknown', false);
    },
  );

  it.for([
    { page: 'the app page', requestingOrigin: 'ok-app://localhost/', granted: true },
    {
      page: 'an outside page that fills the window',
      requestingOrigin: 'https://example.com/',
      granted: false,
    },
  ])(
    'answers $granted when $page reads or saves a file the person chose',
    ({ requestingOrigin, granted }) => {
      const { record } = rig();
      const answer = (fileAccessType: 'readable' | 'writable') =>
        record.permissionChecks.map((check) =>
          check(null, 'fileSystem', requestingOrigin, {
            isMainFrame: false,
            filePath: '/home/jane/board.excalidraw',
            isDirectory: false,
            fileAccessType,
          }),
        );
      expect(answer('readable')).toEqual([granted]);
      expect(answer('writable')).toEqual([granted]);
    },
  );

  it('refuses permission checks without a requesting document', () => {
    const { record } = rig();
    const checks = record.permissionChecks.map((check) =>
      check(null, 'fullscreen', APP_ROOT_URL, { isMainFrame: false }),
    );
    expect(checks).toEqual([false]);
  });

  it('refuses clipboard checks from an opaque origin even with an app URL', () => {
    const { record } = rig();
    const checks = record.permissionChecks.map((check) =>
      check({}, 'clipboard-read', '', { isMainFrame: true, requestingUrl: APP_ROOT_URL }),
    );
    expect(checks).toEqual([false]);
  });

  it('makes a window on the session with its kind, registers it and only then loads the app', () => {
    const { appWindows, session, windows } = rig();
    const prepared: number[] = [];
    const made = appWindows.createWindow({
      kind: 'terminal',
      options: { title: 'Terminal', width: 800 },
      prepare: (window) => prepared.push(window.loads.length),
    });
    const [window] = windows;
    expect(window?.construction.webPreferences.session).toBe(session);
    expect(window?.construction.webPreferences.preload).toBe('/app/out/preload/index.js');
    expect(window?.construction.show).toBe(false);
    expect(window?.construction.title).toBe('Terminal');
    expect(windowKindOf(window?.construction.webPreferences.additionalArguments ?? [])).toBe(
      'terminal',
    );
    expect(window?.construction.webPreferences.additionalArguments).toContain(
      '--ok-app-version=1.2.3',
    );
    expect(prepared).toEqual([0]);
    expect(window?.loads).toEqual([{ url: 'ok-app://localhost/', registeredAtLoad: true }]);
    expect(appWindows.registry.window(made.id)?.kind).toBe('terminal');
  });

  it('keeps a start target for the window it was made with and lets the window go when it closes', () => {
    const { appWindows, windows, gate } = rig();
    const target: WindowTarget = {
      kind: 'this-mac-home',
      arrival: { kind: 'folder-not-a-brain', folder: '/Users/someone/notes' },
    };
    const made = appWindows.createWindow({ kind: 'main', options: {}, target });
    expect(gate).toEqual([{ id: made.id, kind: 'main', disposed: false }]);

    windows[0]?.emit('closed');

    expect(appWindows.registry.window(made.id)).toBeUndefined();
    expect(appWindows.registry.takeStartTarget(made.id)).toBeNull();
    expect(gate).toEqual([{ id: made.id, kind: 'main', disposed: true }]);
  });

  it('reports a load that fails instead of leaving it unhandled, and tells focus listeners', async () => {
    const { appWindows, windows, loadFailures } = rig();
    const focused: number[] = [];
    appWindows.registry.onFocused((appWindow) => focused.push(appWindow.id));
    const made = appWindows.createWindow({
      kind: 'lone-file',
      options: {},
      prepare: (window) => {
        window.loadURL = async () => {
          window.webContents.emit('did-fail-load', {}, -2, 'ERR_FAILED', APP_ROOT_URL, true);
          window.webContents.emit('did-finish-load');
          throw new Error('ERR_FAILED');
        };
      },
    });
    await expect(made.loaded).rejects.toThrow('ERR_FAILED');
    expect(loadFailures).toEqual([new Error('ERR_FAILED')]);

    windows[0]?.emit('focus');
    expect(focused).toEqual([made.id]);
  });

  function loneFileWindow(loadURL: (window: WindowStandIn) => Promise<void>) {
    const { appWindows, windows } = rig();
    const { loaded } = appWindows.createWindow({
      kind: 'lone-file',
      options: {},
      prepare: (window) => {
        window.loadURL = () => loadURL(window);
      },
    });
    return { loaded, window: windows[0] };
  }

  it.for([
    {
      how: 'its page process ends',
      loadURL: async () => {
        throw new Error('ERR_FAILED');
      },
    },
    {
      how: 'another load replaces the first',
      loadURL: async ({ webContents }: WindowStandIn) => {
        webContents.emit('did-fail-load', {}, -3, '', APP_ROOT_URL, true);
        throw new Error('ERR_ABORTED');
      },
    },
  ])('waits for the page of the next load when $how', async ({ loadURL }) => {
    const { loaded, window } = loneFileWindow(loadURL);
    const settled = loaded.then(
      () => 'arrived',
      () => 'gave up',
    );
    await expect(Promise.race([settled, setImmediate('waiting')])).resolves.toBe('waiting');

    window?.webContents.emit('did-finish-load');

    await expect(settled).resolves.toBe('arrived');
  });

  it('stops waiting for a page when the window closes', async () => {
    const { loaded, window } = loneFileWindow(() => new Promise(() => {}));

    window?.emit('closed');

    await expect(loaded).rejects.toThrow('closed before its page arrived');
  });

  it('attaches the per-window rule only to web contents on the app session', () => {
    const { created, session } = rig();
    const attached: string[] = [];
    const contents = (on: unknown): WindowRuleContents & { session: unknown } => ({
      id: 99,
      session: on,
      on: (event) => attached.push(event),
      setWindowOpenHandler: () => attached.push('new-window'),
      getURL: () => '',
      executeJavaScript: async () => undefined,
    });

    created[0]?.(contents({ partition: 'persist:ok-cloud' }));
    expect(attached).toEqual([]);

    created[0]?.(contents(session));
    expect(attached.sort()).toEqual([
      'new-window',
      'will-frame-navigate',
      'will-navigate',
      'will-redirect',
    ]);
  });

  it('carries out the rule for a window it made and refuses a web contents it never made', () => {
    const { appWindows, created, session, handed } = rig();
    const made = appWindows.createWindow({ kind: 'main', options: {} });
    const navigations = new Map<number, Parameters<WindowRuleContents['on']>[1]>();
    const contents = (id: number): WindowRuleContents & { session: unknown } => ({
      id,
      session,
      on: (event, listener) => {
        if (event === 'will-navigate') navigations.set(id, listener);
      },
      setWindowOpenHandler: () => {},
      getURL: () => APP_ROOT_URL,
      executeJavaScript: async () => undefined,
    });
    const strangerId = 777;
    created[0]?.(contents(made.window.webContents.id));
    created[0]?.(contents(strangerId));
    const navigate = (id: number) => {
      let prevented = false;
      navigations.get(id)?.({
        url: 'https://example.com/page',
        isMainFrame: true,
        frame: { origin: 'ok-app://localhost', parent: null },
        preventDefault: () => {
          prevented = true;
        },
      });
      return prevented;
    };

    expect(navigate(strangerId)).toBe(true);
    expect(handed).toEqual([]);
    expect(navigate(made.window.webContents.id)).toBe(true);
    expect(handed).toEqual(['https://example.com/page']);
  });
});
