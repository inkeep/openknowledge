import { isDocumentOverOpenByteLimit } from '@inkeep/openknowledge-core/constants/document-open';
import { isTextDocumentName } from '@inkeep/openknowledge-core/constants/upload';
import type { CloudSyncedItem } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type {
  HandoffOutcome,
  HandoffTarget,
  InstallState,
} from '@inkeep/openknowledge-core/handoff';
import { brainKey, identityOf } from '@inkeep/openknowledge-core/names';
import { directorySortSpecKey } from '@inkeep/openknowledge-core/namespace/order';
import { isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { msg, plural, t } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import {
  type ContextMenuItem,
  type ContextMenuOpenContext,
  FILE_TREE_TAG_NAME,
  type FileTreeDropContext,
  type FileTreeDropResult,
  type FileTreeRenameEvent,
  type FileTree as PierreFileTreeModel,
} from '@pierre/trees';
import { FileTree as PierreFileTree, useFileTree } from '@pierre/trees/react';
import { FolderOpen, Info, RefreshCw, TriangleAlert } from 'lucide-react';
import { useTheme } from 'next-themes';
import {
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { usePresentedBrainAccessAt } from '@/cloud-web/file-access';
import { takeFilesArrivalFocus } from '@/cloud-web/files-arrival';
import { Confirmation } from '@/components/confirmation/confirmation';
import { useConfirmationRequest } from '@/components/confirmation/confirmation-request';
import { DeleteConfirmationDialog } from '@/components/DeleteConfirmationDialog';
import { EntityName, renderEntityName, renderFilePath } from '@/components/entity-name';
import {
  captureExternalDrop,
  collectDroppedFiles,
  type DroppedRoot,
  type DropRefusal,
  MAX_BYTES_PER_DROP,
  MAX_FILES_PER_DROP,
  refuseDrop,
} from '@/components/external-drop-entries';
import {
  FileTargetMenuItems,
  type FileTargetMenuItemsProps,
  type FileTargetMenuPrimitives,
} from '@/components/FileTargetMenuItems';
import {
  EXCALIDRAW_FILE_ICON_VIEWBOX,
  MARKDOWN_FILE_ICON_VIEWBOX,
} from '@/components/file-entry-icon';
import { isReportableFileStatus } from '@/components/file-status-copy';
import { FileStatusMenuSection } from '@/components/file-status-menu-section';
import { FileStatusPopover } from '@/components/file-status-popover';
import {
  collectTreeFolderPathsFromDocuments,
  computeTreeAncestorPaths,
  computeTreeDropDestinationPath,
  createTreePlaceholder,
  documentsToTreePaths,
  fileEntryToTreePath,
  findEntryByTreePath,
  folderPathToTreeDirectoryPath,
  isExternalFileDrag,
  namedPlaceholderDestination,
  parentFolderPathForTreeItemDropTarget,
  relativePathForTreeItem,
  stripTrailingSlash,
  treeDirectoryPathToFolderPath,
  treeItemToTarget,
  treePathSignature,
} from '@/components/file-tree-adapter';
import {
  anyTreePathOverlaps,
  type BusyClaim,
  releaseWhenSettled,
  rowActionsHeld,
  treeBusyPlaces,
} from '@/components/file-tree-busy-places';
import { startCloudSidebarUpload } from '@/components/file-tree-cloud-upload';
import { createFileTreeStyle, FILE_TREE_DENSITY_OPTIONS } from '@/components/file-tree-density';
import { applyExtensionBadges } from '@/components/file-tree-extension-badge';
import { watchFolderPrefetchIntent } from '@/components/file-tree-folder-loading';
import { type HeldTreeRow, heldTreeRows } from '@/components/file-tree-held-rows';
import {
  hasLeftMessage,
  holdsAnything,
  standsAtItsPath,
} from '@/components/file-tree-holds-anything';
import {
  AGENT_DECORATION_ICON_ID,
  BROKEN_LINK_DECORATION_ICON_ID,
  EXCALIDRAW_FILE_ICON_ID,
  FILE_TREE_DECORATION_SPRITE_SHEET,
  LINK_DECORATION_ICON_ID,
  MARKDOWN_FILE_ICON_ID,
} from '@/components/file-tree-icon-sprite';
import {
  applyLocalOnlyDescriptions,
  FILE_TREE_LOCAL_ONLY_CSS,
  LOCAL_ONLY_ROW_ATTR,
  openLocalOnlyFile,
} from '@/components/file-tree-local-only';
import { entryParentPath, upsertDirectoryEntries } from '@/components/file-tree-merge';
import {
  FILE_TREE_OFFLINE_CSS,
  loadedPaths,
  OFFLINE_UNAVAILABLE_ROW_ATTR,
  offlineUnavailableTreePaths,
} from '@/components/file-tree-offline';
import {
  applyDeleteToDocuments,
  applyDuplicateToDocuments,
  applyRenameToDocuments,
  canonicalizeAssetTargetForDelete,
  entryIdentity,
  type FileTreeDeleteTarget,
  type FileTreeTarget,
  type RenamedAssetMapping,
  type RenamedDocMapping,
  type RenamedFolderMapping,
  remapActivePath,
  targetIdentity,
} from '@/components/file-tree-operations';
import {
  alternateMarkdownTreePath,
  buildRowDecorationIndex,
  collectTabsToCloseForDelete,
  deleteTargetCoversPendingCreate,
  hasSameStemMarkdownSiblingTreePath,
  isAgentTreePath,
  isEditableKeyboardTarget,
  localOnlyTreePaths,
  parseAlreadyExistsRenamePath,
  resolveKeyboardTargets,
  selectedTreeTargets,
} from '@/components/file-tree-path-helpers';
import {
  type HeldTreeCreate,
  holdPendingTreeCreate,
  isPageAwaitingCreate,
  onPendingCreatesNeedFolderReread,
  treePathsAwaitingCreate,
  usePendingTreeCreates,
  withPendingTreeCreates,
} from '@/components/file-tree-pending-creates';
import {
  holdPendingTreeRemoval,
  type PendingTreeRemoval,
  removalCovers,
  trackTrash,
  trashesTouching,
  usePendingTreeRemovals,
  withoutPendingTreeRemovals,
} from '@/components/file-tree-pending-removals';
import {
  stillUploadingTreePaths,
  withPendingUploadRows,
} from '@/components/file-tree-pending-uploads';
import {
  activeFileTreeRow,
  cancelClickOnAnotherRow,
  keepSearchOpenForMenu,
  noteFileTreeKey,
  noteFileTreePress,
} from '@/components/file-tree-press';
import {
  FILE_TREE_RENAME_INPUT_CSS,
  observeRenameInputAffordance,
  selectFilenameStem,
} from '@/components/file-tree-rename-chip';
import { FileTreeRenameHint, type RenameHint } from '@/components/file-tree-rename-hint';
import { getFileExtension, inlineDestination } from '@/components/file-tree-rename-validation';
import { FileTreeRowMenu } from '@/components/file-tree-row-menu';
import {
  FILE_TREE_SEARCH_CSS,
  FILE_TREE_SEARCH_EMPTY_ATTR,
  FILE_TREE_SEARCH_LOADING_ATTR,
  keepFileTreeSearchInputLabeled,
} from '@/components/file-tree-search';
import {
  previewTabIdForTreePath,
  resolveFileTreeSelection,
  resolveFileTreeSelectionAction,
  treePathForDocument,
} from '@/components/file-tree-selection';
import {
  FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR,
  fileTreeCaretHitAreaCss,
  OK_FILE_TREE_READONLY_UNSAFE_CSS,
  stampRowTitles,
} from '@/components/file-tree-shared';
import { type FileRowStatus, useFileStatusesByTreePath } from '@/components/file-tree-status';
import {
  fileTreeRowHeight,
  fileTreeRowMenuComposition,
  findTreeItemElement,
  LEFTOVER_HOVER_ROW_SELECTOR,
  noteFileTreePointer,
  openFileTreeRowMenuOnTouch,
} from '@/components/file-tree-touch';
import {
  buildTrashConfirmCopyWeb,
  deleteActionLabel,
  deleteBlockedByConflictsTitle,
  deleteFailedDetail,
  deleteFailedTitle,
  folderPageThroughLinks,
  notMovedToTrashDescription,
  trashTargetDisplayName,
  treePathDisplayName,
  useDeleteDestination,
} from '@/components/file-tree-trash-copy';
import {
  applyUploadStateIndicators,
  FILE_TREE_UPLOAD_STATE_CSS,
} from '@/components/file-tree-upload-state';
import {
  type FileEntry,
  hasConfigPathSegment,
  isAssetEntry,
  isDocumentEntry,
  isFolderEntry,
  isHiddenByHiddenFilesToggle,
} from '@/components/file-tree-utils';
import { useAnnouncement } from '@/components/LiveAnnouncement';
import {
  largeFileNavigationTarget,
  type ResolvedNavigationTarget,
} from '@/components/navigation-targets';
import { usePageList } from '@/components/PageListContext';
import { usePendingUploadSources } from '@/components/pending-upload-sources';
import { RemoveUploadDialog } from '@/components/RemoveUploadDialog';
import { RenameLinkWarning } from '@/components/RenameLinkWarning';
import { RestartServerButton } from '@/components/RestartServerButton';
import { sidebarDragPayloadForTreePath } from '@/components/sidebar-drag-payload';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/base-dropdown-menu';
import { PanelError } from '@/components/ui/panel';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import {
  asDirectoryHandle,
  dropHiddenMirroredSelection,
  markHiddenOpenPageMirrored,
  restoreMirroredSelection,
  useSelectionMirror,
} from '@/components/use-selection-mirror';
import { type OpenTargetOptions, useDocumentContext } from '@/editor/DocumentContext';
import { useDocumentAccess } from '@/editor/document-access';
import {
  assetTabId,
  docTabId,
  folderTabId,
  listedTabItems,
  parseEditorTabId,
  remapPathForFolderRenames,
  tabItemKey,
} from '@/editor/editor-tabs';
import { isBlankPage } from '@/editor/held-page-first-sync';
import { noteUploadsStoppedOnLeave } from '@/editor/image-upload/cloud-upload-queue';
import { uploadsWhileSettingUpMessage } from '@/editor/image-upload/upload-admission';
import {
  assetStillUploadingMessage,
  assetUploadStoppedMessage,
} from '@/editor/image-upload/upload-failure';
import {
  toastUploadFailure,
  uploadFailureOfFile,
  uploadRefusalCopy,
} from '@/editor/image-upload/upload-refusal-copy';
import { openHashHrefInNewTab } from '@/editor/internal-link-helpers';
import { previewOpenDisposition } from '@/editor/preview-open-disposition';
import { requestPreviewTabPromotionForTab } from '@/editor/preview-tab-promotion';
import {
  beginCreatedFileFocus,
  beginExplicitRenameFocus,
  cancelRenameFocusIntent,
  dropRenameFocus,
  hasInputWaitingFor,
  moveCreatedFileFocus,
  resolveExplicitRenameFocus,
} from '@/editor/rename-focus-intent';
import { useHeldPageCreate } from '@/editor/use-held-page-create';
import { useConflicts } from '@/hooks/use-conflicts';
import { useOfflineStatus } from '@/hooks/use-offline-status';
import { currentRoute } from '@/lib/app-route';
import { withdrawArrivalEditorFocus } from '@/lib/arrival-editor-focus';
import {
  brainCapabilities,
  getCloudBrain,
  hasLocalFs,
  useControlPlane,
  useLocalFilesConfirmed,
} from '@/lib/brain-capabilities';
import {
  type CreatedPage,
  createFolder,
  type DeletedItem,
  duplicateItem,
  moveItem,
} from '@/lib/brain-files';
import { joinBrainPath } from '@/lib/brain-paths';
import {
  brainScopeLeaving,
  getBrainScope,
  getBrainScopeLeaveCount,
  getShownBrain,
} from '@/lib/brain-scope';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import {
  deleteRefusalSentence,
  deleteStep,
  type FileOpStep,
  finishBeforeUndo,
  offerFileOpUndo,
  recordFileOp,
  registerFileOpPerformer,
  type TrashAnswer,
  type TrashedItem,
  type TreeItem,
  type TreeMove,
  toastCutShort,
  trashedItem,
  undoOrRedoFileOp,
} from '@/lib/content-trash';
import { copyFullPathWithToast, copyRelativePathWithToast } from '@/lib/copy-text-with-toast';
import { createPageErrorMessage, showCreatePageError } from '@/lib/create-page';
import { createPageRequest } from '@/lib/create-page-request';
import {
  hashFromAssetPath,
  hashFromDocOrArtifactName,
  hashFromFolderPath,
  isSameHash,
  pushHashWithoutNavigation,
} from '@/lib/doc-hash';
import { copyLinkForHash } from '@/lib/document-link';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { fetchDocumentListShared } from '@/lib/documents-fetch';
import { resolveErrorMessage } from '@/lib/error-state';
import {
  duplicateUnavailableMessage,
  fileOpWaitsForSetupMessage,
  gatedRowAction,
  linkOnlyDeletableMessage,
  mutationRowAction,
} from '@/lib/file-op-gating';
import {
  fileOpShortcutDirection,
  historyShortcutDirection,
  registerFileOpTreeHost,
} from '@/lib/file-op-shortcut';
import {
  fileOpForTarget,
  fileOpsWaitForSetup,
  useFileOpsCapabilities,
  useFileOpsWaitForSetup,
} from '@/lib/file-ops-capability-store';
import {
  subscribeToFileTreeMenuActionDelete,
  subscribeToFileTreeMenuActionDuplicate,
  subscribeToFileTreeMenuActionRename,
} from '@/lib/file-tree-menu-action-events';
import type { FolderArrival } from '@/lib/first-folder-sync';
import { captureReturnOrShownPage, deepActiveElement } from '@/lib/focus-return';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import {
  lastInputWasKeyboard,
  lastInputWasPressOnPage,
  trackInputModality,
} from '@/lib/input-modality';
import { primaryModifierKey, shortcutKey } from '@/lib/keyboard-shortcuts';
import {
  type FileChangeFailure,
  type FileChangeOutcome,
  sendFileDelete,
  sendKeyedFileChange,
} from '@/lib/keyed-file-change';
import { isPagePath, pageExtensionOf } from '@/lib/listed-entry';
import { readShownLocalBrainFolder } from '@/lib/local-brain-folder';
import { messageContent, messageText, namedMessage, type ProseMessage } from '@/lib/named-message';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import {
  appliedBeforeFailing,
  parseStrandedDocs,
  refusedBeforeApplying,
} from '@/lib/parse-api-error';
import { normalizePathInput } from '@/lib/path-input';
import { pathInputError, pathInputHint } from '@/lib/path-input-message';
import { presentedPendingBrain, usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { deletePendingDraftPath, renamePendingDraftPath } from '@/lib/pending-draft-file-ops';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { type BrainRequestScope, takeBrainRequestScope } from '@/lib/public-api-client';
import { thrownWriteMayHaveApplied } from '@/lib/public-api-failure';
import { unconfirmedFileChangeGuidance } from '@/lib/public-api-guidance';
import { recordRenameLinkRepair } from '@/lib/rename-link-repair';
import { renderLocalizedMessage, renderOnLocaleChange } from '@/lib/render-localized-message';
import { brainNameOf } from '@/lib/shown-brain-listing';
import {
  forgetSidebarDragPayload,
  hasSidebarDragType,
  writeSidebarDragPayload,
} from '@/lib/sidebar-drag';
import { revealSyncedItem, useSyncedFolderActive } from '@/lib/synced-folder';
import { type Notice, type NoticeGroup, noticeScopeOf, toast } from '@/lib/toast';
import { showUnconfirmedChange } from '@/lib/unconfirmed-change-toast';
import { advertisedOrCompiledUploadLimits, useUploadLimits } from '@/lib/upload-limits-store';
import { useFolderArrival } from '@/lib/use-first-folder-sync';
import { cn } from '@/lib/utils';
import { useSettingValue } from '@/settings/root/use-setting';
import { useFileSidebar } from './FileSidebarProvider';
import {
  FILE_TREE_NESTED_FILES_CSS,
  nestToggleRowPath,
  watchNestedFileRows,
} from './file-tree-nested-rows';
import {
  type NestedFileParents,
  type NestedRowState,
  NO_NESTED_PARENTS,
  NO_NESTED_ROWS,
  nestedFileParents,
  nestedFileView,
  nestedRowStates,
  nestedRowStatesSignature,
  pinnedNestPagesFor,
  withHiddenTailsOnTheirPage,
  withNestPageExpanded,
  withNestPagesExpanded,
} from './file-tree-nesting';
import {
  expandedFoldersMovedBy,
  type FolderExpansionState,
  foldersMovedBy,
  foldersStillCarried,
  treeMovesToConfirmedPaths,
  withPendingTreeMoves,
} from './file-tree-pending-moves';
import { type FileTreeReveal, revealActiveRow, unscrolledRevealPath } from './file-tree-reveal';
import {
  compareFileTreeCandidates,
  directoryPagingTailPaths,
  entryByTreePath,
  treePathSortCandidate,
} from './file-tree-sort';
import { OpenInAgentContextSubmenu } from './handoff/OpenInAgentContextSubmenu';
import {
  buildFolderHandoffInput,
  buildHandoffInput,
  type HandoffDispatchInput,
  type HandoffDispatchOptions,
  useHandoffDispatch,
} from './handoff/useHandoffDispatch';
import { useInstalledAgents } from './handoff/useInstalledAgents';
import { cancelHoverPrewarm, scheduleHoverPrewarm } from './sidebar-hover-prewarm';
import { useFileTreeListing } from './use-file-tree-listing';

interface ExternalUpload {
  readonly file: File;
  readonly parentDir: string;
  readonly path: string;
}

const ENTRIES_LISTED = 3;

interface PageRename {
  readonly move: TreeMove;
  readonly step: FileOpStep;
  awaitsAnswer: boolean;
  isUndoneOnPage: boolean;
}

interface FailedFile {
  readonly path: string;
  readonly notice: ReactNode;
  readonly outOfStorage: boolean;
}

function uploadedFilesTitle(uploadedCount: number, uploadedTo: string | undefined): ReactNode {
  return uploadedTo === undefined ? (
    <Plural
      value={uploadedCount}
      one="Uploaded one file"
      other={`Uploaded ${uploadedCount} files`}
    />
  ) : (
    renderLocalizedMessage(
      msg({
        message:
          '{uploadedCount, plural, one {Uploaded one file to {uploadedTo}} other {Uploaded {uploadedCount} files to {uploadedTo}}}',
      }),
      { uploadedCount: uploadedCount, uploadedTo: renderEntityName(uploadedTo) },
    )
  );
}

function addedFilesTitle(addedCount: number, uploadedTo: string | undefined): ReactNode {
  return uploadedTo === undefined ? (
    <Plural value={addedCount} one="Added one file" other={`Added ${addedCount} files`} />
  ) : (
    renderLocalizedMessage(
      msg({
        message:
          '{addedCount, plural, one {Added one file to {uploadedTo}} other {Added {addedCount} files to {uploadedTo}}}',
      }),
      { addedCount: addedCount, uploadedTo: renderEntityName(uploadedTo) },
    )
  );
}

function renderListedNotices(
  entries: readonly { readonly key: string; readonly notice: ReactNode }[],
) {
  const listed = entries.length > ENTRIES_LISTED + 1 ? entries.slice(0, ENTRIES_LISTED) : entries;
  const hidden = entries.length - listed.length;
  return (
    <>
      {listed.map(({ key, notice }) => (
        <span key={key} className="block">
          {notice}
        </span>
      ))}
      {hidden > 0 ? (
        <span className="block">
          <Plural value={hidden} one="and # more" other="and # more" />
        </span>
      ) : null}
    </>
  );
}

const slowFolderChecks = heldTreeRows<void>();

function trackFolderCheck(signal: AbortSignal) {
  let check: HeldTreeRow<void> | undefined;
  const timer = setTimeout(() => {
    if (!signal.aborted) check = slowFolderChecks.hold();
  }, 150);
  return () => {
    clearTimeout(timer);
    check?.release();
  };
}

interface ExternalDrop {
  readonly parentDir: string;
  readonly uploads: readonly ExternalUpload[];
  readonly unreadableFiles: readonly string[];
  readonly unreadableFolders: readonly string[];
  readonly summarized: boolean;
}

function folderUnder(parentDir: string, folders: readonly string[]): string {
  return [parentDir, ...folders].filter((segment) => segment !== '').join('/');
}

interface ExternalFileDropTarget {
  parentDir: string;
  row: HTMLElement | null;
  root: HTMLElement | null;
}

interface ExternalFileDropAffordanceRef {
  current: {
    row: HTMLElement | null;
    root: HTMLElement | null;
  };
}

function clearExternalFileDropAffordance(ref: ExternalFileDropAffordanceRef) {
  const current = ref.current;
  current.row?.removeAttribute(FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR);
  current.root?.removeAttribute(FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR);
  ref.current = { row: null, root: null };
}

function setExternalFileDropAffordance(
  ref: ExternalFileDropAffordanceRef,
  target: ExternalFileDropTarget,
) {
  const current = ref.current;
  if (current.row === target.row && current.root === target.root) return;
  clearExternalFileDropAffordance(ref);
  target.row?.setAttribute(FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR, 'true');
  target.root?.setAttribute(FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR, 'true');
  ref.current = { row: target.row, root: target.root };
}

function fileTreeTargetFromNavigationTarget(
  target: ResolvedNavigationTarget,
): FileTreeTarget | null {
  if (target.kind === 'doc' || target.kind === 'folder-index') {
    return {
      kind: 'file',
      path: target.documentPath,
      name: target.documentPath.split('/').pop() ?? target.documentPath,
    };
  }
  if (target.kind === 'folder') {
    return {
      kind: 'folder',
      path: target.folderPath,
      name: target.folderPath.split('/').pop() ?? target.folderPath,
    };
  }
  if (target.kind === 'asset') {
    return {
      kind: 'asset',
      path: target.assetPath,
      name: target.assetPath.split('/').pop() ?? target.assetPath,
    };
  }
  return null;
}

function warnUnsupportedMenuTarget(
  action: 'delete' | 'duplicate' | 'rename',
  target: ResolvedNavigationTarget,
): void {
  console.warn(
    JSON.stringify({
      event: `file-tree-menu-action-${action}-unsupported-kind`,
      kind: target.kind,
    }),
  );
}

const NO_TREE_PATHS: ReadonlySet<string> = new Set();

const FILE_TREE_ROOT_DROP_CSS = `
  [data-file-tree-virtualized-root][data-file-tree-root-drag-target="true"] {
    position: relative;
  }
  [data-file-tree-virtualized-root][data-file-tree-root-drag-target="true"]::after {
    content: "";
    position: absolute;
    inset: 0;
    z-index: 20;
    border-radius: 0.375rem;
    box-shadow: inset 0 0 0 2px color-mix(in oklab, var(--color-primary) 80%, transparent);
    background: color-mix(in oklab, var(--color-primary) 6%, transparent);
    pointer-events: none;
  }
  /* Forced-colors (Windows High Contrast) suppresses box-shadow and overrides
     color-mix backgrounds, so the ring above would vanish. Borders survive
     forced-colors — fall back to a system Highlight border (mirrors the JSX
     in-range halo fallback in globals.css). */
  @media (forced-colors: active) {
    [data-file-tree-virtualized-root][data-file-tree-root-drag-target="true"]::after {
      border: 2px solid Highlight;
    }
  }
`;

const FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR = 'data-ok-external-file-drop-root-target';

const FILE_TREE_EXTERNAL_FILE_DROP_CSS = `
  [data-type="item"][${FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR}="true"] {
    background: color-mix(in oklab, var(--color-primary) 10%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--color-primary) 72%, transparent);
  }
  [data-file-tree-virtualized-root][${FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR}="true"] {
    position: relative;
  }
  [data-file-tree-virtualized-root][${FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR}="true"]::after {
    content: "";
    position: absolute;
    inset: 0;
    z-index: 20;
    border-radius: 0.375rem;
    box-shadow: inset 0 0 0 2px color-mix(in oklab, var(--color-primary) 80%, transparent);
    background: color-mix(in oklab, var(--color-primary) 6%, transparent);
    pointer-events: none;
  }
  @media (forced-colors: active) {
    [data-type="item"][${FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR}="true"] {
      outline: 2px solid Highlight;
      outline-offset: -2px;
    }
    [data-file-tree-virtualized-root][${FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR}="true"]::after {
      border: 2px solid Highlight;
    }
  }
`;

const FILE_TREE_CREATION_CLEARED_ATTR = 'data-ok-creation-cleared';
const FILE_TREE_CREATION_CLEARED_CSS = `
  :host([${FILE_TREE_CREATION_CLEARED_ATTR}]) [data-item-focused="true"] {
    --trees-focus-ring-color: transparent;
  }
`;

const FILE_TREE_ICONS = {
  set: 'complete',
  spriteSheet: FILE_TREE_DECORATION_SPRITE_SHEET,
  byFileExtension: {
    md: { name: MARKDOWN_FILE_ICON_ID, viewBox: MARKDOWN_FILE_ICON_VIEWBOX },
    mdx: { name: MARKDOWN_FILE_ICON_ID, viewBox: MARKDOWN_FILE_ICON_VIEWBOX },
    excalidraw: {
      name: EXCALIDRAW_FILE_ICON_ID,
      viewBox: EXCALIDRAW_FILE_ICON_VIEWBOX,
    },
  },
} as const;

const FILE_TREE_NAME_FOREGROUND_CSS = `
  [data-type="item"]:not([data-item-selected="true"]):not([data-item-git-status]):not([${OFFLINE_UNAVAILABLE_ROW_ATTR}]):not([${LOCAL_ONLY_ROW_ATTR}]) > [data-item-section="content"] {
    color: var(--file-tree-foreground, var(--trees-fg));
  }
`;

const FILE_TREE_FOLDER_CARET_CSS = fileTreeCaretHitAreaCss(
  '[data-type="item"][data-item-type="folder"]:not([data-file-tree-sticky-row="true"]) > [data-item-section="icon"]',
);

const FILE_TREE_LEFTOVER_HOVER_NAME_CSS = `
  @media (any-hover: none) {
    ${LEFTOVER_HOVER_ROW_SELECTOR}:is([${OFFLINE_UNAVAILABLE_ROW_ATTR}], [${LOCAL_ONLY_ROW_ATTR}]) [data-item-section="content"] {
      color: var(--muted-foreground);
    }
  }
`;

const FILE_TREE_ROW_MENU_CSS = `
  [data-item-context-menu-button-visibility="when-needed"]:not([data-item-has-context-menu-trigger]) > [data-item-section="action"],
  [data-is-scrolling] [data-item-context-menu-button-visibility="when-needed"] > [data-item-section="action"] {
    display: none;
  }
  [data-type="context-menu-anchor"] {
    right: auto;
    inset-inline-end: var(--trees-context-menu-trigger-inline-offset);
  }
`;

const FILE_TREE_UNSAFE_CSS = [
  OK_FILE_TREE_READONLY_UNSAFE_CSS,
  FILE_TREE_NAME_FOREGROUND_CSS,
  FILE_TREE_FOLDER_CARET_CSS,
  FILE_TREE_LEFTOVER_HOVER_NAME_CSS,
  FILE_TREE_ROW_MENU_CSS,
  FILE_TREE_UPLOAD_STATE_CSS,
  FILE_TREE_OFFLINE_CSS,
  FILE_TREE_LOCAL_ONLY_CSS,
  FILE_TREE_RENAME_INPUT_CSS,
  FILE_TREE_ROOT_DROP_CSS,
  FILE_TREE_EXTERNAL_FILE_DROP_CSS,
  FILE_TREE_CREATION_CLEARED_CSS,
  FILE_TREE_NESTED_FILES_CSS,
  FILE_TREE_SEARCH_CSS,
].join('\n');

const SIDEBAR_DRAG_END_EVENTS = ['drop', 'dragend', 'touchend', 'touchcancel'] as const;

interface PendingCreate {
  readonly kind: 'file' | 'folder';
  renamePath: string;
  taken: { readonly name: string; readonly message: string } | null;
  readonly row: HeldTreeCreate;
  readonly returnFocus: () => void;
  disposeListeners: () => void;
  watchField: () => void;
  host: Element | null;
}

function treeGone(pending: PendingCreate): boolean {
  return pending.host === null || !pending.host.isConnected;
}

function sameTreePath(left: string, right: string): boolean {
  return left.replace(/\/$/, '') === right.replace(/\/$/, '');
}

type PendingCreateOutcome =
  | { readonly kind: 'created'; readonly path: string; readonly id?: string }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unknown'; readonly message: string };

interface MovingRow {
  readonly from: string;
  at: string;
}

function assertNeverCreateOutcome(outcome: never): never {
  throw new Error(`Unhandled create outcome: ${JSON.stringify(outcome)}`);
}

function endPendingCreate(pending: PendingCreate): void {
  pending.disposeListeners();
  pending.row.release();
}

function treeInputDestination(source: string, raw: string, placeholder: string | undefined) {
  const folder = source.endsWith('/');
  if (folder || placeholder !== source)
    return inlineDestination(folder ? treeDirectoryPathToFolderPath(source) : source, raw, folder);
  const result = normalizePathInput(raw, 'name');
  if (!result.ok) return result;
  return validateDestinationPath(
    namedPlaceholderDestination(source, source.slice(0, source.lastIndexOf('/') + 1) + result.path),
  );
}

function hasLeftBrain(signal: AbortSignal): boolean {
  return signal.aborted || brainScopeLeaving();
}

function answerMayHaveApplied({ unconfirmed, refusal }: FileChangeFailure): boolean {
  return (
    unconfirmed || (refusal !== null && refusal.status >= 500 && !refusedBeforeApplying(refusal))
  );
}

function treeLeafName(treePath: string): string {
  return treePath.replace(/\/$/, '').split('/').pop() ?? '';
}

interface RenameTreePathsOutcome {
  readonly moved: readonly TreeMove[];
  readonly failure: {
    readonly message: ProseMessage;
    readonly offline: boolean;
    readonly unconfirmed: boolean;
  } | null;
  readonly brainLeft: boolean;
  readonly unconfirmed?: boolean;
}

interface DeleteOptions {
  readonly permanent: boolean;
}

type DeleteFailure = {
  readonly target: FileTreeTarget;
  readonly unconfirmed: boolean;
} & (
  | { readonly kind: 'refused'; readonly message: ProseMessage }
  | { readonly kind: 'thrown'; readonly error: unknown }
);

interface ServerDeletion {
  readonly brainLeft: boolean;
  readonly unconfirmed: boolean;
  readonly deleted: readonly FileTreeTarget[];
  readonly brain: string | null;
  readonly trashed: readonly TrashedItem[];
  readonly failure: DeleteFailure | null;
}

function refreshAfterUnconfirmedChange(): void {
  emitDocumentsChanged(['files', 'backlinks', 'graph']);
}

const FILE_CHANGE_FAILURES: NoticeGroup = {
  kind: 'file-change-failed',
  summary: (count) =>
    renderOnLocaleChange(
      () =>
        t`${plural(count, { one: "# file change couldn't be made", other: "# file changes couldn't be made" })}`,
    ),
};

function toastFileChangeFailure(
  failure: ProseMessage,
  unconfirmed: boolean,
  description?: ReactNode,
): void {
  const message = messageContent(failure);
  if (unconfirmed) {
    const scope = brainScopeLeaving() ? 'brain' : undefined;
    refreshAfterUnconfirmedChange();
    showUnconfirmedChange(message, description, scope);
  } else {
    toast.show({
      group: FILE_CHANGE_FAILURES,
      scope: 'brain',
      title: message,
      tone: 'error',
      description,
    });
  }
}

function deleteFailureMessage({ message, refusal }: FileChangeFailure): string {
  if (refusal === null) return message;
  if (refusal.type === 'asset-uploading') return assetStillUploadingMessage();
  return deleteRefusalSentence(refusal) ?? message;
}

function historyTarget({ kind, path, id }: TreeItem): FileTreeDeleteTarget {
  const target = { kind, path, name: path.slice(path.lastIndexOf('/') + 1) };
  return id === undefined ? target : { ...target, identity: { id } };
}

interface FileTreeDeleteRequest {
  targets: FileTreeDeleteTarget[];
  askedWhileBusy: boolean;
  answer?: (answer: TrashAnswer) => void;
}

interface WorkspaceInfo {
  contentDir: string;
  pathSeparator: '/' | '\\';
}

const DROPDOWN_FILE_TARGET_MENU_PRIMITIVES = {
  Item: DropdownMenuItem,
  Separator: DropdownMenuSeparator,
  Sub: DropdownMenuSub,
  SubContent: DropdownMenuSubContent,
  SubTrigger: DropdownMenuSubTrigger,
} satisfies FileTargetMenuPrimitives;

interface FileTreeMenuProps {
  item: ContextMenuItem;
  context: ContextMenuOpenContext;
  anyActionBusy: boolean;
  workspace: WorkspaceInfo | null;
  handoff: {
    readonly installStates: Record<HandoffTarget, InstallState>;
    readonly dispatch: (
      target: HandoffTarget,
      input: HandoffDispatchInput,
      options: HandoffDispatchOptions,
    ) => Promise<HandoffOutcome>;
  };
  model: PierreFileTreeModel;
  mirroredSelectionPath: string | null;
  onStartCreating: (kind: 'file' | 'folder', parentDir: string) => void;
  onStartRenaming: (path: string) => void;
  onDuplicate: (targets: FileTreeTarget[]) => void;
  onDelete: (targets: FileTreeTarget[]) => void;
  onRemoveUpload: (relPath: string) => void;
  onOpenWaitingPage: (documentPath: string) => void;
  onExpandSubtree: (treePath: string) => void;
  onCollapseSubtree: (treePath: string) => void;
  folderTreePaths: readonly string[];
  isAsset: boolean;
  documents: readonly FileEntry[];
  rowStatus: FileRowStatus | undefined;
  unlistedUpload: boolean;
  syncedFolderActive: boolean;
}

function hashForTreeTarget(target: FileTreeTarget): string {
  switch (target.kind) {
    case 'folder':
      return hashFromFolderPath(target.path);
    case 'asset':
      return hashFromAssetPath(target.path);
    case 'file':
      return hashFromDocOrArtifactName(target.path);
  }
}

function syncedItemForTreeTarget(target: FileTreeTarget): CloudSyncedItem {
  switch (target.kind) {
    case 'folder':
      return { kind: 'folder', relPath: target.path };
    case 'asset':
      return { kind: 'asset', relPath: target.path };
    case 'file':
      return { kind: 'document', documentPath: target.path };
  }
}

function LocalOnlyTreeMenu({
  item,
  context,
}: {
  item: ContextMenuItem;
  context: ContextMenuOpenContext;
}) {
  const { t } = useLingui();
  const isFolder = item.kind === 'directory';
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const label = isFolder
    ? ((bridge ? revealInFileManagerLabel(bridge.platform) : null) ?? t`Show in folder`)
    : t`Open`;
  return (
    <FileTreeRowMenu onClose={() => context.close()} className="w-(--anchor-width) min-w-52">
      <DropdownMenuItem
        onClick={() => {
          context.close();
          void openLocalOnlyFile(relativePathForTreeItem(item));
        }}
      >
        <FolderOpen aria-hidden="true" />
        <span className="flex-1">{label}</span>
      </DropdownMenuItem>
    </FileTreeRowMenu>
  );
}

function FileTreeMenu({
  item,
  context,
  anyActionBusy,
  workspace,
  handoff,
  model,
  mirroredSelectionPath,
  onStartCreating,
  onStartRenaming,
  onDuplicate,
  onDelete,
  onRemoveUpload,
  onOpenWaitingPage,
  onExpandSubtree,
  onCollapseSubtree,
  folderTreePaths,
  isAsset,
  documents,
  rowStatus,
  unlistedUpload,
  syncedFolderActive,
}: FileTreeMenuProps) {
  const { t } = useLingui();
  const fileOps = useFileOpsCapabilities();
  const waitsForSetup = useFileOpsWaitForSetup();
  const { canEdit } = useDocumentAccess();
  const deletesTo = useDeleteDestination();
  const target = treeItemToTarget(item, documents);
  const isFolder = item.kind === 'directory';
  const folderPath = isFolder ? treeDirectoryPathToFolderPath(item.path) : null;
  const [searching] = useState(() => model.isSearchOpen());
  const [openedByKeyboard] = useState(lastInputWasKeyboard);
  const selected = model.getSelectedPaths();
  function targetsFor(action: 'delete' | 'clipboard') {
    if (searching || unlistedUpload) return [target];
    if (openedByKeyboard && (selected.length > 0 || model.getFocusedPath() !== null))
      return resolveKeyboardTargets(model, documents, mirroredSelectionPath, action);
    return selected.includes(target.treePath)
      ? selectedTreeTargets(selected, documents, action)
      : [target];
  }
  const deleteTargets = targetsFor('delete');
  const duplicateTargets = targetsFor('clipboard');
  const daemonUpload = rowStatus?.daemon;
  const relativePath = daemonUpload?.relPath ?? relativePathForTreeItem(item);
  let handoffInput: HandoffDispatchInput | null = null;
  if (isFolder) {
    handoffInput = buildFolderHandoffInput({ folderRelativePath: relativePath, workspace });
  } else if (!isAsset) {
    handoffInput = buildHandoffInput({ documentPath: item.path, workspace });
  }
  const closeForInlineSurface = () => context.close({ restoreFocus: false });
  const close = () => context.close();
  const cloud = useControlPlane().kind === 'cloud';
  const cloudWeb = cloud && getCloudBrain() === null;
  const mutationTargetKind = isAsset ? 'asset' : target.kind;
  const duplicateFileOp = fileOpForTarget(
    'duplicate',
    duplicateTargets[0]?.kind ?? mutationTargetKind,
  );
  const link = findEntryByTreePath(target.treePath, documents)?.link;
  const isLink = link !== undefined;

  let subtreeFolderCount = 0;
  let subtreeExpandedCount = 0;
  if (isFolder) {
    const root = folderPathToTreeDirectoryPath(item.path);
    for (const candidate of folderTreePaths) {
      if (candidate === root || candidate.startsWith(root)) {
        subtreeFolderCount++;
        if (asDirectoryHandle(model.getItem(candidate))?.isExpanded()) {
          subtreeExpandedCount++;
        }
      }
    }
  }
  const showSubtreeExpandAll = isFolder && subtreeExpandedCount < subtreeFolderCount;
  const showSubtreeCollapseAll = isFolder && subtreeExpandedCount > 0;
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const localFs = hasLocalFs();
  const revealHint = !workspace ? t`No workspace` : null;
  const revealLabel = bridge ? revealInFileManagerLabel(bridge.platform) : null;
  const revealAriaLabel = revealLabel && revealHint ? `${revealLabel}, ${revealHint}` : revealLabel;
  const offersSyncedReveal = syncedFolderActive && !localFs;

  function revealAction(): FileTargetMenuItemsProps['reveal'] {
    if (!bridge || revealLabel === null || daemonUpload) return undefined;
    if (localFs) {
      return {
        label: revealLabel,
        ariaLabel: revealAriaLabel ?? undefined,
        disabled: !workspace,
        hint: revealHint,
        onSelect: () => {
          if (!workspace) return;
          close();
          const full = joinBrainPath(workspace.contentDir, relativePath, workspace.pathSeparator);
          void bridge.shell.showItemInFolder(full);
        },
      };
    }
    if (!offersSyncedReveal) return undefined;
    return {
      label: revealLabel,
      onSelect: () => {
        close();
        void revealSyncedItem(syncedItemForTreeTarget(target));
      },
    };
  }

  function startRenaming() {
    closeForInlineSurface();
    onStartRenaming(item.path);
  }

  function deleteRow() {
    close();
    onDelete(deleteTargets);
  }
  const deleteAction =
    !canEdit || deleteTargets.length === 0 || (daemonUpload !== undefined && unlistedUpload)
      ? undefined
      : mutationRowAction(
          fileOps,
          'delete',
          deleteTargets[0]?.kind ?? mutationTargetKind,
          deleteRow,
        );
  const deleteLabel = deleteActionLabel(deletesTo, deleteTargets.length);

  return (
    <FileTreeRowMenu onClose={close} className="w-(--anchor-width) min-w-52">
      {rowStatus?.states.map(
        (state) =>
          isReportableFileStatus(state) && (
            <FileStatusMenuSection
              key={state.kind}
              state={state}
              fileName={rowStatus.fileName}
              daemon={daemonUpload}
              revealLabel={revealLabel ?? t`Show in folder`}
              onRemove={onRemoveUpload}
              close={close}
            />
          ),
      )}
      <FileTargetMenuItems
        busy={anyActionBusy}
        primitives={DROPDOWN_FILE_TARGET_MENU_PRIMITIVES}
        folderCreate={
          isFolder && folderPath != null && (fileOps.createPage || fileOps.createFolder)
            ? {
                onNewFile: fileOps.createPage
                  ? () => {
                      closeForInlineSurface();
                      onStartCreating('file', folderPath);
                    }
                  : undefined,
                onNewFolder: fileOps.createFolder
                  ? () => {
                      closeForInlineSurface();
                      onStartCreating('folder', folderPath);
                    }
                  : undefined,
              }
            : undefined
        }
        reveal={revealAction()}
        openWithAi={
          isAsset || !localFs ? undefined : (
            <OpenInAgentContextSubmenu
              input={handoffInput}
              installStates={handoff.installStates}
              dispatch={handoff.dispatch}
              onBeforeLaunch={close}
              restoreFocus={context.restoreFocus}
            />
          )
        }
        copyFullPath={
          localFs
            ? {
                disabled: !workspace,
                onSelect: () => {
                  if (!workspace) return;
                  close();
                  const full = joinBrainPath(
                    workspace.contentDir,
                    relativePath,
                    workspace.pathSeparator,
                  );
                  copyFullPathWithToast(full);
                },
              }
            : undefined
        }
        onOpenInNewTab={
          cloudWeb && daemonUpload === undefined && !link?.unsupported
            ? () => {
                close();
                if (isPageAwaitingCreate(target.treePath)) onOpenWaitingPage(target.treePath);
                else openHashHrefInNewTab(hashForTreeTarget(target));
              }
            : undefined
        }
        onCopyLink={
          cloud && daemonUpload === undefined
            ? () => {
                close();
                copyLinkForHash(hashForTreeTarget(target));
              }
            : undefined
        }
        onCopyRelativePath={() => {
          close();
          copyRelativePathWithToast(relativePath);
        }}
        folderTree={
          isFolder
            ? {
                onExpandAll: showSubtreeExpandAll
                  ? () => {
                      close();
                      onExpandSubtree(item.path);
                    }
                  : undefined,
                onCollapseAll: showSubtreeCollapseAll
                  ? () => {
                      close();
                      onCollapseSubtree(item.path);
                    }
                  : undefined,
              }
            : undefined
        }
        duplicate={
          !canEdit || isLink || duplicateTargets.length === 0
            ? undefined
            : gatedRowAction(
                fileOps[duplicateFileOp] === true,
                duplicateFileOp,
                () => {
                  close();
                  onDuplicate(duplicateTargets);
                },
                waitsForSetup,
              )
        }
        rename={
          !canEdit || isLink
            ? undefined
            : mutationRowAction(fileOps, 'rename', mutationTargetKind, startRenaming)
        }
        delete={deleteAction && { ...deleteAction, label: deleteLabel }}
      />
    </FileTreeRowMenu>
  );
}
export interface FileTreeHandle {
  startCreating(kind: 'file' | 'folder', parentDir: string): void;
  expandAll(): void;
  collapseAll(): void;
  openSearch(): void;
  endSearch(): void;
  revealOpenPage(): void;
  getFolderState(): { folderCount: number; expandedCount: number };
  isCreationTargetCleared(): boolean;
  subscribe(listener: () => void): () => void;
}

const SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL = { dirs: [] } as const;

interface PendingTreeMoves {
  readonly moves: readonly TreeMove[];
  readonly paths: readonly string[];
  readonly entries: readonly FileEntry[];
}

interface PendingTreeMovesBatch {
  readonly rows: readonly MovingRow[];
  readonly focusedAtStart: string | null;
  current: PendingTreeMoves;
  readonly releaseAssetTab: (() => void) | null;
}

interface ClipboardTarget extends FileTreeTarget {
  readonly entryKey: string | undefined;
}

function notMoved(path: string) {
  return namedMessage(msg({ message: '{0} was not moved.' }), { 0: path });
}

interface DropOperation {
  readonly cut?: ClipboardTarget;
  readonly sourcePath: string;
  readonly destinationTreePath: string;
}

interface UnconfirmedTreeMove {
  readonly move: TreeMove;
  readonly paths: readonly string[];
  readonly rows: readonly MovingRow[];
}

function pathsCoveredByTreeMoves(paths: readonly string[], moves: readonly TreeMove[]): string[] {
  return paths.filter((path) =>
    moves.some((move) =>
      move.from.endsWith('/') ? path.startsWith(move.from) : path === move.from,
    ),
  );
}

function clipboardMessage(treePaths: readonly string[], cut: boolean): string {
  if (treePaths.length === 1) {
    const fileName = treePathDisplayName(treePaths[0]);
    return cut
      ? t({ message: `Cut: ${fileName}`, context: 'files clipboard' })
      : t({ message: `Copied: ${fileName}`, context: 'files clipboard' });
  }
  return cut
    ? t({
        message: plural(treePaths.length, { one: 'Cut: # item', other: 'Cut: # items' }),
        context: 'files clipboard',
      })
    : t({
        message: plural(treePaths.length, { one: 'Copied: # item', other: 'Copied: # items' }),
        context: 'files clipboard',
      });
}

export function FileTree({ ref }: { ref?: Ref<FileTreeHandle | null> }) {
  const { t, i18n } = useLingui();
  const [leavesAtMount] = useState(getBrainScopeLeaveCount);
  const connectionsLeft = (signal: AbortSignal) =>
    signal.aborted || getBrainScopeLeaveCount() !== leavesAtMount;
  const renameFailureMessage = ({ message, refusal }: FileChangeFailure) => {
    if (refusal?.type === 'asset-uploading') return assetStillUploadingMessage();
    const stranded = parseStrandedDocs(refusal?.data);
    if (stranded === null) return message;
    const sample = stranded.docs.slice(0, 3);
    const names = sample.join(', ');
    const overflow = stranded.docs.length - sample.length;
    const assetPath = stranded.assetPath;
    const clause =
      overflow > 0
        ? t`The file is at ${assetPath}. These documents still link to it by its old path and need updating: ${names}, +${overflow} more`
        : t`The file is at ${assetPath}. These documents still link to it by its old path and need updating: ${names}`;
    return `${message} ${clause}`;
  };
  const fileOps = useFileOpsCapabilities();
  const { canEdit } = useDocumentAccess();
  const syncedFolderActive = useSyncedFolderActive();
  const fileOpsRef = useRef(fileOps);
  const canEditRef = useRef(canEdit);
  useEffect(() => {
    fileOpsRef.current = fileOps;
    canEditRef.current = canEdit;
  }, [fileOps, canEdit]);
  const {
    activePath,
    activeTarget,
    getFocusedRoute,
    isAutomaticSidebarActivation,
    isNewTabActive,
    openTabs,
    openTarget,
    poolEntries,
    prewarm,
    providerPool,
    reconcileLocalDraftDiscard,
    reconcileLocalDraftRename,
    reconcileLocalRemoval,
    reconcileLocalRename,
    retainActiveUnkeyedAsset,
    tabMountKeys,
  } = useDocumentContext();
  const offlineStatus = useOfflineStatus();
  const pendingBrainId = usePresentedPendingBrain();
  const { notifySidebarFileSelected, cover: filesCover } = useFileSidebar();
  const { resolvedTheme } = useTheme();
  const pageList = usePageList();
  const { addFolder, addPage, documentIndex, filePaths, pageMeta, pages } = pageList;
  const heldPageCreate = useHeldPageCreate();
  const showHiddenFiles = useSettingValue('files.showHidden');
  const sidebarSort = {
    order: useSettingValue('files.sortOrder'),
    lexicographic: useSettingValue('files.nameOrder'),
    reverse: useSettingValue('files.sortReverse'),
  };
  const sidebarSortKey = directorySortSpecKey(sidebarSort);
  const previewTabsEnabled = useSettingValue('editor.previewTabs');
  const previewDisposition = previewOpenDisposition(previewTabsEnabled);
  const previewOpenOptions = {
    disposition: previewDisposition,
    consumeActiveNewTab: true,
  } satisfies OpenTargetOptions;
  const couldNotReachServerTitle = isCloudBrain()
    ? t`Can't reach the cloud. Files will load when you reconnect.`
    : t`Could not reach server`;
  const {
    documents: listedDocuments,
    setDocuments,
    transformDocuments,
    recordOptimisticAdd,
    reread,
    loading,
    error,
    setError,
    reconnecting,
    relaunchInFlight,
    truncatedShownCount,
    observeExpandedFolderPaths,
    ensureDirectoriesLoaded,
    loadMore,
    prefetchFolder,
    directoriesWithMore,
    loadingDirectories,
    setSearchActive,
    searchCoverage,
  } = useFileTreeListing({
    showHiddenFiles,
    sort: sidebarSort,
    messages: {
      fallbackErrorTitle: t`Failed to load documents`,
      couldNotReachServerTitle,
    },
  });
  const {
    statuses: assetUploadStatuses,
    waitingPaths: waitingUploadPaths,
    retryingPaths: retryingUploadPaths,
    settled: settledUploadRows,
    dropped: droppedUploadRows,
  } = usePendingUploadSources();
  const uploadLimits = useUploadLimits();
  const pendingUploadVisibility = { showHiddenFiles };
  const pendingUploadRows = withPendingUploadRows(
    listedDocuments,
    assetUploadStatuses,
    waitingUploadPaths,
    pendingUploadVisibility,
    { settled: settledUploadRows, dropped: droppedUploadRows },
  );
  const pendingTreeCreates = usePendingTreeCreates();
  const pendingTreeRemovals = usePendingTreeRemovals();
  const { pendingPaths: pendingUploadPaths } = pendingUploadRows;
  const documentsBeforeRemovals = pendingUploadRows.documents;
  const { documents, pendingPaths: pendingCreatePaths } = withPendingTreeCreates(
    withoutPendingTreeRemovals(documentsBeforeRemovals, pendingTreeRemovals),
    pendingTreeCreates,
  );
  function navigationTargetForDocument(
    documentPath: string,
    size: number | null | undefined,
  ): ResolvedNavigationTarget {
    return (
      largeFileNavigationTarget(documentPath, size ?? pageMeta.get(documentPath)?.size) ?? {
        kind: 'doc',
        target: documentPath,
        documentPath,
      }
    );
  }
  const [renameHint, setRenameHint] = useState<RenameHint | null>(null);
  const [busyPlaces] = useState(treeBusyPlaces);
  const busySnapshot = useSyncExternalStore(
    busyPlaces.subscribe,
    busyPlaces.snapshot,
    busyPlaces.snapshot,
  );
  const pathsAwaitingCreate = treePathsAwaitingCreate(pendingTreeCreates).join('\n');
  useEffect(() => {
    if (pathsAwaitingCreate === '') return;
    const claim = busyPlaces.claim(pathsAwaitingCreate.split('\n'), { shown: false });
    return () => claim.release();
  }, [busyPlaces, pathsAwaitingCreate]);
  const pendingTreeMovesRef = useRef<readonly PendingTreeMovesBatch[]>([]);
  const unconfirmedTreeMovesRef = useRef<readonly UnconfirmedTreeMove[]>([]);
  const movedExpandedFoldersRef = useRef<ReadonlySet<string>>(new Set());
  const [deleteRequest, setDeleteRequest] = useState<FileTreeDeleteRequest | null>(null);
  const answerTrashRef = useRef<FileTreeDeleteRequest['answer']>(undefined);
  const uploadRemoval = useConfirmationRequest<string>();
  const { conflicts: activeConflicts } = useConflicts();
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const deletesTo = useDeleteDestination();
  const access = usePresentedBrainAccessAt(getBrainScope().brainPath);
  const localFiles = useLocalFilesConfirmed();
  const [creationDirCleared, setCreationDirCleared] = useState(false);
  const creationDirClearedRef = useRef(creationDirCleared);
  const handleListenersRef = useRef<Set<() => void>>(new Set());

  const documentsRef = useRef(documents);
  const documentsBeforeRemovalsRef = useRef(documentsBeforeRemovals);
  const stillUploadingPaths = stillUploadingTreePaths(
    pendingUploadRows,
    assetUploadStatuses,
    waitingUploadPaths,
  );
  const stillUploadingPathsRef = useRef(stillUploadingPaths);
  const withPendingRowsRef = useRef((entries: readonly FileEntry[]) => entries);
  const pendingCreatePathsRef = useRef(pendingCreatePaths);
  const awaitingCreatePathsRef = useRef(pathsAwaitingCreate);
  const openTabsRef = useRef(openTabs);
  const pageMetaRef = useRef(pageMeta);
  const documentIndexRef = useRef(documentIndex);
  const pendingExactFileSelectionRef = useRef<{ path: string; row: HTMLElement } | null>(null);
  function reportUnsupportedLink() {
    toast.show({
      title: t`This version of OpenKnowledge can't open this link.`,
      tone: 'error',
    });
  }
  function navigateWithPulse(
    target:
      | {
          kind: 'doc';
          documentPath: string;
          size?: number;
          itemId?: string;
          disposition?: OpenTargetOptions['disposition'];
        }
      | { kind: 'folder'; folderPath: string }
      | { kind: 'asset'; assetPath: string; entries?: readonly FileEntry[] },
    openingRow?: HTMLElement,
  ) {
    let editorPath: string | null = null;
    if (target.kind === 'doc') {
      const resolved = navigationTargetForDocument(target.documentPath, target.size);
      const itemId =
        target.itemId ??
        targetIdentity({ kind: 'file', path: target.documentPath }, documentsRef.current).id;
      const disposition = target.disposition ?? previewDisposition;
      openTarget(resolved, {
        ...previewOpenOptions,
        disposition,
        itemId,
        ...(openingRow !== undefined && openingRow === deepActiveElement()
          ? { fileTreeRow: openingRow }
          : {}),
      });
      pushHashWithoutNavigation(hashFromDocOrArtifactName(target.documentPath), disposition);
      if (resolved.kind === 'doc') editorPath = resolved.documentPath;
    } else if (target.kind === 'folder') {
      const folderPath = folderPageThroughLinks(target.folderPath, documentsRef.current);
      const itemId = targetIdentity({ kind: 'folder', path: folderPath }, documentsRef.current).id;
      openTarget(
        { kind: 'folder', target: folderPath, folderPath },
        { ...previewOpenOptions, itemId },
      );
      pushHashWithoutNavigation(hashFromFolderPath(folderPath), previewDisposition);
    } else {
      const currentEntries = target.entries ?? documentsRef.current;
      const entry = currentEntries.find(
        (item): item is Extract<FileEntry, { kind: 'asset' }> =>
          isAssetEntry(item) && item.path === target.assetPath,
      );
      if (entry?.link?.unsupported) return reportUnsupportedLink();
      openTarget(
        {
          kind: 'asset',
          target: target.assetPath,
          assetPath: target.assetPath,
          mediaKind: entry?.mediaKind ?? null,
        },
        {
          ...previewOpenOptions,
          itemId: entry?.uploadState === undefined ? entryIdentity(entry).id : undefined,
        },
      );
      pushHashWithoutNavigation(hashFromAssetPath(target.assetPath), previewDisposition);
    }
    notifySidebarFileSelected(editorPath);
  }
  function activateTreePath(
    treePath: string,
    entries: readonly FileEntry[] = documents,
    openingRow?: HTMLElement,
  ): 'doc' | 'non-doc' | 'none' {
    if (isPendingCreatePath(treePath) && !isPageAwaitingCreate(treePath)) return 'none';
    if (localOnlyPathsRef.current.has(treePath)) {
      if (!treePath.endsWith('/')) void openLocalOnlyFile(treePath);
      return 'non-doc';
    }
    const action = resolveFileTreeSelectionAction(treePath, entries);
    if (action.kind === 'none') {
      if (action.reason === 'unsupported-link') reportUnsupportedLink();
      else console.debug('[FileTree] Dropped selection for unknown path:', treePath);
      return 'none';
    }
    if (action.kind === 'asset') {
      const row = findEntryByTreePath(treePath, entries);
      openTarget(
        {
          kind: 'asset',
          target: action.path,
          assetPath: action.path,
          mediaKind: action.mediaKind,
        },
        {
          ...previewOpenOptions,
          itemId:
            row && isAssetEntry(row) && row.uploadState === undefined
              ? entryIdentity(row).id
              : undefined,
        },
      );
      pushHashWithoutNavigation(action.hash, previewDisposition);
      notifySidebarFileSelected();
      return 'non-doc';
    }
    if (action.kind === 'folder') {
      navigateWithPulse({ kind: 'folder', folderPath: action.path });
      return 'non-doc';
    }
    const row = findEntryByTreePath(treePath, entries);
    const docEntry = row && isDocumentEntry(row) ? row : undefined;
    navigateWithPulse(
      {
        kind: 'doc',
        documentPath: action.path,
        itemId: entryIdentity(docEntry).id,
        size: docEntry?.size,
      },
      openingRow,
    );
    return 'doc';
  }
  const activePathRef = useRef(activePath);
  const assetTreePaths = new Set(
    documents.filter(isAssetEntry).map((entry) => fileEntryToTreePath(entry)),
  );
  const assetTreePathsRef = useRef(assetTreePaths);
  const localOnlyPaths = localOnlyTreePaths(documents);
  const localOnlyPathsRef = useRef(localOnlyPaths);
  const localOnlySignature = [...localOnlyPaths].sort().join('\0');
  const rowDecorationIndex = buildRowDecorationIndex(documents);
  const rowDecorationIndexRef = useRef(rowDecorationIndex);
  const offlineCandidates =
    pendingBrainId === null &&
    offlineStatus.cloud &&
    offlineStatus.connection === 'offline' &&
    offlineStatus.availability !== null
      ? offlineUnavailableTreePaths(
          listedDocuments,
          offlineStatus.availability,
          loadedPaths(poolEntries),
          pageList,
        )
      : NO_TREE_PATHS;
  const busyRows = new Set([
    ...loadingDirectories,
    ...[...busySnapshot.shown].flatMap((treePath) => [
      treePath,
      ...computeTreeAncestorPaths(treePath),
    ]),
  ]);
  const rowStatuses = useFileStatusesByTreePath(pendingUploadRows, {
    daemonStatuses: assetUploadStatuses,
    waitingPaths: waitingUploadPaths,
    retryingPaths: retryingUploadPaths,
    busyPaths: busyRows,
    offlineUnavailable: offlineCandidates,
  });
  const activeAncestorTreePathsRef = useRef<string[]>([]);
  const collapsedActiveAncestorsRef = useRef<Set<string>>(new Set());
  const selectionEventRef = useRef<Event | null>(null);
  const pinnedFolderClickRef = useRef<{ event: MouseEvent; path: string } | null>(null);
  const pendingCreateRef = useRef<PendingCreate | null>(null);
  const committingCreateRef = useRef<PendingCreate | null>(null);
  const [createAfterListing, setCreateAfterListing] = useState<{
    kind: 'file' | 'folder';
    parentDir: string;
  } | null>(null);
  const namingReturnRef = useRef<(() => void) | null>(null);
  const pageRenameRef = useRef<PageRename | null>(null);
  const rowBeforeSearchRef = useRef<string | null>(null);
  const endNamingRef = useRef<(removedPath?: string) => void>(() => {});
  const pendingCreateTreePaths = () => [
    ...pendingCreatePathsRef.current,
    ...(pendingCreateRef.current === null ? [] : [pendingCreateRef.current.renamePath]),
    ...(committingCreateRef.current === null ? [] : [committingCreateRef.current.renamePath]),
  ];
  const isPendingCreatePath = (treePath: string) =>
    pendingCreateTreePaths().some((pending) => sameTreePath(pending, treePath));
  const isSettlingCreatePath = (treePath: string) =>
    isPendingCreatePath(treePath) &&
    (pendingCreateRef.current === null ||
      !sameTreePath(pendingCreateRef.current.renamePath, treePath));
  const isPendingCreateTarget = (target: FileTreeTarget) =>
    target.kind !== 'asset' &&
    [...pendingCreateTreePaths(), ...awaitingCreatePathsRef.current.split('\n')].some(
      (treePath) =>
        treePath.endsWith('/') === (target.kind === 'folder') &&
        stripTrailingSlash(treePath) === target.path,
    );
  const skipNextResetSignatureRef = useRef<string | null>(null);
  const hoveredPrewarmDocRef = useRef<string | null>(null);
  const mirroredSelectionPathRef = useRef<string | null>(null);
  const revealRef = useRef<FileTreeReveal | null>(null);
  const preserveSelectionRef = useRef(false);
  const rowToNameRef = useRef<string | null>(null);
  const suppressSelectionRef = useRef(false);
  const sidebarDragInProgressRef = useRef(false);
  const sidebarDragClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const externalFileDropTargetRef = useRef<{ row: HTMLElement | null; root: HTMLElement | null }>({
    row: null,
    root: null,
  });
  const uploadExternalDropRef = useRef<(roots: readonly DroppedRoot[], parentDir: string) => void>(
    () => {},
  );
  const draggedTreePathsRef = useRef<(treePath: string) => readonly string[]>((path) => [path]);
  const isLocalOnlyFolderRef = useRef<(folderPath: string) => boolean>(() => false);
  const observeExpandedFolderPathsRef = useRef<(paths: readonly string[]) => void>(() => {});
  const sidebarSortRef = useRef(sidebarSort);
  const entryByTreePathRef = useRef<ReadonlyMap<string, FileEntry>>(new Map());
  const nestedParentsRef = useRef<NestedFileParents>(NO_NESTED_PARENTS);
  const [expandedNestPages, setExpandedNestPages] = useState<ReadonlySet<string>>(() => new Set());
  const fileTreeHostRef = useRef<HTMLDivElement | null>(null);
  const handleSelectionChangeRef = useRef<(selectedPaths: readonly string[]) => void>(() => {});
  const handleRenameRef = useRef<(event: FileTreeRenameEvent) => void>(() => {});
  const handleRenameErrorRef = useRef<(message: string) => void>((message) =>
    toast.show({ title: message, tone: 'error' }),
  );
  const handleDropCompleteRef = useRef<(event: FileTreeDropResult) => void>(() => {});
  const activeTargetRef = useRef(activeTarget);
  const [emptyExternalFileDropActive, setEmptyExternalFileDropActive] = useState(false);
  const checkingFiles = slowFolderChecks.useRows().length > 0;

  useEffect(() => {
    if (loading || documents.length === 0) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const shadowRoot = shadow;

    function clearSidebarDragInProgressSoon() {
      if (sidebarDragClearTimerRef.current !== null) {
        clearTimeout(sidebarDragClearTimerRef.current);
      }
      sidebarDragClearTimerRef.current = setTimeout(() => {
        sidebarDragInProgressRef.current = false;
        sidebarDragClearTimerRef.current = null;
        forgetSidebarDragPayload();
      }, 0);
    }

    function handleDragStart(event: Event) {
      if (!(event instanceof DragEvent)) return;
      const item = findTreeItemElement(event);
      const rawPath = item?.dataset.itemPath;
      if (!rawPath) return;

      const treePath =
        item.dataset.itemType === 'folder' ? folderPathToTreeDirectoryPath(rawPath) : rawPath;
      const payloadOf = (path: string) => {
        const entry = entryByTreePathRef.current.get(path);
        return sidebarDragPayloadForTreePath(
          path,
          entry ? [entry] : documentsRef.current,
          documentIndexRef.current,
          pageMetaRef.current,
        );
      };
      const payload = payloadOf(treePath);
      if (!payload) return;
      const marked = draggedTreePathsRef.current(treePath).flatMap((path) => payloadOf(path) ?? []);

      if (sidebarDragClearTimerRef.current !== null) {
        clearTimeout(sidebarDragClearTimerRef.current);
        sidebarDragClearTimerRef.current = null;
      }
      sidebarDragInProgressRef.current = true;
      if (event.dataTransfer) writeSidebarDragPayload(event.dataTransfer, payload, marked);
    }

    function finalizeSidebarDragStart(event: Event) {
      if (!(event instanceof DragEvent)) return;
      if (!hasSidebarDragType(event.dataTransfer)) return;
      if (event.defaultPrevented) {
        sidebarDragInProgressRef.current = false;
        forgetSidebarDragPayload();
        return;
      }
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copyMove';
    }

    function resolveLocalSafeExternalFileDropTarget(event: DragEvent) {
      const target = resolveExternalFileDropTarget(event);
      if (!target) return null;
      return isLocalOnlyFolderRef.current(target.parentDir) ? null : target;
    }

    function handleExternalFileDragOver(event: Event) {
      if (!fileOpsRef.current.upload) {
        if (fileOpsWaitForSetup() && event instanceof DragEvent && isExternalFileDrag(event))
          event.preventDefault();
        return;
      }
      if (!(event instanceof DragEvent)) return;
      if (!isExternalFileDrag(event)) return;
      const target = resolveLocalSafeExternalFileDropTarget(event);
      if (!target) {
        clearExternalFileDropAffordance(externalFileDropTargetRef);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      setExternalFileDropAffordance(externalFileDropTargetRef, target);
    }

    function handleExternalFileDragLeave(event: Event) {
      if (!(event instanceof DragEvent)) return;
      if (!isExternalFileDrag(event)) return;
      const related = event.relatedTarget;
      if (related instanceof Node && shadowRoot.contains(related)) return;
      clearExternalFileDropAffordance(externalFileDropTargetRef);
    }

    function handleExternalFileDrop(event: Event) {
      if (!fileOpsRef.current.upload) {
        event.preventDefault();
        if (fileOpsWaitForSetup() && event instanceof DragEvent && isExternalFileDrag(event))
          toast.show({ title: uploadsWhileSettingUpMessage(), tone: 'error' });
        return;
      }
      if (!(event instanceof DragEvent)) return;
      if (!isExternalFileDrag(event)) return;
      const target = resolveLocalSafeExternalFileDropTarget(event);
      const roots = event.dataTransfer ? captureExternalDrop(event.dataTransfer) : [];
      if (!target || roots.length === 0) {
        clearExternalFileDropAffordance(externalFileDropTargetRef);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      clearExternalFileDropAffordance(externalFileDropTargetRef);
      uploadExternalDropRef.current(roots, target.parentDir);
    }

    shadow.addEventListener('dragstart', handleDragStart, { capture: true });
    shadow.addEventListener('dragstart', finalizeSidebarDragStart);
    shadow.addEventListener('dragover', handleExternalFileDragOver, { capture: true });
    shadow.addEventListener('dragleave', handleExternalFileDragLeave, { capture: true });
    shadow.addEventListener('drop', handleExternalFileDrop, { capture: true });
    shadow.addEventListener('dragend', clearSidebarDragInProgressSoon, { capture: true });
    for (const type of SIDEBAR_DRAG_END_EVENTS)
      window.addEventListener(type, clearSidebarDragInProgressSoon, true);
    return () => {
      shadow.removeEventListener('dragstart', handleDragStart, { capture: true });
      shadow.removeEventListener('dragstart', finalizeSidebarDragStart);
      shadow.removeEventListener('dragover', handleExternalFileDragOver, { capture: true });
      shadow.removeEventListener('dragleave', handleExternalFileDragLeave, { capture: true });
      shadow.removeEventListener('drop', handleExternalFileDrop, { capture: true });
      shadow.removeEventListener('dragend', clearSidebarDragInProgressSoon, { capture: true });
      for (const type of SIDEBAR_DRAG_END_EVENTS)
        window.removeEventListener(type, clearSidebarDragInProgressSoon, true);
      clearExternalFileDropAffordance(externalFileDropTargetRef);
      if (sidebarDragClearTimerRef.current !== null) {
        clearTimeout(sidebarDragClearTimerRef.current);
        sidebarDragClearTimerRef.current = null;
        forgetSidebarDragPayload();
      }
      sidebarDragInProgressRef.current = false;
    };
  }, [documents.length, loading]);

  useEffect(() => () => forgetSidebarDragPayload(), []);

  const {
    selectedFilePath,
    selectedFolderPath,
    navigationPath: activeNavigationPath,
  } = resolveFileTreeSelection(activeTarget, isNewTabActive ? null : activePath, {
    isKnownDocument: (documentPath) =>
      pages.has(documentPath) ||
      (brainCapabilities().textDocuments === 'by-name' && filePaths.has(documentPath)),
  });
  const baseActiveTreeSelection: { treePath: string; selectionId: string } | null = selectedFilePath
    ? {
        treePath: treePathForDocument(selectedFilePath, documents),
        selectionId: docTabId(selectedFilePath),
      }
    : selectedFolderPath
      ? {
          treePath: folderPathToTreeDirectoryPath(selectedFolderPath),
          selectionId: folderTabId(selectedFolderPath),
        }
      : activeTarget?.kind === 'asset'
        ? { treePath: activeTarget.assetPath, selectionId: assetTabId(activeTarget.assetPath) }
        : null;
  const baseActiveTreePath = baseActiveTreeSelection?.treePath ?? null;
  const activeTreePath = creationDirCleared ? null : baseActiveTreePath;
  const activeTreePathRef = useRef(activeTreePath);
  const activeSelectionId = baseActiveTreeSelection?.selectionId ?? null;

  const handoffInstallStates = useInstalledAgents().states;
  const { dispatch: dispatchHandoff } = useHandoffDispatch();
  const handoff = {
    installStates: handoffInstallStates,
    dispatch: dispatchHandoff,
  };
  const isLinkRow = (path: string) => {
    const { linksByTreePath } = rowDecorationIndexRef.current;
    return linksByTreePath.has(path) || linksByTreePath.has(folderPathToTreeDirectoryPath(path));
  };
  const isRowRenameAvailable = (path: string) =>
    !isLinkRow(path) &&
    !rowActionsHeld(busyPlaces, [path]) &&
    !isSettlingCreatePath(path) &&
    !localOnlyPathsRef.current.has(path) &&
    fileOpsRef.current[
      fileOpForTarget('rename', assetTreePathsRef.current.has(path) ? 'asset' : 'file')
    ] === true;

  function canDrop(context: FileTreeDropContext) {
    return (
      context.draggedPaths.every(isRowRenameAvailable) &&
      !busyPlaces.overlaps(
        context.draggedPaths.map((sourcePath) =>
          computeTreeDropDestinationPath(sourcePath, context.target),
        ),
      ) &&
      !context.draggedPaths.some(isPendingCreatePath) &&
      !isPendingCreatePath(context.target.directoryPath ?? '') &&
      !localOnlyPathsRef.current.has(context.target.directoryPath ?? '')
    );
  }

  const [treeSearch, setTreeSearch] = useState({ open: false, typed: false, matches: 0 });
  const handleSearchChangeRef = useRef<(value: string | null) => void>(() => {});

  const [rowHeight] = useState(() => fileTreeRowHeight());
  const { model } = useFileTree({
    paths: [],
    sort: (left, right) =>
      compareFileTreeCandidates(
        left,
        right,
        entryByTreePathRef.current,
        sidebarSortRef.current,
        nestedParentsRef.current,
      ),
    initialExpansion: 'closed',
    search: true,
    searchBlurBehavior: isCloudBrain() ? 'retain-on-menu' : 'close',
    fileTreeSearchMode: 'hide-non-matches',
    onSearchChange: (value) => handleSearchChangeRef.current(value),
    initialVisibleRowCount: 18,
    stickyFolders: true,
    ...FILE_TREE_DENSITY_OPTIONS,
    itemHeight: rowHeight,
    icons: FILE_TREE_ICONS,
    unsafeCSS: FILE_TREE_UNSAFE_CSS,
    composition: fileTreeRowMenuComposition(),
    dragAndDrop: {
      canDrag: (paths) => {
        if (!paths.every(isRowRenameAvailable) || paths.some(isPendingCreatePath)) return false;
        sidebarDragInProgressRef.current = true;
        return true;
      },
      canDrop,
      onDropComplete: (event) => handleDropCompleteRef.current(event),
      onDropError: (message) => {
        toast.show({ title: message, tone: 'error' });
      },
    },
    renaming: {
      canRename: (item) => {
        if (isLinkRow(item.path)) {
          toast.show({ title: linkOnlyDeletableMessage(), tone: 'error' });
          return false;
        }
        namingReturnRef.current = null;
        const path = item.isFolder ? folderPathToTreeDirectoryPath(item.path) : item.path;
        const canName = isRowRenameAvailable(item.path) && !busyPlaces.overlaps([path]);
        rowToNameRef.current = canName ? path : null;
        return canName;
      },
      onRename: (event) => handleRenameRef.current(event),
      onError: (message) => handleRenameErrorRef.current(message),
    },
    onSelectionChange: (selectedPaths) => handleSelectionChangeRef.current(selectedPaths),
    renderRowDecoration: ({ item }) => {
      const link = rowDecorationIndexRef.current.linksByTreePath.get(
        item.kind === 'file' ? item.path : folderPathToTreeDirectoryPath(item.path),
      );
      if (link) {
        const targetPath = link.target;
        if (link.unsupported)
          return {
            icon: LINK_DECORATION_ICON_ID,
            title: t`This version of OpenKnowledge can't open this link.`,
          };
        return link.broken
          ? { icon: BROKEN_LINK_DECORATION_ICON_ID, title: t`Broken symlink to ${targetPath}` }
          : { icon: LINK_DECORATION_ICON_ID, title: t`Symlink to ${targetPath}` };
      }
      if (item.kind === 'file') {
        const doc = rowDecorationIndexRef.current.docsByTreePath.get(item.path);
        if (doc?.isSymlink) {
          const targetPath = doc.targetPath;
          return {
            icon: LINK_DECORATION_ICON_ID,
            title: targetPath ? t`Symlink to ${targetPath}` : t`Symlink`,
          };
        }
        if (isAgentTreePath(item.path)) {
          return {
            icon: AGENT_DECORATION_ICON_ID,
            title: t`Agent configuration file`,
          };
        }
        return null;
      }
      const folder = rowDecorationIndexRef.current.foldersByTreeDirectoryPath.get(
        folderPathToTreeDirectoryPath(item.path),
      );
      if (folder?.isSymlink) {
        const targetPath = folder.targetPath;
        return {
          icon: LINK_DECORATION_ICON_ID,
          title: targetPath ? t`Symlink to ${targetPath}` : t`Symlink`,
        };
      }
      return null;
    },
  });

  function normalizeSelectionPath(treePath: string): string {
    const item = model.getItem(treePath) ?? model.getItem(folderPathToTreeDirectoryPath(treePath));
    if (item?.isDirectory()) {
      return folderPathToTreeDirectoryPath(treeDirectoryPathToFolderPath(item.getPath()));
    }
    return treePath;
  }

  const treePaths = documentsToTreePaths(documents);
  const nestsFiles = sidebarSort.order === 'folders_nests_files';
  const namesakeFilePaths: string[] = [];
  if (!nestsFiles) {
    const treePathSet = new Set(treePaths);
    for (const path of treePaths) {
      if (getFileExtension(path).toLowerCase() !== '.md' || assetTreePaths.has(path)) continue;
      const stem = path.slice(0, -3);
      if (treePathSet.has(stem) && !getFileExtension(stem)) namesakeFilePaths.push(stem);
    }
  }
  const namesakeFileSignature = treePathSignature(namesakeFilePaths);
  const fileLabel = t`File`;
  const nestedParents = nestsFiles ? nestedFileParents(treePaths) : NO_NESTED_PARENTS;
  const pinnedNestPages = pinnedNestPagesFor(nestedParents, [
    ...(baseActiveTreePath === null ? [] : [baseActiveTreePath]),
    ...pendingUploadPaths,
    ...stillUploadingPaths,
  ]);
  const pinnedNestPagesSignature = treePathSignature(pinnedNestPages);
  const pinnedNestPagesRef = useRef(pinnedNestPages);
  const shownNestPages = withNestPagesExpanded(expandedNestPages, pinnedNestPages);
  const shownNestPagesRef = useRef(shownNestPages);
  const nestedFiles = nestedFileView(nestsFiles ? treePaths : [], shownNestPages, nestedParents);
  const hiddenNestedFiles = treePathSignature(nestedFiles.hiddenPaths);
  const hiddenNestedFilesRef = useRef(hiddenNestedFiles);
  const modelTreePaths = nestsFiles ? nestedFiles.visiblePaths : treePaths;
  const treePathsSignature = treePathSignature(modelTreePaths);
  const treePathsRef = useRef(treePaths);
  const modelTreePathsRef = useRef(modelTreePaths);
  const entriesByTreePath = entryByTreePath(documents);
  const nestedRows: ReadonlyMap<string, NestedRowState> = nestsFiles
    ? nestedRowStates(nestedFiles, shownNestPages, (left, right) =>
        compareFileTreeCandidates(
          treePathSortCandidate(left),
          treePathSortCandidate(right),
          entriesByTreePath,
          sidebarSort,
          nestedFiles.parents,
        ),
      )
    : NO_NESTED_ROWS;
  const nestedRowsRef = useRef(nestedRows);
  const nestedRowsSignature = nestedRowStatesSignature(nestedRows);
  const visibleModelTreePaths = (paths: readonly string[]): readonly string[] =>
    sidebarSortRef.current.order === 'folders_nests_files'
      ? nestedFileView(paths, shownNestPagesRef.current).visiblePaths
      : paths;
  const folderTreePaths = collectTreeFolderPathsFromDocuments(documents);
  const folderTreePathsRef = useRef(folderTreePaths);

  const activeAncestorTreePaths = selectedFolderPath
    ? computeTreeAncestorPaths(folderPathToTreeDirectoryPath(selectedFolderPath)).slice(0, -1)
    : computeTreeAncestorPaths(activeTreePath ?? activeNavigationPath);
  const activeAncestorTreePathsSignature = activeAncestorTreePaths.join('\0');

  const treeExpansionOf = (folderPath: string): FolderExpansionState => {
    const item = asDirectoryHandle(model.getItem(folderPath));
    if (item === null) return 'absent';
    return item.isExpanded() ? 'expanded' : 'collapsed';
  };

  const pendingTreeMoves = () => [
    ...pendingTreeMovesRef.current.flatMap((batch) => batch.current.moves),
    ...unconfirmedTreeMovesRef.current.map((kept) => kept.move),
  ];

  const pathsWithPendingTreeMoves = (paths: readonly string[]) =>
    withPendingTreeMoves(
      [
        ...paths,
        ...pendingTreeMovesRef.current.flatMap((batch) => batch.current.paths),
        ...unconfirmedTreeMovesRef.current.flatMap((kept) => kept.paths),
      ],
      pendingTreeMoves(),
    );

  const collectExpandedFolderTreePaths = () => {
    const expanded = new Set<string>();
    for (const folderPath of pathsWithPendingTreeMoves(folderTreePathsRef.current).filter((path) =>
      path.endsWith('/'),
    )) {
      const item = asDirectoryHandle(model.getItem(folderPath));
      if (item?.isExpanded()) {
        expanded.add(folderPath);
      }
    }
    const carried = foldersStillCarried(
      movedExpandedFoldersRef.current,
      [...folderTreePathsRef.current, ...treePathsRef.current],
      treeExpansionOf,
    );
    if (carried.size !== movedExpandedFoldersRef.current.size)
      movedExpandedFoldersRef.current = carried;
    for (const folderPath of carried) expanded.add(folderPath);
    return expanded;
  };

  const expandedPathsForReset = (nextDocuments?: readonly FileEntry[]) => {
    const nextFolderPaths = new Set(
      pathsWithPendingTreeMoves(
        collectTreeFolderPathsFromDocuments(nextDocuments ?? documentsRef.current),
      ).filter((path) => path.endsWith('/')),
    );
    const expanded = collectExpandedFolderTreePaths();
    for (const ancestor of activeAncestorTreePathsRef.current) {
      if (collapsedActiveAncestorsRef.current.has(ancestor)) break;
      expanded.add(ancestor);
    }
    return [...expanded].filter(
      (path) => nextFolderPaths.has(path) && hasExpandedAncestry(path, expanded),
    );
  };

  const moveRow = (row: MovingRow, place: string) => {
    if (row.at === place || model.getItem(row.at) === null) return;
    if (model.getItem(place) === null) model.move(row.at, place);
    else if (model.getFocusedPath() === row.at) model.focusPath(place);
    else return;
    row.at = place;
    const selected = model.getSelectedPaths();
    if (place === row.from && selected.length === 1 && selected[0] === place)
      mirroredSelectionPathRef.current = place;
  };

  const resetModelPaths = (
    paths: readonly string[],
    shown?: readonly FileEntry[],
    settledRows: readonly MovingRow[] = [],
  ) => {
    const listed = new Set(paths);
    const moves = pendingTreeMoves();
    const changing = [...pendingTreeMovesRef.current, ...unconfirmedTreeMovesRef.current];
    for (const row of [...changing.flatMap(({ rows }) => rows), ...settledRows]) {
      const place = withPendingTreeMoves([row.from], moves)[0] ?? row.from;
      if (listed.has(place)) moveRow(row, place);
    }
    model.resetPaths(paths, { initialExpandedPaths: expandedPathsForReset(shown) });
  };

  const resetModelToDocuments = (
    nextDocuments?: readonly FileEntry[],
    settledRows?: readonly MovingRow[],
  ) => {
    const shown = withPendingRowsRef.current(nextDocuments ?? documentsRef.current);
    resetModelPaths(
      pathsWithPendingTreeMoves(visibleModelTreePaths(documentsToTreePaths(shown))),
      shown,
      settledRows,
    );
  };

  const clearPendingTreeMoves = (batch: PendingTreeMovesBatch) => {
    pendingTreeMovesRef.current = pendingTreeMovesRef.current.filter((other) => other !== batch);
    batch.releaseAssetTab?.();
  };

  const beginPendingTreeMoves = (
    moves: readonly TreeMove[],
    signal: AbortSignal,
    typedAt?: string,
  ): PendingTreeMovesBatch => {
    movedExpandedFoldersRef.current = new Set([
      ...movedExpandedFoldersRef.current,
      ...expandedFoldersMovedBy(folderTreePathsRef.current, moves, treeExpansionOf),
    ]);
    const paths = pathsCoveredByTreeMoves(modelTreePathsRef.current, moves);
    const retainedPaths = new Set(paths);
    const entries = documentsRef.current.filter((entry) =>
      retainedPaths.has(fileEntryToTreePath(entry)),
    );
    const active = activeTargetRef.current;
    const releaseAssetTab =
      active?.kind === 'asset' &&
      moves.some(({ from }) => from.endsWith('/') && active.assetPath.startsWith(from))
        ? retainActiveUnkeyedAsset(active.assetPath, signal)
        : null;
    const batch: PendingTreeMovesBatch = {
      rows: moves.map(({ from, to }) => ({
        from,
        at: typedAt ?? (model.getItem(from) === null ? to : from),
      })),
      focusedAtStart: model.getFocusedPath(),
      current: { moves, paths, entries },
      releaseAssetTab,
    };
    pendingTreeMovesRef.current = [...pendingTreeMovesRef.current, batch];
    return batch;
  };

  const treePathPlace = (treePath: string): PendingTreeRemoval =>
    treePath.endsWith('/')
      ? { kind: 'folder', path: treeDirectoryPathToFolderPath(treePath) }
      : { kind: 'file', path: treePath };

  const rereadParentsOf = (paths: readonly string[]) =>
    Promise.all(
      [...new Set(paths.map((path) => treeDirectoryPathToFolderPath(entryParentPath(path))))].map(
        (folderPath) => reread(folderPath),
      ),
    );

  const keepUnconfirmedTreeMove = (batch: PendingTreeMovesBatch, move: TreeMove) => {
    const kept: UnconfirmedTreeMove = {
      move,
      paths: pathsCoveredByTreeMoves(batch.current.paths, [move]),
      rows: batch.rows.filter(({ from }) => from === move.from),
    };
    unconfirmedTreeMovesRef.current = [...unconfirmedTreeMovesRef.current, kept];
    void rereadParentsOf([move.from, move.to]).then(() => {
      unconfirmedTreeMovesRef.current = unconfirmedTreeMovesRef.current.filter(
        (other) => other !== kept,
      );
      resetModelToDocuments(undefined, kept.rows);
    });
  };

  const settlePendingTreeMoves = (
    batch: PendingTreeMovesBatch,
    moved: readonly TreeMove[],
    aborted: boolean,
  ) => {
    const settled = aborted ? [] : moved;
    movedExpandedFoldersRef.current = foldersMovedBy(movedExpandedFoldersRef.current, settled);
    const pending = batch.current;
    const paths = pathsCoveredByTreeMoves(pending.paths, settled);
    const retainedPaths = new Set(paths);
    batch.current = {
      moves: settled,
      paths,
      entries: pending.entries.filter((entry) => retainedPaths.has(fileEntryToTreePath(entry))),
    };
  };

  const earlierWritesTouching = (places: readonly PendingTreeRemoval[], claim: BusyClaim) => {
    const trashing = trashesTouching(places);
    if (trashing === null) return claim.waitsFor;
    if (claim.waitsFor === null) return trashing;
    return Promise.all([trashing, claim.waitsFor]);
  };

  function movedCount(total: number) {
    return plural(total, { one: 'Moved # item', other: 'Moved # items' });
  }

  function startMoveProgress(total: number) {
    if (total < 2) return null;
    const announced = plural(total, { one: 'Moving # item', other: 'Moving # items' });
    const message = (moved: number) => (
      <>
        <span className="sr-only">{announced}</span>
        <span aria-hidden="true">
          {plural(total, { one: `Moving ${moved} of # item`, other: `Moving ${moved} of # items` })}
        </span>
      </>
    );
    const id = toast.show({ title: message(0), lifetime: { kind: 'loading' } });
    return {
      advance(moved: number) {
        toast.show({ title: message(moved), id, lifetime: { kind: 'loading' } });
      },
      succeed() {
        toast.show({
          title: movedCount(total),
          tone: 'success',
          id,
        });
      },
      fail(
        message: string,
        moved: number,
        cause: 'refused' | 'unknown' | 'unconfirmed',
        skipped: number,
      ) {
        if (cause === 'unconfirmed') refreshAfterUnconfirmedChange();
        const description =
          skipped > 0 && moved + skipped === total
            ? movedCount(moved)
            : cause === 'unconfirmed'
              ? moved === 0
                ? t`Nothing was moved, and one could not be confirmed. The rest stayed where they were.`
                : moved + 1 === total
                  ? t`Moved ${moved} of ${total}. The last one could not be confirmed.`
                  : t`Moved ${moved} of ${total}. One more could not be confirmed, and the rest stayed where they were.`
              : cause === 'unknown'
                ? t`Moved ${moved} of ${total} before the move stopped. Refresh to see where the rest are.`
                : moved === 0
                  ? t`Nothing was moved.`
                  : t`Moved ${moved} of ${total}. The rest stayed where they were.`;
        toast.show({
          title: message,
          tone: 'error',
          id,
          description,
          lifetime: { kind: 'until-closed' },
        });
      },
      cutShort(done: number, brain: string, unconfirmed: boolean) {
        toast.clear(id);
        toastCutShort('moved', done, total, brain, unconfirmed);
      },
      dismiss() {
        toast.clear(id);
      },
    };
  }

  const settleTypedRenameRow = (
    next: readonly FileEntry[],
    typed: MovingRow,
    renamed: readonly RenamedDocMapping[],
    renamedAssets: readonly RenamedAssetMapping[],
  ): void => {
    const confirmedPath =
      renamed.find((entry) => entry.fromPath === typed.from)?.toPath ??
      renamedAssets.find((entry) => entry.fromPath === typed.from)?.toPath;
    if (confirmedPath === undefined || confirmedPath === typed.at) return;
    moveRow(typed, confirmedPath);
    resetModelToDocuments(next);
  };

  const markNextDocumentsAsApplied = (nextDocuments: readonly FileEntry[]) => {
    const nextPaths = documentsToTreePaths(withPendingRowsRef.current(nextDocuments));
    const skip = (signature: string | null) => {
      skipNextResetSignatureRef.current =
        signature === treePathSignature(modelTreePathsRef.current) ? null : signature;
    };
    if (sidebarSortRef.current.order !== 'folders_nests_files') {
      skip(treePathSignature(nextPaths));
      return;
    }
    const nextView = nestedFileView(nextPaths, shownNestPagesRef.current);
    skip(
      treePathSignature(nextView.hiddenPaths) === hiddenNestedFilesRef.current
        ? treePathSignature(nextView.visiblePaths)
        : null,
    );
  };

  const pendingUploadRefusal = (treePath: string): string =>
    rowStatuses.get(treePath)?.states.some(({ kind }) => kind === 'stalled')
      ? assetUploadStoppedMessage()
      : assetStillUploadingMessage();

  const refusePendingUpload = (treePaths: readonly string[]): boolean => {
    const refused = treePaths.find((treePath) => stillUploadingPathsRef.current.has(treePath));
    if (refused === undefined) return false;
    toast.show({ title: pendingUploadRefusal(refused), tone: 'error' });
    return true;
  };

  const deleteRequestFor = (targets: readonly FileTreeDeleteTarget[]): FileTreeDeleteRequest => ({
    targets: targets.map((target) => {
      if (target.identity !== undefined) return target;
      const identity = targetIdentity(
        canonicalizeAssetTargetForDelete(target, documentsRef.current),
        documentsBeforeRemovalsRef.current,
      );
      return identity.id === undefined && identity.symlinkId === undefined
        ? target
        : { ...target, identity };
    }),
    askedWhileBusy: busyPlaces.overlaps(targets.map(targetTreePath)),
  });

  const requestDelete = (requested: FileTreeTarget[]) => {
    const targets = requested.filter((target) => !isPendingCreateTarget(target));
    const skipped = requested.length - targets.length;
    if (skipped > 0)
      toast.show({
        title: plural(skipped, {
          one: '# item is still being created and was not deleted.',
          other: '# items are still being created and were not deleted.',
        }),
        tone: 'warning',
      });
    if (targets.length === 0) return;
    const assetPaths = targets.flatMap((target) => (target.kind === 'asset' ? [target.path] : []));
    if (refusePendingUpload(assetPaths)) return;
    answerTrashRef.current?.('declined');
    setDeleteRequest(deleteRequestFor(targets));
  };
  const requestDeleteRef = useRef(requestDelete);
  const isPendingCreateTargetRef = useRef(isPendingCreateTarget);

  const isAssetTreePath = (treePath: string) => assetTreePathsRef.current.has(treePath);
  const isTextDocumentTreePath = (treePath: string) =>
    documentsRef.current.some(
      (entry) => isDocumentEntry(entry) && entry.docExt === '' && entry.documentPath === treePath,
    );

  const listsDocumentAtTreePath = (treePath: string) =>
    documentsRef.current.some(
      (entry) => isDocumentEntry(entry) && fileEntryToTreePath(entry) === treePath,
    );

  async function releaseAfterParentReread(row: { release(): void }, treePath: string) {
    await rereadParentsOf([treePath]);
    row.release();
  }

  function stillListed(target: ClipboardTarget) {
    const path = targetTreePath(target);
    const entry = entryByTreePathRef.current.get(path);
    return (
      entry &&
      (target.entryKey === undefined ||
        entry.entryKey === undefined ||
        entry.entryKey === target.entryKey)
    );
  }

  function duplicatePlaceholderTreePath(target: FileTreeTarget): string {
    const sourceTreePath = targetTreePath(target);
    const name = treeLeafName(sourceTreePath);
    const placeholder = `${entryParentPath(sourceTreePath)}${t`${name} (duplicating…)`}`;
    return target.kind === 'folder' ? `${placeholder}/` : placeholder;
  }

  async function duplicateClaimedTarget(
    target: FileTreeTarget,
    requestScope: BrainRequestScope,
    multiple: boolean,
  ): Promise<TreeItem | 'refused' | undefined> {
    setError(null);
    const placeholderTreePath = duplicatePlaceholderTreePath(target);
    const placeholder = holdPendingTreeCreate(
      target.kind === 'folder' ? 'folder' : 'file',
      placeholderTreePath,
    );
    const settleUnconfirmed = () => {
      void releaseAfterParentReread(placeholder, placeholderTreePath);
    };
    const description = multiple ? renderFilePath(target.path) : undefined;
    const identity = targetIdentity(target, documentsRef.current);
    const { signal } = requestScope;
    const trashing = trashesTouching([target]);
    if (trashing !== null) {
      await trashing;
      if (signal.aborted) {
        placeholder.release();
        return;
      }
    }

    try {
      const sent = await sendKeyedFileChange(
        duplicateItem,
        {
          item: {
            kind: target.kind,
            path: target.path,
            ...identity,
          },
        },
        { scope: requestScope },
      );
      if (signal.aborted || (!sent.ok && sent.refusal !== null && brainScopeLeaving())) {
        placeholder.release();
        return;
      }

      if (!sent.ok) {
        if (sent.unconfirmed) settleUnconfirmed();
        else placeholder.release();
        if (!sent.unconfirmed && sent.refusal?.status === 413) {
          const name = treeLeafName(targetTreePath(target));
          toast.show({
            group: FILE_CHANGE_FAILURES,
            scope: 'brain',
            title: namedMessage(msg({ message: "Couldn't duplicate {name}" }), { name }).rich,
            description: t`The copy is too large. Try duplicating a smaller file or folder.`,
            tone: 'error',
            lifetime: { kind: 'until-closed' },
          });
        } else {
          toastFileChangeFailure(sent.message, sent.unconfirmed, description);
        }
        resetModelToDocuments();
        emitDocumentsChanged(['files']);
        return answerMayHaveApplied(sent) ? undefined : 'refused';
      }

      placeholder.release();
      const success = sent.answer;
      const nextDocumentsForDuplicate = transformDocuments((current) =>
        applyDuplicateToDocuments(current, target, success),
      );
      if (success.kind === 'file' && target.kind === 'file')
        addPage(success.path, pageExtensionOf(success.path));
      if (success.kind === 'folder') addFolder(success.path);
      resetModelToDocuments(nextDocumentsForDuplicate);
      markNextDocumentsAsApplied(nextDocumentsForDuplicate);
      emitDocumentsChanged(['files', 'backlinks', 'graph'], SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL);
      const id = success.kind === 'folder' ? success.folderId : success.id;
      const copy = { kind: success.kind, path: success.path, id };
      if (multiple || connectionsLeft(signal)) return copy;

      if (success.path !== target.path) {
        if (success.kind === 'folder') {
          navigateWithPulse({ kind: 'folder', folderPath: success.path });
        } else if (success.kind === 'asset') {
          navigateWithPulse({
            kind: 'asset',
            assetPath: success.path,
            entries: nextDocumentsForDuplicate,
          });
        } else {
          navigateWithPulse({ kind: 'doc', documentPath: success.path });
        }
      }
      toast.show({
        title: success.kind === 'folder' ? t`Folder duplicated` : t`File duplicated`,
        tone: 'success',
        description: renderFilePath(success.path),
      });
      return copy;
    } catch (err) {
      if (hasLeftBrain(signal)) {
        placeholder.release();
        return;
      }
      console.warn('[FileTree] duplicate failed:', err);
      if (thrownWriteMayHaveApplied(err)) {
        settleUnconfirmed();
        toastFileChangeFailure(unconfirmedFileChangeGuidance(), true, description);
      } else {
        placeholder.release();
        toast.show({
          title: t`Could not duplicate item`,
          tone: 'error',
          description: resolveErrorMessage(err, String(err)),
        });
      }
      resetModelToDocuments();
    }
  }

  function canTakeRow(target: FileTreeTarget, action: 'cut' | 'copy' | 'duplicate') {
    const path = targetTreePath(target);
    const link = isLinkRow(path);
    const uploading = stillUploadingPathsRef.current.has(path);
    if (
      !link &&
      !uploading &&
      !localOnlyPaths.has(path) &&
      !isPendingCreateTarget(target) &&
      !rowActionsHeld(busyPlaces, [path])
    )
      return true;
    const reason = link
      ? linkOnlyDeletableMessage()
      : uploading
        ? pendingUploadRefusal(path)
        : action === 'cut'
          ? notMoved(path)
          : action === 'copy'
            ? t`Couldn't copy`
            : t`Could not duplicate item`;
    toastFileChangeFailure(reason, false, renderFilePath(path));
    return false;
  }

  async function duplicateTargets(requested: readonly (FileTreeTarget | ClipboardTarget)[]) {
    const targets = requested.filter((target) => canTakeRow(target, 'duplicate'));
    if (targets.length === 0) return;
    const paths = targets.map(targetTreePath);
    for (const target of targets) {
      if (target.kind === 'asset' && listsDocumentAtTreePath(target.path)) return;
      const fileOp = fileOpForTarget('duplicate', target.kind);
      if (fileOps[fileOp] !== true) {
        toast.show({
          title: fileOpsWaitForSetup()
            ? fileOpWaitsForSetupMessage(fileOp)
            : duplicateUnavailableMessage(),
          tone: 'error',
        });
        return;
      }
    }

    await releaseWhenSettled(busyPlaces.claim(paths), duplicateClaimedTargets(targets));
  }

  async function duplicateClaimedTargets(targets: readonly (FileTreeTarget | ClipboardTarget)[]) {
    const scope = takeBrainRequestScope();
    const selection = treePathSignature(model.getSelectedPaths());
    if (targets.length > 1) preserveSelectionRef.current = true;
    const copies: TreeItem[] = [];
    for (const target of targets) {
      if (hasLeftBrain(scope.signal) || connectionsLeft(scope.signal)) break;
      if ('entryKey' in target && !stillListed(target)) {
        toastFileChangeFailure(t`Could not duplicate item`, false, renderFilePath(target.path));
        continue;
      }
      const copy = await duplicateClaimedTarget(target, scope, targets.length > 1);
      if (copy === 'refused') continue;
      if (!copy) break;
      copies.push(copy);
    }
    const [first] = copies;
    if (!first || scope.signal.aborted) return;
    const label =
      copies.length === 1
        ? treePathDisplayName(targetTreePath(first))
        : plural(copies.length, { one: '# item', other: '# items' });
    recordFileOp({ kind: 'create', label, place: { in: 'tree', items: copies } });
    if (targets.length === 1 || connectionsLeft(scope.signal)) return;
    if (treePathSignature(model.getSelectedPaths()) === selection) {
      restoreMirroredSelection(model, null, suppressSelectionRef, mirroredSelectionPathRef);
      for (const copy of copies) model.getItem(targetTreePath(copy))?.select();
      preserveSelectionRef.current = true;
    }
    toast.show({ title: t`Copied`, description: label, tone: 'success' });
  }

  function handleDuplicateTarget(target: FileTreeTarget) {
    return finishBeforeUndo(duplicateTargets([target]));
  }

  const handleDuplicateTargetRef = useRef(handleDuplicateTarget);
  useEffect(() => {
    handleDuplicateTargetRef.current = handleDuplicateTarget;
  });

  function recoverMarkdownRenameConflict(bareDestinationPath: string): boolean {
    if (isPagePath(bareDestinationPath)) return false;

    const sourceTreePath = model.getFocusedPath() ?? model.getSelectedPaths()[0] ?? null;
    if (!sourceTreePath || sourceTreePath.endsWith('/') || isAssetTreePath(sourceTreePath)) {
      return false;
    }

    const sourceExtension = pageExtensionOf(sourceTreePath);
    if (sourceExtension === '') return false;

    const folderTreePath = folderPathToTreeDirectoryPath(bareDestinationPath);
    if (!folderTreePathsRef.current.includes(folderTreePath)) return false;

    const destinationTreePath = `${bareDestinationPath}${sourceExtension}`;
    if (treePathsRef.current.includes(destinationTreePath)) return false;

    const event = {
      sourcePath: sourceTreePath,
      destinationPath: destinationTreePath,
      isFolder: false,
    } satisfies FileTreeRenameEvent;

    void handleTreeRename(event);
    model.move(sourceTreePath, destinationTreePath);
    return true;
  }

  const renameInputFor = (renamePath: string) => {
    const input = fileTreeHostRef.current
      ?.querySelector(FILE_TREE_TAG_NAME)
      ?.shadowRoot?.querySelector<HTMLInputElement>('input[data-item-rename-input]');
    const rowPath = input?.closest<HTMLElement>('[data-item-path]')?.dataset.itemPath;
    return input && rowPath?.replace(/\/$/, '') === renamePath.replace(/\/$/, '') ? input : null;
  };

  const leftTakenName = (naming: PendingCreate) => {
    const input = renameInputFor(naming.renamePath);
    return input !== null && input.value === naming.taken?.name && deepActiveElement() !== input;
  };

  const dropPendingCreate = (pending: PendingCreate) => {
    if (pendingCreateRef.current === pending) pendingCreateRef.current = null;
    if (committingCreateRef.current === pending) committingCreateRef.current = null;
    endPendingCreate(pending);
  };

  const cancelPendingCreate = (pending: PendingCreate) => {
    dropPendingCreate(pending);
    if (model.getItem(pending.renamePath) === null) return;
    model.remove(pending.renamePath, pending.kind === 'folder' ? { recursive: true } : undefined);
  };

  function discardDraftOnThisDevice(documentPath: string): Promise<void> {
    return reconcileLocalDraftDiscard({
      tabIdsToClose: [docTabId(documentPath)],
      documentPathsToClear: [documentPath],
    });
  }

  useEffect(() => {
    return () => endNamingRef.current();
  }, []);

  useEffect(() => {
    if (!localFiles) return;
    let active = true;
    readShownLocalBrainFolder()
      .then((folder) => {
        if (!active || folder === undefined) return;
        setWorkspace(folder);
      })
      .catch((err) => {
        console.warn('[FileTree] reading the local project failed:', err);
      });
    return () => {
      active = false;
    };
  }, [localFiles]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: expandedPathsForReset reads refs; model + treePathsSignature are the reset triggers.
  useEffect(() => {
    if (skipNextResetSignatureRef.current === treePathsSignature) {
      skipNextResetSignatureRef.current = null;
      return;
    }
    resetModelPaths(pathsWithPendingTreeMoves(modelTreePathsRef.current));
  }, [model, treePathsSignature]);

  useSelectionMirror(
    model,
    activeTreePath,
    activeAncestorTreePathsSignature,
    suppressSelectionRef,
    treePathsSignature,
    {
      activeSelectionId,
      isAutomaticSidebarActivation,
      isKeyboardPlaced: () => {
        const focused = model.getFocusedPath();
        return pendingTreeMovesRef.current.some(
          ({ current, rows, focusedAtStart }) =>
            current.moves.some(({ to }) => coversActivePage(to)) &&
            (focused !== focusedAtStart || rows.some(({ at }) => at === focused)),
        );
      },
      trashConfirmationOpen: deleteRequest !== null,
      mirroredSelectionPathRef,
      ready: !loading,
      collapsedAncestorsRef: collapsedActiveAncestorsRef,
      preserveSelectionRef,
      revealRef,
    },
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: setCreationDirCleared is a stable state setter; baseActiveTreePath is the sole trigger.
  useEffect(() => {
    setCreationDirCleared(false);
  }, [baseActiveTreePath]);

  useEffect(() => {
    creationDirClearedRef.current = creationDirCleared;
    for (const listener of handleListenersRef.current) listener();
  }, [creationDirCleared]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the serialized sort key is the re-sort trigger; resetModelToDocuments reads refs.
  useEffect(() => {
    resetModelToDocuments();
  }, [sidebarSortKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the ancestor signature is the trigger; the listing hook dedupes cached directories.
  useEffect(() => {
    ensureDirectoriesLoaded(activeAncestorTreePaths.map(treeDirectoryPathToFolderPath));
  }, [activeAncestorTreePathsSignature]);

  const pagingTailPaths = withHiddenTailsOnTheirPage(
    directoryPagingTailPaths(documents, directoriesWithMore, sidebarSort),
    nestedParents,
    shownNestPages,
  );
  const pagingTailPathsRef = useRef(pagingTailPaths);
  const loadMoreRef = useRef(loadMore);
  const prefetchFolderRef = useRef(prefetchFolder);
  useLayoutEffect(() => {
    pagingTailPathsRef.current = pagingTailPaths;
    loadMoreRef.current = loadMore;
    prefetchFolderRef.current = prefetchFolder;
  });

  const fileTreeMounted = !loading && documents.length > 0;

  useEffect(() => {
    handleSearchChangeRef.current = (value) => {
      setSearchActive(value !== null);
      const typed = value !== null && value.trim() !== '';
      setTreeSearch({
        open: value !== null,
        typed,
        matches: typed ? model.getSearchMatchingPaths().length : 0,
      });
    };
  });
  const searching = treeSearch.typed;
  const searchShowsNoRows = searching && treeSearch.matches === 0;
  const searchLoading = searching && searchCoverage === 'loading';
  const searchNotice =
    searching && searchCoverage === 'partial'
      ? t`Some folders are not loaded, so results can be incomplete. Use Search in the top bar.`
      : null;
  const searchStatusText = () => {
    if (searchLoading) return t`Searching all folders…`;
    return searchShowsNoRows && searchCoverage === 'complete' ? t`No files match` : null;
  };
  const searchStatus = searchStatusText();

  const searchLabel = t`Search files`;
  useEffect(() => {
    if (!fileTreeMounted) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (shadow) return keepFileTreeSearchInputLabeled(shadow, searchLabel);
  }, [fileTreeMounted, searchLabel]);

  const nestedFileRowsRef = useRef<{ readonly refresh: () => void } | null>(null);
  useEffect(() => {
    if (!fileTreeMounted) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const rows = watchNestedFileRows(shadow, () => nestedRowsRef.current);
    nestedFileRowsRef.current = rows;
    const handleNestedFileKeyDown = (event: Event) => {
      if (!(event instanceof KeyboardEvent)) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      const target = event.composedPath()[0];
      if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'treeitem') return;
      const state = nestedRowsRef.current.get(target.dataset.itemPath ?? '');
      if (state?.kind === 'page' && (event.key === 'ArrowRight') !== state.expanded) {
        const pagePath = target.dataset.itemPath ?? '';
        const expand = event.key === 'ArrowRight';
        setExpandedNestPages((current) => withNestPageExpanded(current, pagePath, expand));
      } else if (state?.kind === 'nested' && event.key === 'ArrowLeft') {
        model.focusPath(state.page);
      } else {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };
    shadow.addEventListener('keydown', handleNestedFileKeyDown, { capture: true });
    return () => {
      shadow.removeEventListener('keydown', handleNestedFileKeyDown, { capture: true });
      rows.dispose();
      nestedFileRowsRef.current = null;
    };
  }, [fileTreeMounted, model]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands in for the row states the watcher reads through its ref.
  useEffect(() => {
    nestedFileRowsRef.current?.refresh();
  }, [nestedRowsSignature]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands in for the pinned pages, read through their ref.
  useEffect(() => {
    setExpandedNestPages((current) => withNestPagesExpanded(current, pinnedNestPagesRef.current));
  }, [pinnedNestPagesSignature]);

  useEffect(() => {
    if (!fileTreeMounted) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    return watchFolderPrefetchIntent(shadow, (folderTreePath) =>
      prefetchFolderRef.current(folderTreePath),
    );
  }, [fileTreeMounted]);

  useEffect(() => {
    if (!fileTreeMounted) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const focusArrivalRow = () =>
      takeFilesArrivalFocus(() => {
        const row = activeFileTreeRow(shadow);
        row?.focus({ preventScroll: true });
        return row !== null;
      });
    focusArrivalRow();
    const observer = new MutationObserver(focusArrivalRow);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['tabindex'],
    });
    return () => observer.disconnect();
  }, [fileTreeMounted]);

  useEffect(() => {
    if (!fileTreeMounted) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const endRevealOnceScrolled = () => {
      if (unscrolledRevealPath(model, revealRef.current) === null) revealRef.current = null;
    };
    shadow.addEventListener('scroll', endRevealOnceScrolled, { capture: true, passive: true });
    return () => shadow.removeEventListener('scroll', endRevealOnceScrolled, { capture: true });
  }, [fileTreeMounted, model]);

  useEffect(() => {
    if (loading || directoriesWithMore.size === 0) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    let tailsInView: ReadonlySet<string> = new Set();
    const requestRenderedTails = () => {
      const tails = pagingTailPathsRef.current;
      if (tails.size === 0) return;
      const browsing = shadow.activeElement && lastInputWasKeyboard();
      const revealedPath = browsing ? null : unscrolledRevealPath(model, revealRef.current);
      const inView = new Set<string>();
      for (const row of shadow.querySelectorAll<HTMLElement>('[data-item-path]')) {
        const path = row.dataset.itemPath ?? '';
        const directory = tails.get(path);
        if (directory === undefined) continue;
        const wasInView = tailsInView.has(path);
        const held = revealedPath !== null && !revealedPath.startsWith(directory);
        if (wasInView || !held) inView.add(path);
        if (!held) loadMoreRef.current(directory, !wasInView);
      }
      tailsInView = inView;
    };
    requestRenderedTails();
    const observer = new MutationObserver(requestRenderedTails);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-item-path', 'tabindex'],
    });
    return () => observer.disconnect();
  }, [loading, directoriesWithMore, model]);

  useEffect(() => {
    return model.subscribe(() => {
      if (model.isSearchOpen()) return;
      for (const ancestor of activeAncestorTreePathsRef.current) {
        const item = asDirectoryHandle(model.getItem(ancestor));
        if (item?.isExpanded()) {
          collapsedActiveAncestorsRef.current.delete(ancestor);
          continue;
        }
        const pinnedClick = pinnedFolderClickRef.current;
        if (item && pinnedClick?.path === ancestor && pinnedClick.event.eventPhase !== Event.NONE) {
          collapsedActiveAncestorsRef.current.add(ancestor);
        }
        if (collapsedActiveAncestorsRef.current.has(ancestor)) break;
        if (item) {
          item.expand();
        }
      }
    });
  }, [model]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the subscription reads the latest hook callback through its ref and only the Pierre model controls its lifetime.
  useEffect(() => {
    return model.subscribe(() => {
      observeExpandedFolderPathsRef.current([...collectExpandedFolderTreePaths()]);
    });
  }, [model]);

  useEffect(() => {
    return model.onMutation('remove', (event) => endNamingRef.current(event.path));
  }, [model]);

  const coversActivePage = (path: string) => {
    const active = activePathRef.current;
    return active && (path.endsWith('/') ? active.startsWith(path) : active === path);
  };

  const beginLocalRenameFocus = (
    movesActivePage: boolean,
    claim: BusyClaim,
    staysInFiles = true,
  ): number | null => {
    const active = activePathRef.current;
    if (active && movesActivePage) return beginExplicitRenameFocus(active, staysInFiles);
    if (!busyPlaces.othersThan(claim)) cancelRenameFocusIntent();
    return null;
  };

  async function folderDocumentLocations(
    scope: BrainRequestScope,
    folders: readonly string[],
  ): Promise<Map<string, string | null>> {
    const locations = new Map<string, string | null>();
    const local =
      providerPool === null
        ? new Map<string, string | null>()
        : await providerPool.localDocumentIds(folders);
    if (scope.signal.aborted) return locations;
    const inside = (name: string) => folders.some((folder) => name.startsWith(`${folder}/`));
    const candidates = new Set(local.keys());
    for (const tabId of openTabsRef.current) {
      const tab = parseEditorTabId(tabId);
      if (tab.kind === 'doc') candidates.add(tab.documentPath);
    }
    const rows = new Map<string, string>();
    for (const entry of documentsBeforeRemovals) {
      if (!isDocumentEntry(entry) || !candidates.has(entry.documentPath)) continue;
      const { id } = entryIdentity(entry);
      if (id !== undefined) rows.set(entry.documentPath, id);
    }
    const keys = new Map<string, string>();
    for (const name of candidates) {
      if (!inside(name)) continue;
      const recorded = local.get(name);
      const listed = rows.get(name) ?? pageMeta.get(name)?.docId;
      if (
        recorded === null ||
        (recorded !== undefined && listed !== undefined && recorded !== listed)
      )
        continue;
      const id = recorded ?? listed;
      if (id !== undefined) keys.set(name, tabItemKey(docTabId(name), id));
    }
    if (keys.size === 0) return locations;
    try {
      const { listed } = await fetchDocumentListShared({ fresh: true, scope });
      if (scope.signal.aborted || listed === null) return locations;
      const current = listedTabItems(listed.entries);
      for (const [name, key] of keys) {
        if (!current.byAddress.has(docTabId(name)))
          locations.set(name, current.byKey.get(key) ?? null);
      }
    } catch (error) {
      if (!scope.signal.aborted)
        console.warn('[FileTree] checking changed documents failed', error);
    }
    return locations;
  }

  const applyRenamedDocuments = async (
    scope: BrainRequestScope,
    renamed: RenamedDocMapping[],
    renamedFolders: RenamedFolderMapping[] = [],
    renamedAssets: RenamedAssetMapping[] = [],
    activeBeforeRename?: {
      documentPath: string | null;
      folderPath: string | null;
      assetPath: string | null;
    },
    typedRow: MovingRow | undefined = undefined,
    resyncModel = false,
    draftsMovedOnThisDevice = false,
    renameFocusGeneration: number | null = null,
  ) => {
    if (renamedFolders.length > 0) {
      const locations = await folderDocumentLocations(
        scope,
        renamedFolders.map(({ fromPath }) => fromPath),
      );
      if (scope.signal.aborted) return;
      for (const [fromPath, toPath] of locations) {
        if (toPath === remapPathForFolderRenames(fromPath, renamedFolders))
          renamed.push({ fromPath, toPath });
      }
    }
    const currentActivePath = activeBeforeRename?.documentPath ?? activePathRef.current;
    const docToAssetRenames = new Map<string, string>();
    const assetToDocRenames = new Map<string, string>();
    for (const entry of documentsRef.current) {
      if (isDocumentEntry(entry)) {
        const assetPath = renamedAssets.find(
          (renamedAsset) => renamedAsset.fromPath === entry.documentPath,
        )?.toPath;
        if (assetPath) docToAssetRenames.set(entry.documentPath, assetPath);
        continue;
      }
      if (isAssetEntry(entry)) {
        const docPath = renamedAssets.find(
          (renamedAsset) => renamedAsset.fromPath === entry.path,
        )?.toPath;
        if (docPath && isPagePath(docPath)) assetToDocRenames.set(entry.path, docPath);
      }
    }
    const activeDocToAssetPath = currentActivePath
      ? (docToAssetRenames.get(currentActivePath) ?? null)
      : null;
    const currentActiveFolderPath =
      activeBeforeRename?.folderPath ??
      (activeTargetRef.current?.kind === 'folder' ? activeTargetRef.current.folderPath : null);
    const nextActiveFolderPath = currentActiveFolderPath
      ? remapPathForFolderRenames(currentActiveFolderPath, renamedFolders)
      : null;
    const currentActiveAssetPath =
      activeBeforeRename?.assetPath ??
      (activeTargetRef.current?.kind === 'asset' ? activeTargetRef.current.assetPath : null);
    const activeAssetToDoc = currentActiveAssetPath
      ? (assetToDocRenames.get(currentActiveAssetPath) ?? null)
      : null;
    const nextActivePath = activeDocToAssetPath
      ? null
      : (activeAssetToDoc ?? remapActivePath(currentActivePath, renamed));
    const nextActiveAssetPath =
      activeDocToAssetPath ??
      (currentActiveAssetPath
        ? activeAssetToDoc
          ? null
          : (renamedAssets.find((entry) => entry.fromPath === currentActiveAssetPath)?.toPath ??
            remapPathForFolderRenames(currentActiveAssetPath, renamedFolders))
        : null);

    if (nextActiveFolderPath && nextActiveFolderPath !== currentActiveFolderPath)
      addFolder(nextActiveFolderPath);
    resolveExplicitRenameFocus(renamed, renameFocusGeneration);
    if (!draftsMovedOnThisDevice)
      await reconcileLocalRename({
        renamed,
        renamedFolders,
        renamedAssets,
        additionalRemovedPaths: [...docToAssetRenames.keys()],
      });
    for (const path of [...renamed.map((entry) => entry.toPath), ...assetToDocRenames.values()])
      addPage(path, pageExtensionOf(path));

    let nextDocumentsForRename: FileEntry[] | null = null;
    setDocuments((current) => {
      const retained = pendingTreeMovesRef.current.flatMap((batch) => batch.current.entries);
      const retainedPaths = new Set(retained.map(fileEntryToTreePath));
      const confirmed = applyRenameToDocuments(
        [...retained],
        renamed,
        renamedFolders,
        renamedAssets,
      ).filter((entry) => !retainedPaths.has(fileEntryToTreePath(entry)));
      const next = upsertDirectoryEntries(
        confirmed,
        applyRenameToDocuments(current, renamed, renamedFolders, renamedAssets),
      );
      nextDocumentsForRename = next;
      if (typedRow !== undefined) settleTypedRenameRow(next, typedRow, renamed, renamedAssets);
      if (resyncModel) resetModelToDocuments(next);
      markNextDocumentsAsApplied(next);
      return next;
    });

    function stillFocused(from: string | null, to: string) {
      const focused = getFocusedRoute();
      return focused === from || focused === to;
    }

    if (
      currentActiveFolderPath &&
      nextActiveFolderPath &&
      nextActiveFolderPath !== currentActiveFolderPath &&
      stillFocused(
        hashFromFolderPath(currentActiveFolderPath),
        hashFromFolderPath(nextActiveFolderPath),
      )
    ) {
      navigateWithPulse({ kind: 'folder', folderPath: nextActiveFolderPath });
    } else if (
      nextActivePath &&
      nextActivePath !== currentActivePath &&
      (hasInputWaitingFor(nextActivePath) ||
        stillFocused(
          currentActivePath
            ? hashFromDocOrArtifactName(currentActivePath)
            : currentActiveAssetPath && hashFromAssetPath(currentActiveAssetPath),
          hashFromDocOrArtifactName(nextActivePath),
        ))
    ) {
      navigateWithPulse({ kind: 'doc', documentPath: nextActivePath });
    } else if (
      nextActiveAssetPath &&
      ((activeDocToAssetPath &&
        currentActivePath &&
        stillFocused(
          hashFromDocOrArtifactName(currentActivePath),
          hashFromAssetPath(activeDocToAssetPath),
        )) ||
        (nextActiveAssetPath !== currentActiveAssetPath &&
          getFocusedRoute() === hashFromAssetPath(nextActiveAssetPath)))
    ) {
      navigateWithPulse({
        kind: 'asset',
        assetPath: nextActiveAssetPath,
        entries: nextDocumentsForRename ?? documentsRef.current,
      });
    }
    emitDocumentsChanged(['files', 'backlinks', 'graph'], SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL);
  };

  const renamePathFields = ({ from, to }: TreeMove, source: FileEntry | undefined) => {
    if (from.endsWith('/')) {
      return {
        kind: 'folder' as const,
        fromPath: treeDirectoryPathToFolderPath(from),
        toPath: treeDirectoryPathToFolderPath(to),
      };
    }
    if (isTextDocumentTreePath(from) && isTextDocumentName(to)) {
      return { kind: 'file' as const, fromPath: from, toPath: to };
    }
    const isAsset =
      source === undefined
        ? !isDocumentName(from) || pageList.assetPaths.has(from)
        : isAssetTreePath(from) || (!isDocumentEntry(source) && !isPagePath(to));
    if (isAsset) return { kind: 'asset' as const, fromPath: from, toPath: to };
    return { kind: 'file' as const, fromPath: from, toPath: to };
  };

  const pageToStoredFileRefusal = ({ from, to }: TreeMove): string | null => {
    const source = findEntryByTreePath(from, documentsRef.current);
    const isPage =
      source === undefined
        ? isPagePath(from) && !pageList.assetPaths.has(from)
        : isDocumentEntry(source) && source.docExt !== '';
    if (!isPage || isDocumentName(to)) return null;
    return t`${from} is a page, so it can’t be renamed to ${to}, which would make it a stored file. Nothing was renamed. Choose a name with a page extension, or with a code, config, text or diagram extension to turn it into a text document.`;
  };

  async function renameTreePaths(
    moves: readonly TreeMove[],
    {
      claim,
      resyncModel = false,
      shownAt,
      staysInFiles,
    }: {
      readonly claim: BusyClaim;
      readonly resyncModel?: boolean;
      readonly shownAt?: string;
      readonly staysInFiles?: boolean;
    },
  ): Promise<RenameTreePathsOutcome> {
    const activeBeforeRename = {
      documentPath: activePathRef.current,
      folderPath:
        activeTargetRef.current?.kind === 'folder' ? activeTargetRef.current.folderPath : null,
      assetPath:
        activeTargetRef.current?.kind === 'asset' ? activeTargetRef.current.assetPath : null,
    };
    const [first] = moves;
    const focusedMove = moves.find(({ from }) => coversActivePage(from));
    const renameFocusGeneration = beginLocalRenameFocus(
      focusedMove !== undefined,
      claim,
      staysInFiles,
    );
    const moved: TreeMove[] = [];
    const renamed: RenamedDocMapping[] = [];
    const renamedAssets: RenamedAssetMapping[] = [];
    const renamedFolders: RenamedFolderMapping[] = [];
    let failure: RenameTreePathsOutcome['failure'] = null;
    let draftsOnThisDevice = false;
    let unconfirmed = false;
    const requestScope = takeBrainRequestScope();
    const { signal } = requestScope;
    const pendingBrain = presentedPendingBrain();
    const pendingMoves = beginPendingTreeMoves(moves, signal, shownAt);
    return (async () => {
      const earlier = earlierWritesTouching(
        moves.flatMap((move) => [move.from, move.to]).map(treePathPlace),
        claim,
      );
      if (earlier !== null) await earlier;
      try {
        for (const move of moves) {
          if (signal.aborted) break;
          const source = findEntryByTreePath(move.from, documentsRef.current);
          const payload = renamePathFields(move, source);
          const draft =
            pendingBrain === null
              ? null
              : await renamePendingDraftPath(pendingBrain, payload, reconcileLocalDraftRename);
          if (draft?.kind === 'refused') {
            failure = { message: draft.message, offline: false, unconfirmed: false };
            break;
          }
          if (draft?.kind === 'renamed') {
            if (draft.warning !== undefined) toast.show({ title: draft.warning, tone: 'warning' });
            draftsOnThisDevice = true;
            renamed.push(...draft.renamed);
            moved.push(move);
            continue;
          }
          const refusal = pageToStoredFileRefusal(move);
          if (refusal !== null) {
            failure = { message: refusal, offline: false, unconfirmed: false };
            break;
          }
          const { kind, fromPath, toPath } = payload;
          const sent = await sendKeyedFileChange(
            moveItem,
            { item: { kind, path: fromPath, ...entryIdentity(source) }, toPath },
            { scope: requestScope },
          );
          if (!sent.ok) {
            unconfirmed = answerMayHaveApplied(sent);
            failure = {
              message: renameFailureMessage(sent),
              offline: false,
              unconfirmed: sent.unconfirmed,
            };
            break;
          }
          const { path: movedPath, links } = sent.answer;
          if (!signal.aborted) recordRenameLinkRepair({ fromPath, toPath, links });
          if (kind === 'file') renamed.push({ fromPath, toPath: movedPath });
          if (kind === 'asset') renamedAssets.push({ fromPath, toPath: movedPath });
          if (kind === 'folder') renamedFolders.push({ fromPath, toPath });
          moved.push(move);
        }
      } catch (err) {
        unconfirmed = thrownWriteMayHaveApplied(err);
        if (!signal.aborted) {
          console.warn('[FileTree] rename failed:', err);
          failure = unconfirmed
            ? { message: unconfirmedFileChangeGuidance(), offline: false, unconfirmed: true }
            : { message: t`Network error — please try again`, offline: true, unconfirmed: false };
        }
      }
      if (failure !== null) await Promise.resolve();
      const unconfirmedMove = failure?.unconfirmed === true ? moves[moved.length] : undefined;
      if (unconfirmedMove !== undefined && !signal.aborted)
        keepUnconfirmedTreeMove(pendingMoves, unconfirmedMove);
      settlePendingTreeMoves(
        pendingMoves,
        treeMovesToConfirmedPaths(moved, renamed, renamedAssets),
        signal.aborted,
      );
      if (hasLeftBrain(signal))
        return { moved, failure: signal.aborted ? null : failure, brainLeft: true, unconfirmed };
      if (failure !== null) {
        if (moved.length === 0) {
          if (first !== focusedMove) cancelRenameFocusIntent(renameFocusGeneration);
          else if (!unconfirmed && !failure.offline) dropRenameFocus(renameFocusGeneration);
        }
        resetModelToDocuments();
      }
      if (moved.length === 0) {
        return { moved, failure, brainLeft: false };
      }
      try {
        await applyRenamedDocuments(
          requestScope,
          renamed,
          renamedFolders,
          renamedAssets,
          activeBeforeRename,
          shownAt === undefined ? undefined : pendingMoves.rows[0],
          resyncModel,
          draftsOnThisDevice,
          renameFocusGeneration,
        );
      } catch (reconcileErr) {
        cancelRenameFocusIntent(renameFocusGeneration);
        console.warn('[FileTree] post-rename reconciliation failed', {
          err: reconcileErr,
          moveCount: moved.length,
          renamedCount: renamed.length,
          renamedAssetCount: renamedAssets.length,
        });
        if (!connectionsLeft(signal))
          toast.show({
            title: t`Rename succeeded but the sidebar may be out of date — refresh to resync`,
            tone: 'error',
          });
      }
      return {
        moved,
        failure: signal.aborted ? null : failure,
        brainLeft: hasLeftBrain(signal),
        unconfirmed,
      };
    })().finally(() => clearPendingTreeMoves(pendingMoves));
  }

  function reportNamingFailure(failure: NonNullable<RenameTreePathsOutcome['failure']>) {
    if (failure.offline) setError(messageText(failure.message));
    toastFileChangeFailure(failure.message, failure.unconfirmed);
  }

  async function sendCreatePage(
    treePath: string,
    scope: BrainRequestScope,
  ): Promise<PendingCreateOutcome> {
    const result = await createPageRequest({ path: treePath }, scope);
    if (result.ok) return { kind: 'created', path: result.path, id: result.documentId };
    if (result.error.kind === 'http') {
      if (!scope.signal.aborted) showCreatePageError(result.error);
      return { kind: 'refused' };
    }
    return { kind: 'unknown', message: createPageErrorMessage(result.error) };
  }

  function unconfirmedCreateCopy(kind: PendingCreate['kind']): string {
    return kind === 'file'
      ? createPageErrorMessage({ kind: 'unconfirmed' })
      : t`Your folder may already be created. Check Files before trying again.`;
  }

  async function sendCreateFolder(
    treePath: string,
    scope: BrainRequestScope,
  ): Promise<PendingCreateOutcome> {
    let sent: FileChangeOutcome<CreatedPage>;
    try {
      sent = await sendKeyedFileChange(
        createFolder,
        { path: treeDirectoryPathToFolderPath(treePath) },
        { scope },
      );
    } catch (err) {
      console.warn('[FileTree] create folder failed:', err);
      return { kind: 'unknown', message: createPageErrorMessage({ kind: 'network' }) };
    }
    if (sent.ok) return { kind: 'created', ...sent.answer };
    if (sent.unconfirmed) return { kind: 'unknown', message: unconfirmedCreateCopy('folder') };
    if (!scope.signal.aborted) toast.show({ title: sent.message, tone: 'error' });
    return { kind: 'refused' };
  }

  function showCreatedFolder(folderPath: string) {
    addFolder(folderPath);
    const newFolderEntry: FileEntry = {
      kind: 'folder',
      path: folderPath,
      modified: new Date().toISOString(),
      size: 0,
    };
    setDocuments((current) => {
      if (current.some((entry) => isFolderEntry(entry) && entry.path === folderPath)) {
        return current;
      }
      const next = [...current, newFolderEntry];
      markNextDocumentsAsApplied(next);
      recordOptimisticAdd(newFolderEntry);
      return next;
    });
    emitDocumentsChanged(['files'], SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL);
    navigateWithPulse({ kind: 'folder', folderPath });
  }

  function nameCreatedItem(pending: PendingCreate, ifFieldUnavailable: 'create' | 'withdraw') {
    pendingCreateRef.current = pending;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || isNativeImeCompositionKey(event) || isOverlayLayerOpen()) return;
      if (pendingCreateRef.current !== pending) return;
      const input = renameInputFor(pending.renamePath);
      if (!input || event.composedPath()[0] !== input) return;
      const name = normalizePathInput(input.value, 'name', pending.kind);
      if (!name.ok || name.path !== treeLeafName(pending.renamePath)) return;
      void finishBeforeUndo(commitPendingCreate(pending, pending.renamePath));
    };
    let fieldShown = false;
    const showField = (input: HTMLInputElement) => {
      if (fieldShown) return;
      fieldShown = true;
      const root = input.getRootNode();
      if (root instanceof ShadowRoot && root.activeElement !== input) input.focus();
    };
    const watchField = new MutationObserver(() => {
      if (pendingCreateRef.current !== pending) return;
      const input = renameInputFor(pending.renamePath);
      if (input) showField(input);
      else if (fieldShown) cancelPendingCreate(pending);
    });
    let watching = false;
    pending.watchField = () => {
      const treeRoot = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
      if (watching || !treeRoot) return;
      watching = true;
      watchField.observe(treeRoot, { childList: true, subtree: true });
      const input = renameInputFor(pending.renamePath);
      if (input) showField(input);
    };
    pending.watchField();
    document.addEventListener('keydown', handleKeyDown, true);
    pending.disposeListeners = () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      watchField.disconnect();
      pending.watchField = () => {};
    };
    if (model.getItem(pending.renamePath) === null) model.add(pending.renamePath);
    if (model.startRenaming(pending.renamePath, { removeIfCanceled: true }) !== false) {
      namingReturnRef.current = pending.returnFocus;
      return;
    }
    if (ifFieldUnavailable === 'withdraw') cancelPendingCreate(pending);
    else void finishBeforeUndo(commitPendingCreate(pending, pending.renamePath));
  }

  async function sendPendingCreate(
    pending: PendingCreate,
    treePath: string,
    scope: BrainRequestScope,
  ): Promise<PendingCreateOutcome | null> {
    try {
      return pending.kind === 'file'
        ? await sendCreatePage(treePath, scope)
        : await sendCreateFolder(treePath, scope);
    } catch (err) {
      if (scope.signal.aborted) return null;
      console.warn('[FileTree] create failed:', err);
      return { kind: 'unknown', message: unconfirmedCreateCopy(pending.kind) };
    }
  }

  async function settleUnknownCreate(pending: PendingCreate, treePath: string, message: string) {
    showUnconfirmedChange(message);
    if (treeGone(pending)) pending.row.release();
    else await releaseAfterParentReread(pending.row, treePath);
  }

  async function sendPendingCreateAfterEarlierWrites(
    pending: PendingCreate,
    treePath: string,
    scope: BrainRequestScope,
    claim: BusyClaim,
  ): Promise<PendingCreateOutcome | null> {
    const earlier = earlierWritesTouching([treePathPlace(treePath)], claim);
    if (earlier !== null) await earlier;
    return scope.signal.aborted ? null : sendPendingCreate(pending, treePath, scope);
  }

  function recordCreatedItem(kind: PendingCreate['kind'], path: string, id: string | undefined) {
    const createdTreePath = kind === 'file' ? path : folderPathToTreeDirectoryPath(path);
    recordFileOp({
      kind: 'create',
      label: treePathDisplayName(createdTreePath),
      place: { in: 'tree', items: [{ kind, path, id }] },
    });
  }

  function openNewPageFirst(pending: PendingCreate, treePath: string): Promise<void> | null {
    if (pending.kind !== 'file' || !isPagePath(treePath)) return null;
    const documentPath = storedDocumentPath(treePath);
    if (heldPageCreate.showHeldPage(documentPath)) return Promise.resolve();
    if (busyPlaces.overlaps([treePath]) || trashesTouching([treePathPlace(treePath)]) !== null)
      return null;
    const pool = heldPageCreate.poolOpeningFirst();
    if (pool === null) return null;
    return heldPageCreate.openBeforeCreate(documentPath, pool, {
      fileName: treeLeafName(treePath),
      reserved: () => busyPlaces.snapshot().claimed,
      retrying: (attempt) => {
        void finishBeforeUndo(attempt);
      },
      showCreated: (createdPath, documentId) => {
        listCreatedDocument(createdPath);
        recordCreatedItem('file', createdPath, documentId);
      },
    });
  }

  async function commitPendingCreate(pending: PendingCreate, treePath: string) {
    if (pendingCreateRef.current === pending) pendingCreateRef.current = null;
    pending.disposeListeners();
    pending.renamePath = treePath;
    pending.taken = null;
    setError(null);
    const openedFirst = openNewPageFirst(pending, treePath);
    if (openedFirst !== null) {
      notifySidebarFileSelected(treePath);
      pending.row.release();
      await openedFirst;
      return;
    }
    committingCreateRef.current = pending;
    pending.row.moveTo(treePath);
    const claim = busyPlaces.claim([treePath]);
    const scope = takeBrainRequestScope();
    const focus = pending.kind === 'file' ? beginCreatedFileFocus(treePath) : null;
    const outcome = await releaseWhenSettled(
      claim,
      sendPendingCreateAfterEarlierWrites(pending, treePath, scope, claim),
    );
    if (outcome?.kind === 'refused') dropRenameFocus(focus);
    if (committingCreateRef.current === pending) committingCreateRef.current = null;
    if (outcome === null || scope.signal.aborted) {
      pending.row.release();
      return;
    }
    switch (outcome.kind) {
      case 'created': {
        if (pending.kind === 'file') {
          moveCreatedFileFocus(treePath, outcome.path);
          showCreatedDocument(outcome.path);
        } else {
          showCreatedFolder(outcome.path);
        }
        pending.row.release();
        recordCreatedItem(pending.kind, outcome.path, outcome.id);
        return;
      }
      case 'refused':
        if (treeGone(pending)) pending.row.release();
        else nameCreatedItem(pending, 'withdraw');
        return;
      case 'unknown':
        void settleUnknownCreate(pending, treePath, outcome.message);
        return;
      default:
        assertNeverCreateOutcome(outcome);
    }
  }

  function renameSourceTreePath(event: FileTreeRenameEvent): string {
    return event.isFolder ? folderPathToTreeDirectoryPath(event.sourcePath) : event.sourcePath;
  }

  function renameTreeMove(event: FileTreeRenameEvent): TreeMove {
    const requestedPath = event.destinationPath;
    return {
      from: renameSourceTreePath(event),
      to: event.isFolder ? folderPathToTreeDirectoryPath(requestedPath) : requestedPath,
    };
  }

  async function renameFromTree(event: FileTreeRenameEvent, projectedDestination?: string) {
    if (!event.isFolder && refusePendingUpload([event.sourcePath])) {
      await Promise.resolve();
      resetModelToDocuments();
      return;
    }
    const sourceTreePath = renameSourceTreePath(event);

    const naming = pendingCreateRef.current;
    if (naming?.renamePath === sourceTreePath) {
      await commitPendingCreate(
        naming,
        event.isFolder
          ? folderPathToTreeDirectoryPath(event.destinationPath)
          : event.destinationPath,
      );
      return;
    }

    setError(null);

    const move = renameTreeMove(event);
    const step: FileOpStep = {
      kind: 'rename',
      label: treePathDisplayName(sourceTreePath),
      moves: [move],
    };
    const pageRename: PageRename | null =
      move.from === activePathRef.current
        ? { move, step, awaitsAnswer: true, isUndoneOnPage: false }
        : null;
    pageRenameRef.current = pageRename;
    const claim = busyPlaces.claim([move.from, move.to], {
      alsoShown: projectedDestination === undefined ? [] : [projectedDestination],
    });
    const { signal } = takeBrainRequestScope();
    const { failure, brainLeft } = await releaseWhenSettled(
      claim,
      renameTreePaths([move], {
        claim,
        shownAt: projectedDestination ?? move.to,
        staysInFiles: namingReturnRef.current === null && !lastInputWasPressOnPage(),
      }),
    );
    if (signal.aborted) return;

    if (failure !== null) {
      if (pageRenameRef.current === pageRename) pageRenameRef.current = null;
      if (!brainLeft) reportNamingFailure(failure);
      return;
    }

    recordFileOp(step);
    if (pageRename !== null) pageRename.awaitsAnswer = false;
  }

  function handleTreeRename(event: FileTreeRenameEvent, projectedDestination?: string) {
    return finishBeforeUndo(renameFromTree(event, projectedDestination));
  }

  const handleTreeRenameEvent = useEffectEvent(handleTreeRename);

  const moveDialogRenameRow = useEffectEvent((event: FileTreeRenameEvent) => {
    const { from, to } = renameTreeMove(event);
    if (busyPlaces.overlaps([from, to])) return;
    if (from !== to && model.getItem(from) !== null && model.getItem(to) === null)
      model.move(from, to);
  });

  async function moveDroppedOperations(
    operations: readonly DropOperation[],
    claim: BusyClaim,
    skipped: string[],
  ) {
    const focusedSource = operations.find(({ sourcePath }) => coversActivePage(sourcePath));
    const renameFocusGeneration = beginLocalRenameFocus(focusedSource !== undefined, claim);
    setError(null);

    const moved: TreeMove[] = [];
    const requestScope = takeBrainRequestScope();
    const { signal } = requestScope;
    const pendingMoves = beginPendingTreeMoves(
      operations.map((operation) => ({
        from: operation.sourcePath,
        to: operation.destinationTreePath,
      })),
      signal,
    );
    await (async () => {
      const progress = startMoveProgress(operations.length + skipped.length);
      let attempted: DropOperation | undefined;
      const renamed: RenamedDocMapping[] = [];
      const renamedAssets: RenamedAssetMapping[] = [];
      const renamedFolders: RenamedFolderMapping[] = [];
      const activeBeforeRename = {
        documentPath: activePathRef.current,
        folderPath:
          activeTargetRef.current?.kind === 'folder' ? activeTargetRef.current.folderPath : null,
        assetPath:
          activeTargetRef.current?.kind === 'asset' ? activeTargetRef.current.assetPath : null,
      };
      let failureMessage: string | null = null;
      let failureUnconfirmed = false;
      let failureCause: 'refused' | 'unknown' = 'refused';
      let unconfirmed = false;
      const earlier = earlierWritesTouching(
        operations
          .flatMap((operation) => [operation.sourcePath, operation.destinationTreePath])
          .map(treePathPlace),
        claim,
      );
      if (earlier !== null) await earlier;
      try {
        for (const operation of operations) {
          if (signal.aborted) break;
          attempted = operation;
          const source = findEntryByTreePath(operation.sourcePath, documentsRef.current);
          if (operation.cut && !stillListed(operation.cut)) {
            skipped.push(operation.cut.path);
            attempted = undefined;
            continue;
          }
          const isFolder = operation.sourcePath.endsWith('/');
          const sourceIsAsset = !isFolder && isAssetTreePath(operation.sourcePath);
          const payload = isFolder
            ? {
                kind: 'folder' as const,
                fromPath: treeDirectoryPathToFolderPath(operation.sourcePath),
                toPath: treeDirectoryPathToFolderPath(operation.destinationTreePath),
              }
            : {
                kind: sourceIsAsset ? ('asset' as const) : ('file' as const),
                fromPath: operation.sourcePath,
                toPath: operation.destinationTreePath,
              };
          const identity = entryIdentity(source);

          const { kind, fromPath, toPath } = payload;
          const sent = await sendKeyedFileChange(
            moveItem,
            { item: { kind, path: fromPath, ...identity }, toPath },
            { scope: requestScope },
          );
          unconfirmed = !sent.ok && answerMayHaveApplied(sent);
          if (signal.aborted) {
            if (sent.ok)
              moved.push({ from: operation.sourcePath, to: operation.destinationTreePath });
            break;
          }

          if (!sent.ok) {
            if (
              operation.cut &&
              !unconfirmed &&
              (sent.refusal?.type === 'not-found' || sent.refusal?.type === 'document-not-found')
            ) {
              skipped.push(operation.cut.path);
              attempted = undefined;
              continue;
            }
            failureMessage = renameFailureMessage(sent);
            failureUnconfirmed = sent.unconfirmed;
            if (unconfirmed) failureCause = 'unknown';
            break;
          }
          const { path: movedPath, links } = sent.answer;
          recordRenameLinkRepair({ fromPath, toPath, links });
          if (kind === 'file') renamed.push({ fromPath, toPath: movedPath });
          if (kind === 'asset') renamedAssets.push({ fromPath, toPath: movedPath });
          if (kind === 'folder') renamedFolders.push({ fromPath, toPath });
          moved.push({ from: operation.sourcePath, to: operation.destinationTreePath });
          attempted = undefined;
          progress?.advance(moved.length);
        }
      } catch (err) {
        unconfirmed = thrownWriteMayHaveApplied(err);
        if (!signal.aborted) {
          console.warn('[FileTree] move failed:', err);
          failureCause = 'unknown';
          failureUnconfirmed = unconfirmed;
          failureMessage = failureUnconfirmed
            ? unconfirmedFileChangeGuidance()
            : progress
              ? t`Connection lost`
              : t`Network error — please try again`;
        }
      }

      if (skipped.length > 0) {
        const reasons = skipped.map((path) => messageText(notMoved(path)));
        if (failureMessage !== null) reasons.push(failureMessage);
        failureMessage = reasons.join(' ');
      }
      const unconfirmedOperation = failureUnconfirmed ? attempted : undefined;
      if (unconfirmedOperation !== undefined && !signal.aborted)
        keepUnconfirmedTreeMove(pendingMoves, {
          from: unconfirmedOperation.sourcePath,
          to: unconfirmedOperation.destinationTreePath,
        });
      settlePendingTreeMoves(
        pendingMoves,
        treeMovesToConfirmedPaths(moved, renamed, renamedAssets),
        signal.aborted,
      );
      if (hasLeftBrain(signal)) {
        const brain = brainNameOf(requestScope.brain);
        if (brain === null) progress?.dismiss();
        else progress?.cutShort(moved.length, brain, unconfirmed);
        return;
      }
      if (failureMessage !== null) {
        const ownMoveFailed =
          (attempted && attempted === focusedSource) ||
          (focusedSource?.cut && skipped.includes(focusedSource.cut.path));
        if (ownMoveFailed && failureCause === 'refused') dropRenameFocus(renameFocusGeneration);
        if (!ownMoveFailed && moved.length === 0) cancelRenameFocusIntent(renameFocusGeneration);
        resetModelToDocuments();
        if (progress)
          progress.fail(
            failureMessage,
            moved.length,
            failureUnconfirmed ? 'unconfirmed' : failureCause,
            skipped.length,
          );
        else toastFileChangeFailure(failureMessage, failureUnconfirmed);
      }
      if (moved.length > 0) {
        try {
          await applyRenamedDocuments(
            requestScope,
            renamed,
            renamedFolders,
            renamedAssets,
            activeBeforeRename,
            undefined,
            false,
            false,
            renameFocusGeneration,
          );
          if (failureMessage === null) progress?.succeed();
        } catch (reconcileErr) {
          cancelRenameFocusIntent(renameFocusGeneration);
          console.warn('[FileTree] post-move reconciliation failed', {
            err: reconcileErr,
            operationCount: operations.length,
            renamedCount: renamed.length,
            renamedAssetCount: renamedAssets.length,
          });
          if (failureMessage === null) progress?.dismiss();
          if (!connectionsLeft(signal))
            toast.show({
              title: t`Move succeeded but the sidebar may be out of date — refresh to resync`,
              tone: 'error',
            });
        }
      }
    })().finally(() => clearPendingTreeMoves(pendingMoves));
    if (!signal.aborted && moved.length > 0) recordMoves(moved);
  }

  async function moveDroppedItems(operations: readonly DropOperation[], skipped: string[] = []) {
    if (operations.length === 0) return;
    preserveSelectionRef.current = false;
    if (refusePendingUpload(operations.map((operation) => operation.sourcePath))) {
      resetModelToDocuments();
      return;
    }
    const claim = busyPlaces.claim(
      operations.flatMap((operation) => [operation.sourcePath, operation.destinationTreePath]),
    );
    await releaseWhenSettled(claim, moveDroppedOperations(operations, claim, skipped));
  }

  function handleDropComplete(event: FileTreeDropResult) {
    const operations = event.draggedPaths
      .map((sourcePath) => {
        const destinationTreePath = computeTreeDropDestinationPath(sourcePath, event.target);
        return sourcePath === destinationTreePath ? null : { sourcePath, destinationTreePath };
      })
      .filter((operation) => !!operation);
    return finishBeforeUndo(moveDroppedItems(operations));
  }

  function recordMoves(moves: readonly TreeMove[]) {
    const [only] = moves;
    recordFileOp({
      kind: 'move',
      label: moves.length === 1 && only ? treePathDisplayName(only.from) : moves.length,
      moves,
    });
  }

  async function uploadClaimedFiles(
    drop: ExternalDrop,
    destinations: readonly string[],
    claim: BusyClaim,
    requestScope: BrainRequestScope,
  ) {
    const scopeSignal = requestScope.signal;
    setError(null);
    const earlier = earlierWritesTouching(destinations.map(treePathPlace), claim);
    if (earlier !== null) await earlier;

    if (scopeSignal.aborted) {
      showDropCancelled(requestScope);
      return;
    }
    const handedOver = await Promise.all(
      drop.uploads.map(async ({ file, parentDir, path }) => ({
        file,
        path,
        ...(await startCloudSidebarUpload(file, parentDir, scopeSignal)),
      })),
    );
    const settled = await Promise.all(
      handedOver.map(async ({ file, path, settled: outcome }) => ({
        file,
        path,
        outcome: await outcome,
      })),
    );
    const renames: { readonly key: string; readonly notice: ReactNode }[] = [];
    let uploadedCount = 0;
    let addedCount = 0;
    let existingCount = 0;
    let stoppedCount = 0;
    const failedFiles = drop.unreadableFiles.map((unreadablePath): FailedFile => {
      const filePath = renderFilePath(unreadablePath);
      return {
        path: unreadablePath,
        notice: <Trans>{filePath} couldn't be read on this device.</Trans>,
        outOfStorage: false,
      };
    });
    const shown = getShownBrain();
    const left =
      requestScope.brain !== null &&
      requestScope.brain.kind !== 'lone-file' &&
      (shown === null ||
        shown.kind === 'lone-file' ||
        brainKey(identityOf(shown.brain)) !== brainKey(identityOf(requestScope.brain.brain)));
    const listsFailures =
      drop.summarized ||
      (left &&
        settled.some(
          ({ outcome }) => outcome.kind === 'failed' && outcome.copy.outOfStorage !== undefined,
        ));
    for (const { file, path, outcome } of settled) {
      switch (outcome.kind) {
        case 'uploaded':
        case 'added':
          if (outcome.kind === 'uploaded') uploadedCount += 1;
          else addedCount += 1;
          if (treeLeafName(outcome.path) !== file.name)
            renames.push({
              key: outcome.path,
              notice: renderLocalizedMessage(msg({ message: 'Renamed {0} → {1}' }), {
                0: renderFilePath(folderUnder(drop.parentDir, [path])),
                1: renderFilePath(outcome.path),
              }),
            });
          break;
        case 'exists':
          existingCount += 1;
          if (drop.summarized) break;
          toast.show({
            title: <Trans>Already in this folder</Trans>,
            tone: 'info',
            description: renderFilePath(outcome.path),
          });
          break;
        case 'failed': {
          const outOfStorage = outcome.copy.outOfStorage !== undefined;
          if (outOfStorage ? left : listsFailures)
            failedFiles.push({
              path,
              notice: renderOnLocaleChange(() => uploadFailureOfFile(outcome.copy, path)),
              outOfStorage,
            });
          else toastUploadFailure(() => outcome.copy, renderEntityName(file.name));
          break;
        }
        case 'stopped':
          stoppedCount += 1;
          break;
      }
    }
    if (stoppedCount > 0 && scopeSignal.aborted) noteUploadsStoppedOnLeave();
    const uploadedTo = left ? brainNameOf(requestScope.brain) : null;
    const scope = noticeScopeOf(requestScope.brain);
    reportExternalUploads(drop.parentDir, {
      scope,
      ...(uploadedTo === null ? {} : { uploadedTo }),
      uploadedCount,
      addedCount,
      renames,
    });
    if (drop.summarized)
      showFolderDropSummary(
        drop.parentDir,
        existingCount,
        failedFiles,
        drop.unreadableFolders,
        scope,
      );
    else showFailedFiles(failedFiles, scope);
  }

  function showDropCancelled(requestScope: BrainRequestScope) {
    const brain = brainNameOf(requestScope.brain);
    if (brain === null) return;
    const brainName = <EntityName>{brain}</EntityName>;
    toast.show({ title: <Trans>No files were added to {brainName}.</Trans> });
  }

  function showFolderDropSummary(
    parentDir: string,
    existingCount: number,
    failures: readonly FailedFile[],
    unreadableFolders: readonly string[],
    scope: Notice['scope'],
  ) {
    const where = parentDir ? renderFilePath(parentDir) : <Trans>Brain root</Trans>;
    if (existingCount > 0) {
      toast.show({
        title: (
          <Plural
            value={existingCount}
            one="One file was already there"
            other={`${existingCount} files were already there`}
          />
        ),
        tone: 'info',
        description: where,
      });
    }
    showFailedFiles(failures, scope);
    if (unreadableFolders.length > 0) {
      toast.show({
        title: renderOnLocaleChange(() =>
          plural(unreadableFolders.length, {
            one: "A folder couldn't be read on this device",
            other: "# folders couldn't be read on this device",
          }),
        ),
        tone: 'error',
        description: renderListedNotices(
          unreadableFolders.map((folder) => {
            const folderPath = renderFilePath(folder);
            return { key: folder, notice: <Trans>Nothing in {folderPath} was added.</Trans> };
          }),
        ),
      });
    }
  }

  function showFailedFiles(failures: readonly FailedFile[], scope: Notice['scope']) {
    const failedCount = failures.length;
    if (failedCount === 0) return;
    toast.show({
      scope,
      title: renderOnLocaleChange(() =>
        plural(failedCount, {
          one: '1 file failed to upload',
          other: `${failedCount} files failed to upload`,
        }),
      ),
      tone: 'error',
      description: renderListedNotices(failures.map(({ path, notice }) => ({ key: path, notice }))),
      lifetime: failures.some(({ outOfStorage }) => outOfStorage)
        ? { kind: 'until-closed' }
        : { kind: 'timed' },
    });
  }

  function showDropRefusal(refusal: DropRefusal) {
    if (refusal.kind === 'file-too-large') {
      toastUploadFailure(() => ({
        ...uploadRefusalCopy({
          cause: 'too-large',
          fileName: refusal.path,
          limitBytes: refusal.maxFileBytes,
          nextStep: 'use-smaller-file',
        }),
        description: t`Nothing was added. Remove this file or make it smaller, then drop again.`,
      }));
      return;
    }
    const maxFiles = MAX_FILES_PER_DROP;
    const onDesktop = brainCapabilities().desktopWindow;
    if (refusal.kind === 'too-many-files') {
      toast.show({
        title: renderOnLocaleChange(() => t`Too many files to add at once`),
        tone: 'error',
        description: renderOnLocaleChange(() => {
          const maxTotal = formatLocalizedFileSize(MAX_BYTES_PER_DROP);
          return onDesktop
            ? t`Nothing was added. This drop has more than ${maxFiles} files, and drops are limited to ${maxFiles} files and ${maxTotal}. To add a bigger folder, use Folder sync.`
            : t`Nothing was added. This drop has more than ${maxFiles} files, and drops are limited to ${maxFiles} files and ${maxTotal}. To add a bigger folder, use Folder sync in the desktop app.`;
        }),
      });
      return;
    }
    toast.show({
      title: renderOnLocaleChange(() => t`Too much to add at once`),
      tone: 'error',
      description: renderOnLocaleChange(() => {
        const maxTotal = formatLocalizedFileSize(MAX_BYTES_PER_DROP);
        return onDesktop
          ? t`Nothing was added. Drops are limited to ${maxFiles} files and ${maxTotal}. To add a bigger folder, use Folder sync.`
          : t`Nothing was added. Drops are limited to ${maxFiles} files and ${maxTotal}. To add a bigger folder, use Folder sync in the desktop app.`;
      }),
    });
  }

  async function uploadExternalDrop(roots: readonly DroppedRoot[], parentDir: string) {
    const requestScope = takeBrainRequestScope();
    const targetFolder = folderPathToTreeDirectoryPath(parentDir);
    if (
      busyPlaces
        .snapshot()
        .claimed.some((busy) => busy.endsWith('/') && targetFolder.startsWith(busy))
    ) {
      toast.show({
        title: <Trans>That folder is busy</Trans>,
        tone: 'error',
        description: (
          <Trans>
            Nothing was added. Drop again once the current change to this folder finishes.
          </Trans>
        ),
      });
      return;
    }
    const rootPlaces = roots.map((root) =>
      root.kind === 'folder'
        ? folderPathToTreeDirectoryPath(folderUnder(parentDir, [root.entry.name]))
        : `${folderPathToTreeDirectoryPath(parentDir)}${root.file.name}`,
    );
    const claim = busyPlaces.claim(rootPlaces, { shown: false });
    await releaseWhenSettled(claim, uploadClaimedDrop(roots, parentDir, claim, requestScope));
  }

  async function uploadClaimedDrop(
    roots: readonly DroppedRoot[],
    parentDir: string,
    claim: BusyClaim,
    requestScope: BrainRequestScope,
  ) {
    const capped = isCloudBrain();
    const summarized = roots.some((root) => root.kind === 'folder');
    const finishCheck = summarized ? trackFolderCheck(requestScope.signal) : undefined;
    const collected = await collectDroppedFiles(roots, {
      maxFiles: capped ? MAX_FILES_PER_DROP : Number.POSITIVE_INFINITY,
    }).finally(finishCheck);
    if (requestScope.signal.aborted) {
      showDropCancelled(requestScope);
      return;
    }
    if (collected.kind === 'too-many-files') {
      showDropRefusal(collected);
      return;
    }
    const { files, unreadableFiles, unreadableFolders } = collected;
    const refusal = capped ? refuseDrop(files, advertisedOrCompiledUploadLimits().maxSize) : null;
    if (refusal !== null) {
      showDropRefusal(refusal);
      return;
    }
    const drop: ExternalDrop = {
      parentDir,
      uploads: files.map(({ file, folders }) => ({
        file,
        parentDir: folderUnder(parentDir, folders),
        path: [...folders, file.name].join('/'),
      })),
      unreadableFiles,
      unreadableFolders,
      summarized,
    };
    const destinations = drop.uploads.map(
      ({ file, parentDir: uploadDir }) => `${folderPathToTreeDirectoryPath(uploadDir)}${file.name}`,
    );
    if (destinations.length + unreadableFiles.length + unreadableFolders.length === 0) {
      toast.show({
        title: renderOnLocaleChange(() => t`No files to add`),
        tone: 'info',
        description: renderOnLocaleChange(
          () => t`Files and folders whose names start with “.” are skipped.`,
        ),
      });
      return;
    }
    await uploadClaimedFiles(drop, destinations, claim, requestScope);
  }

  function reportExternalUploads(
    parentDir: string,
    report: {
      readonly scope: Notice['scope'];
      readonly renames: Parameters<typeof renderListedNotices>[0];
      readonly uploadedCount: number;
      readonly addedCount: number;
      readonly uploadedTo?: string;
    },
  ) {
    const { scope, uploadedCount, addedCount, uploadedTo, renames } = report;
    const fileCount = uploadedCount + addedCount;
    if (fileCount === 0) return;
    emitDocumentsChanged(['files', 'backlinks', 'graph'], { dirs: [parentDir] });
    toast.show({
      scope,
      title:
        addedCount > 0
          ? addedFilesTitle(fileCount, uploadedTo)
          : uploadedFilesTitle(fileCount, uploadedTo),
      tone: 'success',
      description:
        renames.length > 0 ? (
          renderListedNotices(renames)
        ) : parentDir ? (
          renderFilePath(parentDir)
        ) : (
          <Trans>Brain root</Trans>
        ),
      lifetime: renames.length > 1 ? { kind: 'until-closed' } : undefined,
    });
  }

  function showCreatedDocument(path: string) {
    listCreatedDocument(path);
    navigateWithPulse({ kind: 'doc', documentPath: path });
  }

  function listCreatedDocument(path: string) {
    const docExt = pageExtensionOf(path);
    const newFileEntry: FileEntry = {
      kind: 'document',
      documentPath: path,
      docExt,
      modified: new Date().toISOString(),
      size: 0,
    };
    addPage(path, docExt);
    setDocuments((current) => {
      if (current.some((entry) => isDocumentEntry(entry) && entry.documentPath === path)) {
        return current;
      }
      const next = [...current, newFileEntry];
      markNextDocumentsAsApplied(next);
      recordOptimisticAdd(newFileEntry);
      return next;
    });
    emitDocumentsChanged(['files', 'backlinks', 'graph'], SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL);
  }

  function beginCreating(kind: 'file' | 'folder', parentDir: string) {
    if (kind === 'file' && !fileOps.createPage) return;
    if (kind === 'folder' && !fileOps.createFolder) return;

    const naming = pendingCreateRef.current;
    if (naming && !renameInputFor(naming.renamePath)) cancelPendingCreate(naming);
    if (pendingCreateRef.current || committingCreateRef.current) return;

    let placeholder: { addPath: string; renamePath: string };
    try {
      placeholder = createTreePlaceholder(kind, parentDir, [
        ...treePaths,
        ...folderTreePathsRef.current,
      ]);
    } catch (err) {
      console.warn('[FileTree] create placeholder failed:', err);
      toast.show({ title: t`Could not start creating a new item`, tone: 'error' });
      return;
    }
    if (busyPlaces.overlaps([placeholder.renamePath])) return;
    setError(null);
    withdrawArrivalEditorFocus(getBrainScope().brainPath);
    cancelRenameFocusIntent();
    nameCreatedItem(
      {
        kind,
        renamePath: placeholder.renamePath,
        taken: null,
        row: holdPendingTreeCreate(kind, placeholder.addPath),
        returnFocus: captureReturnOrShownPage(),
        disposeListeners: () => {},
        watchField: () => {},
        host: fileTreeHostRef.current,
      },
      'create',
    );
  }

  function startCreating(kind: 'file' | 'folder', parentDir: string) {
    const parentTreePath = folderPathToTreeDirectoryPath(parentDir);
    const parent = parentDir === '' ? null : asDirectoryHandle(model.getItem(parentTreePath));
    if (parent && (!parent.isExpanded() || loadingDirectories.has(parentTreePath))) {
      parent.expand();
      setCreateAfterListing({ kind, parentDir });
      return;
    }
    beginCreating(kind, parentDir);
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: beginCreating reads the latest render; the awaited create and the folders still loading are the triggers.
  useEffect(() => {
    if (createAfterListing === null) return;
    if (loadingDirectories.has(folderPathToTreeDirectoryPath(createAfterListing.parentDir))) return;
    setCreateAfterListing(null);
    beginCreating(createAfterListing.kind, createAfterListing.parentDir);
  }, [createAfterListing, loadingDirectories]);

  function expandSubtree(treePath: string) {
    const root = folderPathToTreeDirectoryPath(treePath);
    for (const folderPath of folderTreePathsRef.current) {
      if (folderPath === root || folderPath.startsWith(root)) {
        const item = asDirectoryHandle(model.getItem(folderPath));
        if (item) {
          item.expand();
        }
      }
    }
  }

  function collapseSubtree(treePath: string) {
    const root = folderPathToTreeDirectoryPath(treePath);
    const activeAncestors = new Set(activeAncestorTreePathsRef.current);
    for (const folderPath of [...folderTreePathsRef.current].reverse()) {
      if (
        (folderPath === root || folderPath.startsWith(root)) &&
        !activeAncestors.has(folderPath)
      ) {
        const item = asDirectoryHandle(model.getItem(folderPath));
        if (item) {
          item.collapse();
        }
      }
    }
  }

  function selectedRenderedTreeRow(): HTMLElement | undefined {
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    return (
      shadow?.querySelector<HTMLElement>('[aria-selected="true"][data-item-path]') ?? undefined
    );
  }

  function sameSelectionTarget(renderedTreePath: string | null, selectedTreePath: string) {
    if (renderedTreePath === null) return null;
    const rendered = normalizeSelectionPath(renderedTreePath);
    return stripTrailingSlash(rendered) === stripTrailingSlash(selectedTreePath) ? rendered : null;
  }

  useLayoutEffect(() => {
    documentsRef.current = documents;
    documentsBeforeRemovalsRef.current = documentsBeforeRemovals;
    stillUploadingPathsRef.current = stillUploadingPaths;
    requestDeleteRef.current = requestDelete;
    isPendingCreateTargetRef.current = isPendingCreateTarget;
    withPendingRowsRef.current = (entries) =>
      withPendingTreeCreates(
        withoutPendingTreeRemovals(
          withPendingUploadRows(
            entries,
            assetUploadStatuses,
            waitingUploadPaths,
            pendingUploadVisibility,
            { settled: settledUploadRows, dropped: droppedUploadRows },
          ).documents,
          pendingTreeRemovals,
        ),
        pendingTreeCreates,
      ).documents;
    pendingCreatePathsRef.current = pendingCreatePaths;
    awaitingCreatePathsRef.current = pathsAwaitingCreate;
    rowDecorationIndexRef.current = rowDecorationIndex;
    openTabsRef.current = openTabs;
    pageMetaRef.current = pageMeta;
    documentIndexRef.current = documentIndex;
    activePathRef.current = activePath;
    activeTreePathRef.current = activeTreePath;
    activeTargetRef.current = activeTarget;
    assetTreePathsRef.current = assetTreePaths;
    localOnlyPathsRef.current = localOnlyPaths;
    sidebarSortRef.current = sidebarSort;
    entryByTreePathRef.current = entriesByTreePath;
    nestedParentsRef.current = nestedParents;
    pinnedNestPagesRef.current = pinnedNestPages;
    shownNestPagesRef.current = shownNestPages;
    hiddenNestedFilesRef.current = hiddenNestedFiles;
    nestedRowsRef.current = nestedRows;
    treePathsRef.current = treePaths;
    modelTreePathsRef.current = modelTreePaths;
    folderTreePathsRef.current = folderTreePaths;
    activeAncestorTreePathsRef.current = activeAncestorTreePaths;
    observeExpandedFolderPathsRef.current = observeExpandedFolderPaths;
    isLocalOnlyFolderRef.current = (folderPath) =>
      localOnlyPaths.has(folderPathToTreeDirectoryPath(folderPath));
    draggedTreePathsRef.current = (treePath) => {
      const selected = model.getSelectedPaths();
      if (!selected.includes(treePath)) return [treePath];
      return selected.toSorted((left, right) =>
        compareFileTreeCandidates(
          treePathSortCandidate(left),
          treePathSortCandidate(right),
          entriesByTreePath,
          sidebarSort,
          nestedParents,
        ),
      );
    };
    uploadExternalDropRef.current = (roots, parentDir) => {
      void uploadExternalDrop(roots, parentDir);
    };
    handleSelectionChangeRef.current = (selectedPaths) => {
      if (selectedPaths.length < 2) preserveSelectionRef.current = false;
      const mirrored = mirroredSelectionPathRef.current;
      const [selectedPath] = selectedPaths;
      const markedByRename = selectedPath === rowToNameRef.current;
      rowToNameRef.current = null;
      const mirroredPathMoved = mirrored !== null && model.getItem(mirrored) === null;
      mirroredSelectionPathRef.current =
        selectedPaths.length === 1 && selectedPath && (markedByRename || mirroredPathMoved)
          ? selectedPath
          : null;
      if (dropHiddenMirroredSelection(model, selectedPaths, mirrored, suppressSelectionRef)) return;
      if (suppressSelectionRef.current || sidebarDragInProgressRef.current) return;
      const selectionEvent = selectionEventRef.current;
      if (!selectionEvent || selectionEvent.eventPhase === Event.NONE) return;
      if (selectedPaths.length !== 1) return;
      const selected = selectedPaths[0];
      if (selected) {
        const selectedTreePath = normalizeSelectionPath(selected);
        const pendingExactFileSelection = pendingExactFileSelectionRef.current;
        const hasPendingExactFileSelection =
          pendingExactFileSelection !== null && pendingExactFileSelection.path === selectedTreePath;
        const targetTreePath = hasPendingExactFileSelection
          ? pendingExactFileSelection.path
          : selectedTreePath;
        pendingExactFileSelectionRef.current = null;
        const pinnedClick = pinnedFolderClickRef.current;
        if (pinnedClick?.path === selectedTreePath && pinnedClick.event.eventPhase !== Event.NONE) {
          restoreMirroredSelection(
            model,
            activeTreePath,
            suppressSelectionRef,
            mirroredSelectionPathRef,
          );
          return;
        }
        setCreationDirCleared(false);
        queueMicrotask(() => {
          const row = hasPendingExactFileSelection
            ? pendingExactFileSelection.row
            : selectedRenderedTreeRow();
          const renderedTreePath = sameSelectionTarget(
            row?.dataset.itemPath ?? null,
            targetTreePath,
          );
          activateTreePath(
            normalizeSelectionPath(renderedTreePath ?? targetTreePath),
            documentsRef.current,
            renderedTreePath !== null ? row : undefined,
          );
        });
      }
    };
    handleRenameErrorRef.current = (error) => {
      const taken = parseAlreadyExistsRenamePath(error);
      if (taken && recoverMarkdownRenameConflict(taken)) return;
      const message = taken ? t`Something with that name already exists.` : error;
      const naming = pendingCreateRef.current;
      if (naming !== null && model.getFocusedPath() === naming.renamePath) {
        if (leftTakenName(naming)) {
          cancelPendingCreate(naming);
          return;
        }
        const input = taken ? renameInputFor(naming.renamePath) : null;
        toast.show({ title: message, tone: 'error' });
        naming.disposeListeners();
        nameCreatedItem(naming, 'withdraw');
        if (input && pendingCreateRef.current === naming) {
          naming.taken = { name: input.value, message };
          input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
          selectFilenameStem(input, naming.renamePath);
        }
        return;
      }
      toast.show({ title: message, tone: 'error' });
    };
    handleRenameRef.current = (event) => {
      const source = renameSourceTreePath(event);
      const raw = renameInputFor(source)?.value ?? treeLeafName(event.destinationPath);
      const pending = pendingCreateRef.current;
      const result = treeInputDestination(source, raw, pending?.renamePath);
      const givenUp = pending?.renamePath === source && leftTakenName(pending);
      if (!result.ok || givenUp) {
        if (!result.ok) toast.show({ title: pathInputError(result), tone: 'error' });
        queueMicrotask(() => {
          if (pending?.renamePath === source) dropPendingCreate(pending);
          resetModelToDocuments(undefined, [{ from: source, at: renameTreeMove(event).to }]);
        });
        return;
      }
      return handleTreeRename(
        { ...event, destinationPath: result.path },
        event.isFolder ? undefined : event.destinationPath,
      );
    };
    pendingCreateRef.current?.watchField();
    endNamingRef.current = (removedPath) => {
      const naming = pendingCreateRef.current;
      if (naming === null) return;
      if (removedPath === undefined ? !treeGone(naming) : removedPath !== naming.renamePath) return;
      dropPendingCreate(naming);
    };
    handleDropCompleteRef.current = handleDropComplete;
  });

  const pasteCutItems = useEffectEvent((targets: ClipboardTarget[]) => {
    const item = model.getFocusedItem();
    if (!item) return 'retry';
    const hoveredPath = item.getPath();
    const parent = parentFolderPathForTreeItemDropTarget(hoveredPath, item.isDirectory());
    const directoryPath = folderPathToTreeDirectoryPath(parent) || null;
    const target: FileTreeDropContext['target'] = {
      kind: directoryPath ? 'directory' : 'root',
      directoryPath,
      flattenedSegmentPath: null,
      hoveredPath,
    };
    const destinations = new Set<string>();
    const operations: DropOperation[] = [];
    const skipped: string[] = [];
    for (const cut of targets) {
      if (!stillListed(cut) || !model.getItem(targetTreePath(cut))) {
        skipped.push(cut.path);
        continue;
      }
      const sourcePath = targetTreePath(cut);
      const destinationTreePath = computeTreeDropDestinationPath(sourcePath, target);
      if (sourcePath === destinationTreePath) continue;
      if (
        (sourcePath.endsWith('/') && destinationTreePath.startsWith(sourcePath)) ||
        hasConfigPathSegment(destinationTreePath) ||
        !canDrop({ target, draggedPaths: [sourcePath] })
      ) {
        toastFileChangeFailure(notMoved(cut.name), false);
        return 'retry';
      }
      const path = stripTrailingSlash(destinationTreePath);
      if (destinations.has(path) || model.getItem(path)) {
        toastFileChangeFailure(t`Something with that name already exists.`, false);
        return 'retry';
      }
      destinations.add(path);
      operations.push({ sourcePath, destinationTreePath, cut });
    }
    if (operations.length === 0) {
      if (skipped.length > 0)
        toastFileChangeFailure(skipped.map((path) => messageText(notMoved(path))).join(' '), false);
      return skipped.length === targets.length ? 'gone' : 'retry';
    }
    model.batch(
      operations.map(({ sourcePath, destinationTreePath }) => ({
        type: 'move',
        from: sourcePath,
        to: destinationTreePath,
      })),
    );
    void finishBeforeUndo(moveDroppedItems(operations, skipped));
    return 'moved';
  });

  const [clipboardNotice, announceClipboard] = useAnnouncement();
  const takeSelection = useEffectEvent((targets: FileTreeTarget[], cut: boolean) => {
    const selected = targets.filter((target) => canTakeRow(target, cut ? 'cut' : 'copy'));
    if (selected.length > 0 && canEditRef.current)
      announceClipboard(clipboardMessage(selected.map(targetTreePath), cut));
    return selected;
  });

  const duplicateSelection = useEffectEvent((targets: ClipboardTarget[]) =>
    finishBeforeUndo(duplicateTargets(targets)),
  );

  useEffect(() => {
    let clipboard: { cut: boolean; targets: ClipboardTarget[] } | undefined;
    const handleKeyDown = (event: Event) => {
      if (!(event instanceof KeyboardEvent) || isNativeImeCompositionKey(event)) return;
      const isPlatformShortcut = (event.metaKey || event.ctrlKey) && !event.altKey;
      const key = shortcutKey(event);
      const isSelectAll = isPlatformShortcut && key === 'a';
      const isDuplicate = isPlatformShortcut && !event.shiftKey && key === 'd';
      const isCut = isPlatformShortcut && !event.shiftKey && key === 'x';
      const isCopy = isPlatformShortcut && !event.shiftKey && key === 'c';
      const isPaste = isPlatformShortcut && !event.shiftKey && key === 'v';
      const isDelete =
        !event.altKey &&
        !event.shiftKey &&
        ((event.metaKey && !event.ctrlKey && key === 'backspace') ||
          (!event.metaKey && !event.ctrlKey && key === 'delete'));
      const isCancelCut = key === 'escape' && clipboard?.cut === true;
      if (
        !isSelectAll &&
        !isDuplicate &&
        !isCopy &&
        !isCut &&
        !isCancelCut &&
        !isPaste &&
        !isDelete
      )
        return;
      if (isEditableKeyboardTarget(event.composedPath()[0] ?? event.target)) return;

      const host = fileTreeHostRef.current;
      const target = event.target;
      const activeElement = document.activeElement;
      const eventStartedInTree = target instanceof Node && host?.contains(target);
      const focusIsInTree = activeElement instanceof Node && host?.contains(activeElement);
      if (!eventStartedInTree && !focusIsInTree) return;
      if (isCancelCut) clipboard = undefined;
      if (isCancelCut) return;
      if ((isDuplicate || isCut || isPaste || isDelete) && !canEditRef.current) return;

      if (isPaste) {
        if (!clipboard) return;
        const { cut, targets } = clipboard;
        if (cut) {
          const result = pasteCutItems(targets);
          if (result !== 'retry') clipboard = undefined;
          if (result === 'gone') return;
        } else {
          void duplicateSelection(targets);
        }
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (!isSelectAll) {
        const targets = resolveKeyboardTargets(
          model,
          documentsRef.current,
          mirroredSelectionPathRef.current,
          isDelete ? 'delete' : 'clipboard',
        );
        if (targets.length === 0) {
          if (isDuplicate) event.preventDefault();
          return;
        }
        if (isDelete) {
          const deletable = targets.filter((target) => !isPendingCreateTargetRef.current(target));
          if (rowActionsHeld(busyPlaces, deletable.map(targetTreePath))) return;
          requestDeleteRef.current(targets);
        } else {
          const selected = isDuplicate ? targets : takeSelection(targets, isCut);
          if (selected.length === 0) return;
          const items = clipboardTargets(selected, entryByTreePathRef.current);
          if (isDuplicate) void duplicateSelection(items);
          else clipboard = { cut: isCut, targets: items };
        }
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      mirroredSelectionPathRef.current = null;
      const selectedPaths = new Set([...folderTreePathsRef.current, ...treePathsRef.current]);
      suppressSelectionRef.current = true;
      for (const treePath of selectedPaths) {
        if (!treePath) continue;
        model.getItem(treePath)?.select();
      }
      queueMicrotask(() => {
        suppressSelectionRef.current = false;
      });
      event.preventDefault();
      event.stopPropagation();
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [model, busyPlaces]);

  useEffect(() => {
    const handlePageRename = (event: Event) => {
      const rename = pageRenameRef.current;
      if (rename === null) return;
      if (event instanceof KeyboardEvent && event.key === primaryModifierKey()) return;
      const { target } = event;
      if (target instanceof Element && target.closest('[role="menubar"], [role="menu"]')) return;
      const undo =
        event instanceof KeyboardEvent
          ? !isNativeImeCompositionKey(event) && historyShortcutDirection(event) === 'undo'
          : event instanceof InputEvent &&
            !event.defaultPrevented &&
            event.inputType === 'historyUndo';
      const { move, step, awaitsAnswer, isUndoneOnPage } = rename;
      const isFocusNowhere = target === document.body;
      const page = isFocusNowhere
        ? activePathRef.current
        : target instanceof Element
          ? target.closest('[data-ok-activity-host]')?.getAttribute('data-ok-activity-host')
          : null;
      const isOnPage = page === move.from || page === move.to;
      const isForTheRest = isFocusNowhere
        ? awaitsAnswer && !isUndoneOnPage
        : isUndoneOnPage && !awaitsAnswer;
      if (!undo || !isOnPage || isForTheRest) {
        pageRenameRef.current = null;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (awaitsAnswer || isUndoneOnPage) return;
      rename.awaitsAnswer = true;
      rename.isUndoneOnPage = !isFocusNowhere;
      void undoOrRedoFileOp('undo', step).then(() => {
        rename.awaitsAnswer = false;
        if (isFocusNowhere && pageRenameRef.current === rename) pageRenameRef.current = null;
      });
    };
    const handleFileOpShortcut = (event: KeyboardEvent) => {
      const host = fileTreeHostRef.current;
      const isFolded = host?.checkVisibility() === false;
      if (isFolded) return;
      const direction = fileOpShortcutDirection(event, host);
      if (direction === null) return;
      event.preventDefault();
      event.stopPropagation();
      void undoOrRedoFileOp(direction);
    };
    const listening = new AbortController();
    const { signal } = listening;
    for (const type of ['keydown', 'beforeinput', 'pointerdown', 'paste', 'cut', 'drop']) {
      window.addEventListener(type, handlePageRename, { signal, capture: true });
    }
    document.addEventListener('keydown', handleFileOpShortcut, { signal });
    return () => listening.abort();
  }, []);

  useEffect(() => {
    if (loading || documents.length === 0) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const toTitle = (treePath: string) =>
      treePath.endsWith('/') ? treePath.slice(0, -1) : treePath;
    const localOnly = new Set(localOnlySignature === '' ? [] : localOnlySignature.split('\0'));
    const localOnlyTitle = t`Only on this computer`;
    const stampTitles = () =>
      stampRowTitles(
        shadow,
        (treePath) => (localOnly.has(treePath) ? localOnlyTitle : toTitle(treePath)),
        toTitle,
      );
    stampTitles();
    const observer = new MutationObserver(stampTitles);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-item-path', 'data-item-context-hover'],
    });
    return () => observer.disconnect();
  }, [loading, documents.length, localOnlySignature, t]);

  useEffect(() => {
    if (loading || documents.length === 0) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const fileMarker = { paths: new Set(namesakeFileSignature.split('\0')), label: fileLabel };
    const apply = () => applyExtensionBadges(shadow, fileMarker);
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-item-path'],
    });
    return () => observer.disconnect();
  }, [loading, documents.length, namesakeFileSignature, fileLabel]);

  useEffect(() => {
    if (loading) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const localOnly = new Set(localOnlySignature === '' ? [] : localOnlySignature.split('\0'));
    const description = t`Only on this computer`;
    const apply = () => applyLocalOnlyDescriptions(shadow, localOnly, description);
    apply();
    if (localOnly.size === 0) return;
    const observer = new MutationObserver(apply);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-item-path'],
    });
    return () => observer.disconnect();
  }, [loading, localOnlySignature, t]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: i18n.locale is an intentional re-run trigger, not a value the body reads; the strings it controls are written inside applyUploadStateIndicators.
  useEffect(() => {
    if (loading) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const apply = () => applyUploadStateIndicators(shadow, rowStatuses, uploadLimits);
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-item-path'],
    });
    return () => observer.disconnect();
  }, [loading, rowStatuses, uploadLimits, i18n.locale]);

  useEffect(trackInputModality, []);
  const updateRenameHint = useEffectEvent(
    (input: HTMLInputElement, submit: boolean, showHidden: boolean) => {
      const source = input.closest<HTMLElement>('[data-item-path]')?.dataset.itemPath;
      if (!source) return true;
      const naming = pendingCreateRef.current;
      const result = treeInputDestination(source, input.value, naming?.renamePath);
      const taken = naming?.taken?.name === input.value ? naming.taken.message : null;
      const hidden = result.ok && isHiddenByHiddenFilesToggle({ path: result.path }, showHidden);
      const description = !result.ok
        ? pathInputError(result)
        : (taken ?? pathInputHint(result.path, treeLeafName(result.path) !== input.value, hidden));
      const invalid = !result.ok || taken !== null;
      input.ariaInvalid = String(invalid);
      input.ariaDescription = description;
      if (description === null) {
        setRenameHint(null);
      } else {
        const tone = invalid ? 'error' : hidden ? 'warning' : 'info';
        let message = description;
        if (hidden && !invalid) message = t`Will be hidden from this list.`;
        if (
          !result.ok &&
          result.reason === 'trailing-dot-or-space' &&
          result.segment === input.value.trim()
        )
          message = t`Can’t end with a dot or space.`;
        setRenameHint({
          input,
          tone,
          description,
          message,
          reveal: result.ok ? taken === null && lastInputWasKeyboard() : submit,
        });
      }
      return result.ok;
    },
  );

  useEffect(() => {
    if (loading || documents.length === 0) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const stopObserving = observeRenameInputAffordance(shadow, () => setRenameHint(null));
    const focused = shadow.activeElement;
    if (focused instanceof HTMLInputElement && focused.hasAttribute('data-item-rename-input'))
      updateRenameHint(focused, false, showHiddenFiles);
    const onRenameInput = (event: Event) => {
      if (
        event instanceof KeyboardEvent &&
        (event.key === 'Enter' || event.key === 'Escape') &&
        isNativeImeCompositionKey(event)
      ) {
        event.stopPropagation();
        return;
      }
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || !input.hasAttribute('data-item-rename-input'))
        return;
      if (event.type === 'blur') {
        setRenameHint(null);
        return;
      }
      const submit = event instanceof KeyboardEvent;
      if (submit && event.key === 'Escape') {
        const returnFocus = namingReturnRef.current;
        setTimeout(() => {
          if (!input.isConnected) returnFocus?.();
        });
      }
      if (submit && event.key !== 'Enter') return;
      if (!updateRenameHint(input, submit, showHiddenFiles) && submit) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const controller = new AbortController();
    for (const name of ['focus', 'input', 'blur', 'keydown'])
      shadow.addEventListener(name, onRenameInput, { signal: controller.signal, capture: true });
    return () => {
      controller.abort();
      stopObserving();
    };
  }, [loading, documents.length, showHiddenFiles]);

  const folderStateCacheRef = useRef<{ folderCount: number; expandedCount: number }>({
    folderCount: 0,
    expandedCount: 0,
  });

  const startCreatingRef = useRef(startCreating);
  useEffect(() => {
    startCreatingRef.current = startCreating;
  });

  useImperativeHandle(
    ref,
    () => ({
      startCreating(kind, parentDir) {
        void startCreatingRef.current(kind, parentDir);
      },
      expandAll() {
        collapsedActiveAncestorsRef.current.clear();
        for (const folderPath of folderTreePathsRef.current) {
          const item = asDirectoryHandle(model.getItem(folderPath));
          if (item) {
            item.expand();
          }
        }
      },
      collapseAll() {
        const activeAncestors = new Set(activeAncestorTreePathsRef.current);
        setExpandedNestPages(new Set());
        for (const folderPath of [...folderTreePathsRef.current].reverse()) {
          if (activeAncestors.has(folderPath)) continue;
          const item = asDirectoryHandle(model.getItem(folderPath));
          if (item) {
            item.collapse();
          }
        }
      },
      openSearch() {
        rowBeforeSearchRef.current = model.getFocusedPath();
        model.openSearch();
      },
      endSearch() {
        const field = deepActiveElement();
        if (model.isSearchOpen() && field?.hasAttribute('data-file-tree-search-input'))
          leaveSearch(model, field, [rowBeforeSearchRef.current, activeTreePathRef.current]);
      },
      revealOpenPage() {
        const focused = model.getFocusedPath();
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            const row = activeTreePathRef.current;
            if (row === null || model.getFocusedPath() !== focused) return;
            model.scrollToPath(row, { offset: 'nearest', focus: false });
          }),
        );
      },
      getFolderState() {
        const paths = folderTreePathsRef.current;
        let expandedCount = 0;
        for (const p of paths) {
          if (asDirectoryHandle(model.getItem(p))?.isExpanded()) expandedCount++;
        }
        const folderCount = paths.length;
        const cached = folderStateCacheRef.current;
        if (cached.folderCount === folderCount && cached.expandedCount === expandedCount) {
          return cached;
        }
        const next = { folderCount, expandedCount };
        folderStateCacheRef.current = next;
        return next;
      },
      isCreationTargetCleared() {
        return creationDirClearedRef.current;
      },
      subscribe(listener: () => void) {
        handleListenersRef.current.add(listener);
        const unsubscribeModel = model.subscribe(listener);
        return () => {
          handleListenersRef.current.delete(listener);
          unsubscribeModel();
        };
      },
    }),
    [model],
  );

  async function applyDeleteAftermath(
    scope: BrainRequestScope,
    itemKeys: ReadonlyMap<string, string>,
    successfulTargets: readonly FileTreeTarget[],
    deletedPaths: readonly string[],
    deletedFolderPaths: readonly string[],
    discardedDraftPaths: readonly string[] = [],
  ) {
    const tabsToClose = collectTabsToCloseForDelete(
      successfulTargets,
      documentsBeforeRemovalsRef.current,
      collectTreeFolderPathsFromDocuments(documentsBeforeRemovalsRef.current),
    );
    const naming = pendingCreateRef.current;
    if (
      naming &&
      successfulTargets.some((target) =>
        deleteTargetCoversPendingCreate(target, {
          kind: naming.kind,
          createdPath: stripTrailingSlash(naming.renamePath),
        }),
      )
    ) {
      dropPendingCreate(naming);
    }
    const deleted = new Set([
      ...successfulTargets.filter((target) => target.kind === 'file').map((target) => target.path),
      ...deletedPaths,
    ]);
    const deletedFolders = new Set([...tabsToClose.folderPaths, ...deletedFolderPaths]);
    const deletedAssets = new Set([
      ...tabsToClose.assetPaths,
      ...successfulTargets.filter((target) => target.kind === 'asset').map((target) => target.path),
    ]);
    if (deletedFolderPaths.length > 0) {
      const inside = (path: string) =>
        deletedFolderPaths.some((folder) => path.startsWith(`${folder}/`));
      const locations = await folderDocumentLocations(scope, deletedFolderPaths);
      if (scope.signal.aborted) return;
      for (const [documentPath, location] of locations)
        if (location === null) deleted.add(documentPath);
      for (const tabId of openTabs) {
        const tab = parseEditorTabId(tabId);
        if (tab.kind === 'asset' && inside(tab.assetPath)) deletedAssets.add(tab.assetPath);
        if (tab.kind === 'folder' && inside(tab.folderPath)) deletedFolders.add(tab.folderPath);
      }
    }
    const deletedHere = [...deleted].filter(
      (documentPath) => !discardedDraftPaths.includes(documentPath),
    );
    await reconcileLocalRemoval({
      tabMountKeys,
      itemKeys,
      tabIdsToClose: [
        ...deletedHere.map((documentPath) => docTabId(documentPath)),
        ...[...deletedFolders].map((folderPath) => folderTabId(folderPath)),
        ...[...deletedAssets].map((assetPath) => assetTabId(assetPath)),
      ],
      documentPathsToClear: deletedHere,
    });

    for (const target of successfulTargets) {
      const treePath = targetTreePath(target);
      if (model.getItem(treePath)) {
        model.remove(treePath, target.kind === 'folder' ? { recursive: true } : undefined);
      }
    }
    setDocuments((current) => {
      let next = applyDeleteToDocuments(current, [...deleted], undefined, [...deletedAssets]);
      for (const folderPath of deletedFolders) {
        next = applyDeleteToDocuments(next, [], folderPath);
      }
      markNextDocumentsAsApplied(next);
      return next;
    });
    emitDocumentsChanged(['files', 'backlinks', 'graph'], SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL);
  }

  function deleteTargetsOnServer(
    requestScope: BrainRequestScope,
    targets: readonly FileTreeDeleteTarget[],
    { permanent }: DeleteOptions,
    {
      inBackground = false,
      forHistory = false,
    }: { readonly inBackground?: boolean; readonly forHistory?: boolean } = {},
  ): Promise<ServerDeletion> {
    const deletedPaths: string[] = [];
    const discardedDraftPaths: string[] = [];
    const deletedFolderPaths: string[] = [];
    const successfulTargets: FileTreeTarget[] = [];
    const trashed: TrashedItem[] = [];
    function recordDeleted(
      target: FileTreeTarget,
      documentPaths: readonly string[],
      deleted: DeletedItem | null,
    ) {
      deletedPaths.push(...documentPaths);
      const entry = trashedItem(
        { kind: target.kind, path: target.path, id: deleted?.id },
        trashTargetDisplayName(target),
        deleted?.trashEntry ?? null,
      );
      if (entry !== null) trashed.push(entry);
      if (target.kind === 'folder') {
        deletedFolderPaths.push(target.path);
      }
      successfulTargets.push(target);
    }
    let unconfirmed = false;
    const { signal } = requestScope;
    const pendingBrain = presentedPendingBrain();
    const itemKeys = new Map<string, string>();
    for (const entry of documentsBeforeRemovalsRef.current) {
      const { id } = entryIdentity(entry);
      if (id === undefined) continue;
      const address = isDocumentEntry(entry)
        ? docTabId(entry.documentPath)
        : isFolderEntry(entry)
          ? folderTabId(entry.path)
          : assetTabId(entry.path);
      itemKeys.set(address, tabItemKey(address, id));
    }
    async function deleteTarget(target: FileTreeDeleteTarget): Promise<DeleteFailure | null> {
      const kind = target.kind;
      if (pendingBrain !== null) {
        const draft = await deletePendingDraftPath(pendingBrain, target, discardDraftOnThisDevice);
        if (draft.kind === 'refused')
          return { kind: 'refused', target, message: draft.message, unconfirmed: false };
        if (draft.kind === 'deleted') {
          if (draft.warning !== undefined) toast.show({ title: draft.warning, tone: 'warning' });
          discardedDraftPaths.push(...draft.deletedPaths);
          recordDeleted(target, draft.deletedPaths, null);
          return null;
        }
      }
      const listed = documentsBeforeRemovalsRef.current;
      const { path, identity } = target;
      const hasLeft =
        isListedElsewhere(target, listed) ||
        (forHistory &&
          !(await standsAtItsPath({ kind, path, id: identity?.id }, { scope: requestScope })));
      if (hasLeft)
        return { kind: 'refused', target, message: hasLeftMessage(kind), unconfirmed: false };
      const sent = await sendFileDelete(
        {
          item: { kind, path: target.path, ...(target.identity ?? targetIdentity(target, listed)) },
          permanent,
        },
        { scope: requestScope },
      );
      if (!sent.ok) {
        const { refusal } = sent;
        if (refusal !== null && appliedBeforeFailing(refusal.data)) recordDeleted(target, [], null);
        else unconfirmed = answerMayHaveApplied(sent);
        return {
          kind: 'refused',
          target,
          message: deleteFailureMessage(sent),
          unconfirmed: sent.unconfirmed,
        };
      }
      recordDeleted(target, kind === 'file' ? [sent.answer.path] : [], sent.answer);
      return null;
    }
    async function deleteSequentially(): Promise<DeleteFailure | null> {
      for (const target of targets) {
        if (signal.aborted) return null;
        const failure = await deleteTarget(target).catch((error: unknown): DeleteFailure => {
          unconfirmed = thrownWriteMayHaveApplied(error);
          console.warn(
            unconfirmed ? '[FileTree] delete got no answer:' : '[FileTree] delete failed:',
            error,
          );
          return { kind: 'thrown', target, error, unconfirmed };
        });
        if (failure !== null) return failure;
      }
      return null;
    }
    async function applyCompletedDeletions(deletionFailed: boolean) {
      if (successfulTargets.length === 0) return;
      try {
        await applyDeleteAftermath(
          requestScope,
          itemKeys,
          successfulTargets,
          deletedPaths,
          deletedFolderPaths,
          discardedDraftPaths,
        );
      } catch (aftermathError) {
        if (!deletionFailed && !inBackground && !connectionsLeft(signal)) throw aftermathError;
        console.warn('[FileTree] delete aftermath failed:', aftermathError);
      }
    }
    const brain = brainNameOf(requestScope.brain);
    return deleteSequentially().then(async (failure): Promise<ServerDeletion> => {
      if (!hasLeftBrain(signal)) await applyCompletedDeletions(failure !== null);
      return {
        brainLeft: hasLeftBrain(signal),
        unconfirmed,
        deleted: successfulTargets,
        brain,
        trashed,
        failure: signal.aborted ? null : failure,
      };
    });
  }

  function offerDeleteUndo(trashed: readonly TrashedItem[]): void {
    const step = deleteStep(trashed);
    if (step === null) return;
    recordFileOp(step);
    const label = trashed.length === 1 ? <EntityName>{step.label}</EntityName> : step.label;
    offerFileOpUndo(<Trans>Moved {label} to the Trash</Trans>, step);
  }

  async function deleteTargetsAndRecord(
    targets: readonly FileTreeDeleteTarget[],
    options: DeleteOptions,
  ): Promise<void> {
    const requestScope = takeBrainRequestScope();
    const { brainLeft, unconfirmed, deleted, brain, trashed, failure } =
      await deleteTargetsOnServer(requestScope, targets, options);
    if (!requestScope.signal.aborted) offerDeleteUndo(trashed);
    if (brainLeft) {
      if (brain !== null)
        toastCutShort(
          options.permanent ? 'deleted' : 'trashed',
          deleted.length,
          targets.length,
          brain,
          unconfirmed,
        );
      return;
    }
    if (failure?.kind === 'refused') toastFileChangeFailure(failure.message, failure.unconfirmed);
    if (failure?.kind !== 'thrown') return;
    if (failure.unconfirmed) {
      toastFileChangeFailure(unconfirmedFileChangeGuidance(), true);
      return;
    }
    toast.show({
      title: deleteFailedTitle(deletesTo),
      tone: 'error',
      description: resolveErrorMessage(failure.error, String(failure.error)),
    });
  }

  function hardDeleteTargets(targets: readonly FileTreeTarget[], options: DeleteOptions) {
    return finishBeforeUndo(deleteTargetsAndRecord(targets, options));
  }

  function reportTrashOutcome(
    targets: readonly FileTreeTarget[],
    { failure, deleted }: ServerDeletion,
    settling: readonly FileTreeTarget[],
    unknown: boolean,
  ): void {
    if (failure === null) return;
    const cameBack = targets.filter((target) => !settling.includes(target));
    const named =
      cameBack.length > 0 && (deleted.length > 0 || unknown)
        ? notMovedToTrashDescription(cameBack)
        : undefined;
    if (unknown) {
      toastFileChangeFailure(
        failure.kind === 'refused' ? failure.message : unconfirmedFileChangeGuidance(),
        true,
        named,
      );
      return;
    }
    if (failure.kind === 'refused') {
      toastFileChangeFailure(failure.message, false, named);
      return;
    }
    const detail = resolveErrorMessage(failure.error, String(failure.error));
    toast.show({
      title: deleteFailedTitle(deletesTo),
      tone: 'error',
      description: named === undefined ? detail : deleteFailedDetail(detail, named),
    });
  }

  async function trashHeldTargets(
    targets: readonly FileTreeTarget[],
  ): Promise<readonly FileTreeTarget[]> {
    const requestScope = takeBrainRequestScope();
    const deletion = await deleteTargetsOnServer(
      requestScope,
      targets,
      { permanent: false },
      { inBackground: true },
    );
    const { brainLeft, unconfirmed, brain, trashed, failure, deleted } = deletion;
    if (!requestScope.signal.aborted) offerDeleteUndo(trashed);
    if (brainLeft) {
      if (brain !== null)
        toastCutShort('trashed', deleted.length, targets.length, brain, unconfirmed);
      return [];
    }
    const failing = failure?.target;
    const unknown = failure !== null && !deleted.includes(failure.target) && failure.unconfirmed;
    const settling = targets.filter(
      (target) => deleted.includes(target) || (unknown && target === failing),
    );
    reportTrashOutcome(targets, deletion, settling, unknown);
    return settling;
  }

  async function trashAfterEarlierTrashes(
    targets: readonly FileTreeTarget[],
    earlier: Promise<readonly PendingTreeRemoval[]> | null,
  ): Promise<readonly FileTreeTarget[]> {
    if (earlier === null) return trashHeldTargets(targets);
    const requestScope = takeBrainRequestScope();
    const gone = await earlier;
    if (requestScope.signal.aborted) {
      const brain = brainNameOf(requestScope.brain);
      if (brain !== null) toastCutShort('trashed', 0, targets.length, brain);
      return [];
    }
    const covered = targets.filter((target) =>
      gone.some((removal) => removalCovers(removal, target)),
    );
    const remaining = targets.filter((target) => !covered.includes(target));
    return remaining.length === 0 ? covered : [...covered, ...(await trashHeldTargets(remaining))];
  }

  async function moveTargetsToTrashAtOnce(targets: readonly FileTreeTarget[]) {
    const held = new Map(
      targets.map(
        (target) =>
          [target, holdPendingTreeRemoval({ kind: target.kind, path: target.path })] as const,
      ),
    );
    const earlier = trashesTouching(targets);
    const done = finishBeforeUndo(trashAfterEarlierTrashes(targets, earlier)).catch(
      (err: unknown): readonly FileTreeTarget[] => {
        console.warn('[FileTree] delete failed:', err);
        toast.show({
          title: deleteFailedTitle(deletesTo),
          tone: 'error',
          description: resolveErrorMessage(err, String(err)),
        });
        return targets;
      },
    );
    trackTrash(targets, done);
    const settling = await done;
    for (const [target, row] of held) if (!settling.includes(target)) row.release();
    if (settling.length === 0) return;
    void rereadParentsOf(settling.map((target) => target.path)).then(() => {
      for (const target of settling) held.get(target)?.release();
    });
  }

  const moveTreePathsForHistory = useEffectEvent(async (moves: readonly TreeMove[]) => {
    for (const { from, to } of moves) {
      if (model.getItem(from) && !model.getItem(to)) model.move(from, to);
    }
    const claim = busyPlaces.claim(moves.flatMap(({ from, to }) => [from, to]));
    const { moved, failure, brainLeft, unconfirmed } = await releaseWhenSettled(
      claim,
      renameTreePaths(moves, { claim, resyncModel: true }),
    );
    if (brainLeft && failure === null)
      return { moved, failure: null, unconfirmed: unconfirmed === true };
    return { moved, failure: failure === null ? null : messageText(failure.message) };
  });

  const showsSomethingIn = ({ kind, path }: TreeItem) => {
    if (kind === 'folder') {
      const treePath = `${path}/`;
      const showsItsRows =
        asDirectoryHandle(model.getItem(treePath))?.isExpanded() === true &&
        !loadingDirectories.has(treePath);
      return documentsRef.current.some((entry) =>
        isFolderEntry(entry) && entry.path === path
          ? entry.hasChildren === true && !showsItsRows
          : fileEntryToTreePath(entry).startsWith(treePath),
      );
    }
    const opened = providerPool?.peek(path)?.provider.document;
    return (
      (opened !== undefined && !isBlankPage(opened)) ||
      providerPool?.documentPathsUncommitted().includes(path) === true
    );
  };

  const putTrashQuestion = useEffectEvent((items: readonly TreeItem[]) => {
    if (deleteRequest !== null) return 'declined';
    return new Promise<TrashAnswer>((resolve) => {
      answerTrashRef.current = resolve;
      setDeleteRequest({ ...deleteRequestFor(items.map(historyTarget)), answer: resolve });
    });
  });

  const askBeforeTrashForHistory = useEffectEvent(
    async (items: readonly TreeItem[]): Promise<TrashAnswer> => {
      const scope = takeBrainRequestScope();
      const claim = busyPlaces.claim(items.map(historyTarget).map(targetTreePath));
      const readItems = async () => {
        const held = await Promise.all(items.map((item) => holdsAnything(item, { scope })));
        return held.includes(true) || items.some(showsSomethingIn);
      };
      const holdsSomething = await releaseWhenSettled(
        claim,
        (claim.waitsFor ?? Promise.resolve()).then(readItems),
      );
      return scope.signal.aborted || !holdsSomething ? 'nothing-to-ask' : putTrashQuestion(items);
    },
  );
  useEffect(() => () => answerTrashRef.current?.('declined'), []);

  const trashTreeItemsForHistory = useEffectEvent(async (items: readonly TreeItem[]) => {
    const targets = items.map(historyTarget);
    const requestScope = takeBrainRequestScope();
    const claim = busyPlaces.claim(targets.map(targetTreePath));
    const { brainLeft, unconfirmed, trashed, failure } = await releaseWhenSettled(
      claim,
      (claim.waitsFor ?? Promise.resolve()).then(() =>
        deleteTargetsOnServer(requestScope, targets, { permanent: false }, { forHistory: true }),
      ),
    );
    if (brainLeft && failure === null) return { trashed, failure: null, unconfirmed };
    if (failure === null) return { trashed, failure: null };
    if (failure.unconfirmed) {
      refreshAfterUnconfirmedChange();
      return { trashed, failure: unconfirmedFileChangeGuidance() };
    }
    return {
      trashed,
      notSent: failure.kind === 'thrown',
      failure:
        failure.kind === 'refused'
          ? messageText(failure.message)
          : resolveErrorMessage(failure.error, String(failure.error)),
    };
  });

  const rereadFolderForPendingCreates = useEffectEvent((folderPath: string) => reread(folderPath));
  useEffect(
    () =>
      onPendingCreatesNeedFolderReread((folderPath) => rereadFolderForPendingCreates(folderPath)),
    [],
  );

  useEffect(
    () =>
      registerFileOpPerformer({
        askBeforeTrash: (items) => askBeforeTrashForHistory(items),
        move: (moves) => moveTreePathsForHistory(moves),
        trash: (items) => trashTreeItemsForHistory(items),
      }),
    [],
  );

  async function handleDeleteTargets(targets: FileTreeDeleteTarget[]) {
    const deleteTargets = targets.map((target) =>
      canonicalizeAssetTargetForDelete(target, documentsRef.current),
    );
    const firstTarget = deleteTargets[0];
    if (!firstTarget) return;

    const blockingConflicts = activeConflicts.filter((c) =>
      deleteTargets.some((t) => {
        if (t.kind === 'file') return c.documentPath === t.path;
        if (t.kind === 'folder') return c.documentPath.startsWith(`${t.path}/`);
        return false;
      }),
    );
    if (blockingConflicts.length > 0) {
      const sample = blockingConflicts.slice(0, 3).map((c) => c.file);
      const files = sample.join(', ');
      const overflow = blockingConflicts.length - sample.length;
      toast.show({
        scope: 'brain',
        title: deleteBlockedByConflictsTitle(deletesTo),
        tone: 'error',
        description:
          overflow > 0
            ? t`Resolve the conflict on ${files}, +${overflow} more first.`
            : t`Resolve the conflict on ${files} first.`,
      });
      return;
    }

    setDeleteRequest(null);
    if (deletesTo.to === 'project-trash') {
      await moveTargetsToTrashAtOnce(deleteTargets);
      return;
    }
    const claim = busyPlaces.claim(deleteTargets.map(targetTreePath));
    try {
      await releaseWhenSettled(claim, hardDeleteTargets(deleteTargets, { permanent: false }));
    } catch (err) {
      console.warn('[FileTree] delete failed:', err);
      toast.show({
        title: deleteFailedTitle(deletesTo),
        tone: 'error',
        description: resolveErrorMessage(err, String(err)),
      });
    }
  }

  useEffect(() => {
    return subscribeToFileTreeMenuActionDelete((target) => {
      const fileTreeTarget = fileTreeTargetFromNavigationTarget(target);
      if (fileTreeTarget) {
        if (!hasConfigPathSegment(fileTreeTarget.path)) {
          requestDeleteRef.current([fileTreeTarget]);
        }
        return;
      }
      warnUnsupportedMenuTarget('delete', target);
    });
  }, []);

  useEffect(() => {
    return subscribeToFileTreeMenuActionDuplicate((target) => {
      const fileTreeTarget = fileTreeTargetFromNavigationTarget(target);
      if (fileTreeTarget?.kind === 'asset') {
        void handleDuplicateTargetRef.current(fileTreeTarget);
        return;
      }
      if (!fileOpsRef.current.duplicate) return;
      if (fileTreeTarget) {
        void handleDuplicateTargetRef.current(fileTreeTarget);
        return;
      }
      warnUnsupportedMenuTarget('duplicate', target);
    });
  }, []);

  useEffect(() => {
    return subscribeToFileTreeMenuActionRename((target, nextName) => {
      const renameTarget = fileTreeTargetFromNavigationTarget(target);
      if (!renameTarget) {
        warnUnsupportedMenuTarget('rename', target);
        return;
      }

      if (nextName === undefined) {
        const beingNamed =
          model.getFocusedPath() === targetTreePath(renameTarget) &&
          deepActiveElement()?.hasAttribute('data-item-rename-input');
        const returnFocus = beingNamed ? namingReturnRef.current : captureReturnOrShownPage();
        if (model.startRenaming(renameTarget.path) !== false) namingReturnRef.current = returnFocus;
        return;
      }
      const destination = inlineDestination(
        renameTarget.path,
        nextName,
        renameTarget.kind === 'folder',
      );
      if (!destination.ok) {
        toast.show({ title: pathInputError(destination), tone: 'error' });
        return;
      }
      const event: FileTreeRenameEvent = {
        sourcePath: renameTarget.path,
        destinationPath: destination.path,
        isFolder: renameTarget.kind === 'folder',
      };
      moveDialogRenameRow(event);
      void handleTreeRenameEvent(event);
    });
  }, [model]);

  function cancelCurrentHoverPrewarm() {
    const current = hoveredPrewarmDocRef.current;
    if (current) cancelHoverPrewarm(current);
    hoveredPrewarmDocRef.current = null;
  }

  function hasSameStemMarkdownSiblingRendered(treePath: string): boolean {
    const alternate = alternateMarkdownTreePath(treePath);
    if (!alternate) return false;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return false;
    for (const row of shadow.querySelectorAll<HTMLElement>('[data-item-path]')) {
      if (row.dataset.itemPath === alternate) return true;
    }
    return false;
  }

  function handleTreeMouseMove(event: ReactMouseEvent<HTMLElement>) {
    const path = findTreeItemPath(event.nativeEvent);
    if (!path || path.endsWith('/')) {
      cancelCurrentHoverPrewarm();
      return;
    }
    const entry = documentsRef.current.find((item) => fileEntryToTreePath(item) === path);
    if (entry && isAssetEntry(entry)) {
      cancelCurrentHoverPrewarm();
      return;
    }
    if (entry && isDocumentEntry(entry) && isDocumentOverOpenByteLimit(entry.size)) {
      cancelCurrentHoverPrewarm();
      return;
    }
    if (hoveredPrewarmDocRef.current === path) return;
    cancelCurrentHoverPrewarm();
    hoveredPrewarmDocRef.current = path;
    scheduleHoverPrewarm(path, (nextPath) => prewarm(nextPath));
  }

  function handleTreeSelectionKeyDown({ nativeEvent }: ReactKeyboardEvent<HTMLElement>) {
    const mirrored = mirroredSelectionPathRef.current;
    if (nativeEvent.defaultPrevented) return;
    const target = nativeEvent.composedPath()[0];
    if (!(target instanceof HTMLElement)) return;
    if (model.isSearchOpen()) {
      if (
        isNativeImeCompositionKey(nativeEvent) ||
        !target.hasAttribute('data-file-tree-search-input')
      )
        return;
      if (nativeEvent.key === 'Enter' && model.getFocusedPath() === mirrored)
        mirroredSelectionPathRef.current = null;
      if (nativeEvent.key !== 'Escape') return;
      if (!leaveSearch(model, target, [rowBeforeSearchRef.current, activeTreePath])) return;
      nativeEvent.preventDefault();
      nativeEvent.stopPropagation();
      return;
    }
    rowBeforeSearchRef.current = model.getFocusedPath();
    const from = target.dataset.itemPath;
    if (
      nativeEvent.shiftKey &&
      (nativeEvent.key === 'ArrowDown' || nativeEvent.key === 'ArrowUp') &&
      target.matches('button[data-item-path]') &&
      from
    ) {
      selectionEventRef.current = null;
      const openPage = mirrored !== null && mirrored !== from ? model.getItem(mirrored) : null;
      openPage?.deselect();
      const row = model.getItem(from);
      const isStart = row?.isSelected() === false;
      const handler =
        target.dataset.fileTreeStickyRow === 'true' ? target.closest('[role="tree"]') : target;
      handler?.addEventListener(
        'keydown',
        (handled) => {
          if (handled !== nativeEvent || !handled.defaultPrevented) return;
          if (model.getFocusedPath() === from) {
            openPage?.select();
            mirroredSelectionPathRef.current = mirrored;
            return;
          }
          if (isStart) row.select();
          preserveSelectionRef.current = true;
        },
        { once: true },
      );
    }
  }

  function handleTreeClickCapture(event: ReactMouseEvent<HTMLElement>) {
    if (cancelClickOnAnotherRow(event)) return;
    selectionEventRef.current = event.nativeEvent;
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    const item = findTreeItemElement(event.nativeEvent);
    const isPinnedRow = item?.dataset.fileTreeStickyRow === 'true';
    if (event.altKey && !isPinnedRow) return;
    if (isEditableKeyboardTarget(event.nativeEvent.composedPath()[0] ?? null)) return;
    if (openFileTreeRowMenuOnTouch(event)) return;

    const nestPagePath = nestToggleRowPath(event.nativeEvent);
    if (nestPagePath !== null) {
      event.preventDefault();
      event.stopPropagation();
      const state = nestedRowsRef.current.get(nestPagePath);
      if (state?.kind === 'page')
        setExpandedNestPages((current) =>
          withNestPageExpanded(current, nestPagePath, !state.expanded),
        );
      return;
    }

    if (!item) {
      if (clickIsInTreeContentArea(event.nativeEvent)) {
        restoreMirroredSelection(model, null, suppressSelectionRef, mirroredSelectionPathRef);
        setCreationDirCleared(true);
      }
      return;
    }
    const rawPath = item.dataset.itemPath;
    if (!rawPath) return;

    const isFolder = item.dataset.itemType === 'folder';
    const path = isFolder ? folderPathToTreeDirectoryPath(rawPath) : rawPath;
    if (isPinnedRow) {
      if (
        isFolder &&
        !model.isSearchOpen() &&
        event.currentTarget.shadowRoot?.querySelector('input[data-item-rename-input]') === null
      ) {
        pinnedFolderClickRef.current = { event: event.nativeEvent, path };
      }
      return;
    }

    if (isFolder && isFolderCaretClick(event.nativeEvent, item)) {
      event.preventDefault();
      event.stopPropagation();
      const directory = asDirectoryHandle(model.getItem(path));
      if (directory !== null) {
        if (directory.isExpanded()) {
          collapsedActiveAncestorsRef.current.add(path);
          directory.collapse();
          markHiddenOpenPageMirrored(model, activeTreePath, mirroredSelectionPathRef);
        } else {
          collapsedActiveAncestorsRef.current.delete(path);
          directory.expand();
        }
      }
      return;
    }

    const onRowClick = item.onclick;
    item.addEventListener(
      'click',
      (click) => {
        if (click !== event.nativeEvent || item.dataset.itemPath === rawPath) return;
        click.preventDefault();
        click.stopImmediatePropagation();
        onRowClick?.call(item, click);
      },
      { capture: true, once: true },
    );

    const wasSelected = item.getAttribute('aria-selected') === 'true';
    if (isFolder) {
      if (localOnlyPathsRef.current.has(path)) return;
      if (isPendingCreatePath(path)) return;
      const folderPath = treeDirectoryPathToFolderPath(path);
      if (wasSelected) {
        if (model.getSelectedPaths().length !== 1) return;
        if (isSameHash(currentRoute(), hashFromFolderPath(folderPath))) {
          if (filesCover) queueMicrotask(() => notifySidebarFileSelected());
          return;
        }
      }
      queueMicrotask(() => navigateWithPulse({ kind: 'folder', folderPath }));
      return;
    }

    if (!wasSelected) {
      if (findEntryByTreePath(path, documentsRef.current)?.link?.unsupported) {
        pendingExactFileSelectionRef.current = { path, row: item };
        return;
      }
      if (
        hasSameStemMarkdownSiblingTreePath(path, treePathsRef.current) ||
        hasSameStemMarkdownSiblingRendered(path)
      ) {
        pendingExactFileSelectionRef.current = { path, row: item };
        setTimeout(() => activateTreePath(path, documentsRef.current, item), 0);
        return;
      }
      queueMicrotask(() => activateTreePath(path, documents, item));
      return;
    }
    if (model.getSelectedPaths().length !== 1) return;
    if (isSameHash(currentRoute(), hashFromDocOrArtifactName(path))) {
      if (filesCover) {
        const resolved = navigationTargetForDocument(path, undefined);
        queueMicrotask(() =>
          notifySidebarFileSelected(resolved.kind === 'doc' ? resolved.documentPath : null),
        );
      }
      return;
    }
    queueMicrotask(() => activateTreePath(path, documents, item));
  }

  function handleTreeDoubleClickCapture(event: ReactMouseEvent<HTMLElement>) {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (isEditableKeyboardTarget(event.target)) return;
    const item = findTreeItemElement(event.nativeEvent);
    if (!item || item.dataset.fileTreeStickyRow === 'true') return;
    if (item.dataset.itemType === 'folder') return;
    const tabId = previewTabIdForTreePath(item.dataset.itemPath, documentsRef.current, pages);
    if (tabId) requestPreviewTabPromotionForTab(tabId);
  }

  function handleEmptyExternalFileDragOver(event: ReactDragEvent<HTMLElement>) {
    if (!fileOps.upload) {
      if (fileOpsWaitForSetup() && isExternalFileDrag(event.nativeEvent)) event.preventDefault();
      return;
    }
    if (!isExternalFileDrag(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    setEmptyExternalFileDropActive(true);
  }

  function handleEmptyExternalFileDragLeave(event: ReactDragEvent<HTMLElement>) {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) return;
    setEmptyExternalFileDropActive(false);
  }

  function handleEmptyExternalFileDrop(event: ReactDragEvent<HTMLElement>) {
    if (!fileOps.upload) {
      event.preventDefault();
      if (fileOpsWaitForSetup() && isExternalFileDrag(event.nativeEvent))
        toast.show({ title: uploadsWhileSettingUpMessage(), tone: 'error' });
      return;
    }
    if (!isExternalFileDrag(event.nativeEvent)) return;
    const roots = captureExternalDrop(event.dataTransfer);
    if (roots.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    setEmptyExternalFileDropActive(false);
    void uploadExternalDrop(roots, '');
  }

  if (loading) {
    return <FileTreeSkeleton />;
  }

  const reconnectNotice = reconnecting
    ? relaunchInFlight
      ? t`Relaunching to install the update…`
      : t`Reconnecting…`
    : null;
  const serverUnreachable = error === couldNotReachServerTitle;
  const folderCheckStatus = (
    <p
      aria-live="polite"
      aria-atomic="true"
      className="px-3.5 py-1 text-muted-foreground text-xs empty:sr-only empty:p-0"
    >
      {checkingFiles ? t`Checking files` : null}
    </p>
  );

  const deleteTargetsBusy =
    deleteRequest !== null &&
    anyTreePathOverlaps(busySnapshot.claimed, deleteRequest.targets.map(targetTreePath));
  const deleteTargetsMoved =
    deleteRequest !== null &&
    deleteRequest.answer === undefined &&
    !deleteTargetsBusy &&
    ((deleteRequest.askedWhileBusy &&
      deleteRequest.targets.some((target) => !isTargetListed(target, documents))) ||
      deleteRequest.targets.some((target) =>
        targetReplaced(target, documents, documentsBeforeRemovals),
      ));
  const deleteUnavailableReason = deleteTargetsBusy
    ? t`This item is still being changed. You can confirm once that is done.`
    : deleteTargetsMoved
      ? t`This item was renamed or moved in the meantime. Close this and try again from its new name.`
      : null;
  const primaryDeleteTarget = deleteRequest?.targets[0] ?? null;
  const deleteConfirmation = (
    <Confirmation
      open={!!deleteRequest}
      pending={false}
      onOpenChange={(open) => {
        if (open) return;
        deleteRequest?.answer?.('declined');
        setDeleteRequest(null);
      }}
    >
      {deleteRequest && primaryDeleteTarget && (
        <DeleteConfirmationDialog
          {...buildTrashConfirmCopyWeb(deleteRequest.targets, {
            destination: deletesTo,
            guest: access?.kind === 'member' && access.brain.workspaceStanding === 'guest',
            entries: documents,
            notSelected: deleteRequest.answer !== undefined,
          })}
          isSubmitting={false}
          unavailableReason={deleteUnavailableReason}
          onDelete={() => {
            if (deleteRequest.answer === undefined)
              return handleDeleteTargets(deleteRequest.targets);
            deleteRequest.answer('confirmed');
            setDeleteRequest(null);
          }}
        />
      )}
    </Confirmation>
  );

  if (documents.length === 0) {
    if (reconnectNotice !== null) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center py-8">
          <span role="status" className="select-none text-muted-foreground text-sm">
            {reconnectNotice}
          </span>
          {folderCheckStatus}
          {deleteConfirmation}
        </div>
      );
    }
    if (error) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-4 py-8">
          <span role="alert" className="text-center text-destructive text-sm">
            {error}
          </span>
          {serverUnreachable ? <RestartServerButton /> : null}
          {folderCheckStatus}
          {deleteConfirmation}
        </div>
      );
    }
    return (
      <>
        <EmptyFileTree
          active={emptyExternalFileDropActive}
          onDragOver={handleEmptyExternalFileDragOver}
          onDragLeave={handleEmptyExternalFileDragLeave}
          onDrop={handleEmptyExternalFileDrop}
          onCreate={canEdit ? () => startCreating('file', '') : undefined}
          folderCheckStatus={folderCheckStatus}
        />
        {deleteConfirmation}
      </>
    );
  }

  const anyActionBusy = busySnapshot.claimed.length > 0;
  const rowActionsBusy = (treePath: string) =>
    anyTreePathOverlaps(busySnapshot.claimed, [treePath]) ||
    busySnapshot.shown.has(treePath) ||
    isPendingCreatePath(treePath);
  let truncationNotice: string | null = null;
  if (truncatedShownCount !== null) {
    const formattedCount = new Intl.NumberFormat(i18n.locale).format(truncatedShownCount);
    truncationNotice = plural(truncatedShownCount, {
      one: 'Showing the first item in one folder — the rest of that folder is hidden.',
      other: `Showing the first ${formattedCount} items in one folder — the rest of that folder is hidden.`,
    });
  }
  return (
    <>
      <RenameLinkWarning
        onDismiss={() => {
          const host = fileTreeHostRef.current;
          const shadow = host?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
          const row = shadow ? activeFileTreeRow(shadow) : null;
          if (row) {
            row.focus();
          } else if (host) {
            host.tabIndex = -1;
            host.addEventListener('blur', () => host.removeAttribute('tabindex'), { once: true });
            host.focus();
          }
        }}
      />
      <p aria-live="polite" aria-atomic="true" className="sr-only">
        {clipboardNotice && <span key={clipboardNotice.id}>{clipboardNotice.text}</span>}
      </p>
      <p aria-live="polite" aria-atomic="true" className="sr-only">
        {renameHint?.description}
      </p>
      {renameHint && <FileTreeRenameHint hint={renameHint} />}
      <FileStatusPopover
        rows={rowStatuses}
        onMouseDown={(event) => keepSearchOpenForMenu(event, model)}
        ref={(host) => {
          fileTreeHostRef.current = host;
          if (host === null) return;
          for (const pending of [pendingCreateRef.current, committingCreateRef.current]) {
            if (pending !== null && pending.host === null) pending.host = host;
          }
          const unregister = registerFileOpTreeHost(host);
          return () => {
            unregister();
            fileTreeHostRef.current = null;
          };
        }}
        className="flex min-h-0 flex-1 flex-col"
      >
        <PierreFileTree
          model={model}
          style={createFileTreeStyle(resolvedTheme, rowHeight)}
          {...{
            [FILE_TREE_CREATION_CLEARED_ATTR]: creationDirCleared ? '' : undefined,
            [FILE_TREE_SEARCH_EMPTY_ATTR]: searchShowsNoRows ? '' : undefined,
            [FILE_TREE_SEARCH_LOADING_ATTR]: searchLoading ? '' : undefined,
          }}
          data-state={anyActionBusy ? 'busy' : 'idle'}
          onKeyDownCapture={(event) => {
            selectionEventRef.current = event.nativeEvent;
            noteFileTreeKey(event);
            handleTreeSelectionKeyDown(event);
          }}
          onClick={(event) => {
            if (pinnedFolderClickRef.current?.event === event.nativeEvent) {
              pinnedFolderClickRef.current = null;
              return;
            }
            const item = findTreeItemElement(event.nativeEvent);
            if (
              item instanceof HTMLButtonElement &&
              item.dataset.itemPath === mirroredSelectionPathRef.current
            ) {
              mirroredSelectionPathRef.current = null;
            }
          }}
          onClickCapture={handleTreeClickCapture}
          onPointerOverCapture={noteFileTreePointer}
          onPointerDownCapture={noteFileTreePress}
          onDoubleClickCapture={handleTreeDoubleClickCapture}
          onMouseMove={handleTreeMouseMove}
          onMouseLeave={cancelCurrentHoverPrewarm}
          renderContextMenu={(item, context) =>
            localOnlyPathsRef.current.has(item.path) ? (
              <LocalOnlyTreeMenu item={item} context={context} />
            ) : (
              <FileTreeMenu
                item={item}
                context={context}
                anyActionBusy={rowActionsBusy(
                  item.kind === 'directory' ? folderPathToTreeDirectoryPath(item.path) : item.path,
                )}
                workspace={workspace}
                handoff={handoff}
                model={model}
                mirroredSelectionPath={mirroredSelectionPathRef.current}
                onStartCreating={startCreating}
                onStartRenaming={(path) => {
                  if (filesCover) {
                    suppressSelectionRef.current = true;
                    queueMicrotask(() => {
                      suppressSelectionRef.current = false;
                    });
                  }
                  model.startRenaming(path);
                }}
                onDuplicate={(targets) =>
                  finishBeforeUndo(
                    duplicateTargets(clipboardTargets(targets, entryByTreePathRef.current)),
                  )
                }
                onDelete={requestDelete}
                onRemoveUpload={(relPath) => uploadRemoval.ask(relPath, null)}
                onOpenWaitingPage={(documentPath) =>
                  navigateWithPulse({ kind: 'doc', documentPath, disposition: 'permanent' })
                }
                onExpandSubtree={expandSubtree}
                onCollapseSubtree={collapseSubtree}
                folderTreePaths={folderTreePaths}
                isAsset={assetTreePaths.has(item.path)}
                documents={documents}
                rowStatus={rowStatuses.get(item.path)}
                unlistedUpload={pendingUploadPaths.has(item.path)}
                syncedFolderActive={syncedFolderActive}
              />
            )
          }
        />
        {reconnectNotice !== null ? (
          <FileTreeNotice kind="reconnecting">{reconnectNotice}</FileTreeNotice>
        ) : error ? (
          <div className="flex flex-wrap items-center">
            <FileTreeNotice kind="error">{error}</FileTreeNotice>
            {serverUnreachable && (
              <RestartServerButton
                size="xs"
                className="ms-auto me-2 max-w-full font-sans whitespace-normal normal-case"
              />
            )}
          </div>
        ) : null}
        {truncationNotice !== null && (
          <FileTreeNotice kind="info">{truncationNotice}</FileTreeNotice>
        )}
        {searchNotice !== null && <FileTreeNotice kind="info">{searchNotice}</FileTreeNotice>}
        {folderCheckStatus}
        {treeSearch.open ? (
          <p
            role="status"
            data-testid="file-tree-search-status"
            className={cn(
              'px-3.5 py-1 text-muted-foreground text-xs empty:sr-only empty:p-0',
              searchLoading && 'sr-only',
            )}
          >
            {searchStatus}
          </p>
        ) : null}
      </FileStatusPopover>
      {deleteConfirmation}
      <RemoveUploadDialog removal={uploadRemoval} />
    </>
  );
}

interface FileTreeEmptyStateProps {
  active: boolean;
  folderCheckStatus?: ReactNode;
  onDragOver: (event: ReactDragEvent<HTMLElement>) => void;
  onDragLeave: (event: ReactDragEvent<HTMLElement>) => void;
  onDrop: (event: ReactDragEvent<HTMLElement>) => void;
  onCreate: (() => void) | undefined;
}

function EmptyFileTree(props: FileTreeEmptyStateProps) {
  return <FileTreeEmptyState {...props} arrival={useFolderArrival()} />;
}

export function FileTreeEmptyState({
  active,
  arrival = 'settled',
  folderCheckStatus,
  onDragOver,
  onDragLeave,
  onDrop,
  onCreate,
}: FileTreeEmptyStateProps & { arrival?: FolderArrival }) {
  const { t } = useLingui();
  return (
    <section
      aria-label={t`File drop zone`}
      className={cn(
        'flex flex-1 flex-col rounded-md',
        arrival !== 'unknown' && 'items-center justify-center gap-3 py-8',
        active && 'bg-primary/5 ring-2 ring-primary/70 ring-inset',
      )}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {arrival === 'unknown' ? <FileTreeSkeleton /> : null}
      {arrival === 'arriving' ? (
        <>
          <Spinner aria-hidden="true" className="text-muted-foreground" />
          <span
            role="status"
            className="select-none text-balance px-4 text-center text-muted-foreground text-sm"
          >
            <Trans>Syncing files. They'll show up here.</Trans>
          </span>
        </>
      ) : null}
      {arrival === 'settled' ? (
        <>
          <span className="file-tree-empty-text select-none text-sidebar-foreground/30 text-sm">
            <Trans>No files yet.</Trans>
          </span>
          {onCreate === undefined ? null : (
            <Button variant="link" size="sm" className="font-mono uppercase" onClick={onCreate}>
              <Trans>Create your first file</Trans>
            </Button>
          )}
        </>
      ) : null}
      {folderCheckStatus}
    </section>
  );
}

function hasExpandedAncestry(path: string, expandedPaths: ReadonlySet<string>): boolean {
  return computeTreeAncestorPaths(path)
    .slice(0, -1)
    .every((ancestor) => expandedPaths.has(ancestor));
}

function targetReplaced(
  target: FileTreeDeleteTarget,
  documents: readonly FileEntry[],
  documentsBeforeRemovals: readonly FileEntry[],
): boolean {
  if (target.identity === undefined) return false;
  const now = targetIdentity(
    canonicalizeAssetTargetForDelete(target, documents),
    documentsBeforeRemovals,
  );
  return now.id !== target.identity.id || now.symlinkId !== target.identity.symlinkId;
}

function isListedElsewhere(target: FileTreeDeleteTarget, entries: readonly FileEntry[]): boolean {
  const id = target.identity?.id;
  const rows = id === undefined ? [] : entries.filter((entry) => entryIdentity(entry).id === id);
  return rows.length > 0 && !isTargetListed(target, rows);
}

function isTargetListed(target: FileTreeTarget, entries: readonly FileEntry[]): boolean {
  return entries.some((entry) => {
    if (target.kind === 'folder')
      return (
        (isFolderEntry(entry) && entry.path === target.path) ||
        fileEntryToTreePath(entry).startsWith(`${target.path}/`)
      );
    if (target.kind === 'asset') return isAssetEntry(entry) && entry.path === target.path;
    return isDocumentEntry(entry) && entry.documentPath === target.path;
  });
}

function clipboardTargets(
  targets: FileTreeTarget[],
  entries: ReadonlyMap<string, FileEntry>,
): ClipboardTarget[] {
  return targets.map((target) => ({
    ...target,
    entryKey: entries.get(targetTreePath(target))?.entryKey,
  }));
}

function targetTreePath(target: TreeItem): string {
  return target.kind === 'folder' ? folderPathToTreeDirectoryPath(target.path) : target.path;
}

function findTreeItemPath(event: MouseEvent): string | null {
  return findTreeItemElement(event)?.dataset.itemPath ?? null;
}

function isFolderCaretClick(event: MouseEvent, item: HTMLElement): boolean {
  for (const entry of event.composedPath()) {
    if (entry === item) return false;
    if (entry instanceof HTMLElement && entry.dataset.itemSection === 'icon') {
      return true;
    }
  }
  return false;
}

function findTreeVirtualizedRootElement(event: MouseEvent): HTMLElement | null {
  for (const entry of event.composedPath()) {
    if (entry instanceof HTMLElement && entry.matches('[data-file-tree-virtualized-root]')) {
      return entry;
    }
  }
  return null;
}

function resolveExternalFileDropTarget(event: MouseEvent): ExternalFileDropTarget | null {
  const item = findTreeItemElement(event);
  if (item) {
    const rawPath = item.dataset.itemPath;
    if (!rawPath) return null;
    const isFolder = item.dataset.itemType === 'folder';
    const parentDir = parentFolderPathForTreeItemDropTarget(rawPath, isFolder);
    return {
      parentDir,
      row: item,
      root: null,
    };
  }
  if (!clickIsInTreeContentArea(event)) return null;
  return {
    parentDir: '',
    row: null,
    root: findTreeVirtualizedRootElement(event),
  };
}

function clickIsInTreeContentArea(event: MouseEvent): boolean {
  for (const entry of event.composedPath()) {
    if (entry instanceof HTMLElement && entry.matches('[data-file-tree-virtualized-scroll]')) {
      return true;
    }
  }
  return false;
}

function leaveSearch(
  model: PierreFileTreeModel,
  field: HTMLElement,
  rows: readonly (string | null)[],
): boolean {
  const row = rows.find((path) => path !== null && model.getItem(path) !== null);
  if (!row) return false;
  field.blur();
  model.focusPath(row);
  requestAnimationFrame(() => requestAnimationFrame(() => revealActiveRow(model, row)));
  return true;
}

const FILE_TREE_SKELETON_ROW_WIDTHS = ['w-3/4', 'w-2/3', 'w-4/5', 'w-1/2', 'w-3/5', 'w-2/3'];

function FileTreeSkeleton() {
  const { t } = useLingui();
  return (
    <div
      className="flex flex-1 flex-col gap-1 px-2 py-2"
      role="status"
      aria-busy="true"
      aria-label={t`Loading files`}
    >
      {FILE_TREE_SKELETON_ROW_WIDTHS.map((width, index) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length static decoration list
          key={index}
          className="flex h-6 items-center gap-2"
        >
          <Skeleton className="h-3 w-3 shrink-0 rounded-sm bg-sidebar-foreground/10" />
          <Skeleton className={`h-3 bg-sidebar-foreground/10 ${width}`} />
        </div>
      ))}
    </div>
  );
}

function FileTreeNotice({
  kind,
  children,
}: {
  kind: 'error' | 'info' | 'reconnecting';
  children: ReactNode;
}) {
  const Notice = kind === 'error' ? PanelError : 'span';
  const Icon = kind === 'error' ? TriangleAlert : Info;
  const iconClassName = 'mt-0.5 size-3.5 shrink-0';
  return (
    <Notice
      role={kind === 'error' ? 'alert' : 'status'}
      className={cn(
        'flex min-w-0 items-start gap-1.5 px-3.5 py-1 text-xs wrap-anywhere',
        kind !== 'error' && 'text-muted-foreground',
      )}
    >
      {kind === 'reconnecting' ? (
        <Spinner icon={RefreshCw} className={iconClassName} />
      ) : (
        <Icon aria-hidden="true" className={iconClassName} />
      )}
      <span className="min-w-0">{children}</span>
    </Notice>
  );
}
