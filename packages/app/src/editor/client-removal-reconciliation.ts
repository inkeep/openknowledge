import { parseBrainSkillBundleDoc } from '@inkeep/openknowledge-core/constants/cc1';
import type {
  RenamedAssetMapping,
  RenamedDocMapping,
} from '@inkeep/openknowledge-core/schemas/api';
import { docTabId, type RenamedFolderMapping } from './editor-tabs';
import type { RecoveredEditReason } from './recovered-edits';

export type SidebarActivationKind = 'automatic' | 'deliberate';

export interface LocalRenameReconciliation {
  renamed: readonly RenamedDocMapping[];
  renamedFolders?: readonly RenamedFolderMapping[];
  renamedAssets?: readonly RenamedAssetMapping[];
  additionalRemovedPaths?: readonly string[];
}

export type RenamedTabRouteWrite = 'push' | 'replace';

export interface LocalRemovalReconciliation {
  tabMountKeys?: ReadonlyMap<string, string>;
  itemKeys?: ReadonlyMap<string, string>;
  tabIdsToClose: readonly string[];
  documentPathsToClear: readonly string[];
}

interface AuthRenameReconciliation {
  documentId?: string;
  fromDocumentPath: string;
  toDocumentPath: string;
  announce: boolean;
}

interface AuthRemovalReconciliation {
  documentPath: string;
  onActiveTabClosed?(): void;
}

interface DraftChangedElsewhere {
  fromDocumentPath: string;
  toDocumentPath: string | null;
  wasActive: boolean;
}

export interface ClientRemovalReconciler {
  reconcileLocalRename(input: LocalRenameReconciliation): Promise<void>;
  reconcileLocalRemoval(input: LocalRemovalReconciliation): Promise<void>;
  reconcileLocalDraftRename(mapping: RenamedDocMapping): Promise<void>;
  reconcileLocalDraftDiscard(input: LocalRemovalReconciliation): Promise<void>;
  reconcileAuthRename(input: AuthRenameReconciliation): Promise<void>;
  reconcileAuthRemoval(input: AuthRemovalReconciliation): Promise<void>;
  reconcileDraftChangedElsewhere(input: DraftChangedElsewhere): void;
}

export interface ClientRemovalReconciliationPorts {
  captureRenameSnapshots(renamed: readonly RenamedDocMapping[]): void;
  beginAuthRenameFocus(fromDocumentPath: string, toDocumentPath: string): number | null;
  cancelRenameFocus(expectedGeneration?: number | null): void;
  getActivePoolPath(): string | null;
  focusedPaneShows(documentPaths: readonly string[]): boolean;
  hasPooledDocument(documentPath: string): boolean;
  closeAndClear(documentPath: string, reason?: RecoveredEditReason): Promise<void>;
  renameAndClear?(
    fromDocumentPath: string,
    toDocumentPath: string,
    beforeSourceCloses?: () => void,
  ): Promise<void>;
  renamePendingDraft(
    fromDocumentPath: string,
    toDocumentPath: string,
    retarget: () => void,
  ): Promise<void>;
  discardPendingDraft(documentPath: string): Promise<void>;
  openAndActivate(documentPath: string, documentId?: string): void;
  remapTabs(input: {
    renamed: readonly RenamedDocMapping[];
    renamedFolders: readonly RenamedFolderMapping[];
    renamedAssets: readonly RenamedAssetMapping[];
    routeWrite: RenamedTabRouteWrite;
    sidebarActivation: SidebarActivationKind;
  }): void;
  closeTabs(tabIds: readonly string[]): void;
  currentTabMountKey(tabId: string): string | undefined;
  arrivedChangeActivation(): SidebarActivationKind;
  removeDocumentTab(documentPath: string, sidebarActivation: SidebarActivationKind): void;
  isSkillRelocating(scope: 'project', name: string): boolean;
  clearActiveTargetForRemoval(documentPath: string): void;
  navigateToDocument(documentPath: string): void;
  announceFollowedRename(fromDocumentPath: string, toDocumentPath: string): void;
  navigateHome(): void;
  showDocumentDeletedState?(documentPath: string): boolean;
}

function uniquePaths(documentPaths: readonly string[]): string[] {
  return [...new Set(documentPaths)];
}

export function createClientRemovalReconciler(
  ports: ClientRemovalReconciliationPorts,
): ClientRemovalReconciler {
  return {
    async reconcileLocalRename({
      renamed,
      renamedFolders = [],
      renamedAssets = [],
      additionalRemovedPaths = [],
    }) {
      ports.captureRenameSnapshots(renamed);
      const activePoolPath = ports.getActivePoolPath();
      const cleanupPaths: string[] = [];
      for (const { fromPath, toPath } of renamed) {
        cleanupPaths.push(fromPath);
        if (activePoolPath !== toPath && ports.hasPooledDocument(toPath)) {
          cleanupPaths.push(toPath);
        }
      }
      if (ports.renameAndClear) {
        for (const { fromPath, toPath } of renamed) {
          await ports.renameAndClear(fromPath, toPath);
        }
        cleanupPaths.length = 0;
      }
      cleanupPaths.push(...additionalRemovedPaths);
      await Promise.all(
        uniquePaths(cleanupPaths).map((documentPath) => ports.closeAndClear(documentPath)),
      );
      ports.remapTabs({
        renamed,
        renamedFolders,
        renamedAssets,
        routeWrite: 'replace',
        sidebarActivation: 'deliberate',
      });
    },

    async reconcileLocalRemoval({ tabMountKeys, itemKeys, tabIdsToClose, documentPathsToClear }) {
      const holdsDeletedItem = (tabId: string) => {
        const mounted = ports.currentTabMountKey(tabId);
        if (tabMountKeys === undefined || mounted === undefined) return true;
        const deleted = [tabMountKeys.get(tabId), itemKeys?.get(tabId)].filter(
          (key) => key !== undefined,
        );
        return deleted.length === 0 || deleted.includes(mounted);
      };
      await Promise.all(
        uniquePaths(documentPathsToClear)
          .filter((documentPath) => holdsDeletedItem(docTabId(documentPath)))
          .map((documentPath) => ports.closeAndClear(documentPath)),
      );
      ports.closeTabs(tabIdsToClose.filter(holdsDeletedItem));
    },

    async reconcileLocalDraftRename(mapping) {
      ports.captureRenameSnapshots([mapping]);
      await ports.renamePendingDraft(mapping.fromPath, mapping.toPath, () =>
        ports.remapTabs({
          renamed: [mapping],
          renamedFolders: [],
          renamedAssets: [],
          routeWrite: 'push',
          sidebarActivation: 'deliberate',
        }),
      );
    },

    async reconcileLocalDraftDiscard({ tabIdsToClose, documentPathsToClear }) {
      ports.closeTabs(tabIdsToClose);
      for (const documentPath of uniquePaths(documentPathsToClear))
        await ports.discardPendingDraft(documentPath);
    },

    async reconcileAuthRename({ fromDocumentPath, toDocumentPath, documentId, announce }) {
      const sidebarActivation = ports.arrivedChangeActivation();
      let focusGeneration: number | null = null;
      let cleanupError: unknown;
      try {
        const wasActive = ports.getActivePoolPath() === fromDocumentPath;
        const renamed = [{ fromPath: fromDocumentPath, toPath: toDocumentPath }];
        const beforeSourceCloses = () => {
          focusGeneration = ports.beginAuthRenameFocus(fromDocumentPath, toDocumentPath);
          ports.captureRenameSnapshots(renamed);
        };
        if (ports.renameAndClear)
          await ports
            .renameAndClear(fromDocumentPath, toDocumentPath, beforeSourceCloses)
            .catch((error: unknown) => {
              if (ports.hasPooledDocument(fromDocumentPath)) throw error;
              cleanupError = error;
            });
        else {
          beforeSourceCloses();
          await Promise.all([
            ports.closeAndClear(fromDocumentPath),
            ports.closeAndClear(toDocumentPath),
          ]);
        }
        const isStillOpen = wasActive && ports.focusedPaneShows([fromDocumentPath, toDocumentPath]);
        if (isStillOpen) ports.openAndActivate(toDocumentPath, documentId);
        ports.remapTabs({
          renamed,
          renamedFolders: [],
          renamedAssets: [],
          routeWrite: 'push',
          sidebarActivation,
        });
        if (isStillOpen || ports.focusedPaneShows([toDocumentPath])) {
          ports.navigateToDocument(toDocumentPath);
          if (announce) ports.announceFollowedRename(fromDocumentPath, toDocumentPath);
        }
      } catch (error) {
        ports.cancelRenameFocus(focusGeneration);
        throw error;
      }
      if (cleanupError !== undefined) throw cleanupError;
    },

    reconcileDraftChangedElsewhere({ fromDocumentPath, toDocumentPath, wasActive }) {
      const sidebarActivation = ports.arrivedChangeActivation();
      ports.cancelRenameFocus();
      if (toDocumentPath === null) {
        ports.removeDocumentTab(fromDocumentPath, sidebarActivation);
        ports.clearActiveTargetForRemoval(fromDocumentPath);
        if (wasActive && ports.showDocumentDeletedState?.(fromDocumentPath) !== true)
          ports.navigateHome();
        return;
      }
      const renamed = [{ fromPath: fromDocumentPath, toPath: toDocumentPath }];
      if (wasActive) ports.openAndActivate(toDocumentPath);
      ports.remapTabs({
        renamed,
        renamedFolders: [],
        renamedAssets: [],
        routeWrite: 'push',
        sidebarActivation,
      });
      if (wasActive || ports.focusedPaneShows([toDocumentPath]))
        ports.navigateToDocument(toDocumentPath);
    },

    async reconcileAuthRemoval({ documentPath, onActiveTabClosed }) {
      const sidebarActivation = ports.arrivedChangeActivation();
      ports.cancelRenameFocus();
      const wasActive = ports.getActivePoolPath() === documentPath;
      const skillBundle = parseBrainSkillBundleDoc(documentPath);
      const wasSkillRelocating =
        skillBundle !== null && ports.isSkillRelocating('project', skillBundle.name);
      await ports.closeAndClear(documentPath, 'document-deleted');
      if (wasSkillRelocating || ports.hasPooledDocument(documentPath)) return;
      const stillInFront = wasActive && ports.focusedPaneShows([documentPath]);
      ports.removeDocumentTab(documentPath, sidebarActivation);
      ports.clearActiveTargetForRemoval(documentPath);
      if (wasActive && ports.showDocumentDeletedState?.(documentPath) !== true) {
        ports.navigateHome();
        if (stillInFront) onActiveTabClosed?.();
      }
    },
  };
}
