import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_DESKTOP } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type BrainIdentity, brainKey } from '@inkeep/openknowledge-core/names';
import type {
  SignOutPending,
  WindowTarget,
  WindowView,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import {
  type BrainFileAdmission,
  judgeBrainFile,
} from '@inkeep/openknowledge-local-brain/brain-file-admission';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type AppWindowId,
  type AppWindowSender,
  createAppWindowRegistry,
} from '../app-windows/registry.ts';
import { dispatchMenuCommand, type MenuCommandLanding } from '../menu-dispatch-command.ts';
import { installNoteWindows } from '../note-window.ts';
import { createRestoreSpaceCoordinator } from '../restore-space-coordinator.ts';
import { createShowGateRegistry } from '../show-gate.ts';
import {
  type AppState,
  emptyState,
  parseAppState,
  recordRecentBrain,
  type SavedWindow,
  setSavedWindows,
} from '../state-store.ts';
import { registerProtocolHandler } from '../url-scheme.ts';
import { createShellWindowStates } from '../window-states/window-states.ts';
import type { AccountSignOutOutcome, BackgroundProcessState } from './account-relay.ts';
import { planLoneFile } from './app-links.ts';
import { installLanding, NotAnAppWindowError } from './install.ts';
import {
  APP_ADDRESS,
  FRAME,
  type PageWindow,
  pageWindow,
  type WindowEvent,
} from './landing.test-helper.ts';
import {
  brainId,
  ACCOUNT as CLOUD_ACCOUNT,
  CLOUD_SERVER,
  cloudBrain,
  cloudBrainRef,
  localBrain,
  localBrainRef,
  workspace,
} from './references.test-helper.ts';

const LANDING = 'ok:landing:dispatch';
const ACCOUNT = 'ok:account:dispatch';
const NOW = new Date('2026-11-16T12:00:00.000Z');
const THIS_COMPUTER_HOME: WindowView = { kind: 'home', place: { host: 'device' } };
const START = {
  kind: 'take-target',
  tabs: { id: expect.any(String), keep: expect.any(Array) },
};
const UPDATE_CHECK_LINK = { kind: 'settings', section: 'about', checkForUpdates: true } as const;

type Handler = (event: AppWindowSender, raw: unknown) => Promise<unknown>;

interface InstallRigOptions {
  readonly prepare?: (placement: import('./landing.ts').WindowPlacementRequest) => void;
  readonly spaceOf?: (id: AppWindowId) => {
    onActiveSpace: boolean | null;
    restoringHidden: boolean;
  };
  readonly foreground?: (id?: AppWindowId) => void;
  readonly initial?: AppState;
  readonly origin?: string | null;
  readonly backgroundProcess?: BackgroundProcessState;
  readonly signOut?: AccountSignOutOutcome;
  readonly pendingUploads?: SignOutPending;
  readonly owners?: Readonly<Record<string, Promise<FolderOwnerLookup>>>;
  readonly loneFileOpening?: Promise<void>;
  readonly folders?: Readonly<Record<string, string>>;
  readonly synced?: Readonly<
    Record<string, { folder: string; files: Readonly<Record<string, string>> }>
  >;
  readonly reportBug?: (window: AppWindowId) => void;
  readonly signIn?: (window: AppWindowId) => void;
}

function installRig(options: InstallRigOptions = {}) {
  let state = options.initial ?? emptyState();
  const events: WindowEvent[] = [];
  const { registry, add, closed } = createAppWindowRegistry<PageWindow>();
  const states = createShellWindowStates();
  const handlers = new Map<string, Handler>();
  const pages = new Map<number, PageWindow>();
  const identities = new Map<AppWindowId, string>();
  const opened: { id: AppWindowId; target: WindowTarget | null }[] = [];
  const loneFilesOpened: string[] = [];
  const displays: (number | undefined)[] = [];
  const refusedFiles: string[] = [];
  const verdicts: Promise<BrainFileAdmission>[] = [];
  let focusedWindow: AppWindowId | undefined;
  const ensured: string[] = [];
  const settled: string[] = [];
  let recentsChanged = 0;
  let nextId = 1;

  const openPage = (
    kind: 'main' | 'note' | 'lone-file' | 'terminal',
    target: WindowTarget | null,
  ) => {
    const page = pageWindow(nextId, events);
    nextId += 1;
    pages.set(page.id, page);
    const added = add(page, kind, target);
    identities.set(added.id, `window-${added.id}`);
    return added;
  };

  const notes = installNoteWindows({
    presence: states,
    openWindow: () => ({
      id: openPage('note', null).id,
      window: { isDestroyed: () => false, close() {}, on() {} },
    }),
    focusWindow: () => undefined,
    identityOf: () => ({}),
    boundsOf: () => FRAME,
    deliverMainAction: () => undefined,
  });

  const landing = installLanding<AppWindowId>({
    ipc: {
      handle: (channel, listener) => {
        handlers.set(channel, listener);
      },
      removeHandler: (channel) => {
        handlers.delete(channel);
      },
    },
    registry,
    mainWindows: {
      foreground: options.foreground ?? (() => undefined),
      spaceOf: options.spaceOf ?? (() => ({ onActiveSpace: null, restoringHidden: false })),
      open: (target, placement) => {
        options.prepare?.(placement);
        displays.push(placement.externalOpen?.preferredDisplayId);
        const { id } = openPage('main', target);
        if (placement.restore?.id) identities.set(id, placement.restore.id);
        opened.push({ id, target });
        return id;
      },
      identityOf: (id) => ({ id: identities.get(id) }),
      boundsOf: () => null,
      bringToFront: () => undefined,
      focused: () => (focusedWindow === undefined ? undefined : registry.window(focusedWindow)),
    },
    loneFiles: {
      open: async (path, placement) => {
        const planned = planLoneFile(path);
        if (planned.kind === 'inside-brain-folder') return planned;
        displays.push(placement.externalOpen?.preferredDisplayId);
        await options.loneFileOpening;
        openPage('lone-file', null);
        loneFilesOpened.push(path);
        return { kind: 'opened' };
      },
      saved: () => [],
    },
    noteWindows: {
      saved: (savedBrains) => notes.restorable(savedBrains),
      restore: (saved) => notes.restore(saved),
      forget: (brain) => notes.forgetBrain(brain),
    },
    views: states,
    startBrainByFolder: () => undefined,
    locateBrainFolder: async (brain) => options.folders?.[brainKey(brain)] ?? null,
    lookupFolderOwner: (folder) => {
      const owner = options.owners?.[folder];
      if (owner === undefined)
        throw new Error(`the folder question was not expected for ${folder}`);
      return owner;
    },
    locateSyncedDocument: async (brainUrl, path) => {
      const binding = options.synced?.[brainUrl];
      const relPath = binding?.files[path];
      return !binding || relPath === undefined
        ? { kind: 'refused', reason: 'not-in-folder' }
        : { kind: 'synced', folder: binding.folder, relPath, entry: 'file' };
    },
    state: {
      read: () => state,
      write: (next) => {
        state = next;
      },
    },
    account: {
      cloudOrigin: () => (options.origin === undefined ? CLOUD_SERVER : options.origin),
      frontDoor: {
        signIn: async (origin) => {
          ensured.push(origin);
          return { signedIn: true, replacedOtherTerminalAccount: false };
        },
        accountStatus: async () => 'signed-in',
      },
      signOutOrigin: async () => options.signOut ?? 'complete',
      backgroundProcess: {
        current: () => options.backgroundProcess ?? 'running',
        subscribe: () => () => undefined,
      },
      signOutUploads: {
        pending: async () => options.pendingUploads ?? { pending: 0, uploading: 0, online: false },
        settle: async (origin, choice) => {
          settled.push(`${origin} ${choice}`);
          return { uploadsKept: false };
        },
      },
    },
    links: {
      refuseCloudLink: () => undefined,
      judgeBrainFile: (brainFolder, file) => {
        const verdict = judgeBrainFile(brainFolder, file);
        verdicts.push(verdict);
        return verdict;
      },
      refuseFile: (path) => {
        refusedFiles.push(path);
      },
      signInAgents: () => true,
      reportBug: options.reportBug ?? (() => undefined),
      signIn: options.signIn ?? (() => undefined),
      revealApp: () => undefined,
    },
    onRecentsChanged: () => {
      recentsChanged += 1;
    },
    now: () => NOW,
    logger: { warn: () => undefined },
  });

  const id = (n: number) => n as AppWindowId;

  const senderOf = (page: PageWindow): AppWindowSender => ({
    sender: { id: page.webContents.id, mainFrame: { frameTreeNodeId: 1 } },
    senderFrame: { frameTreeNodeId: 1, url: page.url, origin: 'ok-app://localhost' },
  });

  const handler = (channel: string): Handler => {
    const registered = handlers.get(channel);
    if (registered === undefined) throw new Error(`no handler on ${channel}`);
    return registered;
  };

  const ask = (window: number, channel: string, raw: unknown): Promise<unknown> => {
    const page = pages.get(window);
    if (page === undefined) throw new Error(`no window ${window}`);
    return handler(channel)(senderOf(page), raw);
  };

  const load = async (window: number): Promise<unknown> => {
    const page = pages.get(window);
    if (page === undefined) throw new Error(`no window ${window}`);
    page.url = APP_ADDRESS;
    return ask(window, LANDING, { kind: 'take-target' });
  };

  return {
    landing,
    notes,
    id,
    ask,
    load,
    askAsStranger: (channel: string, raw: unknown) =>
      handler(channel)(
        {
          sender: { id: 999, mainFrame: { frameTreeNodeId: 1 } },
          senderFrame: { frameTreeNodeId: 1, url: APP_ADDRESS, origin: 'ok-app://localhost' },
        },
        raw,
      ),
    report: (
      window: number,
      view: WindowView,
      toasts: ReturnType<typeof workspace> | null = null,
    ) => states.report(id(window), structuredClone({ view, toasts })),
    openPage,
    focus: (window: number) => states.focused(id(window)),
    setFocusedWindow: (window: AppWindowId) => {
      focusedWindow = window;
    },
    close: (window: number) => closed(id(window)),
    sentTo: (window: number) =>
      events.flatMap((event) =>
        event.kind === 'send' && event.id === window ? [event.target] : [],
      ),
    displays,
    opened: () => opened.map(({ target }) => target),
    loneFilesOpened,
    refusedFiles,
    verdicts,
    ensured,
    settled,
    recentsChanged: () => recentsChanged,
    state: () => state,
  };
}

function remembered(state: AppState, brain: BrainIdentity, name: string): AppState {
  return recordRecentBrain(state, { brain, name, openedAt: NOW.toISOString() });
}

const brainTarget = (brain: BrainIdentity): Extract<WindowTarget, { kind: 'brain' }> => ({
  kind: 'brain',
  brain,
});

describe("the landing and account requests answer only a registered window's own page", () => {
  test('a sender that is no registered window is refused on both channels, and nothing changes', async () => {
    const initial = remembered(emptyState(), cloudBrain(1), 'Wiki');
    const r = installRig({ initial });
    await expect(r.askAsStranger(LANDING, { kind: 'take-target' })).rejects.toBeInstanceOf(
      NotAnAppWindowError,
    );
    await expect(r.askAsStranger(ACCOUNT, { kind: 'sign-out' })).rejects.toBeInstanceOf(
      NotAnAppWindowError,
    );
    expect(r.opened()).toEqual([]);
    expect(r.state()).toEqual(initial);
  });
});

describe('saving the current reported placement', () => {
  test('Home after an acknowledged brain visit is saved without another landing decision', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, THIS_COMPUTER_HOME);
    r.landing.land(brainTarget(cloudBrain(1)));
    expect(r.sentTo(1)).toEqual([brainTarget(cloudBrain(1))]);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    r.report(1, THIS_COMPUTER_HOME);
    r.landing.saveWindows();
    expect(r.state().savedWindows).toEqual([
      {
        kind: 'main',
        id: 'window-1',
        target: { kind: 'home', place: { host: 'device' } },
        bounds: null,
      },
    ]);
  });

  test('a Home report before the brain visit still preserves the pending target', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, THIS_COMPUTER_HOME);
    r.landing.land(brainTarget(cloudBrain(1)));
    r.report(1, THIS_COMPUTER_HOME);
    r.landing.saveWindows();
    expect(r.state().savedWindows).toEqual([
      { kind: 'main', id: 'window-1', target: brainTarget(cloudBrain(1)), bounds: null },
    ]);
  });
});

describe('saving the note windows of a Cloud brain', () => {
  const wiki: WindowView = { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' };
  const otherAccount = { ...CLOUD_ACCOUNT, accountId: 'acct_two' };
  const otherWiki: WindowView = { ...wiki, brain: { ...cloudBrainRef(1), account: otherAccount } };

  function visitFromAnotherAccount() {
    const r = installRig();
    r.landing.openNewWindow();
    r.report(1, wiki);
    r.notes.open({ brain: cloudBrain(1), path: storedDocumentPath('agenda.md') });
    r.report(1, { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) });
    r.report(1, otherWiki);
    expect(r.notes.brainOf(r.id(3))).toBeUndefined();
    return r;
  }

  test('the original account gets its page back after another account visits the brain', () => {
    const r = visitFromAnotherAccount();
    r.report(1, { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) });
    r.report(1, wiki);
    expect(r.notes.brainOf(r.id(3))).toEqual(cloudBrain(1));
  });

  test('a restart during another account’s visit keeps the page for the original account', async () => {
    const first = visitFromAnotherAccount();
    first.landing.saveWindows();
    const saved = parseAppState(first.state());
    if (saved === null) throw new Error('The saved windows were unreadable');
    const next = installRig({ initial: saved });
    await next.landing.start({ waitForLaunchLinks: async () => {}, drainQueuedLinks: () => {} });
    next.report(1, otherWiki);
    expect(next.notes.brainOf(next.id(2))).toBeUndefined();
    next.report(1, { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) });
    next.report(1, wiki);
    expect(next.notes.brainOf(next.id(2))).toEqual(cloudBrain(1));
  });

  test('an already open Cloud brain restores older pages and holds the other account’s page', () => {
    const r = installRig();
    r.landing.openNewWindow();
    r.report(1, wiki);
    const brain = cloudBrain(1);
    const path = storedDocumentPath('old.md');
    const other = {
      brain,
      path: storedDocumentPath('other.md'),
      accountId: otherAccount.accountId,
    };
    r.notes.restore([other, { brain, path }]);

    expect(r.notes.restorable([])).toEqual([
      { brain, path, accountId: CLOUD_ACCOUNT.accountId, bounds: FRAME },
      { ...other, bounds: null },
    ]);
  });

  test.each<{ readonly left: string; readonly view: WindowView; readonly kept: boolean }>([
    {
      left: 'is signed out of the brain',
      view: { kind: 'signed-out-cloud-brain', brain: cloudBrain(1) },
      kept: true,
    },
    { left: 'has moved Home', view: THIS_COMPUTER_HOME, kept: false },
  ])('a quit while its only window $left saves its note window: $kept', async ({ view, kept }) => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, wiki);
    const note = { brain: cloudBrain(1), path: storedDocumentPath('plan.md') };
    r.notes.open(note);

    r.report(1, view);
    r.landing.saveWindows();

    expect(r.state().savedWindows?.filter(({ kind }) => kind === 'note')).toEqual(
      kept ? [{ kind: 'note', ...note, accountId: CLOUD_ACCOUNT.accountId, bounds: FRAME }] : [],
    );
  });
});

describe("a window's landing requests", () => {
  test('two windows restoring one brain receive their own IDs and forget a closed peer', async () => {
    const initial = setSavedWindows(
      emptyState(),
      ['left', 'right'].map(
        (id): SavedWindow => ({
          kind: 'main',
          id,
          bounds: FRAME,
          target: { kind: 'brain', brain: localBrain(1) },
        }),
      ),
    );
    const r = installRig({ initial });
    await r.landing.start({ waitForLaunchLinks: async () => {}, drainQueuedLinks: () => {} });
    expect(await r.load(1)).toMatchObject({
      tabs: { id: 'right', keep: expect.arrayContaining(['left', 'right']) },
    });
    r.close(1);
    expect(await r.load(2)).toMatchObject({ tabs: { id: 'left', keep: ['left'] } });
  });

  test('take-target hands the window the target it was opened with, once', async () => {
    const r = installRig();
    r.landing.land(brainTarget(localBrain(1)));
    const tabs = { id: 'window-1', keep: ['window-1'] };
    expect(await r.load(1)).toEqual({
      kind: 'take-target',
      result: brainTarget(localBrain(1)),
      tabs,
    });
    expect(await r.ask(1, LANDING, { kind: 'take-target' })).toEqual({
      kind: 'take-target',
      result: null,
      tabs,
    });
  });

  test.each<{ readonly name: string; readonly shown: WindowView; readonly target: WindowTarget }>([
    {
      name: 'the brain it shows, at a document',
      shown: { kind: 'brain', brain: localBrainRef(1), name: 'Plans' },
      target: {
        kind: 'brain',
        brain: localBrain(1),
        destination: { kind: 'doc', path: storedDocumentPath('goals.md') },
      },
    },
    {
      name: 'the workspace it shows',
      shown: { kind: 'home', place: workspace('ws_one') },
      target: { kind: 'home', place: workspace('ws_one') },
    },
  ])(
    'open-window from a window on $name opens a new window that starts there, and leaves the asking window alone',
    async ({ shown, target }) => {
      const r = installRig();
      r.landing.openNewWindow();
      await r.load(1);
      r.report(1, shown);
      expect(await r.ask(1, LANDING, { kind: 'open-window', target })).toEqual({
        kind: 'open-window',
        result: null,
      });
      expect(r.sentTo(1)).toEqual([]);
      expect(await r.load(2)).toEqual({ ...START, result: target });
    },
  );

  test('forgetting a deleted brain drops what main kept under that brain and refreshes the menu', async () => {
    const r = installRig({
      initial: remembered(remembered(emptyState(), localBrain(1), 'Plans'), localBrain(2), 'Notes'),
    });
    r.landing.openNewWindow();
    await r.load(1);
    r.landing.forgetBrain(localBrain(1));
    expect(r.landing.recentBrains().map(({ brain }) => brain)).toEqual([localBrain(2)]);
    expect(r.recentsChanged()).toBe(1);
  });

  test('forgetting a brain drops its note still waiting to come back, and keeps the notes of other brains', async () => {
    const [forgotten, kept] = [localBrain(1), localBrain(2)].map(
      (brain): SavedWindow => ({
        kind: 'note',
        brain,
        path: storedDocumentPath('today.md'),
        bounds: FRAME,
      }),
    );
    const r = installRig({ initial: setSavedWindows(emptyState(), [forgotten, kept]) });
    await r.landing.start({ waitForLaunchLinks: async () => {}, drainQueuedLinks: () => {} });
    r.landing.forgetBrain(localBrain(1));
    r.landing.saveWindows();
    expect(r.state().savedWindows?.filter(({ kind }) => kind === 'note')).toEqual([kept]);
  });
});

describe('the start', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  test.each(['settings', 'report-bug', 'sign-in', 'new-window'] as const)(
    'a new %s window retains the external display',
    async (kind) => {
      const r = installRig();
      await r.landing.start({
        waitForLaunchLinks: async () => {},
        drainQueuedLinks: () => r.landing.routeLink({ kind }, { preferredDisplayId: 19 }),
      });
      expect(r.displays).toEqual([19]);
    },
  );

  test.for([
    ['cloud-brain', 'keeps the hidden window returning to that brain where it is', [], []],
    ['file', 'keeps a restored window from taking focus over the file', ['west'], []],
    ['refused file', 'leaves the final focus to the restored window', ['west'], [1]],
    ['reveal', 'leaves the restored window its Space and the final focus', ['west'], [1]],
  ] as const)('a %s link at launch %s', async ([kind, , moved, raised], { onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const file = join(root, 'notes.md');
    writeFileSync(file, '# Notes\n');
    const refused = kind === 'refused file';
    if (refused) mkdirSync(join(root, '.openknowledge'));
    if (refused) writeFileSync(join(root, '.openknowledge', 'config.yml'), '');
    const links = {
      'cloud-brain': { kind: 'cloud-brain', brain: cloudBrain(1) },
      file: { kind: 'file', path: file },
      'refused file': { kind: 'file', path: file },
      reveal: { kind: 'reveal' },
    } as const;
    const moves: string[] = [];
    const focused: number[] = [];
    const restore = createRestoreSpaceCoordinator({
      mayRaise: () => true,
      report: () => {},
      bridge: {
        available: true,
        canMoveSpaces: true,
        isOnActiveSpace: () => true,
        captureSpace: () => null,
        isAssignedToSpace: () => ({ assigned: true, spaceCount: 1 }),
        moveToSpaceUuid: (_window, target) => {
          moves.push(target.spaceUuid);
          return { outcome: 'moved' };
        },
      },
    });
    let visible = false;
    const win = Object.assign(new EventEmitter(), {
      webContents: new EventEmitter(),
      isVisible: () => visible,
      isDestroyed: () => false,
      isMinimized: () => false,
      getNativeWindowHandle: () => Buffer.alloc(8),
      setFullScreen: vi.fn(),
      getMediaSourceId: () => 'window:1:0',
      moveAbove() {},
      focus() {
        focused.push(1);
      },
      showInactive() {
        visible = true;
        win.emit('show');
      },
      show() {
        win.showInactive();
        win.focus();
      },
    });
    const gate = createShowGateRegistry({
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
      keepInFront: () => null,
    });
    const target = brainTarget(cloudBrain(1));
    const spatial = { macos: { spaceUuid: 'west' } };
    const r = installRig({
      owners: {
        [root]: Promise.resolve(
          refused
            ? {
                kind: 'cloud-folder',
                projectUrl: `${CLOUD_SERVER}/brains/${brainId(3)}`,
                folder: root,
                asked: root,
              }
            : { kind: 'untied', asked: root },
        ),
      },
      initial: setSavedWindows(emptyState(), [{ kind: 'main', target, bounds: null, spatial }]),
      spaceOf: () => ({ onActiveSpace: null, restoringHidden: restore.isRestoringUnsettled(win) }),
      foreground(id) {
        if (id === undefined) restore.cancelTrailingRaise();
        else restore.claimForeground(win);
      },
      prepare(placement) {
        if (!placement.restore) return;
        restore.register(win, { restore: placement.restore, fullscreen: false });
        gate.register(win, { kind: 'main', focusAllowed: !restore.isRestoringUnsettled(win) });
      },
    });
    await r.landing.start({
      waitForLaunchLinks: async () => {},
      drainQueuedLinks() {
        expect(restore.isRestoringUnsettled(win)).toBe(true);
        r.landing.routeLink(links[kind], { preferredDisplayId: 3 });
      },
    });
    expect(r.opened()).toEqual([target]);
    expect(r.refusedFiles).toEqual(refused ? [file] : []);
    restore.finishBatch();
    win.emit('ready-to-show');
    gate.fireThemeApplied(win);
    vi.runAllTimers();
    expect(moves).toEqual(moved);
    expect(focused).toEqual(raised);
  });

  test('a queued external link leaves a restoring Home alone and opens on its receipt display', async () => {
    const home = { kind: 'home', place: { host: 'device' } } as const;
    const r = installRig({
      initial: setSavedWindows(emptyState(), [{ kind: 'main', target: home, bounds: null }]),
      spaceOf: () => ({ onActiveSpace: null, restoringHidden: true }),
    });
    await r.landing.start({
      waitForLaunchLinks: async () => {},
      drainQueuedLinks: () =>
        r.landing.routeLink(
          { kind: 'cloud-brain', brain: cloudBrain(1) },
          { preferredDisplayId: 7 },
        ),
    });
    expect(r.opened()).toEqual([home, brainTarget(cloudBrain(1))]);
    expect(r.displays).toEqual([undefined, 7]);
    expect(await r.load(1)).toEqual({ ...START, result: home });
  });

  test('restores the saved windows, then waits for links handed over at launch, and lands them by the window rule', async () => {
    const r = installRig({
      initial: setSavedWindows(emptyState(), [
        { kind: 'main', target: { kind: 'home', place: { host: 'device' } }, bounds: null },
      ]),
    });
    const launchLinks = Promise.withResolvers<void>();
    let drained = false;
    const starting = r.landing.start({
      waitForLaunchLinks: () => launchLinks.promise,
      drainQueuedLinks: () => {
        drained = true;
        r.landing.routeLink({ kind: 'cloud-brain', brain: cloudBrain(1) });
      },
    });
    expect(r.opened()).toEqual([{ kind: 'home', place: { host: 'device' } }]);
    expect(drained).toBe(false);
    launchLinks.resolve();
    await starting;
    expect(drained).toBe(true);
    expect(r.opened()).toHaveLength(1);
    expect(await r.load(1)).toEqual({ ...START, result: brainTarget(cloudBrain(1)) });
  });

  test('opens one window with no target when nothing was restored and no link opened one', async () => {
    const r = installRig();
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => undefined,
    });
    expect(r.opened()).toEqual([null]);
  });

  test('a report-problem link at a cold launch opens one window before asking it to report', async () => {
    const windowsAtReport: number[] = [];
    const r = installRig({ reportBug: () => windowsAtReport.push(r.opened().length) });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink({ kind: 'report-bug' }),
    });
    expect(r.opened()).toEqual([null]);
    expect(windowsAtReport).toEqual([1]);
  });

  test('a sign-in link at a cold launch opens one window before asking it to sign in', async () => {
    const windowsAtSignIn: number[] = [];
    const r = installRig({ signIn: () => windowsAtSignIn.push(r.opened().length) });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink({ kind: 'sign-in' }),
    });
    expect(r.opened()).toEqual([null]);
    expect(windowsAtSignIn).toEqual([1]);
  });

  test('a sign-in link while only a lone file is open opens a main window and signs in there, not in the file', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const file = join(root, 'todo.md');
    writeFileSync(file, '# Todo\n');
    const signedInWindows: AppWindowId[] = [];
    const r = installRig({
      initial: setSavedWindows(emptyState(), [{ kind: 'lone-file', path: file, bounds: null }]),
      signIn: (window) => signedInWindows.push(window),
    });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink({ kind: 'sign-in' }),
    });
    expect(r.loneFilesOpened).toEqual([file]);
    expect(r.opened()).toEqual([null]);
    expect(signedInWindows).toEqual([r.id(2)]);
  });

  test('a sign-in link with a pop-out terminal focused signs in from the main window', async () => {
    const signedInWindows: AppWindowId[] = [];
    const r = installRig({ signIn: (window) => signedInWindows.push(window) });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => undefined,
    });
    const terminal = r.openPage('terminal', null);
    r.setFocusedWindow(terminal.id);
    r.landing.routeLink({ kind: 'sign-in' });
    await vi.waitFor(() => expect(signedInWindows).toEqual([r.id(1)]));
    expect(r.opened()).toEqual([null]);
  });

  test('a sign-in link with no window focused goes to the main window used last, not the first one opened', async () => {
    const signedInWindows: AppWindowId[] = [];
    const r = installRig({ signIn: (window) => signedInWindows.push(window) });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => undefined,
    });
    r.openPage('main', null);
    r.report(1, THIS_COMPUTER_HOME);
    r.report(2, THIS_COMPUTER_HOME);
    r.focus(1);
    r.focus(2);
    r.landing.routeLink({ kind: 'sign-in' });
    await vi.waitFor(() => expect(signedInWindows).toEqual([r.id(2)]));
  });

  test('a report-problem link with a pop-out terminal focused reports from the main window', async () => {
    const reportedWindows: AppWindowId[] = [];
    const r = installRig({ reportBug: (window) => reportedWindows.push(window) });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => undefined,
    });
    const terminal = r.openPage('terminal', null);
    r.setFocusedWindow(terminal.id);
    r.landing.routeLink({ kind: 'report-bug' });
    await vi.waitFor(() => expect(reportedWindows).toEqual([r.id(1)]));
    expect(r.opened()).toEqual([null]);
  });

  test('a link still being routed is waited for before deciding to open a window', async () => {
    const owner = Promise.withResolvers<FolderOwnerLookup>();
    const r = installRig({ owners: { '/notes': owner.promise } });
    const starting = r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink({ kind: 'folder', folder: '/notes' }),
    });
    await Promise.resolve();
    expect(r.opened()).toEqual([]);
    owner.resolve({
      kind: 'local-brain',
      projectId: brainId(1),
      folder: '/notes',
      asked: '/notes',
    });
    await starting;
    expect(r.opened()).toEqual([brainTarget(localBrain(1))]);
  });

  test.each([
    {
      answer: 'Open',
      approved: true,
      openedOnceAnswered: [],
      opened: [brainTarget(localBrain(1))],
    },
    { answer: 'Cancel', approved: false, openedOnceAnswered: [null], opened: [null] },
  ])(
    'a launch link waiting on the user to answer $answer lets the start finish, and the first window waits for the answer and for the link it lets open',
    async ({ approved, openedOnceAnswered, opened }) => {
      const answer = Promise.withResolvers<boolean>();
      const owner = Promise.withResolvers<FolderOwnerLookup>();
      const r = installRig({ owners: { '/notes': owner.promise } });
      let started = false;
      const starting = r.landing
        .start({
          waitForLaunchLinks: async () => undefined,
          drainQueuedLinks: () => {
            r.landing.awaitLinkAnswer(answer.promise);
            void answer.promise.then((yes) => {
              if (yes) r.landing.routeLink({ kind: 'folder', folder: '/notes' });
            });
          },
        })
        .then(() => {
          started = true;
        });
      await vi.waitFor(() => expect(started).toBe(true));
      expect(r.opened()).toEqual([]);
      expect(r.landing.hasPendingLinkAnswer()).toBe(true);
      answer.resolve(approved);
      await vi.waitFor(() => expect(r.landing.hasPendingLinkAnswer()).toBe(false));
      expect(r.opened()).toEqual(openedOnceAnswered);
      owner.resolve({
        kind: 'local-brain',
        projectId: brainId(1),
        folder: '/notes',
        asked: '/notes',
      });
      await starting;
      await vi.waitFor(() => expect(r.opened()).toEqual(opened));
      expect(r.landing.hasPendingLinkAnswer()).toBe(false);
    },
  );

  test('a saved lone file that is still opening counts as a window, so no other window opens', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const file = join(root, 'todo.md');
    writeFileSync(file, '# Todo\n');
    const opening = Promise.withResolvers<void>();
    const r = installRig({
      initial: setSavedWindows(emptyState(), [{ kind: 'lone-file', path: file, bounds: null }]),
      loneFileOpening: opening.promise,
    });
    const starting = r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => undefined,
    });
    await Promise.resolve();
    expect(r.opened()).toEqual([]);
    opening.resolve();
    await starting;
    expect(r.loneFilesOpened).toEqual([file]);
    expect(r.opened()).toEqual([]);
  });

  test('a report-problem link at a cold launch waits for a saved lone file still opening, and reports once into it without opening another window', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const file = join(root, 'todo.md');
    writeFileSync(file, '# Todo\n');
    const opening = Promise.withResolvers<void>();
    const loneFilesAtReport: string[][] = [];
    const r = installRig({
      initial: setSavedWindows(emptyState(), [{ kind: 'lone-file', path: file, bounds: null }]),
      loneFileOpening: opening.promise,
      reportBug: () => loneFilesAtReport.push([...r.loneFilesOpened]),
    });
    const starting = r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink({ kind: 'report-bug' }),
    });
    await Promise.resolve();
    opening.resolve();
    await starting;
    expect(r.opened()).toEqual([]);
    expect(loneFilesAtReport).toEqual([[file]]);
  });
});

describe('signing in and out from a window', () => {
  test("a sign-in from any registered window goes to the account's front door", async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, ACCOUNT, { kind: 'sign-in', signInId: 'attempt-1' })).toEqual({
      kind: 'sign-in',
      result: { kind: 'signed-in', replacedOtherTerminalAccount: false },
    });
    expect(r.ensured).toEqual([CLOUD_SERVER]);
  });

  test('closing the window ends its wait for a sign-in, before the front door is asked', async () => {
    const r = installRig({ backgroundProcess: 'starting' });
    r.landing.openNewWindow();
    await r.load(1);
    const answer = r.ask(1, ACCOUNT, { kind: 'sign-in', signInId: 'attempt-1' });
    r.close(1);
    expect(await answer).toEqual({ kind: 'sign-in', result: { kind: 'stopped-waiting' } });
    expect(r.ensured).toEqual([]);
  });

  test("a sign-out forgets that Cloud's recent brains and keeps this computer's", async () => {
    const r = installRig({
      initial: remembered(remembered(emptyState(), cloudBrain(1), 'Wiki'), localBrain(2), 'Notes'),
    });
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, ACCOUNT, { kind: 'sign-out' })).toEqual({
      kind: 'sign-out',
      result: { kind: 'signed-out', serverConfirmed: true, uploadsKept: false },
    });
    expect(r.landing.recentBrains().map(({ brain }) => brain)).toEqual([localBrain(2)]);
  });

  test("a window's sign-out reads main's count of files still uploading and hands main the person's choice, keeping them when it names none", async () => {
    const pendingUploads = { pending: 2, uploading: 1, online: true };
    const r = installRig({ pendingUploads });
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, ACCOUNT, { kind: 'sign-out-pending' })).toEqual({
      kind: 'sign-out-pending',
      result: pendingUploads,
    });
    await r.ask(1, ACCOUNT, { kind: 'sign-out', pending: 'discard' });
    await r.ask(1, ACCOUNT, { kind: 'sign-out' });
    expect(r.settled).toEqual([`${CLOUD_SERVER} discard`, `${CLOUD_SERVER} keep`]);
  });

  test('a sign-out the background process keeps on this computer forgets nothing', async () => {
    const initial = remembered(emptyState(), cloudBrain(1), 'Wiki');
    const r = installRig({ initial, signOut: 'kept-on-device' });
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, ACCOUNT, { kind: 'sign-out' })).toEqual({
      kind: 'sign-out',
      result: { kind: 'background-process-needs-you', uploadsKept: false },
    });
    expect(r.landing.recentBrains()).toEqual(initial.recentBrains);
  });
});

describe('the recent brains a page reads and lands', () => {
  test.each([null, 'https://elsewhere.test'])(
    'only accessible brains appear in menus and open with %s selected',
    async (origin) => {
      const initial = remembered(
        remembered(emptyState(), cloudBrain(1), 'Dormant'),
        localBrain(2),
        'Notes',
      );
      const r = installRig({ origin, initial });
      r.landing.openNewWindow();
      await r.load(1);
      expect(r.landing.recentBrains().map((row) => row.name)).toEqual(['Notes']);
      expect(await r.ask(1, LANDING, { kind: 'recent-brains' })).toMatchObject({
        result: [{ name: 'Notes' }],
      });
      const dormant: readonly WindowTarget[] = [
        brainTarget(cloudBrain(1)),
        { kind: 'home', place: workspace('ws_one') },
      ];
      for (const target of dormant) {
        await r.ask(1, LANDING, { kind: 'open-window', target });
        expect(r.opened()).not.toContainEqual(target);
      }
      expect(r.ensured).toEqual([]);
      r.landing.clearRecentBrains();
      expect(r.state().recentBrains.map((row) => row.name)).toEqual(['Dormant']);
    },
  );

  test('recent-brains answers the File menu list, newest first, with a local brain folder, and loses a Cloud brain at its sign-out', async () => {
    const r = installRig({ folders: { [brainKey(localBrain(1))]: '/notes/plans' } });
    r.landing.openNewWindow();
    r.landing.openNewWindow();
    await r.load(1);
    await r.load(2);
    r.report(1, { kind: 'brain', brain: localBrainRef(1), name: 'Plans' });
    r.report(2, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    expect(await r.ask(1, LANDING, { kind: 'recent-brains' })).toEqual({
      kind: 'recent-brains',
      result: [
        { brain: cloudBrain(1), name: 'Wiki', folder: null },
        { brain: localBrain(1), name: 'Plans', folder: '/notes/plans' },
      ],
    });
    expect(r.landing.recentBrains().map(({ brain }) => brain)).toEqual([
      cloudBrain(1),
      localBrain(1),
    ]);
    await r.ask(1, ACCOUNT, { kind: 'sign-out' });
    expect(await r.ask(1, LANDING, { kind: 'recent-brains' })).toEqual({
      kind: 'recent-brains',
      result: [{ brain: localBrain(1), name: 'Plans', folder: '/notes/plans' }],
    });
  });

  test('forget-recent drops the brain from the answer and the File menu list, and keeps its other records', async () => {
    const savedAtPlans = {
      kind: 'main',
      target: { kind: 'brain', brain: localBrain(1) },
      bounds: null,
    } as const;
    const r = installRig({
      initial: setSavedWindows(
        remembered(remembered(emptyState(), localBrain(1), 'Plans'), localBrain(2), 'Notes'),
        [savedAtPlans],
      ),
    });
    r.landing.openNewWindow();
    await r.load(1);
    expect(await r.ask(1, LANDING, { kind: 'forget-recent', brain: localBrain(1) })).toEqual({
      kind: 'forget-recent',
      result: null,
    });
    expect(r.landing.recentBrains().map(({ brain }) => brain)).toEqual([localBrain(2)]);
    expect(await r.ask(1, LANDING, { kind: 'recent-brains' })).toEqual({
      kind: 'recent-brains',
      result: [{ brain: localBrain(2), name: 'Notes', folder: null }],
    });
    expect(r.recentsChanged()).toBe(1);
    expect(r.state().savedWindows).toEqual([savedAtPlans]);
  });

  test('name-recents renames the listed brains where they stand, in the answer and the File menu list, and adds none', async () => {
    const r = installRig({
      initial: remembered(
        remembered(emptyState(), cloudBrain(1), 'Fieldwork Draft'),
        cloudBrain(2),
        'Observation Log',
      ),
    });
    r.landing.openNewWindow();
    await r.load(1);
    const brains = [
      { brain: cloudBrain(1), name: 'Fieldwork Notes' },
      { brain: cloudBrain(2), name: 'Observation Log' },
      { brain: cloudBrain(3), name: 'Never opened here' },
    ];
    expect(await r.ask(1, LANDING, { kind: 'name-recents', brains })).toEqual({
      kind: 'name-recents',
      result: null,
    });
    const named = [
      { brain: cloudBrain(2), name: 'Observation Log' },
      { brain: cloudBrain(1), name: 'Fieldwork Notes' },
    ];
    expect(r.landing.recentBrains()).toEqual(
      named.map((entry) => ({ ...entry, openedAt: NOW.toISOString() })),
    );
    expect(await r.ask(1, LANDING, { kind: 'recent-brains' })).toEqual({
      kind: 'recent-brains',
      result: named.map((entry) => ({ ...entry, folder: null })),
    });
    expect(r.recentsChanged()).toBe(1);

    await r.ask(1, LANDING, { kind: 'name-recents', brains });
    expect(r.recentsChanged()).toBe(1);

    await r.ask(1, ACCOUNT, { kind: 'sign-out' });
    await r.ask(1, LANDING, { kind: 'name-recents', brains });
    expect(r.landing.recentBrains()).toEqual([]);
  });

  test('name-recents names a brain on this computer that was remembered by its id, and never replaces a name already known', async () => {
    const byId = localBrain(1);
    const r = installRig({
      initial: remembered(
        remembered(emptyState(), byId, byId.brainId),
        localBrain(2),
        'Garden plans',
      ),
    });
    r.landing.openNewWindow();
    await r.load(1);
    await r.ask(1, LANDING, {
      kind: 'name-recents',
      brains: [
        { brain: byId, name: 'Recipes' },
        { brain: localBrain(2), name: 'garden-plans' },
      ],
    });

    expect(r.landing.recentBrains().map(({ name }) => name)).toEqual(['Garden plans', 'Recipes']);
  });

  test('land hands a target to the window the rule picks, not to the window that asked', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    r.landing.openNewWindow();
    await r.load(1);
    await r.load(2);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    r.report(2, THIS_COMPUTER_HOME);
    const thread: WindowTarget = {
      kind: 'brain',
      brain: cloudBrain(1),
      destination: { kind: 'thread', thread: 'thread_1' },
    };
    expect(await r.ask(2, LANDING, { kind: 'land', target: thread })).toEqual({
      kind: 'land',
      result: null,
    });
    expect(r.sentTo(1)).toEqual([thread]);
    expect(r.sentTo(2)).toEqual([]);
    expect(r.opened()).toEqual([null, null]);
  });

  test('an external land skips a remote Home and opens on its display, while exact brain and local Home matches still reuse', async () => {
    const remoteHome = installRig({
      spaceOf: () => ({ onActiveSpace: false, restoringHidden: false }),
    });
    remoteHome.landing.openNewWindow();
    await remoteHome.load(1);
    remoteHome.report(1, THIS_COMPUTER_HOME);
    const target = brainTarget(cloudBrain(1));
    remoteHome.landing.land(target, { preferredDisplayId: 23 });
    expect(remoteHome.sentTo(1)).toEqual([]);
    expect(remoteHome.opened()).toEqual([null, target]);
    expect(remoteHome.displays).toEqual([undefined, 23]);

    const exactBrain = installRig({
      spaceOf: () => ({ onActiveSpace: false, restoringHidden: false }),
    });
    exactBrain.landing.openNewWindow();
    await exactBrain.load(1);
    exactBrain.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    exactBrain.landing.land(target, { preferredDisplayId: 23 });
    expect(exactBrain.sentTo(1)).toEqual([target]);
    expect(exactBrain.opened()).toEqual([null]);

    const activeHome = installRig({
      spaceOf: (id) => ({ onActiveSpace: id === 2, restoringHidden: false }),
    });
    activeHome.landing.openNewWindow();
    activeHome.landing.openNewWindow();
    await activeHome.load(1);
    await activeHome.load(2);
    activeHome.report(1, THIS_COMPUTER_HOME);
    activeHome.report(2, THIS_COMPUTER_HOME);
    activeHome.focus(2);
    activeHome.focus(1);
    activeHome.landing.land(target, { preferredDisplayId: 23 });
    expect(activeHome.sentTo(1)).toEqual([]);
    expect(activeHome.sentTo(2)).toEqual([target]);
    expect(activeHome.opened()).toEqual([null, null]);

    const inApp = installRig({
      spaceOf: () => ({ onActiveSpace: false, restoringHidden: false }),
    });
    inApp.landing.openNewWindow();
    await inApp.load(1);
    inApp.report(1, THIS_COMPUTER_HOME);
    inApp.landing.land(target);
    expect(inApp.sentTo(1)).toEqual([target]);
    expect(inApp.opened()).toEqual([null]);
  });
});

describe('a web address clicked in a window', () => {
  const path = '/acme/roadmap/~/plans/q3';
  const page: WindowTarget = { kind: 'cloud-page', server: CLOUD_ACCOUNT.server, path };
  const clickedIn = (window: number, newWindow = false, url = `${CLOUD_SERVER}${path}`) => ({
    url,
    webContentsId: 1000 + window,
    newWindow,
  });

  async function showingWiki() {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' });
    return r;
  }

  test('that names a page of another brain takes the window it was clicked in there', async () => {
    const r = await showingWiki();
    expect(r.landing.followCloudPageLink(clickedIn(1))).toBe(true);
    expect(r.sentTo(1)).toEqual([page]);
    expect(r.opened()).toEqual([null]);
  });

  test('opens a window of its own when the click asked for one', async () => {
    const r = await showingWiki();
    expect(r.landing.followCloudPageLink(clickedIn(1, true))).toBe(true);
    expect(r.sentTo(1)).toEqual([]);
    expect(await r.load(2)).toEqual({ ...START, result: page });
  });

  test('in a window that cannot show a brain, goes to the window that shows that brain', async () => {
    const r = await showingWiki();
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Roadmap', path: '/acme/roadmap' });
    const note = r.openPage('note', null);
    expect(r.landing.followCloudPageLink(clickedIn(Number(note.id)))).toBe(true);
    expect(r.sentTo(1)).toEqual([page]);
    expect(r.opened()).toEqual([null]);
  });

  test.each([
    'https://other.example/acme/roadmap/~/plans/q3',
    `${CLOUD_SERVER}/acme/~/settings/billing`,
    `${CLOUD_SERVER}/auth/authorize`,
    'https://github.com/inkeep/openknowledge',
  ])('%s is left to the browser', async (url) => {
    const r = await showingWiki();
    expect(r.landing.followCloudPageLink(clickedIn(1, false, url))).toBe(false);
    expect(r.landing.followCloudPageLink(clickedIn(1, true, url))).toBe(false);
    expect(r.sentTo(1)).toEqual([]);
    expect(r.opened()).toEqual([null]);
  });
});

describe('a web address the window rule hands on', () => {
  const page = (path: string): WindowTarget => ({
    kind: 'cloud-page',
    server: CLOUD_ACCOUNT.server,
    path,
  });
  const handedFrom = (window: number, path: string) => ({
    url: `${CLOUD_SERVER}${path}`,
    webContentsId: 1000 + window,
  });

  async function showingWiki() {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki', path: '/acme/wiki' });
    return r;
  }

  test('lands a page in the window it came from', async () => {
    const r = await showingWiki();
    expect(r.landing.followWindowRuleLink(handedFrom(1, '/acme/roadmap/~/plan'))).toBe(true);
    expect(r.sentTo(1)).toEqual([page('/acme/roadmap/~/plan')]);
    expect(r.opened()).toEqual([null]);
  });

  test('a handoff from a note still navigates an existing Home on another Space', async () => {
    const r = installRig({ spaceOf: () => ({ onActiveSpace: false, restoringHidden: false }) });
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, THIS_COMPUTER_HOME);
    const note = r.openPage('note', null);
    expect(r.landing.followWindowRuleLink(handedFrom(note.id, '/acme/roadmap/~/plan'))).toBe(true);
    expect(r.sentTo(1)).toEqual([page('/acme/roadmap/~/plan')]);
    expect(r.opened()).toEqual([null]);
  });

  test('opens no window for a burst of pages from a note pop-out that no window shows', async () => {
    const r = await showingWiki();
    const note = r.openPage('note', null);
    for (let call = 0; call < 50; call += 1) {
      expect(
        r.landing.followWindowRuleLink(handedFrom(Number(note.id), `/acme/made-up-${call}/~/p`)),
      ).toBe(true);
    }
    expect(r.opened()).toEqual([null]);
  });

  test('opens no window for a page from a window that has closed', async () => {
    const r = await showingWiki();
    r.close(1);
    expect(r.landing.followWindowRuleLink(handedFrom(1, '/acme/roadmap/~/plan'))).toBe(true);
    expect(r.opened()).toEqual([null]);
  });

  test.each([
    'https://other.example/acme/roadmap/~/plans/q3',
    'https://github.com/inkeep/openknowledge',
  ])('leaves %s to the system', async (url) => {
    const r = await showingWiki();
    expect(r.landing.followWindowRuleLink({ url, webContentsId: 1001 })).toBe(false);
    expect(r.sentTo(1)).toEqual([]);
    expect(r.opened()).toEqual([null]);
  });
});

describe('a Markdown file opened for a link from a single-file window', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  test('an external lone file keeps its own display while another link arrives', async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'landing-file-')));
    const file = join(root, 'notes.md');
    writeFileSync(file, '# Notes');
    const owner = Promise.withResolvers<FolderOwnerLookup>();
    const r = installRig({ owners: { [root]: owner.promise } });
    await r.landing.start({
      waitForLaunchLinks: async () => {},
      drainQueuedLinks() {
        r.landing.routeLink({ kind: 'file', path: file }, { preferredDisplayId: 1 });
        r.landing.routeLink({ kind: 'new-window' }, { preferredDisplayId: 2 });
        expect(r.displays).toEqual([2]);
        owner.resolve({ kind: 'untied', asked: root });
      },
    });
    expect(r.loneFilesOpened).toEqual([file]);
    expect(r.displays).toEqual([2, 1]);
  });

  test('opens alone in its own window and answers opened', async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const file = join(root, 'packing-list.md');
    writeFileSync(file, '# Packing list\n');
    const r = installRig({
      owners: { [root]: Promise.resolve({ kind: 'untied', asked: root }) },
    });
    expect(await r.landing.openMarkdownFile(file)).toEqual({ kind: 'opened' });
    expect(r.loneFilesOpened).toEqual([file]);
  });

  test('a missing file answers refused without the dialog a handed-over file shows', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const missing = join(root, 'deleted.md');
    const r = installRig();
    expect(await r.landing.openMarkdownFile(missing)).toEqual({
      kind: 'not-opened',
      reason: 'refused',
    });
    expect(r.refusedFiles).toEqual([]);
    r.landing.routeLink({ kind: 'file', path: missing });
    await vi.waitFor(() => expect(r.refusedFiles).toEqual([missing]));
    expect(r.loneFilesOpened).toEqual([]);
  });
});

describe('a file handed to the app that its brain ignores', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  test('in a folder marked as a brain that this computer has not recorded, is refused with the dialog, and nothing opens', async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    mkdirSync(join(root, '.openknowledge'));
    writeFileSync(join(root, '.openknowledge', 'config.yml'), 'validation:\n  links: off\n');
    const worktreeDocs = join(root, '.worktrees', 'feature', 'docs');
    mkdirSync(worktreeDocs, { recursive: true });
    writeFileSync(join(root, '.worktrees', '.gitignore'), '*\n');
    const file = join(worktreeDocs, 'sequence.md');
    writeFileSync(file, '# Sequence\n');
    const r = installRig({
      owners: { [worktreeDocs]: Promise.resolve({ kind: 'untied', asked: worktreeDocs }) },
    });
    r.landing.routeLink({ kind: 'file', path: file });
    await vi.waitFor(() => expect(r.verdicts).toHaveLength(1));
    await expect(Promise.all(r.verdicts)).resolves.toEqual([{ kind: 'ignored', by: 'built-in' }]);
    await vi.waitFor(() => expect(r.refusedFiles).toEqual([file]));
    expect(r.loneFilesOpened).toEqual([]);
    expect(r.opened()).toEqual([]);
  });
});

describe('a recent file chosen from the drawn File menu', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  const localWindowListing = (...paths: string[]) => ({
    localFs: true,
    recentFiles: paths.map((path) => ({ path })),
  });

  const routedThrough = (r: ReturnType<typeof installRig>) => {
    const routed: string[] = [];
    const landing: MenuCommandLanding<{ readonly id: number }> = {
      openSettings: (sender, section) => r.landing.openSettings(sender, section),
      routeLink: (link) => {
        routed.push(link.path);
        r.landing.routeLink(link);
      },
    };
    return { routed, landing };
  };

  const writtenFiles = (...names: string[]) => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    return names.map((name) => {
      const file = join(root, name);
      writeFileSync(file, `# ${name}\n`);
      return file;
    });
  };

  test('opens alone in its own window', async () => {
    const [file] = writtenFiles('packing-list.md');
    const r = installRig({
      owners: { [root]: Promise.resolve({ kind: 'untied', asked: root }) },
    });
    const runCommand = vi.fn();

    dispatchMenuCommand(
      { kind: 'command', command: 'open-recent-file', path: file },
      { id: 1 },
      r.landing,
      runCommand,
      () => localWindowListing(file),
    );

    await vi.waitFor(() => expect(r.loneFilesOpened).toEqual([file]));
    expect(r.refusedFiles).toEqual([]);
    expect(runCommand).not.toHaveBeenCalled();
  });

  test('that no longer exists shows why it cannot be opened', async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    const missing = join(root, 'deleted.md');
    const r = installRig();

    dispatchMenuCommand(
      { kind: 'command', command: 'open-recent-file', path: missing },
      { id: 1 },
      r.landing,
      vi.fn(),
      () => localWindowListing(missing),
    );

    await vi.waitFor(() => expect(r.refusedFiles).toEqual([missing]));
    expect(r.loneFilesOpened).toEqual([]);
  });

  test('a path that is not among the recent files opens nothing', async () => {
    const [unlisted, listed] = writtenFiles('unlisted.md', 'listed.md');
    const r = installRig({
      owners: { [root]: Promise.resolve({ kind: 'untied', asked: root }) },
    });
    const { routed, landing } = routedThrough(r);

    for (const path of [unlisted, listed])
      dispatchMenuCommand(
        { kind: 'command', command: 'open-recent-file', path },
        { id: 1 },
        landing,
        vi.fn(),
        () => localWindowListing(listed),
      );

    await vi.waitFor(() => expect(r.loneFilesOpened).toContain(listed));
    expect(routed).toEqual([listed]);
    expect(r.loneFilesOpened).toEqual([listed]);
    expect(r.refusedFiles).toEqual([]);
  });

  test('a window without local files opens no recent file', async () => {
    const [file] = writtenFiles('packing-list.md');
    const r = installRig({
      owners: { [root]: Promise.resolve({ kind: 'untied', asked: root }) },
    });
    const { routed, landing } = routedThrough(r);
    const request = { kind: 'command', command: 'open-recent-file', path: file } as const;

    dispatchMenuCommand(request, { id: 1 }, landing, vi.fn(), () => ({
      localFs: false,
      recentFiles: [{ path: file }],
    }));
    dispatchMenuCommand(request, { id: 2 }, landing, vi.fn(), () => localWindowListing(file));

    await vi.waitFor(() => expect(r.loneFilesOpened).toContain(file));
    expect(routed).toEqual([file]);
    expect(r.loneFilesOpened).toEqual([file]);
  });
});

describe('a Markdown file in a folder synced with a Cloud brain', () => {
  let root = '';
  afterEach(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
    root = '';
  });

  const wiki = `${CLOUD_SERVER}/brains/${brainId(2)}`;
  const syncedFile = () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-landing-install-')));
    mkdirSync(join(root, 'plans'));
    const file = join(root, 'plans', 'q3.md');
    writeFileSync(file, '# Q3\n');
    const r = installRig({
      owners: {
        [join(root, 'plans')]: Promise.resolve({
          kind: 'cloud-folder',
          projectUrl: wiki,
          folder: root,
          asked: join(root, 'plans'),
        }),
      },
      synced: { [wiki]: { folder: root, files: { 'plans/q3.md': 'plans/q3.md' } } },
    });
    return { r, file };
  };

  test('lands on that brain at the page when folder sync holds the file', async () => {
    const { r, file } = syncedFile();
    expect(await r.landing.openMarkdownFile(file)).toEqual({ kind: 'opened' });
    expect(r.opened()).toEqual([
      {
        kind: 'brain',
        brain: cloudBrain(2),
        destination: { kind: 'doc', path: storedDocumentPath('plans/q3.md') },
      },
    ]);
    expect(r.loneFilesOpened).toEqual([]);
  });
});

describe('a link a second running instance hands over', () => {
  test.each(['win32', 'linux'] as const)(
    'on %s, after the start has drained, it lands by the window rule',
    async (platform) => {
      const r = installRig();
      const app = new EventEmitter();
      const ready = Promise.withResolvers<void>();
      const protocol = registerProtocolHandler({
        app: {
          on: app.on.bind(app),
          whenReady: () => ready.promise,
          isPackaged: true,
          setAsDefaultProtocolClient: () => true,
          removeAsDefaultProtocolClient: () => true,
        },
        registerWithOperatingSystem: false,
        protocolScheme: CLOUD_DESKTOP.protocolScheme,
        cloudProjects: true,
        confirmLinkDestination() {
          throw new Error('The test link should not require destination confirmation.');
        },
        routeLink: (link) => r.landing.routeLink(link),
        getInitialArgv: () => ['OpenKnowledge.exe'],
        platform,
        setTimeout: () => undefined,
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      });
      ready.resolve();
      await r.landing.start({
        waitForLaunchLinks: () => protocol.waitForUrlLaunchSettled(),
        drainQueuedLinks: () => protocol.drainQueuedUrls(),
      });
      r.landing.openNewWindow();
      await r.load(1);
      await r.load(2);
      r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
      r.report(2, THIS_COMPUTER_HOME);
      const brainUrl = `${CLOUD_SERVER}/brains/${brainId(1)}`;
      app.emit('second-instance', {}, [
        'OpenKnowledge.exe',
        `${CLOUD_DESKTOP.protocolScheme}://open?brain=${encodeURIComponent(brainUrl)}&path=plans.md`,
      ]);
      await vi.waitFor(() =>
        expect(r.sentTo(1)).toEqual([
          {
            kind: 'brain',
            brain: cloudBrain(1),
            destination: { kind: 'doc', path: storedDocumentPath('plans.md') },
          },
        ]),
      );
      expect(r.sentTo(2)).toEqual([]);
      expect(r.opened()).toEqual([null, null]);
    },
  );
});

describe('what windows report through the window states', () => {
  test('a Home window handed a brain stays headed there when only its toasts place changes, so a click for another brain opens its own window', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, THIS_COMPUTER_HOME);
    r.landing.land(brainTarget(localBrain(1)));
    r.report(1, THIS_COMPUTER_HOME, workspace('ws_one'));
    r.landing.land(brainTarget(localBrain(2)));
    expect(r.sentTo(1)).toEqual([brainTarget(localBrain(1))]);
    expect(r.opened()).toEqual([null, brainTarget(localBrain(2))]);
  });

  test('a brain a window reports by name is listed among the recent brains, and choosing it brings that window to it', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    await r.load(1);
    r.report(1, { kind: 'brain', brain: cloudBrainRef(1), name: 'Wiki' });
    expect(r.landing.recentBrains()).toEqual([
      { brain: cloudBrain(1), name: 'Wiki', openedAt: NOW.toISOString() },
    ]);
    r.landing.openRecentBrain(cloudBrain(1));
    expect(r.sentTo(1)).toEqual([brainTarget(cloudBrain(1))]);
    expect(r.opened()).toEqual([null]);
  });

  test.each([
    { kind: 'note', asks: true, focused: 'main', destination: 'focused main' },
    { kind: 'lone-file', asks: false, focused: 'asker', destination: 'most recent main' },
    { kind: 'lone-file', asks: true, focused: 'asker', destination: 'most recent main' },
    { kind: 'main', asks: true, focused: 'main', destination: 'asking main' },
  ] as const)(
    'Settings from $kind (asks: $asks, focus: $focused) reaches the $destination window',
    async ({ kind, asks, focused, destination }) => {
      const r = installRig();
      const recent = r.openPage('main', null);
      const main = r.openPage('main', null);
      const asker = r.openPage(kind, null);
      r.report(recent.id, THIS_COMPUTER_HOME);
      r.setFocusedWindow(focused === 'main' ? main.id : asker.id);

      r.landing.openSettings(asks ? asker.window.webContents : undefined, 'background-process');
      const id = {
        'asking main': asker.window.id,
        'focused main': main.window.id,
        'most recent main': recent.window.id,
      }[destination];
      expect(await r.load(id)).toEqual({
        ...START,
        result: { kind: 'settings', section: 'background-process' },
      });
    },
  );

  test.each(['plugins', 'spelling', 'about', 'agent-connections'] as const)(
    'the open-settings command delivers %s to a main window',
    async (section) => {
      const r = installRig();
      const main = r.openPage('main', null);
      const note = r.openPage('note', null);
      const sender = note.window.webContents;
      await r.load(main.window.id);

      const noRecentFiles = () => ({ localFs: true, recentFiles: [] });
      dispatchMenuCommand(
        { kind: 'command', command: 'open-settings' },
        sender,
        r.landing,
        vi.fn(),
        noRecentFiles,
      );
      dispatchMenuCommand(
        { kind: 'command', command: 'open-settings', section },
        sender,
        r.landing,
        vi.fn(),
        noRecentFiles,
      );
      expect(r.sentTo(main.window.id)).toEqual([
        { kind: 'settings' },
        { kind: 'settings', section },
      ]);
    },
  );

  test('Settings asked for at launch leaves a restored window still loading its brain, and opens in its own window', async () => {
    const r = installRig({
      initial: setSavedWindows(emptyState(), [
        { kind: 'main', target: { kind: 'brain', brain: cloudBrain(1) }, bounds: null },
      ]),
    });
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.openSettings(),
    });
    expect(await r.load(1)).toEqual({ ...START, result: brainTarget(cloudBrain(1)) });
    expect(await r.load(2)).toEqual({ ...START, result: { kind: 'settings' } });
  });

  test('Settings asked for while the focused window is still loading toward a brain leaves it that brain', async () => {
    const r = installRig();
    r.landing.land(brainTarget(localBrain(1)));
    r.setFocusedWindow(r.id(1));
    r.landing.openSettings();
    expect(await r.load(1)).toEqual({ ...START, result: brainTarget(localBrain(1)) });
    expect(r.opened()).toEqual([brainTarget(localBrain(1)), { kind: 'settings' }]);
  });

  test('Settings asked for after a loading window has taken its brain goes to that window', async () => {
    const r = installRig();
    r.landing.land(brainTarget(localBrain(1)));
    r.setFocusedWindow(r.id(1));
    expect(await r.load(1)).toEqual({ ...START, result: brainTarget(localBrain(1)) });
    r.landing.openSettings();
    r.landing.openSettings(undefined, 'about');
    expect(r.opened()).toEqual([brainTarget(localBrain(1))]);
    expect(r.sentTo(1)).toEqual([{ kind: 'settings' }, { kind: 'settings', section: 'about' }]);
  });

  test('a window opening with no target keeps the Settings it was handed when a brain lands', async () => {
    const r = installRig();
    r.landing.openNewWindow();
    r.landing.openSettings();
    r.landing.land(brainTarget(localBrain(1)));
    expect(await r.load(1)).toEqual({ ...START, result: { kind: 'settings' } });
    expect(r.opened()).toEqual([null, brainTarget(localBrain(1))]);
  });

  test('Settings asked for again while its own window is still loading goes to that window', async () => {
    const r = installRig();
    r.landing.openSettings();
    r.landing.openSettings(undefined, 'about');
    expect(r.opened()).toEqual([{ kind: 'settings' }]);
    expect(await r.load(1)).toEqual({
      ...START,
      result: { kind: 'settings', section: 'about' },
    });
  });

  test('a link to the update check that starts the app reaches the first window as its start target', async () => {
    const r = installRig();
    await r.landing.start({
      waitForLaunchLinks: async () => undefined,
      drainQueuedLinks: () => r.landing.routeLink(UPDATE_CHECK_LINK),
    });
    expect(r.opened()).toEqual([UPDATE_CHECK_LINK]);
    expect(await r.load(1)).toEqual({ ...START, result: UPDATE_CHECK_LINK });
  });

  test('a link to the update check reaches the window in use, and reaches it again while it shows Settings', async () => {
    const r = installRig();
    const main = r.openPage('main', null);
    await r.load(main.window.id);
    r.report(main.window.id, THIS_COMPUTER_HOME);
    r.landing.routeLink(UPDATE_CHECK_LINK);
    await vi.waitFor(() => expect(r.sentTo(main.window.id)).toEqual([UPDATE_CHECK_LINK]));
    r.report(main.window.id, { kind: 'other', place: null, settings: true });
    r.landing.routeLink(UPDATE_CHECK_LINK);
    await vi.waitFor(() =>
      expect(r.sentTo(main.window.id)).toEqual([UPDATE_CHECK_LINK, UPDATE_CHECK_LINK]),
    );
    expect(r.opened()).toEqual([]);
  });

  test('a link to the update check opens a window when only a document window is open', async () => {
    const r = installRig();
    r.openPage('lone-file', null);
    r.landing.routeLink(UPDATE_CHECK_LINK);
    await vi.waitFor(() => expect(r.opened()).toEqual([UPDATE_CHECK_LINK]));
  });

  test('Settings opens in a new window when the chosen window can no longer take it', async () => {
    const r = installRig();
    const main = r.openPage('main', null);
    await r.load(main.window.id);
    r.report(main.window.id, THIS_COMPUTER_HOME);
    main.window.url = 'https://example.com/';
    r.landing.openSettings();
    expect(r.opened()).toEqual([{ kind: 'settings' }]);
  });

  test('Settings opens in the window used last, or in a new window when there is none', async () => {
    const empty = installRig();
    empty.landing.openSettings();
    expect(await empty.load(1)).toEqual({ ...START, result: { kind: 'settings' } });

    const r = installRig();
    r.landing.openNewWindow();
    r.landing.openNewWindow();
    r.report(1, THIS_COMPUTER_HOME);
    r.report(2, THIS_COMPUTER_HOME);
    r.focus(1);
    r.landing.openSettings();
    expect(await r.load(1)).toEqual({ ...START, result: { kind: 'settings' } });
  });
});
