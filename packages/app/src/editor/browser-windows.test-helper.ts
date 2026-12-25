import {
  HocuspocusProvider,
  HocuspocusProviderWebsocket,
  WebSocketStatus,
} from '@hocuspocus/provider';
import { onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { UNCONNECTED_SOCKET } from '@/test-utils/hocuspocus-provider.test-helper';
import type { ClientPersistenceProvider } from './client-persistence';
import { PendingDocumentSync } from './pending-document-sync';

type Host = ConstructorParameters<typeof PendingDocumentSync>[0];
type Page = NonNullable<ReturnType<Host['entry']>>;

function refuse(): never {
  throw new DOMException('The operation is insecure.', 'SecurityError');
}

class Browser {
  waiting: Record<string, string> = {};
  readable = true;
  writable = true;
  readonly refusedReads: number[] = [];
  readonly refusedWrites: number[] = [];
  readonly markedBy = new Map<string, Set<BrowserWindow>>();
  readonly copies = new Map<string, Uint8Array>();
  private readonly watchers = new Map<BrowserWindow, () => void>();

  recordFor(window: BrowserWindow): NonNullable<ReturnType<Host['slot']>>['record'] {
    const readOrThrow = () => {
      if (this.readable) return JSON.stringify(this.waiting);
      this.refusedReads.push(performance.now());
      return refuse();
    };
    return {
      readOrThrow,
      read: () => (this.readable ? readOrThrow() : null),
      write: (value) => {
        if (!this.writable) {
          this.refusedWrites.push(performance.now());
          return false;
        }
        const next: Record<string, string> = JSON.parse(value);
        for (const [documentPath, mark] of Object.entries(next)) {
          if (this.waiting[documentPath] === mark) continue;
          this.markedBy.set(
            documentPath,
            (this.markedBy.get(documentPath) ?? new Set()).add(window),
          );
        }
        this.waiting = next;
        this.tellWindows(window);
        return true;
      },
      remove: () => true,
      watch: (onChange) => {
        this.watchers.set(window, () => onChange(null));
        return () => this.watchers.delete(window);
      },
    };
  }

  tellWindows(except?: BrowserWindow): void {
    for (const [window, tell] of this.watchers) if (window !== except) setTimeout(tell, 0);
  }
}

class Server {
  private readonly documents = new Map<string, Y.Doc>();

  document(documentPath: string): Y.Doc {
    const document = this.documents.get(documentPath) ?? new Y.Doc();
    this.documents.set(documentPath, document);
    return document;
  }

  text(documentPath: string): string {
    return this.document(documentPath).getText('source').toString();
  }
}

export class BrowserWindow {
  readonly pages = new Map<string, Page>();
  readonly shown = new Set<string>();
  readonly taken: string[] = [];
  readonly connected = new Set<string>();
  readonly takeovers: { documentPath: string; at: number }[] = [];
  mostConnectedAtOnce = 0;
  answered = true;
  online = true;
  room = Number.POSITIVE_INFINITY;
  copyLoad: (load: ClientPersistenceProvider['flushFullState']) => ReturnType<typeof load> = (
    load,
  ) => load();
  readonly reported: { waiting: string[]; unreadable: string[] }[] = [];
  readonly sync: PendingDocumentSync;
  savedMarks: string | null;
  private readonly browser: Browser;
  private readonly server: Server;

  constructor(browser: Browser, server: Server, savedMarks: string | null = null) {
    this.browser = browser;
    this.server = server;
    this.savedMarks = savedMarks;
    const record = browser.recordFor(this);
    const savedMarkers: NonNullable<ReturnType<Host['slot']>>['savedMarkers'] = {
      read: () => this.savedMarks,
      write: (value) => {
        this.savedMarks = value;
        return true;
      },
      remove: () => {
        this.savedMarks = null;
        return true;
      },
      watch: () => () => {},
    };
    this.sync = new PendingDocumentSync({
      slot: () => ({ key: 'main', record, savedMarkers }),
      entry: (documentPath) => this.pages.get(documentPath),
      open: (documentPath) => {
        this.taken.push(documentPath);
        return this.pages.size >= this.room ? null : this.open(documentPath);
      },
      isMounted: (documentPath) => this.shown.has(documentPath),
      isShown: (documentPath) => this.shown.has(documentPath),
      blocked: () => false,
      connect: ({ documentPath }) => {
        this.takeovers.push({ documentPath, at: performance.now() });
        this.connect(documentPath);
        this.mostConnectedAtOnce = Math.max(this.mostConnectedAtOnce, this.connected.size);
      },
      suspend: ({ documentPath }) => this.disconnect(documentPath),
      release: ({ documentPath, provider }) => {
        this.disconnect(documentPath);
        this.pages.delete(documentPath);
        provider.destroy();
      },
      changed: () => this.reported.push(this.status()),
      isLocalEdit: (_origin, transaction) => transaction.local,
    });
    this.sync.wake();
    this.status();
  }

  status() {
    return { waiting: this.sync.waitingPaths(), unreadable: this.sync.unreadablePaths() };
  }

  show(documentPath: string): void {
    this.shown.add(documentPath);
    if (!this.pages.has(documentPath)) this.open(documentPath);
    this.connect(documentPath);
  }

  hide(documentPath: string): void {
    this.shown.delete(documentPath);
    this.disconnect(documentPath);
    this.sync.wake();
  }

  type(documentPath: string, text: string, origin: unknown = null): void {
    const document = this.page(documentPath).provider.document;
    document.transact(() => document.getText('source').insert(0, text), origin);
  }

  goOffline(): void {
    this.online = false;
    for (const { provider } of this.pages.values()) {
      provider.configuration.websocketProvider.status = WebSocketStatus.Disconnected;
      provider.onClose();
    }
  }

  goOnline(): void {
    this.online = true;
    for (const documentPath of this.connected) this.connect(documentPath);
  }

  answer(): void {
    this.answered = true;
    for (const documentPath of this.connected) this.exchange(documentPath);
  }

  close(): void {
    for (const documentPath of this.pages.keys()) this.keepCopy(documentPath);
    this.sync.dispose();
  }

  reload(): BrowserWindow {
    this.close();
    return new BrowserWindow(this.browser, this.server, this.savedMarks);
  }

  textOf(documentPath: string): string {
    return this.page(documentPath).provider.document.getText('source').toString();
  }

  private page(documentPath: string): Page {
    const page = this.pages.get(documentPath);
    if (page === undefined) throw new Error(`${documentPath} is not open in this window`);
    return page;
  }

  private keepCopy(documentPath: string): void {
    const { document } = this.page(documentPath).provider;
    const kept = this.browser.copies.get(documentPath);
    const state = Y.encodeStateAsUpdate(document);
    this.browser.copies.set(documentPath, kept ? Y.mergeUpdates([kept, state]) : state);
  }

  private open(documentPath: string): Page {
    const provider = new HocuspocusProvider({
      name: documentPath,
      websocketProvider: new HocuspocusProviderWebsocket(UNCONNECTED_SOCKET),
    });
    const load: ClientPersistenceProvider['flushFullState'] = async () => {
      const kept = this.browser.copies.get(documentPath);
      if (kept) Y.applyUpdate(provider.document, kept, provider);
      if (kept && this.online && this.connected.has(documentPath)) provider.forceSync();
      this.keepCopy(documentPath);
      return 'loaded-into-document';
    };
    const page: Page = {
      kind: 'active',
      backgroundOnly: false,
      provider,
      documentPath,
      poolEventId: documentPath,
      lastAccessedAt: 0,
      syncState: 'connecting',
      hasSynced: false,
      lastServerSyncedSV: null,
      lastDiskAckedSV: null,
      lineageEpochRecordAtOpen: null,
      pendingBrainCopy: false,
      persistenceBranch: 'main',
      persistence: {
        whenSynced: Promise.resolve('loaded'),
        synced: true,
        destroy: async () => {},
        clearData: async () => {},
        storeUpdate: async () => {},
        flushFullState: () => this.copyLoad(load),
      },
      pendingRecycleTimer: null,
      serverDrivenCloseReauthInFlight: false,
      serverDrivenCloseReauthAttempts: 0,
    };
    this.pages.set(documentPath, page);
    provider.on('unsyncedChanges', ({ number }: { number: number }) => {
      if (number > 0) setTimeout(() => this.exchange(documentPath), 1);
    });
    this.sync.track(page);
    return page;
  }

  private connect(documentPath: string): void {
    this.connected.add(documentPath);
    if (!this.online) return;
    const { provider } = this.page(documentPath);
    provider.configuration.websocketProvider.status = WebSocketStatus.Connected;
    provider.isAuthenticated = true;
    provider.forceSync();
  }

  private disconnect(documentPath: string): void {
    this.connected.delete(documentPath);
    this.page(documentPath).provider.onClose();
  }

  private exchange(documentPath: string): void {
    const provider = this.pages.get(documentPath)?.provider;
    if (!provider || !this.answered || !this.online || !this.connected.has(documentPath)) return;
    const held = this.server.document(documentPath);
    Y.applyUpdate(held, Y.encodeStateAsUpdate(provider.document));
    Y.applyUpdate(provider.document, Y.encodeStateAsUpdate(held), provider);
    while (provider.unsyncedChanges > 0) provider.decrementUnsyncedChanges();
  }
}

export function openBrowser() {
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  const browser = new Browser();
  const server = new Server();
  const windows: BrowserWindow[] = [];
  onTestFinished(() => {
    for (const window of windows) window.sync.dispose();
    vi.useRealTimers();
  });
  const track = (window: BrowserWindow) => {
    windows.push(window);
    return window;
  };
  return {
    browser,
    server,
    openWindow: (waiting: Record<string, string> = browser.waiting) => {
      browser.waiting = waiting;
      return track(new BrowserWindow(browser, server));
    },
    reload: (window: BrowserWindow) => track(window.reload()),
    pass: (ms = 500) => vi.advanceTimersByTimeAsync(ms),
  };
}
