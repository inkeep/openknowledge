import type { CloudAssetRemoveRefusal } from '@inkeep/openknowledge-core/desktop-bridge';
import type { DaemonEvent } from '@inkeep/openknowledge-daemon';
import type { AssetRoot, AssetRootKind } from '@inkeep/openknowledge-daemon/bindings';
import type { ByBrainAndPath, CloudAssetDrop, SavedAssetDrops } from '../state-store.ts';
import type { AssetStatusRelay } from './asset-status-relay.ts';
import type { AssetWriteHandoff } from './asset-write.ts';

export const ASSET_DROPS_KEPT_PER_ACCOUNT = 500;

interface DropRecord {
  readonly relPath: string;
  readonly drop: CloudAssetDrop;
}

type WrittenFile = Pick<
  AssetWriteHandoff,
  'projectUrl' | 'account' | 'relPath' | 'sha256' | 'deduped' | 'root'
>;

interface AssetDropRegistryDeps {
  readonly load: () => SavedAssetDrops;
  readonly save: (drops: SavedAssetDrops) => void;
  readonly tracked: (brainUrl: string, relPath: string) => boolean;
  readonly signedInAccountOn: (brainUrl: string) => string | null;
  readonly accountRoots: (brainUrl: string, account: string) => readonly AssetRoot[];
  readonly now?: () => number;
}

export interface PendingDrop<Root extends AssetRoot> {
  readonly relPath: string;
  readonly sha256: string;
  readonly root: Root;
}

export interface AssetDropRegistry {
  written(file: WrittenFile): void;
  observe(brainUrl: string, event: DaemonEvent, root: AssetRootKind, owner?: string | null): void;
  removed(brainUrl: string, relPath: string, root: AssetRootKind, account: string): void;
  forget(brainUrl: string, root: AssetRootKind, account: string, folder?: string): void;
  dropAt(brainUrl: string, relPath: string): CloudAssetDrop | null;
  pendingIn(brainUrl: string, roots: readonly AssetRoot[]): readonly string[];
  pendingAt<Root extends AssetRoot>(
    brainUrl: string,
    roots: readonly Root[],
  ): readonly PendingDrop<Root>[];
}

export type AssetRemoveGate =
  | { readonly kind: 'drop'; readonly sha256: string; readonly account: string }
  | {
      readonly kind: 'refused';
      readonly reason: Extract<CloudAssetRemoveRefusal, 'not-pending' | 'not-a-drop'>;
    };

interface AssetRemoveGateSources {
  readonly relay: Pick<AssetStatusRelay, 'tracked'>;
  readonly drops: Pick<AssetDropRegistry, 'dropAt'>;
  readonly signedInAccountOn: (brainUrl: string) => string | null;
}

export function assetRemoveGate(
  sources: AssetRemoveGateSources,
): (brainUrl: string, relPath: string) => AssetRemoveGate {
  return (brainUrl, relPath) => {
    const account = sources.signedInAccountOn(brainUrl);
    if (account === null || !sources.relay.tracked(brainUrl, relPath)) {
      return { kind: 'refused', reason: 'not-pending' };
    }
    const drop = sources.drops.dropAt(brainUrl, relPath);
    if (drop === null) return { kind: 'refused', reason: 'not-a-drop' };
    return { kind: 'drop', sha256: drop.sha256, account };
  };
}

export function createAssetDropRegistry(deps: AssetDropRegistryDeps): AssetDropRegistry {
  const now = deps.now ?? Date.now;

  function recordsOf(brainUrl: string): readonly DropRecord[] {
    const { cloudAssetDrops, cloudAssetDropsOfOtherAccounts } = deps.load();
    return [
      ...pathsOf(cloudAssetDropsOfOtherAccounts, brainUrl).flatMap(([relPath, drops]) =>
        drops.map((drop) => ({ relPath, drop })),
      ),
      ...pathsOf(cloudAssetDrops, brainUrl).map(([relPath, drop]) => ({ relPath, drop })),
    ];
  }

  function store(brainUrl: string, records: readonly DropRecord[]): void {
    const { cloudAssetDrops, cloudAssetDropsOfOtherAccounts } = deps.load();
    const newest: [string, CloudAssetDrop][] = [];
    const others: [string, readonly CloudAssetDrop[]][] = [];
    for (const [relPath, at] of Map.groupBy(records, (record) => record.relPath)) {
      const drops = at.map(({ drop }) => drop);
      newest.push(...drops.slice(-1).map((drop): [string, CloudAssetDrop] => [relPath, drop]));
      if (drops.length > 1) others.push([relPath, drops.slice(0, -1)]);
    }
    deps.save({
      cloudAssetDrops: withPaths(cloudAssetDrops, brainUrl, newest),
      cloudAssetDropsOfOtherAccounts: withPaths(cloudAssetDropsOfOtherAccounts, brainUrl, others),
    });
  }

  function ownedBy(brainUrl: string, account: string): (record: DropRecord) => boolean {
    let folders: ReadonlySet<string> | undefined;
    return ({ drop }) => {
      if (drop.account !== undefined) return drop.account === account;
      if (drop.folder === undefined) return true;
      folders ??= new Set(deps.accountRoots(brainUrl, account).map(({ folder }) => folder));
      return folders.has(drop.folder);
    };
  }

  function removeWhere(brainUrl: string, matches: (record: DropRecord) => boolean): void {
    const records = recordsOf(brainUrl);
    const kept = records.filter((record) => !matches(record));
    if (kept.length !== records.length) store(brainUrl, kept);
  }

  function ownedIn(
    brainUrl: string,
    root: AssetRootKind,
    account: string,
  ): (record: DropRecord) => boolean {
    const own = ownedBy(brainUrl, account);
    return (record) => rootOf(record) === root && own(record);
  }

  function forgetAt(brainUrl: string, relPath: string, root: AssetRootKind, account: string): void {
    const own = ownedIn(brainUrl, root, account);
    removeWhere(brainUrl, (record) => record.relPath === relPath && own(record));
  }

  function move(
    brainUrl: string,
    root: AssetRootKind,
    account: string,
    from: string,
    to: string,
  ): void {
    const own = ownedIn(brainUrl, root, account);
    const records = recordsOf(brainUrl);
    const moved = records.filter((record) => record.relPath === from && own(record));
    if (moved.length === 0) return;
    const kept = records.filter(
      (record) => !((record.relPath === from || record.relPath === to) && own(record)),
    );
    store(brainUrl, [...kept, ...moved.map((record) => ({ ...record, relPath: to }))]);
  }

  function pendingAt<Root extends AssetRoot>(
    brainUrl: string,
    roots: readonly Root[],
  ): PendingDrop<Root>[] {
    return recordsOf(brainUrl).flatMap(({ relPath, drop }) => {
      const root = roots.find((candidate) =>
        drop.folder === undefined ? candidate.kind === 'folder' : candidate.folder === drop.folder,
      );
      return root === undefined ? [] : [{ relPath, sha256: drop.sha256, root }];
    });
  }

  return {
    written(file) {
      if (file.deduped) return;
      const { projectUrl: brainUrl, account, relPath, sha256, root } = file;
      const kept = recordsOf(brainUrl).filter((record) => !isRewrittenBy(record, file));
      const written: DropRecord = {
        relPath,
        drop: { sha256, writtenMs: now(), account, folder: root.folder, root: root.kind },
      };
      store(
        brainUrl,
        newestKept([...kept, written], account, (path) => deps.tracked(brainUrl, path)),
      );
    },

    observe(brainUrl, event, root, owner = null) {
      const account = owner ?? deps.signedInAccountOn(brainUrl);
      if (account === null) return;
      switch (event.kind) {
        case 'upload-settled':
          forgetAt(brainUrl, event.relPath, root, account);
          return;
        case 'upload-status':
          if (event.status.kind === 'gone') forgetAt(brainUrl, event.relPath, root, account);
          return;
        case 'upload-created':
          if (event.deduped) forgetAt(brainUrl, event.relPath, root, account);
          return;
        case 'notice':
          if (event.reason === 'asset-kept-both' && event.doc !== null && event.detail !== null) {
            move(brainUrl, root, account, event.doc, event.detail);
          }
          return;
        default:
          return;
      }
    },

    removed: forgetAt,

    forget(brainUrl, root, account, folder) {
      const own = ownedBy(brainUrl, account);
      removeWhere(brainUrl, (record) => {
        const { drop } = record;
        if (rootOf(record) !== root) return false;
        if (folder === undefined || drop.folder === undefined) return own(record);
        return drop.folder === folder && (drop.account === undefined || drop.account === account);
      });
    },

    dropAt(brainUrl, relPath) {
      const account = deps.signedInAccountOn(brainUrl);
      if (account === null) return null;
      const own = ownedBy(brainUrl, account);
      const at = recordsOf(brainUrl).filter((record) => record.relPath === relPath && own(record));
      const found =
        at.find((record) => rootOf(record) === 'staging') ??
        at.find((record) => record.drop.account === account) ??
        at[0];
      return found?.drop ?? null;
    },

    pendingIn(brainUrl, roots) {
      return pendingAt(brainUrl, roots).map(({ relPath }) => relPath);
    },

    pendingAt,
  };
}

function pathsOf<Value>(
  byBrain: ByBrainAndPath<Value>,
  brainUrl: string,
): readonly (readonly [string, Value])[] {
  return Object.hasOwn(byBrain, brainUrl) ? Object.entries(byBrain[brainUrl]) : [];
}

function withPaths<Value>(
  byBrain: ByBrainAndPath<Value>,
  brainUrl: string,
  paths: readonly (readonly [string, Value])[],
): ByBrainAndPath<Value> {
  const others = Object.entries(byBrain).filter(([candidate]) => candidate !== brainUrl);
  return Object.fromEntries(
    paths.length === 0 ? others : [...others, [brainUrl, Object.fromEntries(paths)]],
  );
}

function rootOf({ drop }: DropRecord): AssetRootKind {
  return drop.root ?? 'folder';
}

function isRewrittenBy(record: DropRecord, file: WrittenFile): boolean {
  const { relPath, drop } = record;
  if (relPath !== file.relPath || rootOf(record) !== file.root.kind) return false;
  if (drop.account !== undefined) return drop.account === file.account;
  return drop.folder === undefined || drop.folder === file.root.folder;
}

function newestKept(
  records: readonly DropRecord[],
  account: string,
  tracked: (relPath: string) => boolean,
): readonly DropRecord[] {
  const evicted = new Set(
    records
      .filter(({ relPath, drop }) => drop.account === account && !tracked(relPath))
      .sort((a, b) => b.drop.writtenMs - a.drop.writtenMs)
      .slice(ASSET_DROPS_KEPT_PER_ACCOUNT),
  );
  return records.filter((record) => !evicted.has(record));
}
