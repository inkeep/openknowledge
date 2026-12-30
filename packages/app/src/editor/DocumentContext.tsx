import type { HocuspocusProvider } from '@hocuspocus/provider';
import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import { isManagedArtifactRoom } from '@inkeep/openknowledge-core/constants/cc1';
import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  classifyPublicApiError,
  publicApiChangeMayHaveApplied,
} from '@inkeep/openknowledge-core/public-api';
import type { RenamedDocMapping } from '@inkeep/openknowledge-core/schemas/api';
import { isProjectSkillBundlePath } from '@inkeep/openknowledge-core/util/doc-name';
import {
  createContext,
  type ReactNode,
  use,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import {
  closeWithoutAskingAgain,
  guardCommentDraftNavigation,
  guardCommentDraftNavigationResult,
  installCommentDraftUnloadHandler,
} from '@/comments/comment-draft-lifecycle';
import type { PrincipalState } from '@/comments/machines/principal-machine';
import { followRecentMoves, rememberNavigation } from '@/components/command-palette-recents';
import { leavePage } from '@/components/editor-destination-focus';
import {
  type PendingTreeRemoval,
  removalCovers,
  trashesTouching,
} from '@/components/file-tree-pending-removals';
import type {
  DocNavigationTarget,
  DocumentView,
  ResolvedNavigationTarget,
} from '@/components/navigation-targets';
import {
  assetNavigationTarget,
  docNavigationTarget,
  documentPathForNavigationTarget,
  documentViewOfTarget,
  hashFromDocNavigationTarget,
  machineSkillOpen,
  skillFileNavigationTarget,
} from '@/components/navigation-targets';
import { newPagePathAt, pageNameAtAddress } from '@/components/page-address';
import { consumePrewarmClick } from '@/components/prewarm-correlation';
import { readCloudConflict, subscribeCloudConflicts } from '@/hooks/use-conflicts';
import { showPageOnScreen } from '@/lib/acp/page-on-screen';
import {
  currentRoute,
  letBackSkipShownEntry,
  pageHistory,
  settingsAddressShown,
} from '@/lib/app-route';
import { currentSettledAssetRows } from '@/lib/arriving-asset-links';
import { currentAssetUploadPaths } from '@/lib/asset-upload-status';
import { watchBrainCollaborationRefusals } from '@/lib/brain-admission';
import {
  brainCapabilities,
  getBrowserBrainId,
  getBrowserBrainPrincipal,
  getCloudBrain,
  useCollaborationBrainId,
} from '@/lib/brain-capabilities';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { bindCollaborationIdentity } from '@/lib/collaboration-identity';
import { getCollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import { clients } from '@/lib/data/clients/installed-clients';
import { carrySourceLatches, publishOpenPaths } from '@/lib/deck-source-latches';
import { emitDiagnosticBreadcrumb } from '@/lib/diagnostic-breadcrumb';
import {
  assetPathFromHash,
  docPathFromHash,
  documentPathFromHash,
  hashFromAssetPath,
  hashFromFolderPath,
  hashFromSkillFile,
  hashFromSkillPreview,
  hashNamesDocument,
  isSameHash,
  navigateToHash,
  pageNameFromHash,
  readManagedHashHistoryEntry,
  replaceHashWithoutNavigation,
  skillFileFromHash,
  skillPreviewFromHash,
  threadIdFromHash,
} from '@/lib/doc-hash';
import { emitDocumentsChanged, isSkillRelocating } from '@/lib/documents-events';
import { subscribeToLocalDeletes } from '@/lib/file-deletion';
import { deepActiveElement, focusIsDropped, focusShownPage } from '@/lib/focus-return';
import {
  beginFollowingRename,
  endFollowingRename,
  FOLLOWED_RENAME_TOAST_ID,
  followedRenameNotice,
  removedElsewhereNotice,
} from '@/lib/followed-rename-address';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { readLocalSingleFileHost } from '@/lib/local-single-file-host';
import { parseBrainSkillContentPath } from '@/lib/managed-artifact-doc-name';
import {
  getNoteWindowDeletedDoc,
  markNoteWindowDocDeleted,
  takeReturnedDoc,
} from '@/lib/note-window-deleted-store';
import { closeDesktopWindow, isNoteWindow, showsOneDocument } from '@/lib/note-window-mode';
import { followPagesMadeDuringSetup } from '@/lib/pending-brain-pages';
import { mark } from '@/lib/perf';
import type { PrincipalIdentity } from '@/lib/principal-identity';
import { revealEditor, revealEditorBeforeActing } from '@/lib/reveal-editor';
import { refreshServerInfo, startServerInfoRefresh } from '@/lib/server-info-refresh';
import { SKILL_MD_PATH } from '@/lib/skill-sort';
import { brainStorageScope } from '@/lib/storage-scope';
import { publishStudioPaths } from '@/lib/studio-doc-views';
import { showTabSessionRestoreRecoveryNotice } from '@/lib/tab-session-restore-recovery-notice';
import {
  resetTabSessionRestoreSuppression,
  shouldSuppressTabSessionRestore,
} from '@/lib/tab-session-restore-suppression';
import { toast, toastId } from '@/lib/toast';
import { useUnresolvedPageAddress } from '@/lib/unresolved-page-address';
import { type CollabUrlError, useCollabUrl } from '@/lib/use-collab-url';
import { editorMenuWithheld } from '@/lib/view-menu-state-store';
import { noteWorkspaceHashWrite } from '@/lib/workspace-hash-writes';
import { getEditorForDoc } from './active-editor';
import { createBrainProviderPool } from './brain-provider-pool';
import {
  type ClientRemovalReconciler,
  createClientRemovalReconciler,
  type LocalRemovalReconciliation,
  type LocalRenameReconciliation,
  type RenamedTabRouteWrite,
  type SidebarActivationKind,
} from './client-removal-reconciliation';
import { commitFocusedDiagramEdit } from './components/focused-diagram-edit';
import { createConflictHeldRemoval, reconnectHeldDocument } from './conflict-held-removal';
import type { DocumentIndex } from './document-index';
import { captureRenameSnapshots, subscribePoolEviction } from './editor-cache';
import {
  type EditorPaneId,
  type EditorPaneState,
  type EditorWorkspaceState,
  type ExistingTabOpenBehavior,
  findPaneOwningTab,
  flattenWorkspacePinnedTabs,
  flattenWorkspaceTabs,
  focusEditorPane,
  focusedPane,
  hydrateEditorWorkspace,
  normalizeEditorWorkspace,
  type PaneSide,
  type PersistedEditorWorkspace,
  preserveLivePreviewTabs,
  projectVisibleEditorWorkspace,
  type RecentlyClosedEditorTab,
  recordRecentlyClosedTab,
  type TabOpenDisposition,
  tabBucketIndexForVisibleInsertion,
  tabToCloseNext,
  transitionEditorWorkspace,
  updateEditorPane,
} from './editor-panes';
import {
  addressedSession,
  addressedWorkspace,
  assetTabId,
  createEditorTabSessionState,
  currentTabSessionItem,
  docTabId,
  documentPathForTabId,
  filterClosableTabIds,
  folderTabId,
  type KeyedWorkspace,
  keyWorkspace,
  listedDocumentId,
  loadTabSession,
  type OpenedDocumentKind,
  openedDocumentKind,
  parseEditorTabId,
  parseEditorTabSessionState,
  readEditorTabSession,
  reconcileTabWithKnownTargets,
  reconcileVisibleTabOrder,
  remapOpenTabs,
  shouldPersistTabSession,
  skillFileTabId,
  skillPreviewTabId,
  staleLocalSkillPreviewTwins,
  type TabItems,
  type TabSessionRestoreOutcome,
  tabIdForNavigationTarget,
  tabItemKey,
  writeEditorTabSession,
} from './editor-tabs';
import { currentCloudUploadOwnedPaths } from './image-upload/cloud-upload-queue';
import { recordAutomaticDocumentSelection } from './initial-document-selection';
import { startBrainOfflinePrefetch } from './offline-prefetch';
import {
  currentDocumentIndex,
  owedPageListRefreshAttempt,
  type PageListRefresh,
  pageListRefreshInFlightAttempt,
  pageListRefreshPending,
  requestPageListRefresh,
  subscribeDocumentIndex,
  subscribePageListRefreshes,
} from './page-list-cache';
import { takePagesCreatedHere } from './pages-created-here';
import { subscribePreviewTabPromotion } from './preview-tab-promotion';
import { usePrincipalReadiness } from './principal-reader';
import { ProviderPool, type ServerRestartRecoveryState } from './provider-pool';
import type { ReadOnlyDocument } from './read-only-document';
import {
  beginDomOwnedRenameFocus,
  cancelOpenPageRename,
  clearRenameFocusIdentity,
  isExplicitRenameOf,
  moveCreatedFileFocus,
  pageHasKeyboard,
  takeWaitingFocusAlong,
} from './rename-focus-intent';
import { type CollaborationError, syncPromise } from './sync-promise';
import { tabSessionId } from './tab-identity';
import { remapTabOpeners, type TabOpener, trackTabOpeners } from './tab-openers';

export interface PoolEntrySnapshot {
  collaborationError?: CollaborationError;
  documentPath: string;
  provider: HocuspocusProvider;
  lastAccessedAt: number;
  poolEventId: string;
}

export interface DocumentContextValue {
  readOnlyDocument: ReadOnlyDocument | undefined;
  collaborationSession: CollaborationSession | null;
  providerPool: ProviderPool | null;
  principal: PrincipalIdentity | null;
  principalState: PrincipalState;
  retryPrincipal: () => void;
  activeTarget: ResolvedNavigationTarget | null;
  activeTabId: string | null;
  isAutomaticSidebarActivation: boolean;
  activePath: string | null;
  activeProvider: HocuspocusProvider | null;
  workspace: EditorWorkspaceState;
  panes: ReadonlyArray<EditorPaneState>;
  focusedPaneId: EditorPaneId;
  fileTreeOpenFocus: FileTreeOpenFocus | null;
  focusPane: (paneId: EditorPaneId) => void;
  activateTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  activateNewTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  openNewTabInPane: (paneId: EditorPaneId, options?: { tabsHidden: boolean }) => void;
  closeTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  closeTabsInPane: (
    paneId: EditorPaneId,
    tabIds: readonly string[],
    options?: CloseTabsOptions,
  ) => void;
  closeNewTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  pinTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  unpinTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  reorderTabsInPane: (
    paneId: EditorPaneId,
    newOrder: readonly string[],
    draggedTabId: string,
  ) => void;
  moveTabToPane: (tabId: string, targetPaneId: EditorPaneId, targetIndex: number) => void;
  splitTab: (
    tabId: string,
    targetPaneId: EditorPaneId,
    side: PaneSide,
  ) => EditorPaneId | null | Promise<EditorPaneId | null>;
  moveTabToNewPane: (
    tabId: string,
    side: PaneSide,
  ) => EditorPaneId | null | Promise<EditorPaneId | null>;
  resizePanes: (sizesByPane: ReadonlyMap<EditorPaneId, number>) => void;
  openTabs: ReadonlyArray<string>;
  tabMountKeys?: ReadonlyMap<string, string>;
  pinnedTabIds: ReadonlyArray<string>;
  visibleTabIdsByPane: ReadonlyMap<EditorPaneId, ReadonlyArray<string>>;
  visibleTabIds: ReadonlyArray<string>;
  tabSessionLoaded: boolean;
  serverRestartRecovery: ServerRestartRecoveryState;
  poolEntries: ReadonlyArray<PoolEntrySnapshot>;
  openDocument: (
    documentPath: string,
    options?: Pick<OpenTargetTransitionOptions, 'disposition' | 'follow'>,
  ) => void;
  openDocumentTransition: (documentPath: string) => void;
  openTarget: (target: ResolvedNavigationTarget, options?: OpenTargetOptions) => void;
  openTargetInPane: (
    paneId: EditorPaneId,
    target: ResolvedNavigationTarget,
    options?: OpenTargetOptions,
  ) => void;
  openTargetTransition: (
    target: ResolvedNavigationTarget,
    options?: OpenTargetTransitionOptions,
  ) => void;
  promoteTabInPane: (paneId: EditorPaneId, tabId: string) => void;
  promoteAllPreviewTabs: () => void;
  clearTarget: (sidebarActivation?: SidebarActivationKind) => void;
  closeDocument: (documentPath: string) => void;
  closeTab: (tabId: string) => void;
  pinTab: (tabId: string) => void;
  unpinTab: (tabId: string) => void;
  activateTab: (tabId: string) => void;
  newTabIds: ReadonlyArray<string>;
  activeNewTabId: string | null;
  isNewTabActive: boolean;
  openNewTab: () => void;
  openBlobRunner: () => void;
  activateNewTab: (tabId: string) => void;
  closeNewTab: (tabId: string) => void;
  reopenClosedTab: () => void;
  closeTabs: (tabIds: readonly string[], options?: CloseTabsOptions) => void;
  remapTabIds: (remap: (tabId: string) => string | null, options?: RemapTabOptions) => void;
  dropListedTabKey: (documentPath: string) => void;
  retireOtherListedKey: (documentPath: string, createdDocumentId: string) => void;
  getCommittedWorkspace: () => EditorWorkspaceState;
  getFocusedRoute: () => string;
  documentViewOf: (documentPath: string) => DocumentView;
  hasCommittedTab: (tabId: string) => boolean;
  retainActiveUnkeyedAsset: (assetPath: string, signal: AbortSignal) => (() => void) | null;
  syncOpenTabsWithKnownTargets: (targets: {
    index?: DocumentIndex;
    pages: ReadonlySet<string>;
    folderPaths: ReadonlySet<string>;
    assetPaths: ReadonlySet<string>;
    filePaths?: ReadonlySet<string>;
    pageExtensions?: ReadonlyMap<string, string>;
  }) => void;
  reconcileLocalRename: (input: LocalRenameReconciliation) => Promise<void>;
  reconcileLocalRemoval: (input: LocalRemovalReconciliation) => Promise<void>;
  reconcileLocalDraftRename: (mapping: RenamedDocMapping) => Promise<void>;
  reconcileLocalDraftDiscard: (input: LocalRemovalReconciliation) => Promise<void>;
  recycleDocument: (documentPath: string) => void | Promise<void>;
  prewarm: (documentPath: string) => string | null;
  systemProvider: HocuspocusProvider | null;
  setSystemProvider: (provider: HocuspocusProvider | null) => void;
  updateServerInstanceId: (id: string | null) => void;
  observeDiskAck: (documentPath: string, sv: Uint8Array) => void;
  refreshServerInfo: () => Promise<void>;
  collabUrl: string | null;
  collabTerminal: boolean;
  collabLastError: CollabUrlError | null;
  retryCollab: () => void;
}

export interface OpenTargetOptions {
  itemId?: string;
  followsItem?: boolean;
  deliberate?: boolean;
  disposition?: TabOpenDisposition;
  consumeActiveNewTab?: boolean;
  tabBehavior?: 'append' | 'replace-active';
  fileTreeRow?: HTMLElement;
}

interface FileTreeOpenFocus {
  documentPath: string;
  paneId: EditorPaneId;
  cancel: () => void;
  finish: () => boolean;
}

function captureFileTreeOpenFocus(
  row: HTMLElement,
  documentPath: string,
  paneId: EditorPaneId,
): FileTreeOpenFocus | null {
  if (row !== deepActiveElement()) return null;
  const path = row.dataset.itemPath;
  let opener: HTMLElement | null = row;
  const cancel = () => {
    opener?.removeEventListener('blur', cancel);
    opener = null;
  };
  row.addEventListener('blur', cancel, { once: true });
  return {
    documentPath,
    paneId,
    cancel,
    finish() {
      const heldRow = opener;
      cancel();
      return (
        heldRow !== null && heldRow === deepActiveElement() && heldRow.dataset.itemPath === path
      );
    },
  };
}

type OpenTargetTransitionOptions = OpenTargetOptions & {
  follow?: boolean;
  preserveActiveTarget?: boolean;
  sidebarActivation?: SidebarActivationKind;
};

interface CloseTabsOptions {
  force?: boolean;
}

type RemappedTabRouteWrite = RenamedTabRouteWrite | 'replace-or-keep';

interface RemapTabOptions {
  openRoute?: string;
  preservePreview?: boolean;
  activateTab?: { paneId: EditorPaneId; tabId: string };
  routeWrite?: RemappedTabRouteWrite;
  sidebarActivation?: SidebarActivationKind;
}

const DocumentContext = createContext<DocumentContextValue | null>(null);

interface Snapshot {
  activePath: string | null;
  activeProvider: HocuspocusProvider | null;
  serverRestartRecovery: ServerRestartRecoveryState;
  poolEntries: ReadonlyArray<PoolEntrySnapshot>;
}

const EMPTY_SNAPSHOT: Snapshot = {
  activePath: null,
  activeProvider: null,
  serverRestartRecovery: { kind: 'idle' },
  poolEntries: [],
};

const NEW_TAB_PREFIX = 'new-tab:';
const LISTING_TAB_PRUNE_BREADCRUMB = 'ok-tabs-pruned-by-listing';

const BLOB_RUNNER_NEW_TAB_PREFIX = 'new-tab:blob-runner:';

export type NewTabSurface = 'files' | 'blob-runner';

const NEW_TAB_PREFIX_BY_SURFACE: Record<NewTabSurface, string> = {
  files: NEW_TAB_PREFIX,
  'blob-runner': BLOB_RUNNER_NEW_TAB_PREFIX,
};

function newTabSurfaceOf(tabId: string): NewTabSurface {
  if (isBlobRunnerNewTabId(tabId)) return 'blob-runner';
  return 'files';
}
export function isBlobRunnerNewTabId(id: string | null | undefined): boolean {
  return id?.startsWith(BLOB_RUNNER_NEW_TAB_PREFIX) ?? false;
}

const NO_STUDIO_DOCS: ReadonlySet<string> = new Set();

function recordedDocTarget(
  documentPath: string,
  studioPaths: ReadonlySet<string>,
): DocNavigationTarget {
  return docNavigationTarget(documentPath, studioPaths.has(documentPath) ? 'studio' : 'plain');
}

function isGlobalSkillRootTab(tabId: string): boolean {
  const tab = parseEditorTabId(tabId);
  return tab.kind === 'skill-file' && tab.scope === 'global' && tab.path === SKILL_MD_PATH;
}

function hashFromDocTab(documentPath: string, studioPaths: ReadonlySet<string>): string {
  return hashFromDocNavigationTarget(recordedDocTarget(documentPath, studioPaths));
}

function hashFromTabId(tabId: string, studioPaths: ReadonlySet<string>): string {
  const tab = parseEditorTabId(tabId);
  switch (tab.kind) {
    case 'doc':
      return hashFromDocTab(tab.documentPath, studioPaths);
    case 'folder':
      return hashFromFolderPath(tab.folderPath);
    case 'asset':
      return hashFromAssetPath(tab.assetPath);
    case 'skill-file':
      return hashFromSkillFile(tab);
    case 'skill-preview':
      return hashFromSkillPreview({
        flavor: tab.flavor,
        source: tab.source,
        name: tab.name,
        subtitle: tab.subtitle,
        level: tab.level,
      });
  }
}

function navigateToWorkspaceHash(nextHash: string): void {
  navigateToHash(nextHash, noteWorkspaceHashWrite);
}

function replaceWorkspaceHash(nextHash: string): void {
  replaceHashWithoutNavigation(
    nextHash,
    readManagedHashHistoryEntry(window.history.state)?.disposition ?? 'permanent',
  );
}

function recycleAndResync(pool: ProviderPool, documentPath: string): Promise<void> | undefined {
  pool.recycle(documentPath);
  const entry = pool.entries.get(documentPath);
  if (entry?.kind !== 'active') return undefined;
  const syncing = syncPromise(documentPath, entry.provider);
  void syncing.catch(() => {});
  return syncing;
}

function requireRemovalReconciler(
  reconciler: ClientRemovalReconciler | null,
): ClientRemovalReconciler {
  if (!reconciler) throw new Error('removal reconciler is not initialized');
  return reconciler;
}

function resolvedTargetForTabId(
  tabId: string,
  studioPaths: ReadonlySet<string>,
): ResolvedNavigationTarget {
  const tab = parseEditorTabId(tabId);
  switch (tab.kind) {
    case 'doc':
      return recordedDocTarget(tab.documentPath, studioPaths);
    case 'folder':
      return { kind: 'folder', target: tab.folderPath, folderPath: tab.folderPath };
    case 'asset':
      return assetNavigationTarget(tab.assetPath, undefined);
    case 'skill-file':
      return skillFileNavigationTarget(tab);
    case 'skill-preview':
      return {
        kind: 'skill-preview',
        target: `${tab.flavor}/${tab.source}/${tab.name}`,
        flavor: tab.flavor,
        source: tab.source,
        name: tab.name,
        subtitle: tab.subtitle,
        level: tab.level,
      };
  }
}

function remappedTabHashWrite(
  routeWrite: RemappedTabRouteWrite,
  routeFollowsMovedTab: boolean,
): RenamedTabRouteWrite | 'keep' {
  switch (routeWrite) {
    case 'push':
      return 'push';
    case 'replace':
      return routeFollowsMovedTab ? 'replace' : 'push';
    case 'replace-or-keep':
      return routeFollowsMovedTab ? 'replace' : 'keep';
    default: {
      const exhaustive: never = routeWrite;
      return exhaustive;
    }
  }
}

function paneWithResolvedTarget(
  pane: EditorPaneState,
  studioPaths: ReadonlySet<string>,
): EditorPaneState {
  if (pane.activeNewTabId !== null || pane.activeTabId === null) {
    return pane.activeTarget === null ? pane : { ...pane, activeTarget: null };
  }
  const target = pane.activeTarget;
  if (target === null || tabIdForNavigationTarget(target) !== pane.activeTabId) {
    return { ...pane, activeTarget: resolvedTargetForTabId(pane.activeTabId, studioPaths) };
  }
  if (target.kind !== 'doc') return pane;
  const recorded = recordedDocTarget(target.documentPath, studioPaths);
  if (recorded.view === target.view) return pane;
  const { view: _view, ...plain } = target;
  return {
    ...pane,
    activeTarget: recorded.view === 'studio' ? { ...plain, view: 'studio' } : plain,
  };
}

function workspaceWithResolvedTargets(
  workspace: EditorWorkspaceState,
  studioPaths: ReadonlySet<string>,
): EditorWorkspaceState {
  return {
    ...workspace,
    panes: workspace.panes.map((pane) => paneWithResolvedTarget(pane, studioPaths)),
  };
}

function machineSkillRestoredTabId(tabId: string): string {
  const machineSkill = machineSkillOpen(resolvedTargetForTabId(tabId, NO_STUDIO_DOCS));
  return machineSkill === null ? tabId : skillFileTabId(machineSkill);
}

function restoredTabIds(tabIds: readonly string[]): string[] {
  return [...new Set(tabIds.map(machineSkillRestoredTabId))];
}

function hydrateRestoredWorkspace(session: PersistedEditorWorkspace): EditorWorkspaceState {
  const restored = {
    ...session,
    panes: session.panes.map((pane) => ({
      ...pane,
      openTabs: restoredTabIds(pane.openTabs),
      pinnedTabIds: restoredTabIds(pane.pinnedTabIds),
      activeTabId: pane.activeTabId === null ? null : machineSkillRestoredTabId(pane.activeTabId),
    })),
  };
  return workspaceWithResolvedTargets(hydrateEditorWorkspace(restored), NO_STUDIO_DOCS);
}

function readInitialEditorWorkspace(): KeyedWorkspace {
  const session = shouldSuppressTabSessionRestore()
    ? parseEditorTabSessionState(null)
    : readEditorTabSession(currentTabSessionItem(brainStorageScope()));
  const keys = new Map(
    Object.entries(session.tabAddresses ?? {}).map(([key, address]) => [address, key]),
  );
  return keyWorkspace(hydrateRestoredWorkspace(addressedSession(session)), keys);
}

function matchesOpeningTab(pane: EditorPaneState, tabId: string | null): boolean {
  if (tabId === null || pane.activeTabId === tabId) return true;
  const target = pane.activeTarget;
  return (
    (target?.kind === 'asset' && target.assetPath === tabId) ||
    (target?.kind === 'folder' && target.folderPath === tabId)
  );
}

function whileOpeningTab(
  workspace: EditorWorkspaceState,
  tabId: string | null,
): EditorWorkspaceState {
  if (matchesOpeningTab(focusedPane(workspace), tabId)) return workspace;
  return updateEditorPane(workspace, workspace.focusedPaneId, (pane) => ({
    ...pane,
    activeTabId: null,
    activeTarget: null,
  }));
}

function providerPathForPane(pane: EditorPaneState): string | null {
  if (!pane.activeTarget || pane.activeTarget.kind === 'large-file') return null;
  return documentPathForNavigationTarget(pane.activeTarget);
}

function visibleProviderPaths(workspace: EditorWorkspaceState): Set<string> {
  const names = new Set<string>();
  for (const pane of workspace.panes) {
    const documentPath = providerPathForPane(pane);
    if (documentPath) names.add(documentPath);
  }
  return names;
}

function documentPathsForTabs(tabIds: readonly string[]): Set<string> {
  return new Set(tabIds.map(documentPathForTabId).filter((path) => path !== null));
}

function tabIdFromHash(hash: string, index: DocumentIndex): string | null {
  const assetPath = assetPathFromHash(hash);
  if (assetPath) return assetTabId(assetPath);
  const skillFile = skillFileFromHash(hash);
  if (skillFile) return skillFileTabId(skillFile);
  const skillPreview = skillPreviewFromHash(hash);
  if (skillPreview) return skillPreviewTabId(skillPreview);
  const route = parseDocRoute(hash);
  if (route?.kind === 'folder') return route.folderPath ? folderTabId(route.folderPath) : null;
  const documentPath = pageNameFromHash(hash, index);
  return documentPath === null ? null : docTabId(documentPath);
}

function addressFollowsTab(tabId: string, hash: string, studioPaths: ReadonlySet<string>): boolean {
  if (hash.length === 0 && !settingsAddressShown()) return true;
  return isSameHash(hashFromTabId(tabId, studioPaths), hash);
}

function navigationTargetKey(target: ResolvedNavigationTarget): string {
  switch (target.kind) {
    case 'doc':
      return `doc:${target.view ?? 'plain'}:${target.documentPath}`;
    case 'folder-index':
      return `folder-index:${target.documentPath}:${target.folderPath}:${target.noteKind}`;
    case 'folder':
      return `folder:${target.folderPath}`;
    case 'asset':
      return `asset:${target.assetPath}:${target.mediaKind ?? ''}`;
    case 'skill-file':
      return `skill-file:${target.scope}:${target.name}:${target.path}`;
    case 'skills':
      return 'skills:hub';
    case 'skill-preview':
      return `skill-preview:${target.flavor}:${target.source}:${target.name}:${target.subtitle}:${target.path ?? ''}`;
    case 'large-file':
      return `large-file:${target.documentPath}:${target.size}:${target.limit}`;
    case 'missing':
      return `missing:${target.target}`;
  }
}

function sameNavigationTarget(
  a: ResolvedNavigationTarget | null,
  b: ResolvedNavigationTarget | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return navigationTargetKey(a) === navigationTargetKey(b);
}

function selectedPathForNavigationTarget(target: ResolvedNavigationTarget): string | null {
  switch (target.kind) {
    case 'skill-file':
    case 'skill-preview':
      return target.path ?? null;
    case 'doc':
    case 'folder-index':
    case 'folder':
    case 'asset':
    case 'skills':
    case 'large-file':
    case 'missing':
      return null;
  }
}

function focusedPropertyField(): HTMLElement | null {
  const field = deepActiveElement();
  return field?.closest('[data-property-place]') ? field : null;
}

function paneRoute(pane: EditorPaneState, studioPaths: ReadonlySet<string>): string {
  return pane.activeNewTabId === null && pane.activeTabId !== null
    ? hashFromTabId(pane.activeTabId, studioPaths)
    : '';
}

function isFocusedVisibleTarget(pane: EditorPaneState, target: ResolvedNavigationTarget): boolean {
  return (
    tabIdForNavigationTarget(target) === pane.activeTabId &&
    pane.activeTarget?.kind === target.kind &&
    pane.activeTarget.target === target.target &&
    documentViewOfTarget(pane.activeTarget) === documentViewOfTarget(target) &&
    selectedPathForNavigationTarget(pane.activeTarget) === selectedPathForNavigationTarget(target)
  );
}

function sameSnapshot(a: Snapshot, b: Snapshot): boolean {
  if (a === b) return true;
  if (
    a.activePath !== b.activePath ||
    a.activeProvider !== b.activeProvider ||
    a.serverRestartRecovery !== b.serverRestartRecovery ||
    a.poolEntries.length !== b.poolEntries.length
  ) {
    return false;
  }
  return a.poolEntries.every((entry, index) => {
    const other = b.poolEntries[index];
    return (
      entry.documentPath === other.documentPath &&
      entry.provider === other.provider &&
      entry.poolEventId === other.poolEventId &&
      entry.collaborationError === other.collaborationError
    );
  });
}

function takeSnapshot(p: ProviderPool): Snapshot {
  const active = p.getActive();
  const poolEntries: PoolEntrySnapshot[] = [];
  for (const entry of p.editorEntries.values()) {
    poolEntries.push({
      documentPath: entry.documentPath,
      provider: entry.provider,
      lastAccessedAt: entry.lastAccessedAt,
      poolEventId: entry.poolEventId,
      collaborationError: entry.collaborationError,
    });
  }
  poolEntries.sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
  return {
    activePath: p.getActivePath(),
    activeProvider: active?.provider ?? null,
    serverRestartRecovery: p.getServerRestartRecoveryState(),
    poolEntries,
  };
}

function readOnlyWorkspace(documentPath: string): EditorWorkspaceState {
  const workspace = hydrateRestoredWorkspace(parseEditorTabSessionState(null));
  const tabId = docTabId(documentPath);
  return {
    ...workspace,
    panes: workspace.panes.map((pane) => ({
      ...pane,
      openTabs: [tabId],
      activeTabId: tabId,
      activeNewTabId: null,
      activeTarget: { kind: 'doc', target: documentPath, documentPath },
    })),
  };
}

interface ListedEditCarry {
  address: string;
  key: string;
  documentPath: string;
  to: string;
}

interface RetainedAssetTab {
  readonly assetPath: string;
  readonly isSameUnkeyedMount: () => boolean;
  missingFromListing: boolean;
}

export function DocumentProvider({
  children,
  readOnlyDocument,
}: {
  children: ReactNode;
  readOnlyDocument?: ReadOnlyDocument;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>(EMPTY_SNAPSHOT);
  const [{ keyed, sidebarActivation, fileTreeOpenFocus }, setWorkspaceCommit] = useState<{
    keyed: KeyedWorkspace;
    sidebarActivation: SidebarActivationKind;
    fileTreeOpenFocus: FileTreeOpenFocus | null;
  }>(() => ({
    keyed:
      readOnlyDocument === undefined
        ? readInitialEditorWorkspace()
        : keyWorkspace(readOnlyWorkspace(readOnlyDocument.documentPath), new Map()),
    sidebarActivation: 'automatic',
    fileTreeOpenFocus: null,
  }));
  const workspace = addressedWorkspace(keyed);
  const [openingTabId, setOpeningTabId] = useState(() => {
    if (readOnlyDocument !== undefined) return null;
    const route = currentRoute();
    if (threadIdFromHash(route) !== null) return route;
    const index = currentDocumentIndex();
    const path = docPathFromHash(route);
    if (path === null) return tabIdFromHash(route, index);
    return index.authoritative ? pageNameAtAddress(route, index) : docTabId(path);
  });
  const openingTabIdRef = useRef(openingTabId);
  const keyedRef = useRef(keyed);
  const savedKeysRef = useRef(keyed.items.byAddress);
  const keysRef = useRef(keyed.items.byAddress);
  const listingRef = useRef<TabItems | undefined>(undefined);
  const retainedAssetTabsRef = useRef(new Set<RetainedAssetTab>());
  const retiredListingKeysRef = useRef(new Map<string, string>());
  const unconfirmedTabsRef = useRef(new Map<string, string | null>());
  const carryingTabKeysRef = useRef(new Set<string>());
  const explainDeletionRef = useRef(new Map<string, () => void>());
  const workspaceRef = useRef(workspace);
  const fileTreeOpenFocusRef = useRef<FileTreeOpenFocus | null>(null);
  useEffect(() => () => fileTreeOpenFocusRef.current?.cancel(), []);
  const navigationSeqRef = useRef(0);
  const pendingSidebarOpen = useRef<{
    key: string;
    address: string;
    target: ResolvedNavigationTarget;
    options: OpenTargetTransitionOptions;
    paneId: EditorPaneId | undefined;
    existingTabBehavior: ExistingTabOpenBehavior;
    sequence: number;
    outdatedListing: TabItems | undefined | null;
    pageWasOpen?: true;
  } | null>(null);
  const clickOnOpenTab = useRef<{
    pending: NonNullable<typeof pendingSidebarOpen.current>;
    owedAttempt: number;
  } | null>(null);
  const [visibleTabIdsByPane, setVisibleTabIdsByPane] = useState(
    () => new Map(workspace.panes.map((pane) => [pane.id, [...pane.openTabs, ...pane.newTabIds]])),
  );
  const visibleTabIdsByPaneRef = useRef(visibleTabIdsByPane);
  const syncedPageExtensionsRef = useRef<ReadonlyMap<string, string>>(new Map());
  const openedDocumentKindsRef = useRef(new Map<string, OpenedDocumentKind>());
  const [persistedTextTabIds, setPersistedTextTabIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const studioPathsRef = useRef(new Set<string>());
  const [persistedStudioTabIds, setPersistedStudioTabIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const currentPane = focusedPane(workspace);
  const openTabs = flattenWorkspaceTabs(workspace);
  const pinnedTabIds = flattenWorkspacePinnedTabs(workspace);
  const visibleTabIds = reconcileVisibleTabOrder(
    visibleTabIdsByPane.get(currentPane.id) ?? [],
    currentPane.openTabs,
    currentPane.newTabIds,
  );
  const [tabSessionLoaded, setTabSessionLoaded] = useState(readOnlyDocument !== undefined);
  const nextNewTabOrdinalRef = useRef(1);
  const tabOpenerByPaneRef = useRef(new Map<EditorPaneId, TabOpener>());
  const nextPaneOrdinalRef = useRef(1);
  const recentlyClosedTabsRef = useRef<RecentlyClosedEditorTab[]>([]);
  const removalReconcilerRef = useRef<ClientRemovalReconciler | null>(null);
  const tabSessionUserClosedRef = useRef(false);
  const restoreOutcomeRef = useRef<TabSessionRestoreOutcome>('unread');
  const restoredActiveDocumentRef = useRef<{ documentPath: string; path: DocumentPath } | null>(
    null,
  );
  const documentsListedRef = useRef(false);
  const [systemProvider, setSystemProvider] = useState<HocuspocusProvider | null>(null);
  const {
    collabUrl: networkCollabUrl,
    terminal: collabTerminal,
    lastError: collabLastError,
    retry: retryCollab,
  } = useCollabUrl(readOnlyDocument === undefined);
  const collabUrl =
    readOnlyDocument === undefined ? networkCollabUrl : readOnlyDocument.collaborationUrl;
  const [brainSession, setBrainSession] = useState<{
    url: string;
    principalId: string | undefined;
    session: CollaborationSession;
    pool: ProviderPool;
  } | null>(null);
  const brainPoolRef = useRef<ProviderPool | null>(null);
  const browserPrincipalId = readOnlyDocument?.principal.id ?? getBrowserBrainPrincipal()?.id;
  const localBrainId = useCollaborationBrainId(readOnlyDocument !== undefined);
  const collaborationSession = brainSession?.session ?? null;
  const providerPool = brainSession?.pool ?? null;
  const readOnlyName = readOnlyDocument?.documentPath;
  const readOnlyExt = readOnlyDocument?.docExt;
  const readOnlyPrincipal = readOnlyDocument?.principal;
  const readOnlyDisconnected = readOnlyDocument?.onDisconnected;
  const readOnlyRejected = readOnlyDocument?.onRejected;
  const readOnlyRenameRedirect = readOnlyDocument?.onRenameRedirect;
  useEffect(() => {
    const readOnlyDocument =
      readOnlyName === undefined ||
      readOnlyExt === undefined ||
      readOnlyRejected === undefined ||
      readOnlyRenameRedirect === undefined ||
      readOnlyDisconnected === undefined ||
      readOnlyPrincipal === undefined ||
      collabUrl === null
        ? undefined
        : {
            documentPath: readOnlyName,
            docExt: readOnlyExt,
            collaborationUrl: collabUrl,
            principal: readOnlyPrincipal,
            onRejected: readOnlyRejected,
            onRenameRedirect: readOnlyRenameRedirect,
            onDisconnected: readOnlyDisconnected,
          };
    if (collabUrl === null) return;
    const fileRelay =
      readOnlyDocument !== undefined && window.okDesktop !== undefined
        ? clients().thisComputer?.relayedCollaborationSocket
        : undefined;
    const session = new CollaborationSession(collabUrl, getCollaborationLifecycle(), {
      localBrainId,
      ...(fileRelay === undefined ? {} : { websocket: { WebSocketPolyfill: fileRelay } }),
      tabIdentity:
        browserPrincipalId === undefined
          ? undefined
          : { principalId: browserPrincipalId, tabSessionId },
    });
    const onFileClose = ({ event }: { event?: { code?: number; reason?: string } }) => {
      if (readOnlyDocument === undefined) return;
      if (
        event?.code === 1008 &&
        event.reason !== COLLABORATION_CLOSE_REASON.authenticationRefresh &&
        event.reason !== COLLABORATION_CLOSE_REASON.authorizationChanged
      )
        readOnlyDocument.onRejected('policy-close');
      else readOnlyDocument.onDisconnected();
    };
    if (readOnlyDocument !== undefined) session.websocket.on('close', onFileClose);
    const unbindIdentity = bindCollaborationIdentity(
      session,
      window.okDesktop,
      readOnlyDocument === undefined ? 'project' : 'file',
    );
    const unwatchRefusals =
      getBrowserBrainId() !== null && readOnlyDocument === undefined
        ? watchBrainCollaborationRefusals(session.websocket)
        : undefined;
    const currentPool =
      readOnlyDocument === undefined
        ? createBrainProviderPool(session)
        : new ProviderPool(1, { session, readOnlyDocument });
    const unsubscribeEviction = subscribePoolEviction(currentPool);
    brainPoolRef.current = currentPool;
    setBrainSession({
      url: collabUrl,
      principalId: browserPrincipalId,
      session,
      pool: currentPool,
    });
    return () => {
      unwatchRefusals?.();
      unbindIdentity();
      session.websocket.off('close', onFileClose);
      session.dispose();
      currentPool.dispose();
      unsubscribeEviction();
      if (brainPoolRef.current === currentPool) brainPoolRef.current = null;
      setBrainSession((current) => (current?.session === session ? null : current));
    };
  }, [
    collabUrl,
    browserPrincipalId,
    localBrainId,
    readOnlyName,
    readOnlyExt,
    readOnlyRejected,
    readOnlyRenameRedirect,
    readOnlyPrincipal,
    readOnlyDisconnected,
  ]);
  function currentPool(): ProviderPool {
    const currentPool = brainPoolRef.current;
    if (!currentPool) throw new Error('Brain collaboration session is not ready');
    return currentPool;
  }

  function createPaneId(): EditorPaneId {
    let paneId = '';
    do {
      paneId = `pane-${nextPaneOrdinalRef.current}`;
      nextPaneOrdinalRef.current += 1;
    } while (workspaceRef.current.panes.some((pane) => pane.id === paneId));
    return paneId;
  }

  function finishOpeningTab() {
    if (openingTabIdRef.current === null) return;
    openingTabIdRef.current = null;
    setOpeningTabId(null);
  }

  function focusedVisiblePane() {
    return focusedPane(
      workspaceWithResolvedTargets(
        whileOpeningTab(
          projectVisibleEditorWorkspace(workspaceRef.current, visibleTabIdsByPaneRef.current),
          openingTabIdRef.current,
        ),
        studioPathsRef.current,
      ),
    );
  }

  function syncPoolToWorkspace(
    nextWorkspace: EditorWorkspaceState,
    updateHash = false,
    hashWrite: RenamedTabRouteWrite = 'push',
  ) {
    const p = collabUrl === null ? null : currentPool();
    publishOpenPaths(documentPathsForTabs(flattenWorkspaceTabs(nextWorkspace)));
    const visible = whileOpeningTab(nextWorkspace, openingTabIdRef.current);
    const focused = focusedPane(visible);
    if (p !== null) {
      const visiblePaths = visibleProviderPaths(visible);
      p.setVisiblePaths(visiblePaths);
      const openPageOfTab = (documentPath: string) =>
        p.open(documentPath, false, listedDocumentId(keyedRef.current.items, documentPath));
      for (const documentPath of visiblePaths) openPageOfTab(documentPath);

      const documentPath = providerPathForPane(focused);
      if (documentPath && openPageOfTab(documentPath)) p.setActive(documentPath);
      else p.clearActive();
    }
    if (!updateHash) return;
    const write = hashWrite === 'replace' ? replaceWorkspaceHash : navigateToWorkspaceHash;
    write(paneRoute(focused, studioPathsRef.current));
  }

  function isSameWorkspace(left: EditorWorkspaceState, right: EditorWorkspaceState): boolean {
    if (left.focusedPaneId !== right.focusedPaneId || left.panes.length !== right.panes.length) {
      return false;
    }
    return left.panes.every((pane, index) => {
      const other = right.panes[index];
      return (
        other !== undefined &&
        pane.id === other.id &&
        pane.activeTabId === other.activeTabId &&
        pane.activeNewTabId === other.activeNewTabId &&
        pane.previewTabId === other.previewTabId &&
        Math.abs(pane.size - other.size) < 1e-9 &&
        sameNavigationTarget(pane.activeTarget, other.activeTarget) &&
        pane.openTabs.join('\0') === other.openTabs.join('\0') &&
        pane.pinnedTabIds.join('\0') === other.pinnedTabIds.join('\0') &&
        pane.newTabIds.join('\0') === other.newTabIds.join('\0')
      );
    });
  }

  function recordedDocumentKind(documentPath: string): OpenedDocumentKind | undefined {
    const extension = syncedPageExtensionsRef.current.get(documentPath);
    return (
      openedDocumentKindsRef.current.get(documentPath) ??
      (extension === undefined ? undefined : openedDocumentKind(documentPath, extension))
    );
  }

  function refreshPersistedTextTabIds(nextWorkspace: EditorWorkspaceState) {
    const textTabIds = new Set(
      flattenWorkspaceTabs(nextWorkspace).filter((tabId) => {
        const tab = parseEditorTabId(tabId);
        return tab.kind === 'doc' && recordedDocumentKind(tab.documentPath) === 'text';
      }),
    );
    setPersistedTextTabIds((current) =>
      current.size === textTabIds.size && [...textTabIds].every((tabId) => current.has(tabId))
        ? current
        : textTabIds,
    );
  }

  function recordDocumentView(target: ResolvedNavigationTarget) {
    if (target.kind !== 'doc') return;
    if (target.view === 'studio') studioPathsRef.current.add(target.documentPath);
    else studioPathsRef.current.delete(target.documentPath);
  }

  function pruneStudioViews(nextWorkspace: EditorWorkspaceState) {
    const openPaths = documentPathsForTabs(flattenWorkspaceTabs(nextWorkspace));
    for (const documentPath of studioPathsRef.current) {
      if (!openPaths.has(documentPath) || parseBrainSkillContentPath(documentPath) === null) {
        studioPathsRef.current.delete(documentPath);
      }
    }
    publishStudioPaths(studioPathsRef.current);
    const studioTabIds = new Set([...studioPathsRef.current].map(docTabId));
    setPersistedStudioTabIds((current) =>
      current.size === studioTabIds.size && [...studioTabIds].every((tabId) => current.has(tabId))
        ? current
        : studioTabIds,
    );
  }

  function carryStudioViews(remap: (tabId: string) => string | null) {
    const carried = new Set<string>();
    const studioTabs = [
      ...[...studioPathsRef.current].map(docTabId),
      ...flattenWorkspaceTabs(workspaceRef.current).filter(isGlobalSkillRootTab),
    ];
    for (const tabId of studioTabs) {
      const mapped = remap(tabId);
      if (mapped === null) continue;
      const next = parseEditorTabId(mapped);
      if (next.kind === 'doc') carried.add(next.documentPath);
    }
    studioPathsRef.current = carried;
  }

  function awaitsCreate(address: string): boolean {
    return brainPoolRef.current?.documentPathsAwaitingCreate().includes(address) === true;
  }

  function listedTabKey(address: string) {
    const key = listingRef.current?.byAddress.get(address);
    if (key === undefined || key === retiredListingKeysRef.current.get(address)) return undefined;
    return awaitsCreate(address) ? undefined : key;
  }

  function noteOpenedPages(pool: ProviderPool) {
    for (const [address, openedKey] of unconfirmedTabsRef.current) {
      const documentPath = documentPathForTabId(address);
      if (openedKey !== null || documentPath === null) continue;
      const openedId = pool.openedDocumentId(documentPath);
      if (openedId === null) continue;
      const key = tabItemKey(address, openedId);
      if (keysRef.current.get(address) === key) unconfirmedTabsRef.current.delete(address);
      else unconfirmedTabsRef.current.set(address, key);
    }
  }

  function confirmTabs(listing: TabItems, newListing: boolean): ReadonlyMap<string, string> {
    const corrected = new Map<string, string>();
    for (const [address, openedKey] of unconfirmedTabsRef.current) {
      const isOpen = keyedRef.current.mountKeys.has(address);
      if (isOpen && openedKey !== null && !listing.byKey.has(openedKey)) continue;
      const documentPath = documentPathForTabId(address);
      const hasEditor =
        documentPath !== null && brainPoolRef.current?.entries.has(documentPath) === true;
      if (!isOpen || openedKey !== null || (newListing && !hasEditor))
        unconfirmedTabsRef.current.delete(address);
      const key = keysRef.current.get(address);
      const confirmed = openedKey ?? listedTabKey(address);
      if (key !== undefined && confirmed !== undefined && confirmed !== key)
        corrected.set(address, confirmed);
    }
    if (corrected.size === 0) return corrected;
    const { byAddress, byKey } = keyedRef.current.items;
    const keyed = keyWorkspace(
      workspaceRef.current,
      new Map([...keysRef.current, ...corrected]),
      listedTabKey,
      {
        ...keyedRef.current,
        items: {
          byAddress: new Map([...byAddress].filter(([address]) => !corrected.has(address))),
          byKey: new Map([...byKey].filter(([, address]) => !corrected.has(address))),
        },
      },
    );
    keyedRef.current = keyed;
    keysRef.current = keyed.items.byAddress;
    setWorkspaceCommit((current) => ({ ...current, keyed }));
    return corrected;
  }

  function openPageThatTookTheName(listing: TabItems) {
    const click = clickOnOpenTab.current;
    const attempt = pageListRefreshInFlightAttempt();
    if (click === null || (attempt !== null && attempt < click.owedAttempt)) return;
    clickOnOpenTab.current = null;
    const { address, key, sequence } = click.pending;
    const isOtherPage = listing.byAddress.has(address) && listing.byAddress.get(address) !== key;
    if (isOtherPage && sequence === navigationSeqRef.current)
      pendingSidebarOpen.current = click.pending;
  }

  function retireListedKey(address: string, key: string) {
    if (listingRef.current?.byAddress.get(address) === key)
      retiredListingKeysRef.current.set(address, key);
  }

  function retireOtherListedKey(documentPath: string, createdDocumentId: string) {
    const address = docTabId(documentPath);
    const key = listingRef.current?.byAddress.get(address);
    if (key !== undefined && key !== tabItemKey(address, createdDocumentId))
      retireListedKey(address, key);
  }

  function commitWorkspace(
    nextWorkspace: EditorWorkspaceState,
    updateHash = false,
    hashWrite: RenamedTabRouteWrite = 'push',
    activation: SidebarActivationKind | 'visit' = 'deliberate',
    fileTreeOpen?: { row: HTMLElement; documentPath: string; tabId: string },
  ) {
    if (updateHash) navigationSeqRef.current += 1;
    const normalizedTabs = normalizeEditorWorkspace(nextWorkspace);
    pruneStudioViews(normalizedTabs);
    const normalized = workspaceWithResolvedTargets(normalizedTabs, studioPathsRef.current);
    const nextPane = focusedPane(normalized);
    const opening = openingTabIdRef.current;
    const opened = matchesOpeningTab(nextPane, opening);
    const cameByAddress = opening !== null && opened;
    const target = nextPane.activeTarget;
    if (
      (activation === 'visit' || cameByAddress) &&
      (target?.kind === 'doc' || target?.kind === 'large-file')
    ) {
      rememberNavigation({ kind: 'file', path: target.documentPath });
    }
    if (updateHash || opened) finishOpeningTab();
    refreshPersistedTextTabIds(normalized);
    if (
      keysRef.current === keyedRef.current.items.byAddress &&
      isSameWorkspace(workspaceRef.current, normalized)
    ) {
      syncPoolToWorkspace(workspaceRef.current, updateHash, hashWrite);
      return;
    }
    const previousPane = focusedPane(workspaceRef.current);
    const activeTabChanged =
      previousPane.id !== nextPane.id ||
      previousPane.activeTabId !== nextPane.activeTabId ||
      previousPane.activeNewTabId !== nextPane.activeNewTabId;
    if (activeTabChanged) {
      leavePage(providerPathForPane(previousPane));
      fileTreeOpenFocusRef.current?.cancel();
      fileTreeOpenFocusRef.current =
        fileTreeOpen && nextPane.activeTabId === fileTreeOpen.tabId
          ? captureFileTreeOpenFocus(fileTreeOpen.row, fileTreeOpen.documentPath, nextPane.id)
          : null;
    }
    const nextFileTreeOpenFocus = fileTreeOpenFocusRef.current;
    tabOpenerByPaneRef.current = trackTabOpeners(
      workspaceRef.current,
      normalized,
      tabOpenerByPaneRef.current,
    );
    workspaceRef.current = normalized;
    const paneIds = new Set(normalized.panes.map((pane) => pane.id));
    for (const paneId of visibleTabIdsByPaneRef.current.keys()) {
      if (!paneIds.has(paneId)) visibleTabIdsByPaneRef.current.delete(paneId);
    }
    for (const pane of normalized.panes) {
      visibleTabIdsByPaneRef.current.set(
        pane.id,
        reconcileVisibleTabOrder(
          visibleTabIdsByPaneRef.current.get(pane.id) ?? [],
          pane.openTabs,
          pane.newTabIds,
        ),
      );
    }
    setVisibleTabIdsByPane(new Map(visibleTabIdsByPaneRef.current));
    const nextKeyed = keyWorkspace(normalized, keysRef.current, listedTabKey, keyedRef.current);
    keyedRef.current = nextKeyed;
    keysRef.current = nextKeyed.items.byAddress;
    const sidebar = activation === 'visit' ? 'deliberate' : activation;
    setWorkspaceCommit((current) => ({
      keyed: nextKeyed,
      sidebarActivation: activeTabChanged ? sidebar : current.sidebarActivation,
      fileTreeOpenFocus: nextFileTreeOpenFocus,
    }));
    syncPoolToWorkspace(normalized, updateHash, hashWrite);
  }

  function dropListedTabKey(documentPath: string) {
    const keys = new Map(keysRef.current);
    if (!keys.delete(docTabId(documentPath))) return;
    keysRef.current = keys;
    commitWorkspace(workspaceRef.current);
  }

  function updatePaneState(
    paneId: EditorPaneId,
    update: (pane: EditorPaneState) => EditorPaneState,
    options: {
      focus?: boolean;
      updateHash?: boolean;
      sidebarActivation?: SidebarActivationKind;
    } = {},
  ) {
    const current = workspaceRef.current;
    if (!current.panes.some((pane) => pane.id === paneId)) return;
    const updatedWorkspace = updateEditorPane(current, paneId, update);
    const next = options.focus ? { ...updatedWorkspace, focusedPaneId: paneId } : updatedWorkspace;
    commitWorkspace(next, options.updateHash, 'push', options.sidebarActivation);
  }

  const unresolvedAddress = useUnresolvedPageAddress();
  const showSavedTabsAgain = useEffectEvent(() => {
    if (openingTabIdRef.current === null) return;
    finishOpeningTab();
    syncPoolToWorkspace(workspaceRef.current);
  });
  useEffect(() => {
    if (unresolvedAddress !== null) showSavedTabsAgain();
  }, [unresolvedAddress]);

  const surfaceWorkspace = workspaceWithResolvedTargets(
    whileOpeningTab(projectVisibleEditorWorkspace(workspace, visibleTabIdsByPane), openingTabId),
    persistedStudioTabIds,
  );
  const surfacePane = focusedPane(surfaceWorkspace);
  const committedPane = focusedPane(workspace);
  const isAutomaticSidebarActivation =
    sidebarActivation === 'automatic' &&
    surfacePane.id === committedPane.id &&
    surfacePane.activeTabId === committedPane.activeTabId &&
    surfacePane.activeNewTabId === committedPane.activeNewTabId;

  // biome-ignore lint/correctness/useExhaustiveDependencies: workspace mutations read the live ref; collaboration readiness and load state are the restore triggers.
  useEffect(() => {
    if (collabUrl === null || tabSessionLoaded) return;
    if (shouldSuppressTabSessionRestore()) {
      resetTabSessionRestoreSuppression();
      showTabSessionRestoreRecoveryNotice();
      restoreOutcomeRef.current = 'suppressed';
      setTabSessionLoaded(true);
      return;
    }
    let cancelled = false;
    const loaded = Promise.resolve(loadTabSession(currentTabSessionItem(brainStorageScope())));

    loaded
      .then((raw) => {
        if (cancelled) return;
        if (!raw) {
          restoreOutcomeRef.current = 'suppressed';
          return;
        }
        restoreOutcomeRef.current = 'applied';
        const state = addressedSession(raw);
        const restoredActiveTabId =
          state.panes.find((pane) => pane.id === state.focusedPaneId)?.activeTabId ?? null;
        const restoredActivePath =
          restoredActiveTabId === null ? null : documentPathForTabId(restoredActiveTabId);
        restoredActiveDocumentRef.current =
          documentsListedRef.current ||
          restoredActivePath === null ||
          state.activeDocumentPath === undefined
            ? null
            : { documentPath: restoredActivePath, path: state.activeDocumentPath };
        if (tabSessionUserClosedRef.current) return;
        const currentWorkspace = workspaceRef.current;
        let nextWorkspace = hydrateRestoredWorkspace({
          panes: state.panes,
          focusedPaneId: state.focusedPaneId,
        });
        for (const pane of state.panes) {
          for (const tabId of restoredTabIds(pane.studioTabIds ?? [])) {
            const tab = parseEditorTabId(tabId);
            if (tab.kind === 'doc') studioPathsRef.current.add(tab.documentPath);
          }
        }
        const restoredFocusedPaneId = nextWorkspace.focusedPaneId;

        for (const current of currentWorkspace.panes) {
          for (const tabId of current.openTabs) {
            const owner = findPaneOwningTab(nextWorkspace, tabId);
            if (owner) {
              if (!owner.openTabs.includes(tabId)) {
                nextWorkspace = updateEditorPane(nextWorkspace, owner.id, (pane) => ({
                  ...pane,
                  openTabs: [...pane.openTabs, tabId],
                  pinnedTabIds: current.pinnedTabIds.includes(tabId)
                    ? [...pane.pinnedTabIds, tabId]
                    : pane.pinnedTabIds,
                }));
                continue;
              }
              if (current.pinnedTabIds.includes(tabId) && !owner.pinnedTabIds.includes(tabId)) {
                nextWorkspace = updateEditorPane(nextWorkspace, owner.id, (pane) => ({
                  ...pane,
                  pinnedTabIds: [...pane.pinnedTabIds, tabId],
                }));
              }
              continue;
            }
            nextWorkspace = updateEditorPane(nextWorkspace, restoredFocusedPaneId, (pane) => ({
              ...pane,
              openTabs: [...pane.openTabs, tabId],
              pinnedTabIds: current.pinnedTabIds.includes(tabId)
                ? [...pane.pinnedTabIds, tabId]
                : pane.pinnedTabIds,
            }));
          }
        }

        const currentFocused = focusedPane(currentWorkspace);
        if (currentFocused.newTabIds.length > 0) {
          nextWorkspace = updateEditorPane(nextWorkspace, restoredFocusedPaneId, (pane) => ({
            ...pane,
            newTabIds: [...new Set([...pane.newTabIds, ...currentFocused.newTabIds])],
            activeNewTabId: currentFocused.activeNewTabId,
            activeTabId: currentFocused.activeNewTabId ? null : pane.activeTabId,
            activeTarget: currentFocused.activeNewTabId ? null : pane.activeTarget,
          }));
        }
        nextWorkspace = preserveLivePreviewTabs(nextWorkspace, currentWorkspace, state);
        const hash = currentRoute();
        const hashTabId = tabIdFromHash(hash, currentDocumentIndex());
        const hashOwner = hashTabId ? findPaneOwningTab(nextWorkspace, hashTabId) : null;
        if (hashOwner && hashTabId && currentFocused.activeNewTabId === null) {
          const currentOwner = findPaneOwningTab(currentWorkspace, hashTabId);
          const currentTarget =
            currentOwner?.activeTabId === hashTabId ? currentOwner.activeTarget : null;
          nextWorkspace = {
            ...updateEditorPane(nextWorkspace, hashOwner.id, (pane) =>
              paneWithResolvedTarget(
                {
                  ...pane,
                  activeTabId: hashTabId,
                  activeNewTabId: null,
                  activeTarget: currentTarget,
                },
                studioPathsRef.current,
              ),
            ),
            focusedPaneId: hashOwner.id,
          };
        }
        const restoredActive = focusedPane(nextWorkspace).activeTabId;
        const shouldRestoreActive =
          restoredActive !== null &&
          addressFollowsTab(restoredActive, hash, studioPathsRef.current);
        nextWorkspace = workspaceWithResolvedTargets(
          normalizeEditorWorkspace(nextWorkspace),
          studioPathsRef.current,
        );
        for (const pane of nextWorkspace.panes) {
          visibleTabIdsByPaneRef.current.set(pane.id, [...pane.openTabs, ...pane.newTabIds]);
        }
        const restoredOpenTabIds = new Set(flattenWorkspaceTabs(nextWorkspace));
        for (const pane of state.panes) {
          for (const tabId of restoredTabIds(pane.textTabIds ?? [])) {
            const tab = parseEditorTabId(tabId);
            if (tab.kind !== 'doc' || !restoredOpenTabIds.has(tabId)) continue;
            openedDocumentKindsRef.current.set(tab.documentPath, 'text');
          }
        }
        recordAutomaticDocumentSelection(() =>
          commitWorkspace(nextWorkspace, shouldRestoreActive, 'push', 'automatic'),
        );
      })
      .catch((err: unknown) => {
        console.error('[editor-tabs] failed to restore tab session:', err);
      })
      .finally(() => {
        if (!cancelled) setTabSessionLoaded(true);
      });

    return () => {
      cancelled = true;
    };
  }, [collabUrl, tabSessionLoaded]);

  const documentIndex = useSyncExternalStore(
    subscribeDocumentIndex,
    currentDocumentIndex,
    currentDocumentIndex,
  );
  const previouslyListedOpenPaths = useRef(new Set<DocumentPath>());
  useEffect(() => {
    for (const tabId of flattenWorkspaceTabs(workspace)) {
      const documentPath = documentPathForTabId(tabId);
      const path = documentPath === null ? undefined : documentIndex.listedPath(documentPath);
      if (path !== undefined) previouslyListedOpenPaths.current.add(path);
    }
  }, [documentIndex, workspace]);
  useEffect(() => {
    if (!documentIndex.authoritative) return;
    documentsListedRef.current = true;
    restoredActiveDocumentRef.current = null;
  }, [documentIndex]);
  useEffect(() => {
    if (!tabSessionLoaded || readOnlyDocument !== undefined) return;
    if (!shouldPersistTabSession(restoreOutcomeRef.current, openTabs.length)) return;
    const restoredActiveDocument = restoredActiveDocumentRef.current;
    const saveLast = writeEditorTabSession(
      currentTabSessionItem(brainStorageScope()),
      createEditorTabSessionState(
        keyed.workspace,
        {
          text: persistedTextTabIds,
          studio: persistedStudioTabIds,
        },
        undefined,
        (documentPath) =>
          documentIndex.listedPath(documentPath) ??
          (!documentIndex.authoritative && restoredActiveDocument?.documentPath === documentPath
            ? restoredActiveDocument.path
            : undefined),
        keyed.items,
      ),
    );
    if (!saveLast) return;
    window.addEventListener('pagehide', saveLast);
    return () => window.removeEventListener('pagehide', saveLast);
  }, [
    documentIndex,
    openTabs.length,
    tabSessionLoaded,
    keyed,
    readOnlyDocument,
    persistedTextTabIds,
    persistedStudioTabIds,
  ]);

  function markTabSessionClosedDuringRestore() {
    if (!tabSessionLoaded) tabSessionUserClosedRef.current = true;
  }

  function arrivedChangeActivation(): SidebarActivationKind {
    const activeTabId = focusedPane(workspaceRef.current).activeTabId;
    if (activeTabId === null) return 'automatic';
    const tab = parseEditorTabId(activeTabId);
    const place: PendingTreeRemoval | null =
      tab.kind === 'doc'
        ? { kind: 'file', path: tab.documentPath }
        : tab.kind === 'folder'
          ? { kind: 'folder', path: tab.folderPath }
          : tab.kind === 'asset'
            ? { kind: 'asset', path: tab.assetPath }
            : null;
    if (place === null) return 'automatic';
    const treePath = place.kind === 'folder' ? `${place.path}/` : place.path;
    const onItsRow = deepActiveElement()?.dataset.itemPath === treePath;
    const startedHere = isExplicitRenameOf(place.path) || trashesTouching([place]) !== null;
    return onItsRow || startedHere ? 'deliberate' : 'automatic';
  }

  function remapTabsForRename(
    renamed: readonly RenamedDocMapping[],
    renamedFolders: readonly { fromPath: string; toPath: string }[],
    renamedAssets: readonly { fromPath: string; toPath: string }[],
    routeWrite: RenamedTabRouteWrite,
    sidebarActivation: SidebarActivationKind,
  ) {
    markTabSessionClosedDuringRestore();
    const renameTabId = (tabId: string) =>
      remapOpenTabs([tabId], renamed, renamedFolders, renamedAssets)[0] ?? null;
    for (const [paneId, order] of visibleTabIdsByPaneRef.current) {
      visibleTabIdsByPaneRef.current.set(
        paneId,
        remapOpenTabs(order, renamed, renamedFolders, renamedAssets),
      );
    }
    const focusedTabId = focusedPane(workspaceRef.current).activeTabId;
    const focusedTabRenamed = focusedTabId !== null && renameTabId(focusedTabId) !== focusedTabId;
    commitTabRemap(
      renameTabId,
      { preservePreview: renamedFolders.length > 0, sidebarActivation },
      focusedTabRenamed ? routeWrite : 'push',
    );
  }

  function remapTabIds(remap: (tabId: string) => string | null, options?: RemapTabOptions) {
    markTabSessionClosedDuringRestore();
    for (const [paneId, order] of visibleTabIdsByPaneRef.current) {
      visibleTabIdsByPaneRef.current.set(paneId, [
        ...new Set(order.flatMap((tabId) => remap(tabId) ?? [])),
      ]);
    }
    commitTabRemap(remap, options, options?.routeWrite ?? 'push');
  }

  function carryOpenedDocumentKinds(remap: (tabId: string) => string | null) {
    const carried = new Map<string, OpenedDocumentKind>();
    for (const tabId of flattenWorkspaceTabs(workspaceRef.current)) {
      const tab = parseEditorTabId(tabId);
      if (tab.kind !== 'doc') continue;
      const kind = recordedDocumentKind(tab.documentPath);
      const mapped = remap(tabId);
      if (kind === undefined || mapped === null) continue;
      const next = parseEditorTabId(mapped);
      if (next.kind === 'doc') carried.set(next.documentPath, kind);
    }
    openedDocumentKindsRef.current = carried;
  }

  function syncOpenedDocumentKinds(
    openTabIds: readonly string[],
    listing: {
      pageExtensions: ReadonlyMap<string, string>;
      assetPaths: ReadonlySet<string>;
      filePaths?: ReadonlySet<string>;
    },
  ): void {
    const kinds = openedDocumentKindsRef.current;
    const openedUnder = syncedPageExtensionsRef.current;
    const pagesCreatedHere = takePagesCreatedHere();
    const openPaths = documentPathsForTabs(openTabIds);
    for (const documentPath of kinds.keys())
      if (!openPaths.has(documentPath)) kinds.delete(documentPath);
    const recordFrom = (extensions: ReadonlyMap<string, string>, documentPath: string) => {
      const extension = extensions.get(documentPath);
      if (extension !== undefined)
        kinds.set(documentPath, openedDocumentKind(documentPath, extension));
    };
    for (const documentPath of openPaths) {
      if (pagesCreatedHere.has(documentPath)) kinds.set(documentPath, 'page');
      else if (!kinds.has(documentPath)) recordFrom(openedUnder, documentPath);
    }
    for (const documentPath of openPaths) {
      if (!kinds.has(documentPath)) recordFrom(listing.pageExtensions, documentPath);
    }
    syncedPageExtensionsRef.current = listing.pageExtensions;
  }

  function movedTabOfOpeningLink(
    remap: (tabId: string) => string | null,
    remapped: EditorWorkspaceState,
    route: string,
  ): RemapTabOptions['activateTab'] | null {
    const linked = openingTabIdRef.current;
    const linkedPath = linked === null ? null : documentPathForTabId(linked);
    if (
      linked === null ||
      linkedPath === null ||
      linked === focusedPane(workspaceRef.current).activeTabId ||
      !hashNamesDocument(route, linkedPath)
    )
      return null;
    const tabId = remap(linked);
    const pane = tabId === null || tabId === linked ? null : findPaneOwningTab(remapped, tabId);
    return tabId === null || pane === null ? null : { paneId: pane.id, tabId };
  }

  function commitTabRemap(
    remap: (tabId: string) => string | null,
    options: RemapTabOptions | undefined,
    routeWrite: RemappedTabRouteWrite,
  ) {
    const selectionSequence = navigationSeqRef.current;
    const previousFocusedTabId = focusedPane(workspaceRef.current).activeTabId;
    const route = currentRoute();
    const movedTabId = previousFocusedTabId === null ? null : remap(previousFocusedTabId);
    const previousFocusedPath =
      previousFocusedTabId === null ? null : documentPathForTabId(previousFocusedTabId);
    const routeAddressedFocusedTab =
      previousFocusedTabId !== null &&
      route !== '' &&
      (addressFollowsTab(previousFocusedTabId, route, studioPathsRef.current) ||
        tabIdFromHash(route, currentDocumentIndex()) === previousFocusedTabId ||
        (previousFocusedPath !== null && hashNamesDocument(route, previousFocusedPath)));
    const movedPath = movedTabId === null ? null : documentPathForTabId(movedTabId);
    if (previousFocusedPath !== null && movedPath !== null && movedPath !== previousFocusedPath)
      takeWaitingFocusAlong(previousFocusedPath, movedPath);
    const movedKeys = new Map<string, string>();
    for (const [address, key] of keysRef.current) {
      const next = remap(address);
      if (next !== address) retireListedKey(address, key);
      if (
        next !== null &&
        parseEditorTabId(next).kind === parseEditorTabId(address).kind &&
        !awaitsCreate(next)
      )
        movedKeys.set(next, key);
    }
    for (const [address, key] of movedKeys)
      if (retiredListingKeysRef.current.get(address) === key)
        retiredListingKeysRef.current.delete(address);
    keysRef.current = movedKeys;
    unconfirmedTabsRef.current = new Map(
      [...unconfirmedTabsRef.current].flatMap(([address, openedKey]) => {
        const next = remap(address);
        return next === null ? [] : [[next, openedKey]];
      }),
    );
    carryOpenedDocumentKinds(remap);
    carryStudioViews(remap);
    carrySourceLatches(remap);
    tabOpenerByPaneRef.current = remapTabOpeners(tabOpenerByPaneRef.current, remap);
    const remappedWorkspace = transitionEditorWorkspace(workspaceRef.current, {
      type: 'remap-tabs',
      remap,
      preservePreview: options?.preservePreview,
    }).workspace;
    const openRoute = options?.openRoute;
    const linkedTab =
      openRoute === undefined ? movedTabOfOpeningLink(remap, remappedWorkspace, route) : null;
    if (linkedTab) openingTabIdRef.current = linkedTab.tabId;
    const activateTab = options?.activateTab ?? linkedTab;
    let nextWorkspace = remappedWorkspace;
    if (openRoute !== undefined) {
      nextWorkspace = transitionEditorWorkspace(remappedWorkspace, {
        type: 'open-target',
        tabId: openRoute,
        target: resolvedTargetForTabId(openRoute, studioPathsRef.current),
        paneId: remappedWorkspace.focusedPaneId,
        disposition: 'permanent',
        consumeActiveNewTab: true,
      }).workspace;
    } else if (activateTab) {
      nextWorkspace = transitionEditorWorkspace(remappedWorkspace, {
        type: 'activate-tab',
        ...activateTab,
      }).workspace;
    }
    const nextFocusedTabId = focusedPane(nextWorkspace).activeTabId;
    const hashWrite =
      linkedTab !== null
        ? 'replace'
        : remappedTabHashWrite(
            routeWrite,
            routeAddressedFocusedTab &&
              (movedTabId === nextFocusedTabId ||
                (routeWrite === 'replace-or-keep' && movedTabId === null)),
          );
    if (hashWrite === 'keep')
      commitWorkspace(nextWorkspace, false, 'push', options?.sidebarActivation);
    else
      recordAutomaticDocumentSelection(() =>
        commitWorkspace(
          nextWorkspace,
          linkedTab !== null ||
            (previousFocusedTabId !== null && previousFocusedTabId !== nextFocusedTabId),
          hashWrite,
          options?.sidebarActivation,
        ),
      );
    const pending = pendingSidebarOpen.current;
    if (pending?.sequence === selectionSequence)
      pendingSidebarOpen.current = { ...pending, sequence: navigationSeqRef.current };
    openConfirmedSidebarSelection();
  }

  function tabHasKeyboard(key: string): boolean {
    for (const [address, tabKey] of keysRef.current) {
      const documentPath = tabKey === key ? documentPathForTabId(address) : null;
      if (documentPath !== null) return pageHasKeyboard(documentPath);
    }
    return false;
  }

  function openConfirmedSidebarSelection() {
    const pending = pendingSidebarOpen.current;
    const listing = listingRef.current;
    if (pending === null || listing === undefined || pending.sequence !== navigationSeqRef.current)
      return;
    if (pending.pageWasOpen && tabHasKeyboard(pending.key)) {
      pendingSidebarOpen.current = null;
      return;
    }
    const isClickedPage = listing.byKey.get(pending.key) === pending.address;
    const isFirstFreshListing =
      pending.outdatedListing !== null && pending.outdatedListing !== listing;
    if (!isClickedPage && !isFirstFreshListing) return;
    const isNameListed = !pending.options.followsItem && listing.byAddress.has(pending.address);
    const address = isNameListed ? pending.address : listing.byKey.get(pending.key);
    if (address === undefined) {
      pendingSidebarOpen.current = { ...pending, outdatedListing: null };
      return;
    }
    const holder = keysRef.current.get(address);
    if (holder !== undefined && holder !== listing.byAddress.get(address)) return;
    pendingSidebarOpen.current = null;
    openTargetWithOptions(
      address === pending.address
        ? pending.target
        : resolvedTargetForTabId(address, studioPathsRef.current),
      isClickedPage ? pending.options : { ...pending.options, itemId: undefined },
      pending.paneId,
      pending.existingTabBehavior,
      true,
    );
  }

  function closeProvidersWithoutOpenTabs(
    removedTabIds: Iterable<string>,
    nextWorkspace: EditorWorkspaceState,
  ) {
    if (collabUrl === null) return;
    const remainingPaths = documentPathsForTabs(flattenWorkspaceTabs(nextWorkspace));
    const p = currentPool();
    for (const tabId of removedTabIds) {
      const documentPath = documentPathForTabId(tabId);
      if (documentPath && !remainingPaths.has(documentPath)) p.closeTab(documentPath);
    }
  }

  function beginFollowedRenameFocus(fromPath: string, toPath: string): number | null {
    if (fromPath === providerPathForPane(focusedPane(workspaceRef.current)))
      return beginDomOwnedRenameFocus(fromPath, toPath);
    moveCreatedFileFocus(fromPath, toPath);
    return null;
  }

  function carryListedEdits(pool: ProviderPool, listed: readonly ListedEditCarry[]) {
    void (async () => {
      let carries = listed;
      while (carries.length > 0) {
        for (const { key, documentPath } of carries) {
          carryingTabKeysRef.current.add(key);
          beginFollowingRename(documentPath);
        }
        const carriedFocus = new Map<string, number | null>();
        const takeCursorAlong = ({ documentPath: fromPath, to }: ListedEditCarry) => {
          const toPath = documentPathForTabId(to);
          if (toPath === null) return;
          captureRenameSnapshots([{ fromPath, toPath }]);
          carriedFocus.set(fromPath, beginFollowedRenameFocus(fromPath, toPath));
        };
        const settled = await Promise.all(
          carries.map((carry) =>
            pool
              .renameAndClearPersistence(carry.documentPath, carry.to, () => takeCursorAlong(carry))
              .then(
                () => carry,
                (error: unknown) => {
                  console.warn(
                    JSON.stringify({
                      event: 'removal-cleanup-error',
                      kind: 'renamed',
                      fromDocumentPath: carry.documentPath,
                      toDocumentPath: carry.to,
                      message: String(error instanceof Error ? error.message : error),
                    }),
                  );
                  return pool.peek(carry.documentPath) === null ? carry : null;
                },
              ),
          ),
        );
        for (const { key, documentPath } of carries) {
          carryingTabKeysRef.current.delete(key);
          endFollowingRename(documentPath);
        }
        if (pool.isDisposed) return;
        const carried = settled.filter(
          (carry): carry is ListedEditCarry =>
            carry !== null && keysRef.current.get(carry.address) === carry.key,
        );
        for (const { documentPath } of carried) carriedFocus.delete(documentPath);
        for (const generation of carriedFocus.values()) cancelOpenPageRename(generation);
        if (carried.length === 0) return;
        const destinations = new Map(carried.map((carry) => [carry.address, carry.to]));
        remapTabIds((tab) => destinations.get(tab) ?? tab, {
          preservePreview: true,
          routeWrite: 'replace-or-keep',
          sidebarActivation: arrivedChangeActivation(),
        });
        closeProvidersWithoutOpenTabs(destinations.keys(), workspaceRef.current);
        const followUps: ListedEditCarry[] = [];
        for (const { key, to } of carried) {
          const latest = listingRef.current?.byKey.get(key);
          const documentPath = documentPathForTabId(to);
          if (
            latest !== undefined &&
            latest !== to &&
            documentPath !== null &&
            keysRef.current.get(to) === key
          )
            followUps.push({ address: to, key, documentPath, to: latest });
        }
        carries = followUps;
      }
    })();
  }

  function returnToOpener(
    paneId: EditorPaneId,
    closingTabIds: ReadonlySet<string>,
    workspaceAfterClose: EditorWorkspaceState,
  ): EditorWorkspaceState {
    const opener = tabOpenerByPaneRef.current.get(paneId);
    if (!opener || !closingTabIds.has(opener.tabId)) return workspaceAfterClose;
    const activated = transitionEditorWorkspace(workspaceAfterClose, {
      type: 'activate-tab',
      paneId,
      tabId: opener.openerTabId,
    }).workspace;
    return { ...activated, focusedPaneId: workspaceAfterClose.focusedPaneId };
  }

  const closeTabsInPaneById = (
    paneId: EditorPaneId,
    tabIds: readonly string[],
    options: CloseTabsOptions = {},
  ) => {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    const closingTabIds = new Set(
      options.force
        ? tabIds.filter((tabId) => pane.openTabs.includes(tabId))
        : filterClosableTabIds(tabIds, pane.pinnedTabIds).filter((tabId) =>
            pane.openTabs.includes(tabId),
          ),
    );
    if (closingTabIds.size === 0) return;
    markTabSessionClosedDuringRestore();
    if (!options.force) {
      for (const tabId of pane.openTabs.filter((candidate) => closingTabIds.has(candidate))) {
        recentlyClosedTabsRef.current = recordRecentlyClosedTab(
          recentlyClosedTabsRef.current,
          {
            paneId,
            tabId,
            view: documentViewOfTarget(resolvedTargetForTabId(tabId, studioPathsRef.current)),
          },
          50,
        );
      }
    }
    const wasFocused = workspaceRef.current.focusedPaneId === paneId;
    const nextWorkspace = returnToOpener(
      paneId,
      closingTabIds,
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'close-tabs',
        paneId,
        tabIds: [...closingTabIds],
      }).workspace,
    );
    closeProvidersWithoutOpenTabs(closingTabIds, nextWorkspace);
    commitWorkspace(nextWorkspace, wasFocused);
  };

  function closeTabsAcrossPanes(tabIds: readonly string[], options: CloseTabsOptions = {}) {
    const requested = new Set(tabIds.filter((tabId) => tabId.length > 0));
    for (const paneId of workspaceRef.current.panes.map((pane) => pane.id)) {
      const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
      if (!pane) continue;
      const inPane = pane.openTabs.filter((tabId) => requested.has(tabId));
      if (inPane.length > 0) closeTabsInPaneById(paneId, inPane, options);
    }
  }

  function followListOnceClosed(fromDocumentPath: string, toDocumentPath: string) {
    const from = docTabId(fromDocumentPath);
    const key = keysRef.current.get(from);
    const to = key === undefined ? undefined : listingRef.current?.byKey.get(key);
    if (to !== docTabId(toDocumentPath)) return;
    if (collabUrl === null) return;
    if (!currentPool().hasClosedForRenameTo(fromDocumentPath, toDocumentPath)) return;
    remapTabIds((tab) => (tab === from ? to : tab), {
      preservePreview: true,
      routeWrite: 'replace-or-keep',
      sidebarActivation: arrivedChangeActivation(),
    });
  }

  function createRemovalReconciler() {
    return createClientRemovalReconciler({
      captureRenameSnapshots,
      beginAuthRenameFocus: (fromDocumentPath, toDocumentPath) => {
        queueMicrotask(() => followListOnceClosed(fromDocumentPath, toDocumentPath));
        return beginFollowedRenameFocus(fromDocumentPath, toDocumentPath);
      },
      cancelRenameFocus: cancelOpenPageRename,
      getActivePoolPath: () => (collabUrl === null ? null : currentPool().getActivePath()),
      focusedPaneShows: (documentPaths) => {
        const shown = providerPathForPane(focusedPane(workspaceRef.current));
        return shown !== null && documentPaths.includes(shown);
      },
      hasPooledDocument: (documentPath) => collabUrl !== null && currentPool().has(documentPath),
      closeAndClear: async (documentPath, reason) => {
        if (collabUrl !== null)
          await currentPool().closeAndClearPersistence(documentPath, false, reason);
      },
      renameAndClear: async (...move) => {
        if (collabUrl !== null) await currentPool().renameAndClearPersistence(...move);
      },
      renamePendingDraft: async (fromDocumentPath, toDocumentPath, retarget) => {
        if (collabUrl === null) retarget();
        else await currentPool().renamePendingDraft(fromDocumentPath, toDocumentPath, retarget);
      },
      discardPendingDraft: async (documentPath) => {
        if (collabUrl !== null) await currentPool().discardPendingDraft(documentPath);
      },
      openAndActivate: (documentPath, documentId) => {
        if (collabUrl === null) return;
        const p = currentPool();
        p.open(documentPath, false, documentId);
        p.setActive(documentPath);
      },
      remapTabs: ({ renamed, renamedFolders, renamedAssets, routeWrite, sidebarActivation }) =>
        remapTabsForRename(renamed, renamedFolders, renamedAssets, routeWrite, sidebarActivation),
      closeTabs: (tabIds) => closeTabsAcrossPanes(tabIds, { force: true }),
      currentTabMountKey: (tabId) => keyedRef.current.mountKeys.get(tabId),
      arrivedChangeActivation,
      removeDocumentTab: (documentPath, sidebarActivation) => {
        const address = docTabId(documentPath);
        const key = keysRef.current.get(address);
        if (key !== undefined) retireListedKey(address, key);
        const nextWorkspace = transitionEditorWorkspace(workspaceRef.current, {
          type: 'prune-tabs',
          keep: (tabId) => documentPathForTabId(tabId) !== documentPath,
        }).workspace;
        commitWorkspace(nextWorkspace, false, 'push', sidebarActivation);
      },
      isSkillRelocating,
      clearActiveTargetForRemoval: (documentPath) => {
        const nextWorkspace = {
          ...workspaceRef.current,
          panes: workspaceRef.current.panes.map((pane) =>
            pane.activeTarget && documentPathForNavigationTarget(pane.activeTarget) === documentPath
              ? { ...pane, activeTarget: null }
              : pane,
          ),
        };
        commitWorkspace(nextWorkspace);
      },
      navigateToDocument: (documentPath) =>
        recordAutomaticDocumentSelection(() =>
          navigateToWorkspaceHash(hashFromDocTab(documentPath, studioPathsRef.current)),
        ),
      announceFollowedRename: (fromDocumentPath, toDocumentPath) => {
        toast.show({
          title: followedRenameNotice(fromDocumentPath, toDocumentPath),
          tone: 'info',
          id: toastId(FOLLOWED_RENAME_TOAST_ID),
        });
      },
      navigateHome: () => {
        const focused = focusedPane(workspaceRef.current);
        recordAutomaticDocumentSelection(() =>
          navigateToWorkspaceHash(paneRoute(focused, studioPathsRef.current)),
        );
      },
      showDocumentDeletedState: (documentPath) => {
        if (isNoteWindow()) return markNoteWindowDocDeleted(documentPath);
        if (readLocalSingleFileHost() !== null) markNoteWindowDocDeleted(documentPath);
        return false;
      },
    });
  }

  useEffect(() => {
    removalReconcilerRef.current = createRemovalReconciler();
  });

  useEffect(() => followPagesMadeDuringSetup(), []);

  const keepsPageUntilListed = useEffectEvent((pool: ProviderPool, documentPath: string) => {
    const address = docTabId(documentPath);
    const listing = listingRef.current;
    if (listing === undefined || !keysRef.current.has(address)) return false;
    const typedInto = pool.documentIdTypedInto(documentPath);
    const isConfirmed = !unconfirmedTabsRef.current.has(address);
    if (document.visibilityState === 'hidden' || pageListRefreshPending())
      return isConfirmed || typedInto !== null;
    const shownKey = isConfirmed ? keysRef.current.get(address) : undefined;
    const key = typedInto === null ? shownKey : tabItemKey(address, typedInto);
    const to = key === undefined ? undefined : listing.byKey.get(key);
    if (key === undefined || to === undefined || to === address) return false;
    unconfirmedTabsRef.current.delete(address);
    keysRef.current = new Map(keysRef.current).set(address, key);
    carryListedEdits(pool, [{ address, key, documentPath, to }]);
    return true;
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: pool wiring is scoped to the published pool; callbacks read the live workspace ref.
  useEffect(() => {
    const p = providerPool;
    if (p === null) return;

    const commitSnapshot = () => {
      setSnapshot((current) => {
        const next = takeSnapshot(p);
        return sameSnapshot(current, next) ? current : next;
      });
    };

    commitSnapshot();
    syncPoolToWorkspace(workspaceRef.current);

    p.setOnDraftChangedElsewhere((change) => {
      emitDocumentsChanged(['files']);
      requireRemovalReconciler(removalReconcilerRef.current).reconcileDraftChangedElsewhere(change);
    });

    p.setOnRenameRedirect(({ fromDocumentPath, toDocumentPath, hadOpenProvider, hadSynced }) => {
      const announce = hadSynced && !isExplicitRenameOf(fromDocumentPath);
      beginFollowingRename(fromDocumentPath);
      emitDocumentsChanged(['files']);
      void (async () => {
        let cleanupError: unknown;
        try {
          await requireRemovalReconciler(removalReconcilerRef.current).reconcileAuthRename({
            fromDocumentPath,
            toDocumentPath,
            documentId:
              p.localDocumentId(fromDocumentPath) ??
              listedDocumentId(keyedRef.current.items, fromDocumentPath),
            announce,
          });
        } catch (err) {
          cleanupError = err;
          console.warn(
            JSON.stringify({
              event: 'removal-cleanup-error',
              kind: 'renamed',
              fromDocumentPath,
              toDocumentPath,
              message: String(err instanceof Error ? err.message : err),
            }),
          );
          emitDocumentsChanged(['files']);
        }
        endFollowingRename(fromDocumentPath);
        console.info(
          JSON.stringify({
            event: 'removal.cleanup',
            kind: 'renamed',
            fromDocumentPath,
            toDocumentPath,
            hadOpenProvider,
            hadStaleIdb: !hadOpenProvider,
            source: 'auth-rejection',
            errored: cleanupError !== undefined,
          }),
        );
      })();
    });
    const deletedPaths = new Set<string>();
    const deletedConnections = new WeakSet<HocuspocusProvider>();
    const unansweredDeletions = new Set<ReadonlySet<string>>();
    const forgetDeletionsOfReopenedPages = () => {
      for (const [path, entry] of p.entries) {
        if (!entry.hasSynced || deletedConnections.has(entry.provider)) continue;
        if ([...unansweredDeletions].some((paths) => paths.has(path))) continue;
        deletedPaths.delete(path);
      }
    };
    const stopTrackingDeletes = subscribeToLocalDeletes((target, request) => {
      const isDeleted = (path: string) => {
        if (target.kind !== 'file') return removalCovers(target, { kind: 'file', path });
        const id = listedDocumentId(keyedRef.current.items, path);
        return id === undefined ? path === target.path : id === target.id;
      };
      const listed = target.kind === 'file' ? [target.path] : currentDocumentIndex().paths;
      const paths = new Set([...listed, ...p.entries.keys()].filter(isDeleted));
      const newPaths = [...paths].filter((path) => !deletedPaths.has(path));
      const newConnections = new Set<HocuspocusProvider>();
      const addOpenConnections = () => {
        for (const path of paths) {
          const provider = p.peek(path)?.provider;
          if (!provider || deletedConnections.has(provider)) continue;
          deletedConnections.add(provider);
          newConnections.add(provider);
        }
      };
      for (const path of newPaths) deletedPaths.add(path);
      addOpenConnections();
      unansweredDeletions.add(paths);
      void request
        .then(addOpenConnections, (error: unknown) => {
          if (publicApiChangeMayHaveApplied(classifyPublicApiError(error)))
            return addOpenConnections();
          for (const path of newPaths) deletedPaths.delete(path);
          for (const connection of newConnections) deletedConnections.delete(connection);
        })
        .finally(() => unansweredDeletions.delete(paths));
    });
    const conflictHeldRemoval = createConflictHeldRemoval({
      read: readCloudConflict,
      subscribe: subscribeCloudConflicts,
      reconnect: (documentPath) =>
        reconnectHeldDocument(p, documentPath, (name) => {
          recycleAndResync(p, name);
        }),
      remove: (documentPath, hadOpenProvider) => {
        void (async () => {
          let cleanupError: unknown;
          try {
            const entry = p.peek(documentPath);
            const brain = getBrainScopeSignal();
            const announce =
              entry !== null &&
              !deletedPaths.has(documentPath) &&
              !deletedConnections.has(entry.provider) &&
              !isProjectSkillBundlePath(documentPath) &&
              !isManagedArtifactRoom(documentPath) &&
              !isNoteWindow() &&
              readLocalSingleFileHost() === null;
            const explain = () => {
              explainDeletionRef.current.delete(documentPath);
              if (p.isDisposed || brain.aborted) return;
              toast.show({
                title: removedElsewhereNotice(documentPath),
                tone: 'info',
                scope: 'brain',
              });
            };
            if (announce) explainDeletionRef.current.set(documentPath, explain);
            await requireRemovalReconciler(removalReconcilerRef.current).reconcileAuthRemoval({
              documentPath,
              onActiveTabClosed: announce ? explain : undefined,
            });
          } catch (err) {
            cleanupError = err;
            console.warn(
              JSON.stringify({
                event: 'removal-cleanup-error',
                kind: 'deleted',
                documentPath,
                message: String(err instanceof Error ? err.message : err),
              }),
            );
          }
          explainDeletionRef.current.delete(documentPath);
          console.info(
            JSON.stringify({
              event: 'removal.cleanup',
              kind: 'deleted',
              fromDocumentPath: documentPath,
              hadOpenProvider,
              hadStaleIdb: !hadOpenProvider,
              source: 'auth-rejection',
              errored: cleanupError !== undefined,
            }),
          );
        })();
      },
    });
    p.setOnDocDeleted(conflictHeldRemoval.docDeleted);

    p.setKeepsPageUntilListed((documentPath) => keepsPageUntilListed(p, documentPath));
    p.setOnChange(() => {
      forgetDeletionsOfReopenedPages();
      noteOpenedPages(p);
      commitSnapshot();
    });

    if (readOnlyDocument !== undefined)
      return () => {
        p.setOnChange(null);
        p.setKeepsPageUntilListed(null);
        p.setOnRenameRedirect(null);
        p.setOnDraftChangedElsewhere(null);
        p.setOnDocDeleted(null);
        stopTrackingDeletes();
        conflictHeldRemoval.dispose();
      };

    const stopServerInfoRefresh = startServerInfoRefresh(p);

    const stopOfflinePrefetch =
      getBrowserBrainPrincipal() !== null &&
      (getCloudBrain() !== null || getBrowserBrainId() !== null) &&
      !isNoteWindow()
        ? startBrainOfflinePrefetch(p)
        : null;

    if (import.meta.env.DEV) {
      window.__providerPool = p;
      Object.defineProperty(window, '__activeProvider', {
        get: () => p.getActive()?.provider ?? null,
        configurable: true,
      });
      Object.defineProperty(window, '__activeEditor', {
        get: () => {
          const active = p.getActive();
          if (!active) return null;
          return getEditorForDoc(active.documentPath);
        },
        configurable: true,
      });
    }

    return () => {
      stopServerInfoRefresh();
      stopOfflinePrefetch?.();
      clearRenameFocusIdentity();
      p.setOnChange(null);
      p.setKeepsPageUntilListed(null);
      p.setOnRenameRedirect(null);
      p.setOnDraftChangedElsewhere(null);
      p.setOnDocDeleted(null);
      stopTrackingDeletes();
      conflictHeldRemoval.dispose();
    };
  }, [providerPool]);
  const { state: principalState, retry: retryPrincipal } = usePrincipalReadiness(
    providerPool,
    readOnlyDocument?.principal,
  );
  const principal = principalState.kind === 'known' ? principalState.principal : null;

  function focusPaneById(paneId: EditorPaneId, updateHash = true) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    const surfacePane = projectVisibleEditorWorkspace(
      workspaceRef.current,
      visibleTabIdsByPaneRef.current,
    ).panes.find((candidate) => candidate.id === paneId);
    let nextWorkspace = workspaceRef.current;
    if (surfacePane?.activeTabId && surfacePane.activeTabId !== pane.activeTabId) {
      nextWorkspace = transitionEditorWorkspace(nextWorkspace, {
        type: 'activate-tab',
        paneId,
        tabId: surfacePane.activeTabId,
      }).workspace;
    } else if (surfacePane?.activeNewTabId && surfacePane.activeNewTabId !== pane.activeNewTabId) {
      nextWorkspace = updateEditorPane(nextWorkspace, paneId, (candidate) => ({
        ...candidate,
        activeTabId: null,
        activeNewTabId: surfacePane.activeNewTabId,
        activeTarget: null,
      }));
    } else if (nextWorkspace.focusedPaneId === paneId) {
      return;
    }
    commitWorkspace(
      focusEditorPane(
        {
          ...nextWorkspace,
          panes: nextWorkspace.panes.map((candidate) =>
            candidate.id === paneId
              ? paneWithResolvedTarget(candidate, studioPathsRef.current)
              : candidate,
          ),
        },
        paneId,
      ),
      updateHash,
      'push',
      'visit',
    );
  }

  function activateTabInPaneById(paneId: EditorPaneId, tabId: string, updateHash = true) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    if (!pane.openTabs.includes(tabId)) return;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'activate-tab',
        paneId,
        tabId,
      }).workspace,
      updateHash,
      'push',
      'visit',
    );
  }

  const openDocument = (
    documentPath: string,
    options: Pick<OpenTargetTransitionOptions, 'disposition' | 'follow'> = {},
  ) => {
    mark('ok/nav/open-document', { documentPath, transition: false });
    openTargetWithOptions(
      { kind: 'doc', target: documentPath, documentPath },
      { ...options, consumeActiveNewTab: true },
    );
    navigateToWorkspaceHash(hashFromDocTab(documentPath, studioPathsRef.current));
  };
  const openDocumentTransition = (documentPath: string) => {
    mark('ok/nav/open-document', { documentPath, transition: false });
    openDocument(documentPath);
  };

  function activateOrOpenSurfaceNewTab(
    paneId: EditorPaneId,
    surface: NewTabSurface,
    sidebarActivation: SidebarActivationKind = 'deliberate',
  ) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    const activeOnSurface =
      pane.activeNewTabId !== null && newTabSurfaceOf(pane.activeNewTabId) === surface
        ? pane.activeNewTabId
        : null;
    const existingTabId =
      activeOnSurface ?? pane.newTabIds.find((tabId) => newTabSurfaceOf(tabId) === surface);
    if (existingTabId) {
      updatePaneState(
        pane.id,
        (current) => ({
          ...current,
          activeNewTabId: existingTabId,
          activeTabId: null,
          activeTarget: null,
        }),
        { updateHash: true, sidebarActivation },
      );
      return;
    }

    const nextNewTabId = `${NEW_TAB_PREFIX_BY_SURFACE[surface]}${nextNewTabOrdinalRef.current}`;
    nextNewTabOrdinalRef.current += 1;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'open-new-tab',
        paneId: pane.id,
        tabId: nextNewTabId,
      }).workspace,
      true,
      'push',
      sidebarActivation,
    );
  }

  const openTargetWithOptions = (
    requestedTarget: ResolvedNavigationTarget,
    options: OpenTargetTransitionOptions = {},
    requestedPaneId?: EditorPaneId,
    existingTabBehavior: ExistingTabOpenBehavior = 'activate-owner',
    updateHash = false,
  ) => {
    if (collabUrl === null) return;
    navigationSeqRef.current += 1;
    const pending = pendingSidebarOpen.current;
    if (
      pending !== null &&
      tabIdForNavigationTarget(requestedTarget) === pending.address &&
      (options.itemId === undefined || tabItemKey(pending.address, options.itemId) === pending.key)
    )
      pendingSidebarOpen.current = { ...pending, sequence: navigationSeqRef.current };
    const target = machineSkillOpen(requestedTarget) ?? requestedTarget;
    if (options.preserveActiveTarget && isFocusedVisibleTarget(focusedVisiblePane(), target)) {
      if (options.deliberate !== false) revealEditor();
      return;
    }
    if (options.deliberate !== false) revealEditor();
    const sidebarActivation =
      options.sidebarActivation ?? (options.deliberate === false ? 'automatic' : 'deliberate');
    const paneId = requestedPaneId ?? workspaceRef.current.focusedPaneId;
    const p = currentPool();
    if (target.kind === 'skills') {
      activateOrOpenSurfaceNewTab(paneId, 'files', sidebarActivation);
      return;
    }
    const documentPath = documentPathForNavigationTarget(target);
    const nextTabId = tabIdForNavigationTarget(target);
    if (!nextTabId) return;
    const selectedKey =
      options.itemId === undefined || awaitsCreate(nextTabId)
        ? undefined
        : tabItemKey(nextTabId, options.itemId);
    const currentKey = keysRef.current.get(nextTabId);
    if (
      selectedKey !== undefined &&
      selectedKey !== currentKey &&
      (currentKey !== undefined || keyedRef.current.items.byKey.has(selectedKey))
    ) {
      pendingSidebarOpen.current = {
        key: selectedKey,
        address: nextTabId,
        target,
        options,
        paneId: requestedPaneId,
        existingTabBehavior,
        sequence: navigationSeqRef.current,
        outdatedListing: listingRef.current,
      };
      requestPageListRefresh();
      return;
    }
    if (documentPath && target.kind !== 'large-file') {
      const listedId = options.itemId ?? listedDocumentId(listingRef.current, documentPath);
      const entry = p.open(documentPath, false, target.kind === 'doc' ? listedId : undefined);
      if (!entry) return;
      consumePrewarmClick(documentPath, entry.poolEventId);
    }
    if (openingTabIdRef.current !== nextTabId) finishOpeningTab();
    recordDocumentView(target);
    if (selectedKey !== undefined && currentKey !== selectedKey) {
      keysRef.current = new Map(keysRef.current).set(nextTabId, selectedKey);
      if (listingRef.current?.byAddress.get(nextTabId) !== selectedKey) requestPageListRefresh();
    }
    if (options.followsItem) unconfirmedTabsRef.current.delete(nextTabId);
    else if (
      listingRef.current !== undefined &&
      currentKey === undefined &&
      pageListRefreshPending()
    )
      unconfirmedTabsRef.current.set(nextTabId, null);

    const transition = transitionEditorWorkspace(workspaceRef.current, {
      type: 'open-target',
      paneId,
      tabId: nextTabId,
      target,
      disposition:
        options.disposition ?? (options.tabBehavior === 'replace-active' ? 'preview' : 'permanent'),
      consumeActiveNewTab: options.consumeActiveNewTab ?? true,
      existingTabBehavior,
    });
    if (transition.replacedPreviewTabId !== null) markTabSessionClosedDuringRestore();
    let nextWorkspace = transition.workspace;
    const vacatedTabId = transition.consumedNewTabId ?? transition.replacedPreviewTabId;
    const order = visibleTabIdsByPaneRef.current.get(paneId) ?? [];
    if (vacatedTabId !== null && !order.includes(nextTabId)) {
      const placed = order.map((tabId) => (tabId === vacatedTabId ? nextTabId : tabId));
      visibleTabIdsByPaneRef.current.set(paneId, placed);
      nextWorkspace = updateEditorPane(nextWorkspace, paneId, (pane) => ({
        ...pane,
        openTabs: reconcileVisibleTabOrder(placed, pane.openTabs, []),
      }));
    }
    if (transition.replacedPreviewTabId !== null && brainCapabilities().releaseReplacedPreviewPages)
      closeProvidersWithoutOpenTabs([transition.replacedPreviewTabId], nextWorkspace);
    if (target.kind === 'skill-preview' && target.level) {
      const twins = new Set(
        staleLocalSkillPreviewTwins(
          flattenWorkspaceTabs(nextWorkspace),
          {
            flavor: target.flavor,
            name: target.name,
            subtitle: target.subtitle ?? '',
            level: target.level,
          },
          nextTabId,
        ),
      );
      if (twins.size > 0) {
        markTabSessionClosedDuringRestore();
        for (const paneId of nextWorkspace.panes.map((pane) => pane.id)) {
          const pane = nextWorkspace.panes.find((candidate) => candidate.id === paneId);
          if (!pane) continue;
          const inPane = pane.openTabs.filter((tabId) => twins.has(tabId));
          if (inPane.length === 0) continue;
          nextWorkspace = transitionEditorWorkspace(nextWorkspace, {
            type: 'close-tabs',
            paneId,
            tabIds: inPane,
          }).workspace;
        }
        closeProvidersWithoutOpenTabs(twins, nextWorkspace);
      }
    }
    commitWorkspace(
      nextWorkspace,
      updateHash,
      'push',
      sidebarActivation === 'deliberate' && !options.follow ? 'visit' : sidebarActivation,
      target.kind === 'doc' && options.fileTreeRow
        ? { row: options.fileTreeRow, documentPath: target.documentPath, tabId: nextTabId }
        : undefined,
    );
    const owedAttempt = owedPageListRefreshAttempt();
    if (selectedKey === undefined || selectedKey !== currentKey) return;
    if (options.followsItem || owedAttempt === null) return;
    clickOnOpenTab.current = {
      pending: {
        key: selectedKey,
        address: nextTabId,
        target,
        options,
        paneId: requestedPaneId,
        existingTabBehavior,
        sequence: navigationSeqRef.current,
        outdatedListing: listingRef.current,
        pageWasOpen: true,
      },
      owedAttempt,
    };
  };
  const reopenReturnedDoc = useEffectEvent(({ snapshot }: PageListRefresh) => {
    if (!isNoteWindow() && readLocalSingleFileHost() === null) return;
    const documentPath = takeReturnedDoc(snapshot.pages);
    if (documentPath === null) return;
    openTargetWithOptions(
      docNavigationTarget(documentPath, 'plain'),
      { deliberate: false },
      undefined,
      'activate-owner',
      !isNoteWindow(),
    );
  });
  useEffect(() => subscribePageListRefreshes(reopenReturnedDoc), []);
  const openTarget = (target: ResolvedNavigationTarget, options?: OpenTargetOptions) => {
    openTargetWithOptions(target, options);
  };
  const openTargetInPane = (
    paneId: EditorPaneId,
    target: ResolvedNavigationTarget,
    options?: OpenTargetOptions,
  ) => {
    openTargetWithOptions(target, options, paneId, 'open-in-pane');
  };
  const openTargetTransition = (
    target: ResolvedNavigationTarget,
    options?: OpenTargetTransitionOptions,
  ) => {
    const documentPath = documentPathForNavigationTarget(target);
    mark('ok/nav/open-target', { documentPath, kind: target.kind, transition: false });
    openTargetWithOptions(target, options);
  };

  const activateTabById = (tabId: string) =>
    activateTabInPaneById(workspaceRef.current.focusedPaneId, tabId);

  const openBlobRunner = () => {
    revealEditor();
    activateOrOpenSurfaceNewTab(workspaceRef.current.focusedPaneId, 'blob-runner');
  };

  const openNewTabInPaneById = (paneId: EditorPaneId, options?: { tabsHidden: boolean }) => {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    const tabsHidden = options?.tabsHidden === true;
    const entry = pageHistory.location;
    let nextWorkspace = workspaceRef.current;
    if (!tabsHidden || !pane.activeNewTabId || isBlobRunnerNewTabId(pane.activeNewTabId)) {
      const prefix = NEW_TAB_PREFIX;
      const nextNewTabId = `${prefix}${nextNewTabOrdinalRef.current}`;
      nextNewTabOrdinalRef.current += 1;
      nextWorkspace = transitionEditorWorkspace(nextWorkspace, {
        type: 'open-new-tab',
        paneId,
        tabId: nextNewTabId,
      }).workspace;
    }
    commitWorkspace(nextWorkspace, true);
    if (tabsHidden && pageHistory.location !== entry) letBackSkipShownEntry();
  };
  const openNewTabById = () => openNewTabInPaneById(workspaceRef.current.focusedPaneId);

  const closeTabInPaneById = (paneId: EditorPaneId, tabId: string) =>
    closeTabsInPaneById(paneId, [tabId]);
  const closeTabById = (tabId: string) =>
    closeTabInPaneById(workspaceRef.current.focusedPaneId, tabId);

  const closeNewTabInPaneById = (paneId: EditorPaneId, tabId: string) => {
    markTabSessionClosedDuringRestore();
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane?.newTabIds.includes(tabId)) return;
    const wasActive = pane.activeNewTabId === tabId;
    const nextWorkspace = returnToOpener(
      paneId,
      new Set([tabId]),
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'close-tabs',
        paneId,
        tabIds: [tabId],
      }).workspace,
    );
    commitWorkspace(nextWorkspace, workspaceRef.current.focusedPaneId === paneId && wasActive);
  };
  const closeNewTabById = (tabId: string) =>
    closeNewTabInPaneById(workspaceRef.current.focusedPaneId, tabId);

  const closeActiveTabOrWindow = (pressedIn: ReturnType<typeof tabToCloseNext>): boolean => {
    const next = showsOneDocument() ? null : pressedIn;
    if (next === null || next.tabId === focusedPane(workspaceRef.current).activeTabId)
      flushSync(() => focusedPropertyField()?.blur());
    if (next === null) return false;
    const fieldOnShownPage = focusedPropertyField();
    const close = next.isNewTab ? closeNewTabInPaneById : closeTabInPaneById;
    flushSync(() => close(next.paneId, next.tabId));
    if (focusIsDropped()) fieldOnShownPage?.focus({ preventScroll: true });
    return true;
  };

  function activateNewTabInPaneById(paneId: EditorPaneId, tabId: string) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane?.newTabIds.includes(tabId)) return;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'activate-tab',
        paneId,
        tabId,
      }).workspace,
      true,
    );
  }

  function pinTabInPaneById(paneId: EditorPaneId, tabId: string) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane?.openTabs.includes(tabId)) return;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'pin-tab',
        paneId,
        tabId,
      }).workspace,
    );
  }

  function unpinTabInPaneById(paneId: EditorPaneId, tabId: string) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane?.pinnedTabIds.includes(tabId)) return;
    markTabSessionClosedDuringRestore();
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'unpin-tab',
        paneId,
        tabId,
      }).workspace,
    );
  }

  function reorderTabsInPaneById(
    paneId: EditorPaneId,
    newOrder: readonly string[],
    draggedTabId: string,
  ) {
    const pane = workspaceRef.current.panes.find((candidate) => candidate.id === paneId);
    if (!pane) return;
    const known = new Set([...pane.openTabs, ...pane.newTabIds]);
    const seed = newOrder.filter((tabId) => known.has(tabId));
    for (const tabId of [...pane.openTabs, ...pane.newTabIds]) {
      if (!seed.includes(tabId)) seed.push(tabId);
    }
    visibleTabIdsByPaneRef.current.set(paneId, seed);
    setVisibleTabIdsByPane(new Map(visibleTabIdsByPaneRef.current));
    const openOrder = seed.filter((tabId) => pane.openTabs.includes(tabId));
    const newTabOrder = seed.filter((tabId) => pane.newTabIds.includes(tabId));
    const reordered = transitionEditorWorkspace(workspaceRef.current, {
      type: 'reorder-tabs',
      paneId,
      tabIds: openOrder,
      draggedTabId,
    }).workspace;
    commitWorkspace({
      ...reordered,
      panes: reordered.panes.map((candidate) =>
        candidate.id === paneId ? { ...candidate, newTabIds: newTabOrder } : candidate,
      ),
    });
  }

  function moveTabToPaneById(tabId: string, targetPaneId: EditorPaneId, targetIndex: number) {
    const sourcePane = workspaceRef.current.panes.find(
      (pane) => pane.openTabs.includes(tabId) || pane.newTabIds.includes(tabId),
    );
    const targetPane = workspaceRef.current.panes.find((pane) => pane.id === targetPaneId);
    if (!sourcePane || !targetPane) return;
    const targetOrder = reconcileVisibleTabOrder(
      visibleTabIdsByPaneRef.current.get(targetPaneId) ?? [],
      targetPane.openTabs,
      targetPane.newTabIds,
    ).filter((candidate) => candidate !== tabId);
    const visibleTargetIndex = Math.max(0, Math.min(targetIndex, targetOrder.length));
    const targetBucket = sourcePane.newTabIds.includes(tabId)
      ? targetPane.newTabIds
      : targetPane.openTabs;
    const targetBucketIndex = tabBucketIndexForVisibleInsertion(
      targetOrder,
      targetBucket,
      visibleTargetIndex,
    );
    const nextWorkspace = transitionEditorWorkspace(workspaceRef.current, {
      type: 'move-tab',
      tabId,
      paneId: targetPaneId,
      index: targetBucketIndex,
    }).workspace;
    const moved = sourcePane.id !== targetPaneId;
    if (moved) {
      visibleTabIdsByPaneRef.current.set(
        sourcePane.id,
        reconcileVisibleTabOrder(
          visibleTabIdsByPaneRef.current.get(sourcePane.id) ?? [],
          sourcePane.openTabs,
          sourcePane.newTabIds,
        ).filter((candidate) => candidate !== tabId),
      );
      targetOrder.splice(visibleTargetIndex, 0, tabId);
      visibleTabIdsByPaneRef.current.set(targetPaneId, targetOrder);
    }
    commitWorkspace(nextWorkspace, true, 'push', moved ? 'visit' : 'deliberate');
  }

  function splitTabById(
    tabId: string,
    targetPaneId: EditorPaneId,
    side: PaneSide,
  ): EditorPaneId | null {
    const sourcePane = workspaceRef.current.panes.find(
      (pane) => pane.openTabs.includes(tabId) || pane.newTabIds.includes(tabId),
    );
    if (!sourcePane) return null;
    const newPaneId = createPaneId();
    const nextWorkspace = transitionEditorWorkspace(workspaceRef.current, {
      type: 'split-tab',
      tabId,
      paneId: targetPaneId,
      side,
      newPaneId,
    }).workspace;
    const newPane = nextWorkspace.panes.find((pane) => pane.id === newPaneId);
    if (!newPane) return null;
    visibleTabIdsByPaneRef.current.set(
      sourcePane.id,
      reconcileVisibleTabOrder(
        visibleTabIdsByPaneRef.current.get(sourcePane.id) ?? [],
        sourcePane.openTabs,
        sourcePane.newTabIds,
      ).filter((candidate) => candidate !== tabId),
    );
    visibleTabIdsByPaneRef.current.set(newPane.id, [tabId]);
    commitWorkspace(nextWorkspace, true, 'push', 'visit');
    return newPane.id;
  }

  function moveTabToNewPaneById(tabId: string, side: PaneSide): EditorPaneId | null {
    const owner = findPaneOwningTab(workspaceRef.current, tabId);
    if (!owner) return null;
    return splitTabById(tabId, owner.id, side);
  }

  function resizeEditorPanes(sizesByPane: ReadonlyMap<EditorPaneId, number>) {
    if (sizesByPane.size === 0) return;
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'resize-panes',
        sizes: workspaceRef.current.panes.map((pane) => sizesByPane.get(pane.id) ?? pane.size),
      }).workspace,
    );
  }

  function promoteTabInPaneById(paneId: EditorPaneId, tabId: string) {
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'promote-preview',
        paneId,
        tabId,
      }).workspace,
    );
  }

  function promoteAllPreviewTabs() {
    commitWorkspace(
      transitionEditorWorkspace(workspaceRef.current, {
        type: 'promote-all-previews',
      }).workspace,
    );
  }

  function promotePreviewTab(tabId: string) {
    const owner = findPaneOwningTab(workspaceRef.current, tabId);
    if (!owner || owner.previewTabId !== tabId) return;
    promoteTabInPaneById(owner.id, tabId);
  }

  useEffect(
    () => subscribePreviewTabPromotion(promotePreviewTab),
    [
      // biome-ignore lint/correctness/useExhaustiveDependencies: promotePreviewTab is render-bound (React Compiler is on, so useCallback is not an option here); re-subscribing keeps the listener reading current workspace state, and the unsubscribe is identity-checked so the churn can't drop a live registration.
      promotePreviewTab,
    ],
  );

  useEffect(() => {
    return subscribeLocalMenuAction(['close-active-tab-or-window'], () => {
      if (editorMenuWithheld()) return;
      if (openingTabIdRef.current !== null && !showsOneDocument()) return;
      guardCommentDraftNavigation(() => {
        revealEditorBeforeActing();
        const pressedIn = tabToCloseNext(workspaceRef.current, visibleTabIdsByPaneRef.current);
        const close = () => {
          if (!closeActiveTabOrWindow(pressedIn)) closeWithoutAskingAgain(closeDesktopWindow);
          else if (focusIsDropped()) focusShownPage();
        };
        const saving = commitFocusedDiagramEdit();
        if (saving) void saving.then((written) => written && close());
        else close();
      })();
    });
  }, [
    // biome-ignore lint/correctness/useExhaustiveDependencies: closeActiveTabOrWindow is render-bound; re-subscribing keeps the menu handler fresh for current tab state.
    closeActiveTabOrWindow,
  ]);

  useEffect(() => installCommentDraftUnloadHandler(), []);

  const activePath = providerPathForPane(surfacePane);
  const activeProvider =
    snapshot.activePath === activePath
      ? snapshot.activeProvider
      : (snapshot.poolEntries.find((entry) => entry.documentPath === activePath)?.provider ?? null);
  useEffect(() => {
    if (activePath === null || activeProvider === null) return;
    return showPageOnScreen({ path: activePath, provider: activeProvider });
  }, [activePath, activeProvider]);
  const value: DocumentContextValue = {
    readOnlyDocument,
    collaborationSession,
    providerPool,
    principal,
    principalState,
    retryPrincipal,
    activeTarget: surfacePane.activeTarget,
    activeTabId: surfacePane.activeTabId,
    isAutomaticSidebarActivation,
    activePath,
    activeProvider,
    workspace,
    panes: surfaceWorkspace.panes,
    focusedPaneId: surfaceWorkspace.focusedPaneId,
    fileTreeOpenFocus,
    focusPane: focusPaneById,
    activateTabInPane: activateTabInPaneById,
    activateNewTabInPane: activateNewTabInPaneById,
    openNewTabInPane: openNewTabInPaneById,
    closeTabInPane: closeTabInPaneById,
    closeTabsInPane: closeTabsInPaneById,
    closeNewTabInPane: closeNewTabInPaneById,
    pinTabInPane: pinTabInPaneById,
    unpinTabInPane: unpinTabInPaneById,
    reorderTabsInPane: reorderTabsInPaneById,
    moveTabToPane: moveTabToPaneById,
    splitTab: splitTabById,
    moveTabToNewPane: moveTabToNewPaneById,
    resizePanes: resizeEditorPanes,
    openTabs,
    tabMountKeys: keyed.mountKeys,
    pinnedTabIds,
    visibleTabIdsByPane,
    visibleTabIds,
    tabSessionLoaded,
    serverRestartRecovery: snapshot.serverRestartRecovery,
    poolEntries: snapshot.poolEntries,
    openDocument,
    openDocumentTransition,
    openTarget,
    openTargetInPane,
    openTargetTransition,
    promoteTabInPane: promoteTabInPaneById,
    promoteAllPreviewTabs,
    clearTarget: (sidebarActivation) => {
      const deleted = isNoteWindow() ? getNoteWindowDeletedDoc() : null;
      if (deleted !== null) {
        openingTabIdRef.current = docTabId(deleted);
        setOpeningTabId(openingTabIdRef.current);
        syncPoolToWorkspace(workspaceRef.current);
        return;
      }
      const pane = focusedPane(workspaceRef.current);
      if (pane.activeNewTabId !== null) return;
      if (pane.openTabs.length === 0 && pane.newTabIds.length === 0) return;
      activateOrOpenSurfaceNewTab(pane.id, 'files', sidebarActivation);
    },
    closeDocument: (documentPath: string) => {
      markTabSessionClosedDuringRestore();
      const focusedWasClosed =
        providerPathForPane(focusedPane(workspaceRef.current)) === documentPath;
      const nextWorkspace = transitionEditorWorkspace(workspaceRef.current, {
        type: 'prune-tabs',
        keep: (tabId) => documentPathForTabId(tabId) !== documentPath,
      }).workspace;
      if (collabUrl !== null) currentPool().closeTab(documentPath);
      commitWorkspace(nextWorkspace, focusedWasClosed);
    },
    closeTab: closeTabById,
    pinTab: (tabId: string) => pinTabInPaneById(workspaceRef.current.focusedPaneId, tabId),
    unpinTab: (tabId: string) => unpinTabInPaneById(workspaceRef.current.focusedPaneId, tabId),
    activateTab: activateTabById,
    newTabIds: surfacePane.newTabIds,
    activeNewTabId: surfacePane.activeNewTabId,
    isNewTabActive: surfacePane.activeNewTabId !== null,
    openNewTab: openNewTabById,
    openBlobRunner,
    activateNewTab: (tabId: string) =>
      activateNewTabInPaneById(workspaceRef.current.focusedPaneId, tabId),
    closeNewTab: closeNewTabById,
    reopenClosedTab: () => {
      const stack = [...recentlyClosedTabsRef.current];
      while (stack.length > 0) {
        const closed = stack.shift();
        if (!closed) continue;
        if (findPaneOwningTab(workspaceRef.current, closed.tabId)) {
          recentlyClosedTabsRef.current = stack;
          continue;
        }
        const targetPane =
          workspaceRef.current.panes.find((pane) => pane.id === closed.paneId) ??
          focusedPane(workspaceRef.current);
        recentlyClosedTabsRef.current = stack;
        const closedTab = parseEditorTabId(closed.tabId);
        const target =
          closedTab.kind === 'doc'
            ? docNavigationTarget(closedTab.documentPath, closed.view)
            : resolvedTargetForTabId(closed.tabId, studioPathsRef.current);
        recordDocumentView(target);
        commitWorkspace(
          transitionEditorWorkspace(workspaceRef.current, {
            type: 'open-target',
            paneId: targetPane.id,
            tabId: closed.tabId,
            target,
            disposition: 'permanent',
            consumeActiveNewTab: false,
          }).workspace,
          true,
          'push',
          'visit',
        );
        return;
      }
      recentlyClosedTabsRef.current = [];
    },
    closeTabs: closeTabsAcrossPanes,
    remapTabIds,
    dropListedTabKey,
    retireOtherListedKey,
    getCommittedWorkspace: () => workspaceRef.current,
    getFocusedRoute: () => paneRoute(focusedVisiblePane(), studioPathsRef.current),
    documentViewOf: (documentPath: string) =>
      documentViewOfTarget(recordedDocTarget(documentPath, studioPathsRef.current)),
    hasCommittedTab: (tabId) => flattenWorkspaceTabs(workspaceRef.current).includes(tabId),
    retainActiveUnkeyedAsset: (assetPath, signal) => {
      const tabId = assetTabId(assetPath);
      const pane = focusedPane(workspaceRef.current);
      const mountKey = keyedRef.current.mountKeys.get(tabId);
      if (
        signal.aborted ||
        pane.activeNewTabId !== null ||
        pane.activeTabId !== tabId ||
        mountKey === undefined ||
        keysRef.current.has(tabId)
      )
        return null;

      const retained: RetainedAssetTab = {
        assetPath,
        isSameUnkeyedMount: () =>
          keyedRef.current.mountKeys.get(tabId) === mountKey && !keysRef.current.has(tabId),
        missingFromListing: false,
      };
      const retainedTabs = retainedAssetTabsRef.current;
      retainedTabs.add(retained);
      const release = () => {
        if (!retainedTabs.delete(retained)) return;
        signal.removeEventListener('abort', release);
        if (!signal.aborted && retained.missingFromListing && retained.isSameUnkeyedMount())
          requestPageListRefresh();
      };
      signal.addEventListener('abort', release, { once: true });
      return release;
    },
    syncOpenTabsWithKnownTargets: ({
      index = currentDocumentIndex(),
      pages,
      folderPaths,
      assetPaths,
      filePaths,
      pageExtensions,
    }) => {
      const { tabItems } = index;
      const pageInFront = providerPathForPane(focusedPane(workspaceRef.current));
      const explainIfClosed = () => {
        if (
          pageInFront !== null &&
          !flattenWorkspaceTabs(workspaceRef.current).includes(docTabId(pageInFront))
        )
          explainDeletionRef.current.get(pageInFront)?.();
      };
      const awaitingRedirect = new Set<string>();
      if (tabItems !== undefined) {
        const newListing = listingRef.current !== tabItems;
        const restoring = listingRef.current === undefined;
        const routed = restoring ? tabIdFromHash(currentRoute(), index) : null;
        const pool = collabUrl !== null ? currentPool() : null;
        for (const [address, key] of retiredListingKeysRef.current)
          if (tabItems.byAddress.get(address) !== key)
            retiredListingKeysRef.current.delete(address);
        const previousListing = listingRef.current;
        listingRef.current = tabItems;
        const corrected = confirmTabs(tabItems, newListing);
        if (newListing) openPageThatTookTheName(tabItems);
        if (newListing && previousListing)
          followRecentMoves(
            corrected.size === 0
              ? previousListing
              : {
                  ...previousListing,
                  byAddress: new Map([...previousListing.byAddress, ...corrected]),
                },
            tabItems,
          );
        const changes = new Map<string, string | null>();
        const carries: ListedEditCarry[] = [];
        for (const [address, key] of keysRef.current) {
          const next = tabItems.byKey.get(key);
          if (next === address) continue;
          if (unconfirmedTabsRef.current.get(address)) {
            const openedPath = documentPathForTabId(address);
            if (openedPath !== null) awaitingRedirect.add(openedPath);
            continue;
          }
          if (carryingTabKeysRef.current.has(key)) {
            const carryingPath = documentPathForTabId(address);
            if (carryingPath !== null) awaitingRedirect.add(carryingPath);
            continue;
          }
          const saved = restoring && savedKeysRef.current.get(address) === key;
          if (
            saved &&
            routed === address &&
            next === undefined &&
            tabItems.byAddress.has(address)
          ) {
            const remaining = new Map(keysRef.current);
            remaining.delete(address);
            keysRef.current = remaining;
            continue;
          }
          const documentPath = documentPathForTabId(address);
          const takesTypingAlong =
            documentPath !== null &&
            pageHasKeyboard(documentPath) &&
            next !== undefined &&
            !tabItems.byAddress.has(address);
          if (
            (!saved || takesTypingAlong) &&
            pool !== null &&
            documentPath !== null &&
            pool.canFollowListedChange(documentPath)
          ) {
            const applyListing = () => {
              if (pool.isDisposed || keysRef.current.get(address) !== key) return;
              const current = listingRef.current?.byKey.get(key) ?? null;
              if (current === address) return;
              remapTabIds((tab) => (tab === address ? current : tab), {
                preservePreview: true,
                routeWrite: 'replace-or-keep',
                sidebarActivation: arrivedChangeActivation(),
              });
              closeProvidersWithoutOpenTabs([address], workspaceRef.current);
            };
            const localId = pool.localDocumentId(documentPath);
            const editCarry = (): ListedEditCarry | null => {
              const id = pool.localDocumentId(documentPath);
              if (next === undefined || id === null || tabItemKey(address, id) !== key) return null;
              return { address, key, documentPath, to: next };
            };
            if (
              !saved &&
              !tabItems.byAddress.has(address) &&
              (localId === null || tabItemKey(address, localId) === key) &&
              pool.waitForRedirect(documentPath, () => {
                if (
                  keysRef.current.get(address) !== key ||
                  listingRef.current?.byKey.get(key) !== next ||
                  carryingTabKeysRef.current.has(key)
                )
                  return;
                if (unconfirmedTabsRef.current.has(address)) {
                  requestPageListRefresh();
                  return;
                }
                const carry = editCarry();
                if (carry === null) applyListing();
                else carryListedEdits(pool, [carry]);
              })
            ) {
              awaitingRedirect.add(documentPath);
              continue;
            }
            const carry = editCarry();
            if (carry !== null) {
              carries.push(carry);
              awaitingRedirect.add(documentPath);
              continue;
            }
          }
          if (
            next !== undefined &&
            documentPath !== null &&
            pool?.isRenamePending(documentPath) &&
            !pool.hasClosedForRenameTo(documentPath, documentPathForTabId(next))
          ) {
            awaitingRedirect.add(documentPath);
            continue;
          }
          if (newListing) changes.set(address, next ?? null);
        }
        if (pool !== null && carries.length > 0) carryListedEdits(pool, carries);
        if (changes.size > 0) {
          const remap = (address: string) =>
            changes.has(address) ? (changes.get(address) ?? null) : address;
          remapTabIds(remap, {
            preservePreview: true,
            routeWrite: 'replace-or-keep',
            sidebarActivation: arrivedChangeActivation(),
            openRoute:
              routed !== null && changes.has(routed) && tabItems.byAddress.has(routed)
                ? routed
                : undefined,
          });
          closeProvidersWithoutOpenTabs(changes.keys(), workspaceRef.current);
          explainIfClosed();
        }
        const promoted = keyWorkspace(
          workspaceRef.current,
          keysRef.current,
          listedTabKey,
          keyedRef.current,
        );
        if (promoted.items.byAddress.size > keysRef.current.size) {
          keyedRef.current = promoted;
          keysRef.current = promoted.items.byAddress;
          setWorkspaceCommit((current) => ({ ...current, keyed: promoted }));
        }
        openConfirmedSidebarSelection();
      }
      const allOpenTabs = flattenWorkspaceTabs(workspaceRef.current);
      if (pageExtensions !== undefined)
        syncOpenedDocumentKinds(allOpenTabs, { pageExtensions, assetPaths, filePaths });
      refreshPersistedTextTabIds(workspaceRef.current);
      const missingPaths = new Set(
        workspaceRef.current.panes.flatMap((pane) =>
          pane.activeTarget?.kind === 'missing' ? [pane.activeTarget.target] : [],
        ),
      );
      const routedPath = docPathFromHash(currentRoute());
      const keepHashPath =
        documentPathFromHash(currentRoute(), currentDocumentIndex()) ??
        (routedPath === null
          ? null
          : previouslyListedOpenPaths.current.has(routedPath)
            ? routedPath
            : newPagePathAt(routedPath));
      const keepFolderPaths = new Set(
        workspaceRef.current.panes.flatMap((pane) =>
          pane.activeTarget?.kind === 'folder' ? [pane.activeTarget.folderPath] : [],
        ),
      );
      const awaitingCreate = collabUrl === null ? [] : currentPool().documentPathsAwaitingCreate();
      const knownTargets = {
        pages: new Set([...pages, ...missingPaths, ...awaitingCreate, ...awaitingRedirect]),
        folderPaths,
        assetPaths,
        filePaths,
        keepMissingPath: null,
        keepHashPath,
        keepFolderPaths,
        keepAssetPaths: new Set([
          ...currentCloudUploadOwnedPaths(),
          ...currentAssetUploadPaths(),
          ...currentSettledAssetRows(),
        ]),
      };
      for (const retained of retainedAssetTabsRef.current) {
        if (!retained.isSameUnkeyedMount()) continue;
        retained.missingFromListing = !assetPaths.has(retained.assetPath);
        knownTargets.keepAssetPaths.add(retained.assetPath);
      }
      const reconciledTabIds = new Map(
        allOpenTabs.map((tabId) => [tabId, reconcileTabWithKnownTargets(tabId, knownTargets)]),
      );
      const staleTabIds = allOpenTabs.filter((tabId) => reconciledTabIds.get(tabId) !== tabId);
      if (staleTabIds.length === 0) return;
      markTabSessionClosedDuringRestore();

      const reconcile = (tabId: string) => reconciledTabIds.get(tabId) ?? null;
      const closedTabIds = staleTabIds.filter((tabId) => reconcile(tabId) === null);
      emitDiagnosticBreadcrumb(LISTING_TAB_PRUNE_BREADCRUMB, {
        closedTabCount: closedTabIds.length,
        closedAssetTabCount: closedTabIds.filter(
          (tabId) => parseEditorTabId(tabId).kind === 'asset',
        ).length,
        remappedTabCount: staleTabIds.length - closedTabIds.length,
        keptUploadPathCount: knownTargets.keepAssetPaths.size,
      });
      for (const [paneId, order] of visibleTabIdsByPaneRef.current) {
        visibleTabIdsByPaneRef.current.set(
          paneId,
          order.flatMap((tabId) =>
            reconciledTabIds.has(tabId) ? (reconcile(tabId) ?? []) : [tabId],
          ),
        );
      }
      const focusedActiveTabId = focusedPane(workspaceRef.current).activeTabId;
      const addressFollowsReplacedTab =
        focusedActiveTabId !== null &&
        reconcile(focusedActiveTabId) !== focusedActiveTabId &&
        addressFollowsTab(focusedActiveTabId, currentRoute(), studioPathsRef.current);
      tabOpenerByPaneRef.current = remapTabOpeners(tabOpenerByPaneRef.current, (tabId) =>
        reconciledTabIds.has(tabId) ? reconcile(tabId) : tabId,
      );
      const nextWorkspace = transitionEditorWorkspace(workspaceRef.current, {
        type: 'remap-tabs',
        remap: reconcile,
      }).workspace;
      closeProvidersWithoutOpenTabs(staleTabIds, nextWorkspace);
      recordAutomaticDocumentSelection(() =>
        commitWorkspace(nextWorkspace, addressFollowsReplacedTab, 'push', 'automatic'),
      );
      explainIfClosed();
    },
    reconcileLocalRename: (input) => createRemovalReconciler().reconcileLocalRename(input),
    reconcileLocalRemoval: (input) => createRemovalReconciler().reconcileLocalRemoval(input),
    reconcileLocalDraftRename: (mapping) =>
      createRemovalReconciler().reconcileLocalDraftRename(mapping),
    reconcileLocalDraftDiscard: (input) =>
      createRemovalReconciler().reconcileLocalDraftDiscard(input),
    recycleDocument: (documentPath: string) => {
      if (collabUrl === null) return;
      return recycleAndResync(currentPool(), documentPath);
    },
    prewarm: (documentPath: string): string | null => {
      if (collabUrl === null) return null;
      const address = docTabId(documentPath);
      const key = listingRef.current?.byAddress.get(address);
      const openAt = key === undefined ? undefined : keyedRef.current.items.byKey.get(key);
      if (openAt !== undefined && openAt !== address) return null;
      const p = currentPool();
      const entry = p.prewarm(
        documentPath,
        false,
        listedDocumentId(listingRef.current, documentPath),
      );
      return entry?.poolEventId ?? null;
    },
    systemProvider,
    setSystemProvider,
    updateServerInstanceId: (id: string | null) => {
      if (collabUrl === null) return;
      const p = currentPool();
      p.setExpectedServerInstanceId(id);
    },
    observeDiskAck: (documentPath: string, sv: Uint8Array) => {
      if (collabUrl === null) return;
      const p = currentPool();
      p.observeDiskAck(documentPath, sv);
    },
    refreshServerInfo: async () => {
      if (collabUrl === null) return;
      const p = currentPool();
      await refreshServerInfo(p);
    },
    collabUrl,
    collabTerminal,
    collabLastError,
    retryCollab,
  };

  const navigation = { ...value };
  value.splitTab = (...args) => guardCommentDraftNavigationResult(splitTabById)(...args);
  value.moveTabToNewPane = (...args) =>
    guardCommentDraftNavigationResult(moveTabToNewPaneById)(...args);
  value.focusPane = (...args) => guardCommentDraftNavigation(navigation.focusPane)(...args);
  value.activateTabInPane = (...args) =>
    guardCommentDraftNavigation(navigation.activateTabInPane)(...args);
  value.activateNewTabInPane = (...args) =>
    guardCommentDraftNavigation(navigation.activateNewTabInPane)(...args);
  value.openNewTabInPane = (...args) =>
    guardCommentDraftNavigation(navigation.openNewTabInPane)(...args);
  value.closeTabInPane = (...args) =>
    guardCommentDraftNavigation(navigation.closeTabInPane)(...args);
  value.closeTabsInPane = (...args) =>
    guardCommentDraftNavigation(navigation.closeTabsInPane)(...args);
  value.closeNewTabInPane = (...args) =>
    guardCommentDraftNavigation(navigation.closeNewTabInPane)(...args);
  value.moveTabToPane = (...args) => guardCommentDraftNavigation(navigation.moveTabToPane)(...args);
  value.openDocument = (...args) => guardCommentDraftNavigation(navigation.openDocument)(...args);
  value.openDocumentTransition = (...args) =>
    guardCommentDraftNavigation(navigation.openDocumentTransition)(...args);
  value.openTarget = (...args) => guardCommentDraftNavigation(navigation.openTarget)(...args);
  value.openTargetInPane = (...args) =>
    guardCommentDraftNavigation(navigation.openTargetInPane)(...args);
  value.openTargetTransition = (target, options) => {
    if (options?.preserveActiveTarget && isFocusedVisibleTarget(focusedVisiblePane(), target)) {
      if (options.deliberate !== false) revealEditor();
      return;
    }
    guardCommentDraftNavigation(navigation.openTargetTransition)(target, options);
  };
  value.clearTarget = (...args) => guardCommentDraftNavigation(navigation.clearTarget)(...args);
  value.closeDocument = (...args) => guardCommentDraftNavigation(navigation.closeDocument)(...args);
  value.closeTab = (...args) => guardCommentDraftNavigation(navigation.closeTab)(...args);
  value.activateTab = (...args) => guardCommentDraftNavigation(navigation.activateTab)(...args);
  value.openNewTab = (...args) => guardCommentDraftNavigation(navigation.openNewTab)(...args);
  value.openBlobRunner = (...args) =>
    guardCommentDraftNavigation(navigation.openBlobRunner)(...args);
  value.activateNewTab = (...args) =>
    guardCommentDraftNavigation(navigation.activateNewTab)(...args);
  value.closeNewTab = (...args) => guardCommentDraftNavigation(navigation.closeNewTab)(...args);
  value.reopenClosedTab = (...args) =>
    guardCommentDraftNavigation(navigation.reopenClosedTab)(...args);
  value.closeTabs = (...args) => guardCommentDraftNavigation(navigation.closeTabs)(...args);

  if (
    collabUrl !== null &&
    (brainSession === null ||
      brainSession.url !== collabUrl ||
      brainSession.principalId !== browserPrincipalId)
  )
    return null;
  return (
    <DocumentContext value={value}>
      <CollaborationSessionContext value={collaborationSession}>
        {children}
      </CollaborationSessionContext>
    </DocumentContext>
  );
}

export function useOptionalDocumentContext() {
  return use(DocumentContext);
}

export function DocumentContextBridge({
  value,
  children,
}: {
  readonly value: DocumentContextValue | null;
  readonly children: ReactNode;
}) {
  return <DocumentContext value={value}>{children}</DocumentContext>;
}

export function useOpenBlobRunner(): (() => void) | null {
  return use(DocumentContext)?.openBlobRunner ?? null;
}

export function useDocumentContext(): DocumentContextValue {
  const ctx = use(DocumentContext);
  if (!ctx) {
    throw new Error('useDocumentContext must be used within <DocumentProvider />');
  }
  return ctx;
}

export function useDocumentTransition(): {
  openDocumentTransition: (documentPath: string) => void;
  openTargetTransition: (
    target: ResolvedNavigationTarget,
    options?: OpenTargetTransitionOptions,
  ) => void;
} {
  const { openDocumentTransition, openTargetTransition } = useDocumentContext();
  return { openDocumentTransition, openTargetTransition };
}

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    if (typeof window !== 'undefined') {
      try {
        delete (window as { __providerPool?: unknown }).__providerPool;
        delete (window as { __activeProvider?: unknown }).__activeProvider;
        delete (window as { __activeEditor?: unknown }).__activeEditor;
      } catch {}
    }
  });
}
