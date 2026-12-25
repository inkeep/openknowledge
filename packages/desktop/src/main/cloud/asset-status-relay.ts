import type {
  CloudAssetFileStatus,
  CloudAssetRoot,
  CloudAssetStatusEntry,
  CloudAssetStatusEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { DaemonEvent, UploadFileStatus } from '@inkeep/openknowledge-daemon';

export interface AssetStatusWindow {
  readonly id: number;
  send(event: CloudAssetStatusEvent): void;
}

export interface AssetStatusRelayDeps {
  readonly windows: () => Iterable<AssetStatusWindow>;
  readonly brainOf: (windowId: number) => string | null;
  readonly signedInAccountOn: (brainUrl: string) => string | null;
  readonly windowShowsUnder: (windowId: number, account: string) => boolean;
  readonly onCreatedDelivered?: (brainUrl: string, relPath: string) => void;
}

export interface AssetStatusRelay {
  observe(brainUrl: string, event: DaemonEvent, root: CloudAssetRoot, owner?: string | null): void;
  removed(brainUrl: string, relPath: string, root: CloudAssetRoot, account: string): void;
  forget(brainUrl: string, root: CloudAssetRoot, account: string): void;
  accountSettled(): void;
  windowAccountChanged(windowId: number): void;
  seed(brainUrl: string | null, windowId?: number): readonly CloudAssetStatusEntry[];
  tracked(brainUrl: string, relPath: string): boolean;
  held(
    brainUrl: string,
    file: { readonly relPath: string; readonly root: CloudAssetRoot },
  ): boolean;
  trackedPaths(brainUrl: string): readonly string[];
}

interface ShownInWindow {
  readonly brainUrl: string;
  readonly account: string;
  readonly relPaths: Set<string>;
}

const NO_ENTRIES: ReadonlyMap<string, CloudAssetStatusEntry> = new Map();

export function createAssetStatusRelay(deps: AssetStatusRelayDeps): AssetStatusRelay {
  const entriesOf = createAccountTable<CloudAssetStatusEntry>();
  const finishedWhileAccountUnread = createAccountTable<CloudAssetStatusEvent>();
  const shownByWindow = new Map<number, ShownInWindow>();

  function visibleEntries(brainUrl: string): ReadonlyMap<string, CloudAssetStatusEntry> {
    const account = deps.signedInAccountOn(brainUrl);
    return account === null ? NO_ENTRIES : entriesOf.of(brainUrl, account);
  }

  function noteShown(
    windowId: number,
    brainUrl: string,
    account: string,
    event: CloudAssetStatusEvent,
  ): void {
    let shown = shownByWindow.get(windowId);
    if (shown?.brainUrl !== brainUrl || shown.account !== account) {
      shown = { brainUrl, account, relPaths: new Set() };
      shownByWindow.set(windowId, shown);
    }
    if (leavesEntry(event)) shown.relPaths.add(event.relPath);
    else shown.relPaths.delete(event.relPath);
  }

  function deliver(brainUrl: string, account: string, event: CloudAssetStatusEvent): void {
    let delivered = false;
    for (const window of deps.windows()) {
      if (deps.brainOf(window.id) !== brainUrl) continue;
      if (!deps.windowShowsUnder(window.id, account)) continue;
      window.send(event);
      noteShown(window.id, brainUrl, account, event);
      delivered = true;
    }
    if (delivered && event.kind === 'created') deps.onCreatedDelivered?.(brainUrl, event.relPath);
  }

  function relay(
    brainUrl: string,
    account: string | null,
    root: CloudAssetRoot,
    event: CloudAssetStatusEvent,
  ): void {
    if (account === null) return;
    const file = fileKey(root, event.relPath);
    entriesOf.delete(brainUrl, account, file);
    if (leavesEntry(event)) entriesOf.set(brainUrl, account, file, event);
    const signedIn = deps.signedInAccountOn(brainUrl);
    if (signedIn === account) {
      deliver(brainUrl, account, event);
      const inOtherRoot = entriesOf
        .of(brainUrl, account)
        .get(fileKey(OTHER_ROOT[root], event.relPath));
      if (!leavesEntry(event) && inOtherRoot !== undefined) deliver(brainUrl, account, inOtherRoot);
    } else if (signedIn === null && namesFinalPath(event))
      finishedWhileAccountUnread.set(brainUrl, account, file, event);
  }

  function catchUp(window: AssetStatusWindow): void {
    const shown = shownByWindow.get(window.id);
    shownByWindow.delete(window.id);
    const brainUrl = deps.brainOf(window.id);
    if (brainUrl === null) return;
    const signedIn = deps.signedInAccountOn(brainUrl);
    const account =
      signedIn !== null && deps.windowShowsUnder(window.id, signedIn) ? signedIn : null;
    const missed =
      account === null
        ? []
        : [
            ...finishedWhileAccountUnread.of(brainUrl, account).values(),
            ...entriesOf.of(brainUrl, account).values(),
          ];
    if (shown?.brainUrl === brainUrl && deps.windowShowsUnder(window.id, shown.account)) {
      const told = new Set(missed.map(({ relPath }) => relPath));
      for (const relPath of shown.relPaths)
        if (!told.has(relPath)) window.send({ kind: 'removed', relPath });
    }
    if (account === null) return;
    for (const event of missed) {
      window.send(event);
      noteShown(window.id, brainUrl, account, event);
      if (event.kind === 'created') deps.onCreatedDelivered?.(brainUrl, event.relPath);
    }
  }

  return {
    observe(brainUrl, event, root, owner = null) {
      const status = assetStatusEvent(event, root);
      if (status !== null) relay(brainUrl, owner ?? deps.signedInAccountOn(brainUrl), root, status);
    },
    removed(brainUrl, relPath, root, account) {
      relay(brainUrl, account, root, { kind: 'removed', relPath });
    },
    forget(brainUrl, root, account) {
      const forgotten = [...entriesOf.of(brainUrl, account).values()].filter(
        (entry) => entry.root === root,
      );
      for (const { relPath } of forgotten)
        relay(brainUrl, account, root, { kind: 'removed', relPath });
    },
    accountSettled() {
      const windows = [...deps.windows()];
      const open = new Set(windows.map(({ id }) => id));
      for (const id of shownByWindow.keys()) if (!open.has(id)) shownByWindow.delete(id);
      for (const window of windows) catchUp(window);
      finishedWhileAccountUnread.clear();
    },
    windowAccountChanged(windowId) {
      for (const window of deps.windows()) if (window.id === windowId) catchUp(window);
    },
    seed(brainUrl, windowId) {
      if (brainUrl === null) return [];
      const entries = [...visibleEntries(brainUrl).values()];
      const account = deps.signedInAccountOn(brainUrl);
      if (windowId !== undefined && account !== null)
        for (const entry of entries) noteShown(windowId, brainUrl, account, entry);
      return entries.sort((a, b) => (a.relPath === b.relPath ? 0 : a.relPath < b.relPath ? -1 : 1));
    },
    tracked(brainUrl, relPath) {
      return [...visibleEntries(brainUrl).values()].some((entry) => entry.relPath === relPath);
    },
    held(brainUrl, { relPath, root }) {
      const entry = visibleEntries(brainUrl).get(fileKey(root, relPath));
      return entry?.kind === 'status' && entry.status.kind === 'held';
    },
    trackedPaths(brainUrl) {
      return [
        ...new Set([...visibleEntries(brainUrl).values()].map(({ relPath }) => relPath)),
      ].sort();
    },
  };
}

const OTHER_ROOT = {
  staging: 'folder',
  folder: 'staging',
} as const satisfies Record<CloudAssetRoot, CloudAssetRoot>;

function fileKey(root: CloudAssetRoot, relPath: string): string {
  return `${root}\0${relPath}`;
}

interface AccountTable<Value> {
  of(brainUrl: string, account: string): ReadonlyMap<string, Value>;
  set(brainUrl: string, account: string, file: string, value: Value): void;
  delete(brainUrl: string, account: string, file: string): void;
  clear(): void;
}

function createAccountTable<Value>(): AccountTable<Value> {
  const rows = new Map<string, Map<string, Value>>();
  const none: ReadonlyMap<string, Value> = new Map();
  const keyOf = (brainUrl: string, account: string) => `${brainUrl}\0${account}`;
  return {
    of: (brainUrl, account) => rows.get(keyOf(brainUrl, account)) ?? none,
    set(brainUrl, account, file, value) {
      const key = keyOf(brainUrl, account);
      const row = rows.get(key) ?? new Map<string, Value>();
      row.set(file, value);
      rows.set(key, row);
    },
    delete(brainUrl, account, file) {
      const key = keyOf(brainUrl, account);
      const row = rows.get(key);
      if (row?.delete(file) === true && row.size === 0) rows.delete(key);
    },
    clear: () => rows.clear(),
  };
}

function namesFinalPath(event: CloudAssetStatusEvent): boolean {
  return event.kind === 'settled' || (event.kind === 'created' && event.deduped);
}

function leavesEntry(event: CloudAssetStatusEvent): event is CloudAssetStatusEntry {
  return event.kind === 'status' || (event.kind === 'created' && !event.deduped);
}

function assetStatusEvent(event: DaemonEvent, root: CloudAssetRoot): CloudAssetStatusEvent | null {
  switch (event.kind) {
    case 'upload-status':
      if (event.status.kind === 'gone') return { kind: 'removed', relPath: event.relPath };
      return { kind: 'status', relPath: event.relPath, root, status: fileStatus(event.status) };
    case 'upload-created':
      return {
        kind: 'created',
        relPath: event.relPath,
        root,
        reservedPath: event.reservedPath,
        uploadId: event.uploadId,
        deduped: event.deduped,
      };
    case 'upload-settled':
      return { kind: 'settled', relPath: event.relPath, finalPath: event.finalPath };
    default:
      return null;
  }
}

function fileStatus(
  status: Exclude<UploadFileStatus, { readonly kind: 'gone' }>,
): CloudAssetFileStatus {
  switch (status.kind) {
    case 'settling':
    case 'waiting-for-connection':
    case 'pending-delete':
    case 'retrying':
      return { kind: status.kind };
    case 'pending-rename':
      return { kind: status.kind, from: status.from };
    case 'leg-paused':
      return { kind: 'leg-paused', cause: status.cause };
    case 'held':
      return {
        kind: 'held',
        reason: status.reason,
        ...(status.cloudCopyKept === true ? { cloudCopyKept: true } : {}),
        ...(status.ownsListedUpload === true ? { ownsListedUpload: true } : {}),
      };
    default:
      return unknownStatus(status);
  }
}

function unknownStatus(status: never): never {
  throw new Error(`unknown daemon upload status: ${JSON.stringify(status)}`);
}
