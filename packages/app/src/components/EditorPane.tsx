import type { HocuspocusProvider } from '@hocuspocus/provider';
import { passageNoteForAgent } from '@inkeep/openknowledge-core/comments-api';
import type { BrainReadRoute } from '@inkeep/openknowledge-core/handoff';
import type { TerminalPlacement } from '@inkeep/openknowledge-core/terminal-layout';
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useDismissOnCloseRequest } from '@/components/ui/dismiss-on-close-request';
import { getEditorForDoc } from '@/editor/active-editor';
import { EmojiInsertPopover } from '@/editor/components/EmojiInsertPopover';
import { TagDialog } from '@/editor/components/TagDialog';
import { useDocumentContext } from '@/editor/DocumentContext';
import { RAW_MDX_NAV_EVENT, type RawMdxNavDetail } from '@/editor/extensions/raw-mdx-nav-event';
import { getMarkdownSourceViewForDoc } from '@/editor/full-page-cm-views';
import { captureModeSwitchAnchor, requestViewInSource } from '@/editor/mode-switch-landing';
import { askForChat } from '@/editor/page-taking-typing';
import { requestPreviewTabPromotion } from '@/editor/preview-tab-promotion';
import { cancelRenameFocusIntent } from '@/editor/rename-focus-intent';
import {
  getSelectionContext,
  readCurrentSelectionContext,
  type SelectionSnapshot,
  selectionSnapshotFromSource,
  subscribeSelectionContext,
} from '@/editor/selection-context';
import type { EditorSurface } from '@/editor/selection-stats';
import {
  clearPendingSourceNavigation,
  rememberPendingSourceNavigation,
} from '@/editor/source-editor-navigation';
import { usePageEditingSurface } from '@/editor/use-editing-surface';
import {
  announceSourceModeHeld,
  type EditorModeValue,
  sourceModeHeld,
  useEditorMode,
  useHeldEditorMode,
} from '@/editor/use-editor-mode';
import { subscribeToViewInSource } from '@/editor/view-in-source-event';
import { useInstalledClis } from '@/hooks/use-installed-clis';
import { useNarrowViewport } from '@/hooks/use-narrow-viewport';
import { useShortcut } from '@/hooks/use-shortcut';
import { isAgentSetupShortcut, useOffersAgentSetup } from '@/lib/acp/agent-setup';
import type { ThreadLaunchOutcome } from '@/lib/acp/launch-agent-thread';
import { LAUNCHER_KIND_PANE } from '@/lib/acp/launcher-selection';
import { type PassageNote, passageAttachment } from '@/lib/acp/passage-attachment';
import { useAskAiPassageCards } from '@/lib/acp/use-ask-ai-passage-cards';
import { usePreferredSessionSelection } from '@/lib/acp/use-preferred-session-selection';
import { useHasLinkGraph, useHasLocalFs, useLocalBrainMismatch } from '@/lib/brain-capabilities';
import {
  type DockArrangement,
  dockTerminalPlacement,
  legacyDockArrangement,
  readShownDockArrangement,
  useShownDockArrangementName,
  withDockPaneAtEdge,
  withDockTerminalPlacement,
  withDockTree,
  writeShownDockArrangement,
} from '@/lib/dock-arrangement-store';
import type { DockPaneLength } from '@/lib/dock-layout';
import { type DockPaneMove, subscribeDockPaneMoves } from '@/lib/dock-move-requests';
import { readWebDockSessionOrder } from '@/lib/dock-session-persistence';
import type { DockEdge, DockNode } from '@/lib/dock-tree';
import { focusAwayFromHiddenEditor, focusIsOnEditorButton } from '@/lib/editor-hidden-focus';
import { focusShownPage } from '@/lib/focus-return';
import { isEditableShortcutTarget, matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import {
  isExplicitInitialDocumentNavigation,
  readShownNarrowWorkspaceSession,
  useShownNarrowWorkspaceName,
  writeShownNarrowWorkspaceSession,
} from '@/lib/narrow-workspace-session';
import { isNoteWindow } from '@/lib/note-window-mode';
import {
  type HideablePaneId,
  isPaneId,
  type PaneId,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { RESTORE_SETTLE_TIMEOUT_MS } from '@/lib/restore-settle-timeout';
import {
  armRestoreVisibilityGate,
  consumeRestoreVisibilityGate,
  makeRestoreVisibilityGate,
  noteRestoreVisibilityLevel,
  type RestoreVisibilityGate,
  resetRestoreVisibilityGate,
  restoreVisibilityLevelUnestablished,
} from '@/lib/restore-visibility-gate';
import { revealEditorBeforeActing } from '@/lib/reveal-editor';
import { recordTerminalOpened } from '@/lib/terminal-telemetry';
import { useBrain } from '@/lib/use-brain';
import { useDeckSource } from '@/lib/use-deck-source';
import { setViewMenuState, useTerminalAvailable } from '@/lib/view-menu-state-store';
import { useAgentThreadLaunches } from './acp/launch/use-agent-thread-launches';
import { type PanelTab, TABS } from './DocPanel';
import {
  EditorArea,
  type EditorAreaHandle,
  type SessionPlacements,
  type WorkspaceHeaderChrome,
} from './EditorArea';
import { EditorHeader } from './EditorHeader';
import {
  EditorModeToggle,
  useEditorModeDisabledReason,
  useSourceDisconnected,
} from './EditorModeToggle';
import { EditorSidebarsContextMenu } from './EditorSidebarsContextMenu';
import { goOnInOtherView, leaveView } from './editor-destination-focus';
import {
  type AskAiAboutSelectionRequest,
  requestAskAiBox,
  subscribeToAskAiAboutSelection,
} from './handoff/ask-ai-selection-events';
import { composeTerminalSelectionPaste } from './handoff/compose-terminal-selection';
import { requestPreferredSession } from './handoff/preferred-session-events';
import {
  createSelectedTerminalShortcutHandoff,
  type SelectedTerminalShortcut,
} from './handoff/selected-terminal-shortcut';
import {
  subscribeToTerminalCommandRequests,
  type TerminalCommandId,
} from './handoff/terminal-command-events';
import { requestActiveTerminalInput } from './handoff/terminal-input-events';
import { useTerminalLaunches } from './handoff/use-terminal-launches';
import { AgentThreadClientRegion, SessionsHostRegion } from './SessionsHostRegion';
import { useAgentChatsAvailable } from './use-agent-chats-available';
import { useDocumentEditorKind } from './use-document-editor-kind';
import { AgentsPanelSlot, useWindowAgentPanelState } from './window-agent-panel';

const EDITOR_PANE_MENU_ACTIONS = [
  'toggle-terminal',
  'move-terminal',
  'new-terminal',
  'toggle-agent-panel',
] as const;

export type EditorMode = EditorModeValue;

type ModeChangeState = {
  documentPath: string | null;
  provider: HocuspocusProvider | null;
  mode: EditorModeValue;
  setMode: (mode: EditorModeValue) => void;
  setPersistedMode: (mode: EditorModeValue) => void;
};

function useModeChangeHandler(state: ModeChangeState) {
  const current = useRef(state);
  const goingOn = useRef<(() => void) | null>(null);
  useLayoutEffect(() => {
    current.current = state;
  });
  const [handleModeChange] = useState(() => (mode: EditorModeValue) => {
    if (mode === 'source' && sourceModeHeld()) {
      announceSourceModeHeld();
      return;
    }
    const currentState = current.current;
    goingOn.current?.();
    goingOn.current = null;
    if (currentState.documentPath && currentState.provider && currentState.mode !== mode) {
      const shared = currentState.provider.document;
      leaveView(currentState.documentPath, currentState.mode, shared);
      captureModeSwitchAnchor({
        from: currentState.mode,
        to: mode,
        documentPath: currentState.documentPath,
        ytext: shared.getText('source'),
      });
      requestPreviewTabPromotion(currentState.documentPath);
      goingOn.current = goOnInOtherView(currentState.documentPath, mode, shared);
    }
    currentState.setMode(mode);
    currentState.setPersistedMode(mode);
  });
  return handleModeChange;
}

type PaneSelectionState = {
  exclusive: boolean;
  readyNarrowSessionKey: string | null;
  narrowSessionKey: string | null;
  narrowSelection: PaneId;
  terminalAvailable: boolean;
  lastInteractedPaneRef: { current: PaneId | null };
  narrowRecentPanesRef: { current: PaneId[] };
  narrowHiddenPanesRef: { current: Set<HideablePaneId> };
  narrowInteractedSinceMountRef: { current: boolean };
  setNarrowSelection: (selected: PaneId) => void;
};

type NarrowRecordState = Pick<
  PaneSelectionState,
  | 'exclusive'
  | 'readyNarrowSessionKey'
  | 'narrowSessionKey'
  | 'lastInteractedPaneRef'
  | 'narrowRecentPanesRef'
  | 'narrowHiddenPanesRef'
>;

function persistNarrowSessionForState(state: NarrowRecordState, selected: PaneId) {
  if (
    !state.exclusive ||
    state.readyNarrowSessionKey !== state.narrowSessionKey ||
    state.narrowSessionKey === null
  )
    return;
  writeShownNarrowWorkspaceSession({
    selected,
    lastInteracted: state.lastInteractedPaneRef.current,
    recent: state.narrowRecentPanesRef.current,
    hidden: [...state.narrowHiddenPanesRef.current],
  });
}

function selectPaneForState(state: PaneSelectionState, pane: PaneId) {
  state.narrowInteractedSinceMountRef.current = true;
  state.lastInteractedPaneRef.current = pane;
  if (pane !== 'editor') state.narrowHiddenPanesRef.current.delete(pane);
  state.narrowRecentPanesRef.current = [
    pane,
    ...state.narrowRecentPanesRef.current.filter((recent) => recent !== pane),
  ];
  if (state.exclusive) {
    state.setNarrowSelection(pane);
    persistNarrowSessionForState(state, pane);
  }
}

function hidePaneForState(state: PaneSelectionState, pane: HideablePaneId) {
  state.narrowInteractedSinceMountRef.current = true;
  state.narrowHiddenPanesRef.current.add(pane);
  if (!state.exclusive) return;
  if (state.narrowSelection === pane) selectPaneForState(state, 'editor');
  else persistNarrowSessionForState(state, state.narrowSelection);
}

function drainPreferredSessionQueue(owner: { active: boolean; pending: number }) {
  if (!owner.active) return;
  while (owner.pending > 0) {
    owner.pending -= 1;
    if (!requestPreferredSession()) {
      owner.pending += 1;
      return;
    }
  }
}

type PreferredRequestCancellationState = {
  kind: ReturnType<typeof usePreferredSessionSelection>['kind'];
  ownerRef: { current: { pending: number } };
};

function cancelPendingPreferredSessionsForState(
  state: PreferredRequestCancellationState,
  pane: PaneId,
) {
  if (LAUNCHER_KIND_PANE[state.kind] === pane) {
    state.ownerRef.current.pending = 0;
  }
}

type PaneVisibilityState = {
  selection: PaneSelectionState;
  cancelPendingRequests: (pane: HideablePaneId) => void;
  setAgentsVisible: (visible: boolean) => void;
  setTerminalVisible: (visible: boolean) => void;
};

function usePaneVisibilityHandlers(state: PaneVisibilityState) {
  const current = useRef(state);
  useLayoutEffect(() => {
    current.current = state;
  });
  const [selectPane] = useState(() => (pane: PaneId) => {
    selectPaneForState(current.current.selection, pane);
  });
  const [applyPaneRequest] = useState(() => (pane: HideablePaneId, open: boolean) => {
    const currentState = current.current;
    if (open) {
      selectPaneForState(currentState.selection, pane);
      return;
    }
    currentState.cancelPendingRequests(pane);
    hidePaneForState(currentState.selection, pane);
  });
  const [handleAgentsVisibleChange] = useState(
    () => (visible: boolean, reason?: 'session-close') => {
      const currentState = current.current;
      const selection = currentState.selection;
      if (!visible && reason !== 'session-close') currentState.cancelPendingRequests('agents');
      if (!selection.exclusive) {
        if (visible) selectPaneForState(selection, 'agents');
        else hidePaneForState(selection, 'agents');
        currentState.setAgentsVisible(visible);
        return;
      }
      if (reason === 'session-close') currentState.setAgentsVisible(false);
      if (visible) selectPaneForState(selection, 'agents');
      else hidePaneForState(selection, 'agents');
    },
  );
  const [handleTerminalVisibleChange] = useState(
    () => (visible: boolean, reason?: 'session-close') => {
      const currentState = current.current;
      const selection = currentState.selection;
      if (!visible && reason !== 'session-close') currentState.cancelPendingRequests('terminal');
      if (!selection.exclusive) {
        if (visible && selection.terminalAvailable) selectPaneForState(selection, 'terminal');
        else if (!visible) hidePaneForState(selection, 'terminal');
        currentState.setTerminalVisible(visible);
        return;
      }
      if (reason === 'session-close') currentState.setTerminalVisible(false);
      if (visible && selection.terminalAvailable) selectPaneForState(selection, 'terminal');
      else if (!visible) hidePaneForState(selection, 'terminal');
    },
  );
  return {
    selectPane,
    applyPaneRequest,
    handleAgentsVisibleChange,
    handleTerminalVisibleChange,
  };
}

type SelectionHandoffState = {
  activePath: string | null;
  editingSurface: EditorSurface;
  effectiveEditorVisible: boolean;
  askAiPassageCards: boolean;
  cliCommandName: string | null;
  holdShortcut: (selection: SelectedTerminalShortcut) => boolean;
};

function useSelectionHandoffHandlers(state: SelectionHandoffState) {
  const current = useRef(state);
  useLayoutEffect(() => {
    current.current = state;
  });
  const [stageSelection] = useState(
    () =>
      (
        snapshot: SelectionSnapshot,
        options: {
          newTab: boolean;
          target?: 'agents';
          note?: PassageNote;
          submit?: boolean;
          onSettled?: (outcome: ThreadLaunchOutcome) => void;
        },
      ) => {
        askForChat();
        const { newTab, target, note, submit = false, onSettled } = options;
        const { askAiPassageCards, cliCommandName, holdShortcut } = current.current;
        const noteForAgent =
          note === undefined ? '' : passageNoteForAgent(note.text, note.mentions);
        const pasteFor = (route?: BrainReadRoute) =>
          `${composeTerminalSelectionPaste(snapshot.documentPath, snapshot.markdown, route)}\n\n${noteForAgent}`;
        const text = pasteFor();
        const selection = {
          ...(askAiPassageCards ? { passage: passageAttachment(snapshot, note) } : {}),
          ...(cliCommandName === null
            ? {}
            : { scratchText: pasteFor({ kind: 'command', command: cliCommandName }) }),
        };
        if (newTab && target === undefined && holdShortcut({ text, ...selection })) return;
        requestActiveTerminalInput(text, {
          newTab,
          submit,
          target,
          onSettled,
          ...selection,
          ...(target === 'agents' && snapshot.surface === 'source' ? { fromMarkdown: true } : {}),
        });
      },
  );
  const [sendSelectionToTerminal] = useState(() => (newTab: boolean, target?: 'agents') => {
    const { activePath, editingSurface, effectiveEditorVisible } = current.current;
    if (!effectiveEditorVisible || activePath == null) return false;
    const view =
      target === 'agents' && editingSurface === 'source'
        ? getMarkdownSourceViewForDoc(activePath)
        : null;
    const snapshot = view
      ? selectionSnapshotFromSource(view, activePath)
      : readCurrentSelectionContext(activePath, editingSurface);
    if (snapshot === null || snapshot.markdown.trim() === '') return false;
    if (target === 'agents' && editingSurface === 'source') cancelRenameFocusIntent();
    stageSelection(snapshot, { newTab, target });
    return true;
  });
  const [sendSelectionToAgents] = useState(() => (): boolean => {
    const { askAiPassageCards, editingSurface, effectiveEditorVisible } = current.current;
    if (
      askAiPassageCards &&
      effectiveEditorVisible &&
      editingSurface === 'wysiwyg' &&
      requestAskAiBox()
    )
      return true;
    const taken = sendSelectionToTerminal(false, 'agents');
    const focused = document.activeElement;
    if (taken && focused instanceof HTMLElement && isInCodeEditor(focused)) {
      cancelRenameFocusIntent();
      focused.blur();
      document.getSelection()?.removeAllRanges();
    }
    return taken;
  });
  const [askAiAboutSelection] = useState(
    () =>
      ({ snapshot, note, submit, onSettled }: AskAiAboutSelectionRequest) =>
        stageSelection(snapshot, {
          newTab: false,
          target: 'agents',
          submit,
          onSettled,
          ...(note === undefined ? {} : { note }),
        }),
  );
  return { sendSelectionToTerminal, sendSelectionToAgents, askAiAboutSelection };
}

type PaneExtentPublisherState = {
  editorAreaRef: { current: EditorAreaHandle | null };
  editorVisible: boolean;
  agentsVisible: boolean;
  terminalVisible: boolean;
  terminalAvailable: boolean;
  agentsAvailable: boolean;
  noteWindow: boolean;
  exclusive: boolean;
};

function usePaneExtentPublisher(state: PaneExtentPublisherState) {
  const current = useRef(state);
  useLayoutEffect(() => {
    current.current = state;
  });
  const [publish] = useState(() => () => {
    const latest = current.current;
    const onScreen = latest.editorAreaRef.current?.panesOnScreen() ?? {
      editor: latest.editorVisible,
      agents: false,
      terminal: false,
    };
    paneVisibilityStore.publish(
      {
        editor: latest.exclusive
          ? { open: latest.editorVisible, onScreen: latest.editorVisible }
          : null,
        agents:
          latest.noteWindow || !latest.agentsAvailable
            ? null
            : { open: latest.agentsVisible, onScreen: latest.agentsVisible && onScreen.agents },
        terminal: latest.terminalAvailable
          ? {
              open: latest.terminalVisible,
              onScreen: latest.terminalVisible && onScreen.terminal,
            }
          : null,
      },
      latest.exclusive,
    );
  });
  return publish;
}

function NoteWindowModeToggle({
  provider,
  documentPath,
  editorMode,
  onModeChange,
}: {
  provider: HocuspocusProvider | null;
  documentPath: string | null;
  editorMode: EditorModeValue;
  onModeChange: (mode: EditorModeValue) => void;
}) {
  const sourceDisabled = useSourceDisconnected(provider);
  const deckSource = useDeckSource(provider, documentPath);
  return (
    <EditorModeToggle
      provider={provider}
      deckSourceOnly={deckSource.isLiveDeck}
      isSourceMode={editorMode === 'source' || deckSource.forcesSource}
      onModeChange={(mode) => deckSource.chooseMode(mode, onModeChange)}
      sourceDisabled={sourceDisabled}
    />
  );
}

type WorkspaceHeaderState = {
  noteWindow: boolean;
  activePath: string | null;
  activeProvider: HocuspocusProvider | null;
  editorMode: EditorModeValue;
  onModeChange: (mode: EditorModeValue) => void;
};

function WorkspaceHeader({
  tabs,
  leading,
  trailing,
  sidebarSwap,
  fileActionsRef,
  state,
}: {
  tabs: ReactNode;
  leading: ReactNode;
  trailing: ReactNode;
  sidebarSwap: boolean;
  fileActionsRef: WorkspaceHeaderChrome['fileActionsRef'];
  state: WorkspaceHeaderState;
}) {
  const activeEditorKind = useDocumentEditorKind(state.activePath);
  const header = (
    <EditorHeader
      leading={leading}
      trailing={trailing}
      fileActionsRef={fileActionsRef}
      noteModeToggle={
        state.noteWindow && activeEditorKind !== null && activeEditorKind !== 'text' ? (
          <NoteWindowModeToggle
            provider={state.activeProvider}
            documentPath={state.activePath}
            editorMode={state.editorMode}
            onModeChange={state.onModeChange}
          />
        ) : null
      }
    >
      {tabs}
    </EditorHeader>
  );
  return sidebarSwap ? <EditorSidebarsContextMenu>{header}</EditorSidebarsContextMenu> : header;
}

function createWorkspaceHeaderRenderer(state: WorkspaceHeaderState) {
  return (tabs: ReactNode, chrome: WorkspaceHeaderChrome) => (
    <WorkspaceHeader
      tabs={tabs}
      leading={chrome.leading}
      trailing={chrome.trailing}
      sidebarSwap={chrome.sidebarSwap}
      fileActionsRef={chrome.fileActionsRef}
      state={state}
    />
  );
}

const RESTORE_UNESTABLISHED_LEVEL = false;

interface BrainDock {
  readonly key: string | null;
  readonly arrangement: DockArrangement;
  readonly edited: boolean;
}

function loadDockArrangement(key: string | null): DockArrangement {
  return (
    (key === null ? null : readShownDockArrangement()) ??
    legacyDockArrangement({ widthPx: window.innerWidth, heightPx: window.innerHeight })
  );
}

function isInCodeEditor(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('.cm-editor') !== null;
}

export function EditorPane() {
  const readOnly = useDocumentContext().readOnlyDocument !== undefined;
  const localFolder = useHasLocalFs();
  const linkGraph = useHasLinkGraph();
  const chatsAvailable = useAgentChatsAvailable();
  const offersAgentSetup = useOffersAgentSetup() && !readOnly;
  const agentsAvailable = chatsAvailable || offersAgentSetup;
  const askAiPassageCards = useAskAiPassageCards();
  const [persistedMode, setPersistedMode] = useEditorMode();
  const [editorMode, setEditorMode] = useHeldEditorMode(persistedMode);
  const [activeTab, setActiveTab] = useState<PanelTab>(TABS[0].id);
  const desktopBridge = typeof window !== 'undefined' ? (window.okDesktop ?? null) : null;
  const noteWindow = isNoteWindow();
  const windowPanelState = useWindowAgentPanelState();
  const windowPanel = noteWindow ? null : windowPanelState;
  const setWindowLevel = windowPanel?.setLevel;
  const [windowLevelAtMount] = useState(() => windowPanel?.level ?? null);
  const workspace = useBrain();
  const belowMainBreakpoint = useNarrowViewport();
  const exclusive = belowMainBreakpoint && !noteWindow;
  const [narrowSelection, setNarrowSelection] = useState<PaneId>('editor');
  const [keptPane, setKeptPane] = useState<HideablePaneId | null>(null);
  const [readyNarrowSessionKey, setReadyNarrowSessionKey] = useState<string | null>(null);
  const lastInteractedPaneRef = useRef<PaneId | null>(null);
  const narrowRecentPanesRef = useRef<PaneId[]>([]);
  const narrowHiddenPanesRef = useRef<Set<HideablePaneId>>(new Set());
  const narrowInteractedSinceMountRef = useRef(false);
  const loadedNarrowSessionKeyRef = useRef<string | null>(null);
  const initialExclusiveRef = useRef(exclusive);
  const [layoutRestoreFocusHold, setLayoutRestoreFocusHold] = useState(false);
  const layoutRestoreFocusHoldRef = useRef(false);
  const wasExclusiveRef = useRef(exclusive);
  const terminalCapable = useTerminalAvailable(desktopBridge);
  const terminalAvailable = !noteWindow && terminalCapable;
  const narrowSessionKey = useShownNarrowWorkspaceName();
  const preferredSessionOwnerKey = workspace?.contentDir ?? null;
  useEffect(() => {
    if (narrowSessionKey === null || loadedNarrowSessionKeyRef.current === narrowSessionKey) return;
    loadedNarrowSessionKeyRef.current = narrowSessionKey;
    if (initialExclusiveRef.current && !narrowInteractedSinceMountRef.current) {
      if (isExplicitInitialDocumentNavigation()) {
        lastInteractedPaneRef.current = 'editor';
        setNarrowSelection('editor');
      } else {
        const stored = offersAgentSetup
          ? undefined
          : readShownNarrowWorkspaceSession(terminalAvailable);
        if (stored !== undefined) {
          lastInteractedPaneRef.current = stored.lastInteracted;
          narrowRecentPanesRef.current = stored.recent;
          narrowHiddenPanesRef.current = new Set(stored.hidden);
          setNarrowSelection(stored.selected);
        }
      }
    }
    setReadyNarrowSessionKey(narrowSessionKey);
  }, [narrowSessionKey, terminalAvailable, offersAgentSetup]);
  useEffect(() => {
    persistNarrowSessionForState(
      {
        exclusive,
        readyNarrowSessionKey,
        narrowSessionKey,
        lastInteractedPaneRef,
        narrowRecentPanesRef,
        narrowHiddenPanesRef,
      },
      narrowSelection,
    );
  }, [exclusive, readyNarrowSessionKey, narrowSessionKey, narrowSelection]);
  const [terminalVisible, setTerminalVisible] = useState<boolean>(RESTORE_UNESTABLISHED_LEVEL);
  const [terminalRestoreRevealNonce, setTerminalRestoreRevealNonce] = useState(0);
  const dockArrangementKey = useShownDockArrangementName();
  const [dock, setDock] = useState<BrainDock>(() => ({
    key: dockArrangementKey,
    arrangement: loadDockArrangement(dockArrangementKey),
    edited: false,
  }));
  if (dock.key !== dockArrangementKey) {
    setDock({
      key: dockArrangementKey,
      arrangement: loadDockArrangement(dockArrangementKey),
      edited: false,
    });
  }
  useEffect(() => {
    if (dock.edited) writeShownDockArrangement(dock.arrangement);
  }, [dock]);
  function updateDockArrangement(update: (current: DockArrangement) => DockArrangement) {
    setDock((current) => {
      const arrangement = update(current.arrangement);
      return arrangement === current.arrangement
        ? current
        : { key: current.key, arrangement, edited: true };
    });
  }
  const landWindowPlacement = useEffectEvent((placement: DockPaneLength | undefined) => {
    if (windowPanel === null || windowPanel.placement !== null || placement === undefined) return;
    windowPanel.setPlacement(placement);
  });
  function changeDockTree(update: (tree: DockNode) => DockNode) {
    updateDockArrangement((current) => withDockTree(current, update(current.tree)));
  }
  const dockTree = dock.arrangement.tree;
  const terminalPlacement = dockTerminalPlacement(dockTree);
  function placeTerminal(placement: TerminalPlacement) {
    updateDockArrangement((current) => withDockTerminalPlacement(current, placement));
  }
  const moveTerminalEvent = useEffectEvent(() => {
    updateDockArrangement((current) =>
      withDockTerminalPlacement(
        current,
        dockTerminalPlacement(current.tree) === 'bottom' ? 'right' : 'bottom',
      ),
    );
  });
  const moveDockPaneEvent = useEffectEvent(({ pane, side }: DockPaneMove) => {
    const rtl = getComputedStyle(document.documentElement).direction === 'rtl';
    const edge: DockEdge =
      side === 'top' || side === 'bottom' ? side : (side === 'left') !== rtl ? 'start' : 'end';
    updateDockArrangement((current) => withDockPaneAtEdge(current, pane, edge));
    paneVisibilityStore.request(pane, true, 'user');
  });
  useEffect(() => {
    if (noteWindow) return;
    return subscribeDockPaneMoves(moveDockPaneEvent);
  }, [noteWindow]);
  const [agentsVisible, setAgentsVisible] = useState<boolean>(
    () =>
      windowLevelAtMount ??
      (desktopBridge == null
        ? (readWebDockSessionOrder('agents')?.agentPanelVisible ?? false)
        : RESTORE_UNESTABLISHED_LEVEL),
  );
  function chooseTerminalVisible(visible: boolean) {
    setKeptPane((kept) => (kept === 'terminal' ? null : kept));
    setTerminalVisible(visible);
  }
  function chooseAgentsVisible(visible: boolean) {
    setKeptPane((kept) => (kept === 'agents' ? null : kept));
    setAgentsVisible(visible);
    setWindowLevel?.(visible);
  }
  useLayoutEffect(() => {
    if (exclusive && !wasExclusiveRef.current) {
      const last = lastInteractedPaneRef.current;
      const candidates: readonly PaneId[] = [
        ...(last === null ? [] : [last]),
        ...narrowRecentPanesRef.current,
      ];
      const next = candidates.find(
        (pane) =>
          pane === 'editor' ||
          (!narrowHiddenPanesRef.current.has(pane) &&
            (pane === 'terminal' ? terminalAvailable : agentsAvailable)),
      );
      setNarrowSelection(next ?? 'editor');
    } else if (!exclusive && wasExclusiveRef.current) {
      layoutRestoreFocusHoldRef.current = true;
      setLayoutRestoreFocusHold(true);
    }
    wasExclusiveRef.current = exclusive;
  }, [exclusive, terminalAvailable, agentsAvailable]);
  const localBrainMismatch = useLocalBrainMismatch();
  const effectiveAgentsVisible =
    agentsAvailable &&
    (exclusive
      ? narrowSelection === 'agents' && !localBrainMismatch
      : agentsVisible || keptPane === 'agents');
  const effectiveTerminalVisible = exclusive
    ? narrowSelection === 'terminal' && terminalAvailable
    : terminalVisible || keptPane === 'terminal';
  const effectiveEditorVisible =
    !exclusive || (!effectiveAgentsVisible && !effectiveTerminalVisible);
  const installedClis = useInstalledClis();
  const preferredSessionSelection = usePreferredSessionSelection({
    installedClis,
    terminalAvailable,
    threadsAvailable: chatsAvailable,
  });
  const lastPreferredSessionKindRef = useRef(preferredSessionSelection.kind);
  const preferredRequestOwnerRef = useRef<{
    key: string | null;
    hasKnownKey: boolean;
    pending: number;
    active: boolean;
    readyCallback: (() => void) | null;
  }>({
    key: preferredSessionOwnerKey,
    hasKnownKey: preferredSessionOwnerKey !== null,
    pending: 0,
    active: true,
    readyCallback: null,
  });
  useLayoutEffect(() => {
    const owner = preferredRequestOwnerRef.current;
    if (preferredSessionOwnerKey === null) {
      if (owner.hasKnownKey) {
        owner.key = null;
        owner.hasKnownKey = false;
        owner.pending = 0;
      }
    } else if (!owner.hasKnownKey) {
      owner.key = preferredSessionOwnerKey;
      owner.hasKnownKey = true;
    } else if (owner.key !== preferredSessionOwnerKey) {
      owner.key = preferredSessionOwnerKey;
      owner.pending = 0;
    }
  }, [preferredSessionOwnerKey]);
  useLayoutEffect(() => {
    const owner = preferredRequestOwnerRef.current;
    owner.active = true;
    return () => {
      owner.active = false;
      owner.pending = 0;
      owner.readyCallback = null;
    };
  }, []);
  const onPreferredSessionHostReady = () => {
    const owner = preferredRequestOwnerRef.current;
    if (owner.readyCallback !== onPreferredSessionHostReady) return;
    drainPreferredSessionQueue(owner);
  };
  useLayoutEffect(() => {
    preferredRequestOwnerRef.current.readyCallback = onPreferredSessionHostReady;
  });
  useEffect(() => {
    if (lastPreferredSessionKindRef.current === preferredSessionSelection.kind) return;
    lastPreferredSessionKindRef.current = preferredSessionSelection.kind;
    drainPreferredSessionQueue(preferredRequestOwnerRef.current);
  }, [preferredSessionSelection.kind]);
  const [dockRestoreSettled, setDockRestoreSettled] = useState(false);
  const restoreRevealRef = useRef(false);
  const terminalRestoreGateRef = useRef<RestoreVisibilityGate>(
    makeRestoreVisibilityGate(terminalVisible),
  );
  const agentsRestoreGateRef = useRef<RestoreVisibilityGate>(
    makeRestoreVisibilityGate(agentsVisible),
  );
  const [selectedShortcut] = useState(createSelectedTerminalShortcutHandoff);
  useLayoutEffect(() => selectedShortcut.clear, [selectedShortcut]);
  useLayoutEffect(() => {
    if (!terminalAvailable) selectedShortcut.cancel('terminal');
    if (!chatsAvailable) selectedShortcut.cancel('agents');
  }, [selectedShortcut, terminalAvailable, chatsAvailable]);
  const [terminalCommand, setTerminalCommand] = useState<{
    id: TerminalCommandId;
    nonce: number;
  } | null>(null);
  const [agentsFocusRevealNonce, setAgentsFocusRevealNonce] = useState(0);
  const [terminalFocusRevealNonce, setTerminalFocusRevealNonce] = useState(0);
  const agentsHostRendered = chatsAvailable && !noteWindow;
  const [agentsRevealNonceWithoutHost, setAgentsRevealNonceWithoutHost] = useState(0);
  const [terminalRevealNonceWithoutHost, setTerminalRevealNonceWithoutHost] = useState(0);
  useLayoutEffect(() => {
    if (!agentsHostRendered) setAgentsRevealNonceWithoutHost(agentsFocusRevealNonce);
  }, [agentsHostRendered, agentsFocusRevealNonce]);
  useLayoutEffect(() => {
    if (!terminalAvailable) setTerminalRevealNonceWithoutHost(terminalFocusRevealNonce);
  }, [terminalAvailable, terminalFocusRevealNonce]);
  const [placements, setPlacements] = useState<SessionPlacements>({
    terminal: { container: null, isShowing: false },
    agents: { container: null, isShowing: false },
    editorRegion: null,
  });
  const narrowPanel = narrowSelection === 'editor' ? null : placements[narrowSelection].container;
  useLayoutEffect(() => {
    setKeptPane((kept) => (kept === narrowSelection ? kept : null));
    if (!exclusive || narrowSelection === 'editor' || narrowPanel === null) return;
    const track = ({ type, target }: FocusEvent) => {
      if (type === 'focusout' && document.activeElement === target) return;
      setKeptPane(type === 'focusin' && isEditableShortcutTarget(target) ? narrowSelection : null);
    };
    narrowPanel.addEventListener('focusin', track);
    narrowPanel.addEventListener('focusout', track);
    return () => {
      narrowPanel.removeEventListener('focusin', track);
      narrowPanel.removeEventListener('focusout', track);
    };
  }, [narrowPanel, narrowSelection, exclusive]);
  const launchNonceRef = useRef(0);

  const editorAreaRef = useRef<EditorAreaHandle>(null);
  const paneSelectionState: PaneSelectionState = {
    exclusive,
    readyNarrowSessionKey,
    narrowSessionKey,
    narrowSelection,
    terminalAvailable,
    lastInteractedPaneRef,
    narrowRecentPanesRef,
    narrowHiddenPanesRef,
    narrowInteractedSinceMountRef,
    setNarrowSelection,
  };
  const preferredCancellationState: PreferredRequestCancellationState = {
    kind: preferredSessionSelection.kind,
    ownerRef: preferredRequestOwnerRef,
  };

  const { selectPane, applyPaneRequest, handleAgentsVisibleChange, handleTerminalVisibleChange } =
    usePaneVisibilityHandlers({
      selection: paneSelectionState,
      cancelPendingRequests: (pane) => {
        selectedShortcut.cancel(pane);
        cancelPendingPreferredSessionsForState(preferredCancellationState, pane);
      },
      setAgentsVisible: chooseAgentsVisible,
      setTerminalVisible: chooseTerminalVisible,
    });

  useDismissOnCloseRequest('pane', exclusive && effectiveAgentsVisible, () =>
    applyPaneRequest('agents', false),
  );

  useEffect(() => {
    if (exclusive || noteWindow) return;
    const recordInteraction = (event: Event) => {
      if (event.type === 'focusin') {
        if (layoutRestoreFocusHoldRef.current) return;
      } else if (layoutRestoreFocusHoldRef.current) {
        layoutRestoreFocusHoldRef.current = false;
        setLayoutRestoreFocusHold(false);
      }
      if (event.type === 'keydown' && event.defaultPrevented) return;
      if (!(event.target instanceof Element)) return;
      const card = event.target.closest<HTMLElement>('[data-slot="pane-card"][data-pane]');
      const pane = card?.getAttribute('data-pane');
      if (!isPaneId(pane)) return;
      selectPane(pane);
    };
    document.addEventListener('focusin', recordInteraction, true);
    document.addEventListener('pointerdown', recordInteraction, true);
    document.addEventListener('keydown', recordInteraction, true);
    return () => {
      document.removeEventListener('focusin', recordInteraction, true);
      document.removeEventListener('pointerdown', recordInteraction, true);
      document.removeEventListener('keydown', recordInteraction, true);
    };
  }, [exclusive, noteWindow, selectPane]);

  useEffect(() => {
    if (
      (narrowSelection === 'agents' && !agentsAvailable) ||
      (narrowSelection === 'terminal' && !terminalAvailable)
    ) {
      if (exclusive) selectPane('editor');
      else setNarrowSelection('editor');
    }
  }, [exclusive, agentsAvailable, terminalAvailable, narrowSelection, selectPane]);

  const keepFocusWithoutEditorButton = useEffectEvent(() => {
    if (focusIsOnEditorButton()) placements.editorRegion?.focus();
  });
  useLayoutEffect(() => {
    if (!exclusive) keepFocusWithoutEditorButton();
  }, [exclusive]);

  const publishPaneVisibility = usePaneExtentPublisher({
    editorAreaRef,
    editorVisible: effectiveEditorVisible,
    agentsVisible: effectiveAgentsVisible,
    terminalVisible: effectiveTerminalVisible,
    terminalAvailable,
    agentsAvailable,
    noteWindow,
    exclusive,
  });

  useLayoutEffect(publishPaneVisibility);

  useLayoutEffect(() => {
    return paneVisibilityStore.subscribeRequests(({ pane, open, reason }) => {
      if (noteWindow) return;
      if (pane === 'editor') {
        if (open) selectPane('editor');
        return;
      }
      if (pane === 'agents' && !agentsAvailable) return;
      if (pane === 'agents' && open && reason === 'user') {
        askForChat();
        setAgentsFocusRevealNonce((nonce) => nonce + 1);
      }
      if (pane === 'terminal' && terminalAvailable && open && reason === 'user')
        setTerminalFocusRevealNonce((nonce) => nonce + 1);
      if (pane === 'agents') handleAgentsVisibleChange(open);
      else if (terminalAvailable) handleTerminalVisibleChange(open);
    });
  }, [
    noteWindow,
    terminalAvailable,
    agentsAvailable,
    selectPane,
    handleAgentsVisibleChange,
    handleTerminalVisibleChange,
  ]);

  function focusEditorOrFallback() {
    if (effectiveEditorVisible) focusShownPage();
    else focusAwayFromHiddenEditor();
  }

  function launchNewChat() {
    askForChat();
    if (!requestPreferredSession()) preferredRequestOwnerRef.current.pending += 1;
  }

  const { activePath, activeProvider } = useDocumentContext();
  const { deckSource: activeDeckSource, fixedSurface: fixedEditingSurface } = usePageEditingSurface(
    activePath,
    activeProvider,
  );
  const editingSurface = fixedEditingSurface ?? editorMode;
  const { sendSelectionToTerminal, sendSelectionToAgents, askAiAboutSelection } =
    useSelectionHandoffHandlers({
      activePath,
      editingSurface,
      effectiveEditorVisible,
      askAiPassageCards,
      cliCommandName: desktopBridge?.cliCommandName ?? null,
      holdShortcut: (selection) => {
        if (desktopBridge === null || noteWindow) return false;
        const panes = [
          ...(terminalAvailable ? (['terminal'] as const) : []),
          ...(chatsAvailable ? (['agents'] as const) : []),
        ];
        return selectedShortcut.hold(selection, panes);
      },
    });

  useEffect(() => {
    function onRawMdxNav(e: Event) {
      const detail = (e as CustomEvent<RawMdxNavDetail>).detail;
      if (detail && activePath) {
        rememberPendingSourceNavigation(activePath, { kind: 'raw-mdx', detail });
      }
      setEditorMode('source');
    }
    window.addEventListener(RAW_MDX_NAV_EVENT, onRawMdxNav);
    return () => window.removeEventListener(RAW_MDX_NAV_EVENT, onRawMdxNav);
  }, [activePath, setEditorMode]);

  function toggleAgents() {
    const next = !effectiveAgentsVisible;
    if (next) {
      askForChat();
      setAgentsFocusRevealNonce((nonce) => nonce + 1);
    } else if (offersAgentSetup && placements.agents.container?.contains(document.activeElement))
      focusEditorOrFallback();
    handleAgentsVisibleChange(next);
  }
  function showTerminal() {
    if (!effectiveTerminalVisible) setTerminalFocusRevealNonce((nonce) => nonce + 1);
    handleTerminalVisibleChange(true);
  }
  function toggleTerminal() {
    if (effectiveTerminalVisible) handleTerminalVisibleChange(false);
    else showTerminal();
  }
  const toggleAgentsEvent = useEffectEvent(toggleAgents);
  const showTerminalEvent = useEffectEvent(showTerminal);
  const toggleTerminalEvent = useEffectEvent(toggleTerminal);

  useEffect(() => {
    if (noteWindow) return;
    return subscribeLocalMenuAction(EDITOR_PANE_MENU_ACTIONS, (action) => {
      if (action === 'toggle-terminal' && terminalAvailable) {
        toggleTerminalEvent();
      } else if (action === 'move-terminal' && terminalAvailable) {
        moveTerminalEvent();
      } else if (action === 'new-terminal' && terminalAvailable) {
        showTerminalEvent();
      } else if (action === 'toggle-agent-panel' && agentsAvailable) {
        if (chatsAvailable && sendSelectionToAgents()) return;
        toggleAgentsEvent();
      }
    });
  }, [noteWindow, terminalAvailable, agentsAvailable, chatsAvailable, sendSelectionToAgents]);

  useShortcut('toggle-terminal-panel', toggleTerminal, {
    capture: true,
    enabled: terminalAvailable,
  });

  useEffect(() => {
    if (!chatsAvailable) return;
    return subscribeToAskAiAboutSelection((request) => {
      askAiAboutSelection(request);
    });
  }, [chatsAvailable, askAiAboutSelection]);

  const agentShortcutsHere = agentsAvailable && desktopBridge === null;
  const pressesAgentShortcut = (event: KeyboardEvent) =>
    chatsAvailable
      ? matchesKeyboardShortcut(event, 'toggle-agent-panel')
      : isAgentSetupShortcut(event) && !event.defaultPrevented;
  const runAgentShortcut = () => {
    if (chatsAvailable && sendSelectionToAgents()) return;
    toggleAgents();
  };
  useShortcut(
    (event) => pressesAgentShortcut(event) && (chatsAvailable || !isInCodeEditor(event.target)),
    runAgentShortcut,
    { capture: true, enabled: agentShortcutsHere },
  );
  useShortcut(pressesAgentShortcut, runAgentShortcut, {
    enabled: agentShortcutsHere && !chatsAvailable,
  });
  useShortcut(
    'new-terminal-tab',
    () => {
      if (!sendSelectionToTerminal(true)) launchNewChat();
    },
    { capture: true, enabled: localFolder || terminalAvailable },
  );

  useEffect(() => {
    if (!localFolder && !terminalAvailable) return;
    return subscribeToTerminalCommandRequests((id) => {
      if (!terminalAvailable) return;
      selectPane('terminal');
      if (!exclusive) setTerminalVisible(true);
      launchNonceRef.current += 1;
      setTerminalCommand({ id, nonce: launchNonceRef.current });
    });
  }, [localFolder, exclusive, terminalAvailable, selectPane]);

  const terminalLaunches = useTerminalLaunches(terminalAvailable, () => {
    selectPane('terminal');
    if (!exclusive) setTerminalVisible(true);
  });

  const chatLaunches = useAgentThreadLaunches(chatsAvailable, () => {
    selectPane('agents');
    if (!exclusive) {
      if (agentsVisible) paneVisibilityStore.request('agents', true);
      else chooseAgentsVisible(true);
    }
  });

  const dropWaitingLaunches = useEffectEvent(terminalLaunches.drop);
  useEffect(() => {
    if (!terminalVisible) dropWaitingLaunches();
  }, [terminalVisible]);

  useEffect(() => {
    if (window.okDesktop == null) return;
    noteRestoreVisibilityLevel(terminalRestoreGateRef, terminalVisible);
    if (!dockRestoreSettled) return;
    if (!consumeRestoreVisibilityGate(terminalRestoreGateRef)) return;
    window.okDesktop.editor?.notifyViewMenuStateChanged?.({
      terminalVisible: effectiveTerminalVisible,
      wideIntent: { terminalVisible },
    });
  }, [terminalVisible, effectiveTerminalVisible, dockRestoreSettled]);

  useEffect(() => {
    if (window.okDesktop == null) return;
    if (!dockRestoreSettled) return;
    setViewMenuState({ terminalPlacement });
    window.okDesktop?.editor?.notifyViewMenuStateChanged?.({ terminalPlacement });
  }, [terminalPlacement, dockRestoreSettled]);

  useEffect(() => {
    if (window.okDesktop == null) return;
    noteRestoreVisibilityLevel(agentsRestoreGateRef, agentsVisible);
    if (!dockRestoreSettled) return;
    if (!consumeRestoreVisibilityGate(agentsRestoreGateRef)) return;
    window.okDesktop.editor?.notifyViewMenuStateChanged?.({
      agentPanelVisible: effectiveAgentsVisible,
      wideIntent: { agentPanelVisible: agentsVisible },
    });
  }, [agentsVisible, effectiveAgentsVisible, dockRestoreSettled]);

  useEffect(() => {
    setViewMenuState({
      agentPanelVisible: effectiveAgentsVisible,
      terminalVisible: effectiveTerminalVisible,
    });
  }, [effectiveAgentsVisible, effectiveTerminalVisible]);

  useEffect(() => {
    let last: boolean | null = null;
    const publish = () => {
      const snapshot = activePath === null ? null : getSelectionContext(activePath, editingSurface);
      const hasEditorSelection = effectiveEditorVisible && (snapshot?.markdown ?? '').trim() !== '';
      if (hasEditorSelection === last) return;
      last = hasEditorSelection;
      setViewMenuState({ hasEditorSelection });
      window.okDesktop?.editor.notifyViewMenuStateChanged({ hasEditorSelection });
    };
    publish();
    return subscribeSelectionContext(publish);
  }, [activePath, editingSurface, effectiveEditorVisible]);

  useEffect(() => {
    if (noteWindow) {
      setDockRestoreSettled(true);
      return;
    }
    const bridge = window.okDesktop;
    if (bridge == null) return;
    if (typeof bridge.terminal?.getDockState !== 'function') {
      setDockRestoreSettled(true);
      return;
    }
    let cancelled = false;
    let abandoned = false;
    const restoreDeadline = window.setTimeout(() => {
      abandoned = true;
      armRestoreVisibilityGate(terminalRestoreGateRef);
      if (windowLevelAtMount === null) armRestoreVisibilityGate(agentsRestoreGateRef);
      console.warn(
        `[dock] dock-state restore exceeded its ${RESTORE_SETTLE_TIMEOUT_MS}ms bound; the agents panel and terminal start closed; a read that still lands reveals nothing; each level still unrestored is withheld from the view menu and the dock record, so a later reveal or toggle still publishes`,
      );
      setDockRestoreSettled(true);
    }, RESTORE_SETTLE_TIMEOUT_MS);
    void bridge.terminal
      .getDockState()
      .then((state) => {
        if (cancelled || abandoned) return;
        if (windowLevelAtMount === null)
          setAgentsVisible((current) => (current ? current : state.agentPanelVisible === true));
        landWindowPlacement(state.agentsPlacement);
        if (!state.terminalVisible) return;
        restoreRevealRef.current = true;
        setTerminalRestoreRevealNonce((nonce) => nonce + 1);
        setTerminalVisible(true);
      })
      .catch((err) => {
        if (cancelled) return;
        if (!abandoned) {
          armRestoreVisibilityGate(terminalRestoreGateRef);
          if (windowLevelAtMount === null) armRestoreVisibilityGate(agentsRestoreGateRef);
        }
        console.error(
          '[dock] dock-state restore failed; the agents panel and terminal start closed without their saved state applied; each un-restored level is withheld from the view menu and the dock record, so a later reveal or toggle still publishes:',
          err,
        );
      })
      .finally(() => {
        window.clearTimeout(restoreDeadline);
        if (!cancelled) setDockRestoreSettled(true);
      });
    return () => {
      cancelled = true;
      abandoned = true;
      window.clearTimeout(restoreDeadline);
      resetRestoreVisibilityGate(terminalRestoreGateRef);
      resetRestoreVisibilityGate(agentsRestoreGateRef);
    };
  }, [noteWindow, windowLevelAtMount]);

  useEffect(() => {
    noteRestoreVisibilityLevel(agentsRestoreGateRef, agentsVisible);
    if (setWindowLevel === undefined || !dockRestoreSettled) return;
    if (restoreVisibilityLevelUnestablished(agentsRestoreGateRef)) return;
    setWindowLevel(agentsVisible);
  }, [setWindowLevel, dockRestoreSettled, agentsVisible]);

  useEffect(() => {
    if (window.okDesktop == null) return;
    if (restoreRevealRef.current) {
      restoreRevealRef.current = false;
      return;
    }
    if (terminalVisible) recordTerminalOpened();
  }, [terminalVisible]);

  const handleModeChange = useModeChangeHandler({
    documentPath: activePath,
    provider: activeProvider,
    mode: activeDeckSource.mode === 'latched' ? 'source' : editorMode,
    setMode: setEditorMode,
    setPersistedMode,
  });

  const disconnected = useSourceDisconnected(activeProvider);
  const disabledReason = useEditorModeDisabledReason({
    provider: activeProvider,
    isSourceMode: editingSurface === 'source',
    deckSourceOnly: activeDeckSource.isLiveDeck,
    sourceDisabled: activeProvider !== null && disconnected,
  });

  function modeChangeBlocked() {
    if (!disabledReason) return false;
    announceSourceModeHeld(disabledReason);
    return true;
  }

  function toggleEditorMode() {
    if (modeChangeBlocked()) return;
    if (activeDeckSource.mode === 'latched') {
      activeDeckSource.chooseMode('wysiwyg', handleModeChange);
      return;
    }
    if (fixedEditingSurface !== null) return;
    handleModeChange(editorMode === 'source' ? 'wysiwyg' : 'source');
  }
  const canViewInSource =
    editingSurface === 'wysiwyg' && Boolean(activePath) && Boolean(activeProvider);

  function requestViewAtCursor() {
    if (modeChangeBlocked()) return;
    if (!canViewInSource || !activePath || !activeProvider) return;
    revealEditorBeforeActing();
    const editor = getEditorForDoc(activePath);
    if (!editor) return;
    requestViewInSource({
      editor,
      documentPath: activePath,
      ytext: activeProvider.document.getText('source'),
    });
  }
  const requestViewInSourceEvent = useEffectEvent(requestViewAtCursor);

  useEffect(() => {
    window.okDesktop?.editor.notifyViewMenuStateChanged({ canViewInSource });
  }, [canViewInSource]);

  useShortcut('toggle-editor-mode', toggleEditorMode, { capture: true });
  useShortcut('view-source-at-cursor', requestViewAtCursor, { capture: true });

  useEffect(() => {
    return subscribeLocalMenuAction(['toggle-source'], () => {
      requestViewInSourceEvent();
    });
  }, []);

  const viewInSource = useEffectEvent((documentPath: string) => {
    if (documentPath !== activePath) return;
    if (modeChangeBlocked()) {
      clearPendingSourceNavigation(documentPath);
      return;
    }
    if (canViewInSource && activeProvider)
      leaveView(activePath, 'wysiwyg', activeProvider.document);
    setEditorMode('source');
  });
  useEffect(() => {
    return subscribeToViewInSource(({ documentPath }) => viewInSource(documentPath));
  }, []);

  return (
    <>
      {chatsAvailable && <AgentThreadClientRegion container={placements.agents.container} />}
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <EditorArea
            ref={editorAreaRef}
            onPaneExtentChange={publishPaneVisibility}
            editorMode={editorMode}
            onModeChange={handleModeChange}
            activeTab={activeTab}
            onActiveTabChange={setActiveTab}
            terminalBridge={terminalAvailable ? desktopBridge : null}
            editorVisible={effectiveEditorVisible}
            terminalVisible={noteWindow || !terminalAvailable ? false : effectiveTerminalVisible}
            agentsVisible={!agentsAvailable || noteWindow ? false : effectiveAgentsVisible}
            agentsFocusRevealNonce={agentsFocusRevealNonce}
            dockTree={dockTree}
            onDockTreeChange={changeDockTree}
            dockHeldPane={
              windowPanel === null
                ? undefined
                : {
                    pane: 'agents',
                    arrangement: dock.key,
                    length: windowPanel.placement,
                    temporary: !agentsVisible,
                    onLengthChange: dockRestoreSettled ? windowPanel.setPlacement : undefined,
                  }
            }
            onSessionPlacements={setPlacements}
            renderWorkspaceHeader={createWorkspaceHeaderRenderer({
              noteWindow,
              activePath,
              activeProvider,
              editorMode,
              onModeChange: handleModeChange,
            })}
          />
        </div>
      </div>
      {!agentsHostRendered ? null : (
        <AgentsPanelSlot
          bridge={desktopBridge}
          terminalCapable={terminalAvailable}
          visible={effectiveAgentsVisible}
          wideVisible={agentsVisible}
          onVisibleChange={handleAgentsVisibleChange}
          onPreferredSessionHostReady={onPreferredSessionHostReady}
          selectedShortcut={selectedShortcut}
          agentsVisibilityRestoreSettled={desktopBridge == null || dockRestoreSettled}
          chatLaunches={chatLaunches}
          focusRevealRequestNonce={agentsFocusRevealNonce - agentsRevealNonceWithoutHost}
          installedClis={installedClis}
          container={placements.agents.container}
          isShowing={placements.agents.isShowing}
          revealFocusHold={layoutRestoreFocusHold}
          onRequestEditorFocus={focusEditorOrFallback}
        />
      )}
      {terminalAvailable ? (
        <SessionsHostRegion
          surface="terminal-dock"
          terminalPlacement={terminalPlacement}
          onTerminalPlacementChange={placeTerminal}
          bridge={desktopBridge}
          terminalCapable
          visible={effectiveTerminalVisible}
          terminalRestoreRevealNonce={terminalRestoreRevealNonce}
          focusRevealRequestNonce={terminalFocusRevealNonce - terminalRevealNonceWithoutHost}
          onVisibleChange={handleTerminalVisibleChange}
          onPreferredSessionHostReady={onPreferredSessionHostReady}
          selectedShortcut={selectedShortcut}
          launch={terminalLaunches.next}
          onLaunchTaken={terminalLaunches.take}
          commandLaunch={terminalCommand}
          installedClis={installedClis}
          container={placements.terminal.container}
          isShowing={placements.terminal.isShowing}
          revealFocusHold={layoutRestoreFocusHold}
          onRequestEditorFocus={focusEditorOrFallback}
        />
      ) : null}
      {!readOnly && linkGraph && <TagDialog />}
      {!readOnly && <EmojiInsertPopover />}
    </>
  );
}
