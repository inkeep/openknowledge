// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { resolveNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  hasPromptExpansionTrigger,
  type TargetData,
  TERMINAL_CLIS,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import { plural } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { ArrowUpRight, ChevronDown, TextQuote, X } from 'lucide-react';
import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { PendingImageStrip } from '@/components/acp/PendingImageStrip';
import { RegisteredAgentIcon } from '@/components/acp/RegisteredAgentIcon';
import { Composer } from '@/components/Composer';
import { ComposerContextChips } from '@/components/ComposerContextChips';
import { AgentSplitButton } from '@/components/handoff/AgentSplitButton';
import { AskAgentNameLabel, OpenDesktopAppLabel } from '@/components/handoff/agent-launcher-labels';
import { useClisWithoutTerminal } from '@/components/handoff/launcher/use-clis-without-terminal';
import { TargetIcon } from '@/components/handoff/TargetIcon';
import { useTerminalLaunch } from '@/components/handoff/TerminalLaunchContext';
import { cliIconTargetId } from '@/components/handoff/terminal-cli-display';
import {
  buildComposerThreadInput,
  buildComposerHandoffInput as buildExternalComposerHandoffInput,
  buildThreadLaunchInput,
  composerBrain,
  getDisplayNameDefault,
  startAgentThreadForInput,
  useHandoffDispatch,
} from '@/components/handoff/useHandoffDispatch';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import { RotatingComposerPlaceholder } from '@/components/RotatingComposerPlaceholder';
import { useAgentSettingsOpener } from '@/components/settings/use-cloud-settings-surface';
import { Button } from '@/components/ui/base-button';
import {
  ASK_COMPOSER_HEIGHT_RESERVE_PX,
  publishAskComposerHeight,
  publishedAskComposerHeightPx,
} from '@/editor/ask-composer-inset';
import type {
  ComposerAttachmentDropPolicy,
  ComposerMentionInputHandle,
} from '@/editor/ComposerMentionInput';
import {
  caretIsInView,
  isEditingIn,
  keepCaretInView,
  revealCaretAboveComposerCard,
} from '@/editor/caret-reveal';
import { readComposerPromptDoc } from '@/editor/composer-mention/composer-doc';
import { OPEN_BRAIN_PAGES } from '@/editor/composer-mention/composer-mention';
import {
  resolveSlashTokenHint,
  SLASH_COMMANDS_OFF,
} from '@/editor/composer-mention/composer-slash-command';
import { documentScrollports, isPinnedToEnd } from '@/editor/document-scrollports';
import { isScrollRestoreSuppressed } from '@/editor/scroll-restore-coordination';
import {
  lightRenderMarkdownPreview,
  type SelectionSnapshot,
  selectionChipLabel,
  selectionSnapshotToCompose,
  subscribeSelectionContext,
} from '@/editor/selection-context';
import type { EditorSurface } from '@/editor/selection-stats';
import type { SuggestionPopupLabel } from '@/editor/suggestion-menu/suggestion-menu';
import { useComposerAttachments } from '@/editor/use-composer-attachments';
import { useConflictComposerPrefill } from '@/hooks/use-conflict-composer-prefill';
import { useReducedMotion } from '@/hooks/use-reduced-motion';
import { useSelectionContext } from '@/hooks/use-selection-context';
import { useShortcut } from '@/hooks/use-shortcut';
import { useAgentCommands } from '@/lib/acp/agent-commands';
import { isDesktopTargetEnabled, isInAppAgentEnabled } from '@/lib/acp/agent-visibility';
import { withoutSelections } from '@/lib/acp/attachment-selection';
import { type ChatPlace, prepareChatLaunch, shownChatPlace } from '@/lib/acp/chat-launch';
import { clickStamp } from '@/lib/acp/chat-open-timing';
import {
  enabledOverridesOnTheirWay,
  useEnabledOverrides,
  useEnabledOverridesSettled,
} from '@/lib/acp/enabled-agents';
import { attachFilesAgainCopy } from '@/lib/acp/launch-agent-thread';
import {
  enabledDesktopTargets,
  enabledTerminalClis,
  type LauncherSelection,
  pickAwaitsAnswer,
  resolveDraftSelection,
  unresolvedDesktopTargets,
} from '@/lib/acp/launcher-selection';
import { passageAttachment } from '@/lib/acp/passage-attachment';
import {
  pickEffectiveDefaultAgent,
  type RegisteredAgent,
  registerAgent,
  useDefaultRegisteredAgent,
  useRegisteredAgents,
} from '@/lib/acp/registered-agents';
import { useAgentThreadClient } from '@/lib/acp/thread-client';
import { useLocalBrainMismatch } from '@/lib/brain-capabilities';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { focusShownPage, useRegionFocusReturn } from '@/lib/focus-return';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { pageTitleOf } from '@/lib/listed-entry';
import { readShownLocalBrainFolder } from '@/lib/local-brain-folder';
import type { AgentSendOutcome } from '@/lib/local-diagnostics/diagnostic-entry';
import { recordAgentSend } from '@/lib/local-diagnostics/recorder';
import { isNoteWindow } from '@/lib/note-window-mode';
import { recordOnboardingUsedAgents } from '@/lib/onboarding-signals';
import { toast } from '@/lib/toast';
import {
  IN_APP_THREAD_ID,
  saveStickyAgent,
  terminalCliId,
  threadAgentId,
  useStickyAgent,
} from '@/lib/unified-agent-store';
import { useBrain } from '@/lib/use-brain';
import { cn } from '@/lib/utils';
import { useSettingValue } from '@/settings/root/use-setting';
import { emitOpenAskAiComposer, subscribeToOpenAskAiComposer } from './ask-ai-composer-events';
import {
  dropContextWithoutWords,
  getComposerDraft,
  noteFilesChanged,
  noteSeenPassage,
  promptIsOnItsWay,
  putIntoQuestion,
  sentComposerDraft,
  setComposerContext,
  setComposerDraftAgent,
  setComposerDraftDoc,
  subscribeComposerDraft,
  takeDraftFiles,
  useDraftSettlement,
  useHoldsPromptOnItsWay,
} from './composer-draft-store';
import { nextTouchedFiles } from './composer-touched-files';
import { useDocumentEditorKind } from './use-document-editor-kind';
import { useLaunchError } from './use-launch-error';
import { useNoAgentsAttachmentHint } from './use-no-agents-attachment-hint';

function isNativeTextControl(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tagName = target.tagName.toUpperCase();
  return tagName === 'INPUT' || tagName === 'TEXTAREA' || tagName === 'SELECT';
}

const COMPOSER_PORTAL_ATTRIBUTE = 'data-composer-portal';
const COMPOSER_PORTAL_ATTRIBUTES = { [COMPOSER_PORTAL_ATTRIBUTE]: '' } as const;
export const COMPOSER_SUGGESTION_POPUP_LABELS = [
  'composer-mention',
  'composer-slash',
] as const satisfies readonly SuggestionPopupLabel[];

const COMPOSER_PORTAL_SELECTOR = [
  ...COMPOSER_SUGGESTION_POPUP_LABELS.map((label) => `[data-suggestion-popup="${label}"]`),
  `[${COMPOSER_PORTAL_ATTRIBUTE}]`,
].join(',');

export function BottomComposer({
  documentPath,
  surface,
  folderPath,
  editorVisible = true,
  dismissed = false,
  onAutoFoldChange,
  onDismiss,
  onReopen,
}: {
  documentPath?: string | null;
  surface?: EditorSurface;
  folderPath?: string;
  editorVisible?: boolean;
  dismissed?: boolean;
  onAutoFoldChange?: (folded: boolean) => void;
  onDismiss?: () => void;
  onReopen?: () => void;
}) {
  const { t } = useLingui();
  const mismatch = useLocalBrainMismatch();
  const configureAgents = useAgentSettingsOpener();
  const folderMode = folderPath !== undefined;
  const activeDocOrNull = folderMode ? null : (documentPath ?? null);
  const effectiveSurface: EditorSurface = surface ?? 'wysiwyg';
  const overCanvas = useDocumentEditorKind(activeDocOrNull) === 'excalidraw';
  const workspace = useBrain();
  const {
    states,
    pending: agentProbePending,
    refresh: refreshInstalledAgents,
  } = useInstalledAgents();
  const overrides = useEnabledOverrides();
  const settingsRead = useEnabledOverridesSettled();
  const { dispatch } = useHandoffDispatch();
  const terminalLaunch = useTerminalLaunch();
  const clisWithoutTerminal = useClisWithoutTerminal();
  const stickyId = useStickyAgent();
  const [pickedHere, setPickedHere] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [isEmpty, setIsEmpty] = useState(true);
  const inputRef = useRef<ComposerMentionInputHandle>(null);
  const { isSeedIntact, onContentChanged: onPrefillContentChanged } = useConflictComposerPrefill(
    activeDocOrNull,
    inputRef,
  );
  const cardRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRegionFocusReturn(() => cardRef.current);
  const clampRef = useRef<(() => void) | null>(null);

  useDraftSettlement(inputRef);
  const {
    doc: savedDraftDoc,
    attachments: savedAttachments,
    files,
    agent: pick,
    selection: pinnedSelection,
    touchedFiles,
    dismissedFiles,
    seenPassage,
  } = useSyncExternalStore(subscribeComposerDraft, getComposerDraft);
  useEffect(() => dropContextWithoutWords, []);

  const [launchError, setLaunchError] = useLaunchError();
  const launchSequence = useRef(0);
  const alertLaunch = useRef(0);
  const reportUnsent = (message: string) => {
    alertLaunch.current = 0;
    setLaunchError(message);
  };
  const threadClient = useAgentThreadClient();
  const sending = useRef<ReturnType<typeof sentComposerDraft>>(null);
  const {
    pendingAttachments,
    appendParts,
    pendingUploads,
    refusedAttachments,
    removeRefused,
    prepareSubmission,
    getAttachments,
    filesLost,
    clearSent,
    ingestFiles: readFiles,
    removeAt,
  } = useComposerAttachments({
    absPathOf:
      typeof window !== 'undefined' && window.okDesktop
        ? window.okDesktop.getPathForFile
        : undefined,
    workspaceContentDir: workspace?.contentDir,
    pathSeparator: workspace?.pathSeparator,
    keptElsewhere: (part) => sending.current?.keepsFile(part) === true,
    newChatFolder: threadClient.newChat,
    onError: (message, phase) => {
      if (phase === 'preparation') reportUnsent(message);
      else toast.show({ title: message, tone: 'error' });
    },
  });

  const ingestFiles: typeof readFiles = (files, signal) =>
    putIntoQuestion(() => readFiles(files, signal), getAttachments);
  const removePendingAttachment = (index: number) => {
    noteFilesChanged();
    removeAt(index);
  };
  const inBox = useRef(pendingAttachments);
  const inDraft = useRef<typeof savedAttachments>([]);
  const takeFromDraft = useEffectEvent((saved: typeof savedAttachments) => {
    if (saved === inDraft.current) return;
    const current = getAttachments();
    const parts = takeDraftFiles(current);
    const removed = withoutSelections(inDraft.current, parts);
    const added = withoutSelections(parts, inDraft.current);
    inDraft.current = parts;
    if (removed.length) clearSent(removed);
    if (added.length) appendParts(added);
    if (inBox.current === current) inBox.current = getAttachments();
  });
  useLayoutEffect(() => takeFromDraft(savedAttachments), [savedAttachments]);
  useLayoutEffect(() => {
    const parts = pendingAttachments;
    if (parts !== getAttachments()) return;
    const before = inBox.current;
    inBox.current = parts;
    if (parts.length === before.length && parts.every((part, i) => part === before[i])) return;
    setComposerContext({ attachments: parts });
    inDraft.current = getComposerDraft().attachments;
  }, [getAttachments, pendingAttachments]);

  const keepWrittenLineAbove = useEffectEvent((documentPath: string, resizeCard: () => void) => {
    const heightBefore = publishedAskComposerHeightPx();
    const wasVisible = caretIsInView(documentPath, effectiveSurface);
    resizeCard();
    if (publishedAskComposerHeightPx() <= heightBefore) return;
    keepCaretInView({ documentPath, surface: effectiveSurface, wasVisible });
  });

  useEffect(() => {
    if (folderMode || documentPath == null) return;
    const followBottom = () => {
      clampRef.current?.();
      if (isScrollRestoreSuppressed(documentPath)) return;
      const pinned = documentScrollports().filter(
        (port) => isPinnedToEnd(port) && !isEditingIn(port),
      );
      if (pinned.length === 0) return;
      let cancelled = false;
      let frame: number | null = null;
      let backstop: ReturnType<typeof setTimeout> | null = null;
      const cancelIfOutsideCard = (event: Event) => {
        const target = event.target as Node | null;
        if (target === null) return;
        if (cardRef.current?.contains(target)) return;
        if (target instanceof Element && target.closest(COMPOSER_PORTAL_SELECTOR) !== null) return;
        cancelled = true;
      };
      const dispose = () => {
        cancelled = true;
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        if (backstop !== null) clearTimeout(backstop);
        backstop = null;
        window.removeEventListener('wheel', cancelIfOutsideCard);
        window.removeEventListener('touchstart', cancelIfOutsideCard);
        window.removeEventListener('mousedown', cancelIfOutsideCard);
        window.removeEventListener('keydown', cancelIfOutsideCard);
        if (clampRef.current === dispose) clampRef.current = null;
      };
      clampRef.current = dispose;
      window.addEventListener('wheel', cancelIfOutsideCard, { passive: true });
      window.addEventListener('touchstart', cancelIfOutsideCard, { passive: true });
      window.addEventListener('mousedown', cancelIfOutsideCard);
      window.addEventListener('keydown', cancelIfOutsideCard);
      let start: number | null = null;
      const step = (now: number) => {
        frame = null;
        if (start === null) {
          start = now;
          backstop = setTimeout(dispose, 400);
        }
        if (isScrollRestoreSuppressed(documentPath)) cancelled = true;
        if (!cancelled) for (const el of pinned) el.scrollTop = el.scrollHeight - el.clientHeight;
        if (cancelled || now - start >= 300) dispose();
        else frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    };
    const card = cardRef.current;
    const overlay = overlayRef.current;
    if (dismissed || !card || !overlay) {
      followBottom();
      return () => {
        clampRef.current?.();
      };
    }
    const apply = () => {
      followBottom();
      publishAskComposerHeight(
        overlay.offsetHeight === 0 ? null : card.offsetHeight + ASK_COMPOSER_HEIGHT_RESERVE_PX,
      );
    };
    apply();
    const observer = new ResizeObserver(() => keepWrittenLineAbove(documentPath, apply));
    observer.observe(overlay);
    return () => {
      observer.disconnect();
      followBottom();
      publishAskComposerHeight(null);
    };
  }, [dismissed, documentPath, folderMode]);

  const openAndFocus = useEffectEvent(() => {
    if (!editorVisible) return;
    if (dismissed) onReopen?.();
    else inputRef.current?.focus();
  });

  const readPaintedOver = useEffectEvent(() => ({
    documentPath: activeDocOrNull,
    effectiveSurface,
    editorVisible,
  }));

  const prevDismissedRef = useRef(dismissed);
  const arrivalRevealOwedRef = useRef(true);
  useEffect(() => {
    if (dismissed) {
      arrivalRevealOwedRef.current = true;
      return;
    }
    if (prevDismissedRef.current && onAutoFoldChange) arrivalRevealOwedRef.current = false;
    if (!editorVisible || !arrivalRevealOwedRef.current) return;
    const arrivedOver = readPaintedOver();
    const arrivedOverDoc = arrivedOver.documentPath;
    if (arrivedOverDoc == null) return;
    const arrivedOverSurface = arrivedOver.effectiveSurface;
    const frame = requestAnimationFrame(() => {
      arrivalRevealOwedRef.current = false;
      const paintedOver = readPaintedOver();
      if (
        !paintedOver.editorVisible ||
        paintedOver.documentPath !== arrivedOverDoc ||
        paintedOver.effectiveSurface !== arrivedOverSurface
      ) {
        return;
      }
      if (isScrollRestoreSuppressed(arrivedOverDoc)) return;
      const card = cardRef.current;
      if (!card) return;
      revealCaretAboveComposerCard({
        documentPath: arrivedOverDoc,
        surface: arrivedOverSurface,
        card,
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [dismissed, editorVisible, onAutoFoldChange]);

  useEffect(() => {
    return subscribeToOpenAskAiComposer(openAndFocus);
  }, []);

  useShortcut(
    (event) => matchesKeyboardShortcut(event, 'open-ask-ai') && !isNativeTextControl(event.target),
    emitOpenAskAiComposer,
    { capture: true, enabled: editorVisible },
  );

  useEffect(() => {
    const wasDismissed = prevDismissedRef.current;
    prevDismissedRef.current = dismissed;
    if (wasDismissed && !dismissed && !onAutoFoldChange) inputRef.current?.focus();
  }, [dismissed, onAutoFoldChange]);

  const [inlineMentions, setInlineMentions] = useState<readonly string[]>([]);

  const activeFilePath = folderMode || documentPath == null ? '' : documentPath;
  useEffect(() => {
    if (folderMode || isEmpty) return;
    const dismissed = new Set(dismissedFiles);
    const next = nextTouchedFiles(touchedFiles, activeFilePath, dismissed, isSeedIntact);
    if (next !== touchedFiles) setComposerContext({ touchedFiles: next });
  }, [folderMode, isEmpty, isSeedIntact, activeFilePath, dismissedFiles, touchedFiles]);

  const contextFiles = folderMode
    ? [folderPath, ...(pinnedSelection === null ? [] : touchedFiles)]
    : touchedFiles;
  const fileChips = contextFiles.filter(
    (path) => path !== '' && !dismissedFiles.includes(path) && !inlineMentions.includes(path),
  );

  const liveSelection = useSelectionContext(activeDocOrNull, effectiveSurface);
  const liveFrontmatterSelection = useSelectionContext(activeDocOrNull, 'frontmatter');
  const [selectionExpanded, setSelectionExpanded] = useState(false);
  const [isInBox, setIsInBox] = useState(false);
  const previewRef = useRef<HTMLParagraphElement>(null);
  const [heldPreviewHeight, setHeldPreviewHeight] = useState<number>();
  const passage = pinnedSelection?.markdown ?? null;
  const [passageChanges, setPassageChanges] = useState(0);
  const leaveBox = () => {
    setHeldPreviewHeight(previewRef.current?.offsetHeight);
    setIsInBox(false);
  };
  useEffect(() => {
    if (isEmpty) setSelectionExpanded(false);
  }, [isEmpty]);
  useEffect(() => {
    if (isEmpty || passage === null) setPassageChanges(0);
  }, [isEmpty, passage]);
  useEffect(() => {
    if (!isInBox || passage === seenPassage) return;
    if (!cardRef.current?.matches(':hover, :focus-within')) {
      setHeldPreviewHeight(previewRef.current?.offsetHeight);
      setIsInBox(false);
      return;
    }
    noteSeenPassage(passage);
    if (isEmpty || seenPassage === null || passage === null) return;
    setSelectionExpanded(true);
    setPassageChanges((count) => count + 1);
  }, [isInBox, isEmpty, passage, seenPassage]);
  useEffect(() => {
    if (liveSelection) setComposerContext({ selection: liveSelection });
  }, [liveSelection]);
  useEffect(() => {
    if (liveFrontmatterSelection) setComposerContext({ selection: liveFrontmatterSelection });
  }, [liveFrontmatterSelection]);

  const defaultRegisteredAgent = useDefaultRegisteredAgent();
  const registeredThreadAgents = useRegisteredAgents();
  const enabledThreadAgents = registeredThreadAgents.filter((agent) =>
    isInAppAgentEnabled(overrides, agent.source, agent.id, true, agent.supported),
  );
  const defaultThreadAgent = pickEffectiveDefaultAgent(enabledThreadAgents, defaultRegisteredAgent);

  const selection = resolveDraftSelection(
    pick,
    { threadAgents: enabledThreadAgents, settingsRead },
    {
      sticky: stickyId,
      effectiveThreadAgent: defaultThreadAgent,
      enabledClis:
        terminalLaunch !== null ? enabledTerminalClis(overrides, terminalLaunch.installedClis) : [],
      enabledDesktopTargets: enabledDesktopTargets(overrides, states),
      unresolvedDesktopTargets: unresolvedDesktopTargets(overrides, states),
      installedClis: terminalLaunch?.installedClis ?? {},
      terminalAvailable: terminalLaunch !== null,
      threadsAvailable: true,
      desktopSelectable: true,
    },
  );
  const pickUnavailable = pick !== null && selection.kind === 'none';
  const pickUnsure =
    pick !== null &&
    pickAwaitsAnswer(selection, {
      settingsRead,
      pickedHere,
      clisRead: !clisWithoutTerminal.firstProbePending,
    });
  const isThreadSelected = selection.kind === 'thread';
  const buildComposerHandoffInput = isThreadSelected
    ? buildComposerThreadInput
    : buildExternalComposerHandoffInput;
  const savedCommands = useAgentCommands(isThreadSelected ? selection.agent.id : null);
  const agentCommands = pinnedSelection === null ? savedCommands : null;
  const savedNewChats = useSettingValue('agents.newChats');
  const intentSource = selection.kind === 'thread' ? selection.agent.source : null;
  const intentAgentId = selection.kind === 'thread' ? selection.agent.id : null;
  const intentSettingsKey =
    intentAgentId === null
      ? null
      : JSON.stringify(resolveNewChatSettings([savedNewChats], intentAgentId));
  useEffect(() => {
    threadClient.newChat.follow(
      intentSource === null || intentAgentId === null
        ? null
        : { source: intentSource, id: intentAgentId },
      intentSettingsKey,
    );
  }, [threadClient, intentSource, intentAgentId, intentSettingsKey]);
  const selectedCli: TerminalCli | null = selection.kind === 'cli' ? selection.cli : null;
  const isTerminalSelected = selectedCli !== null;
  const resolvedTarget: TargetData | null =
    selection.kind === 'desktop'
      ? (VISIBLE_TARGETS.find((target) => target.id === selection.target) ?? null)
      : null;

  const [pendingRecipient, setPendingRecipient] = useState<LauncherSelection | null>(null);
  const shownPlace = folderPath ?? activeFilePath;
  const [owedSend, setOwedSend] = useState<{
    readonly place: string;
    readonly quoted: SelectionSnapshot | null;
  } | null>(null);
  const holdsPromptOnItsWay = useHoldsPromptOnItsWay(inputRef);
  const showSubmissionPending =
    pendingRecipient !== null || owedSend !== null || holdsPromptOnItsWay;
  const onSelectionChange = useEffectEvent((replaced?: SelectionSnapshot) => {
    if (replaced !== pinnedSelection || !isEmpty) return;
    if (showSubmissionPending || pendingAttachments.length > 0) return;
    setComposerContext({ selection: null });
    setSelectionExpanded(false);
  });
  useEffect(() => subscribeSelectionContext(onSelectionChange), []);
  const isAsking = savedDraftDoc !== null || pendingAttachments.length > 0;
  const problem =
    launchError.text ??
    (isAsking && files && files.count > pendingAttachments.length ? attachFilesAgainCopy() : null);
  const hasSendToShow = showSubmissionPending || problem !== null;
  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    const area = overlay?.parentElement;
    const card = cardRef.current;
    if (!onAutoFoldChange || !overlay || !area || !card) return;
    const measure = () => {
      if (area.clientHeight === 0) return;
      const focused = document.activeElement;
      const writing = overlay.contains(focused) || focused?.closest(COMPOSER_PORTAL_SELECTOR);
      const room =
        area.clientHeight -
        overlay.offsetHeight -
        Number.parseFloat(getComputedStyle(overlay).bottom);
      const lineHeight = Number.parseFloat(getComputedStyle(area).lineHeight);
      area.style.setProperty(
        '--page-end-space',
        `${card.offsetHeight + ASK_COMPOSER_HEIGHT_RESERVE_PX}px`,
      );
      const lines = area.previousElementSibling?.hasAttribute('data-find-overlay') ? 6 : 3;
      const fold = !writing && !hasSendToShow && room < lines * lineHeight;
      if (fold && selectionExpanded) setSelectionExpanded(false);
      else onAutoFoldChange(fold);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    observer.observe(overlay);
    document.addEventListener('focusin', measure);
    return () => {
      observer.disconnect();
      document.removeEventListener('focusin', measure);
      area.style.removeProperty('--page-end-space');
    };
  }, [onAutoFoldChange, hasSendToShow, selectionExpanded]);
  const inNoteWindow = isNoteWindow();
  const canSend =
    !(inNoteWindow && pendingAttachments.length > 0) &&
    pendingUploads.length === 0 &&
    (!isEmpty || pinnedSelection !== null || pendingAttachments.length > 0) &&
    (isTerminalSelected || resolvedTarget !== null || isThreadSelected);

  const noAgentsHint = useNoAgentsAttachmentHint();
  const dropRefusalReason = ((): string | null => {
    if (inNoteWindow) {
      return t`Attachments aren't available in note windows yet — use the main window to attach files.`;
    }
    switch (selection.kind) {
      case 'thread':
        return null;
      case 'cli':
        return t`${TERMINAL_CLIS[selection.cli].displayName} runs in a terminal and doesn't accept attachments — choose an in-app agent instead.`;
      case 'desktop':
        return resolvedTarget !== null
          ? t`${resolvedTarget.displayName} opens via a link and doesn't accept attachments — choose an in-app agent instead.`
          : t`This composer doesn't accept attachments.`;
      case 'terminal':
        return t`This composer doesn't accept attachments.`;
      case 'none':
        return pickUnavailable
          ? t`This agent doesn't accept attachments — remove them or choose an in-app agent.`
          : noAgentsHint;
      default: {
        const _exhaustive: never = selection;
        throw new Error(`Unhandled launcher selection: ${String(_exhaustive)}`);
      }
    }
  })();
  const attachmentsAccepted = isThreadSelected && !inNoteWindow;
  const attachmentDrop: ComposerAttachmentDropPolicy = attachmentsAccepted
    ? {
        kind: 'accept',
        onFiles: (files) => {
          void ingestFiles(files);
        },
      }
    : {
        kind: 'refuse',
        ...(dropRefusalReason !== null ? { reason: dropRefusalReason } : {}),
      };

  const desktopAgents = VISIBLE_TARGETS.filter((target) =>
    isDesktopTargetEnabled(overrides, target.id, states[target.id]?.installed),
  );

  const cliRows =
    terminalLaunch !== null
      ? enabledTerminalClis(overrides, terminalLaunch.installedClis).map((cli) => {
          const { displayName } = TERMINAL_CLIS[cli];
          return {
            cli,
            label: displayName,
            ariaLabel: t`${displayName} CLI`,
            selected: selectedCli === cli,
            onSelect: () => handleSelectCli(cli),
          };
        })
      : undefined;

  const reducedMotion = useReducedMotion();
  const suggestions = [
    t`Summarize this`,
    t`Find what's missing`,
    t`Link related pages`,
    t`Turn this into a checklist`,
  ];
  const placeholderPhrases = reducedMotion ? [t`Ask AI`] : suggestions;

  const showPicker = (open: boolean) => {
    setPickerOpen(open);
    if (open) void refreshInstalledAgents();
  };

  const pickAgent = (agentId: string) => {
    setComposerDraftAgent(agentId);
    setPickedHere(true);
  };

  const handleSelectAgent = (target: TargetData) => {
    pickAgent(target.id);
    saveStickyAgent(target.id);
  };

  const handleSelectCli = (cli: TerminalCli) => {
    const id = terminalCliId(cli);
    pickAgent(id);
    saveStickyAgent(id);
  };

  const handleSelectThreadAgent = (agent: RegisteredAgent) => {
    registerAgent(agent);
    pickAgent(threadAgentId(agent));
    saveStickyAgent(IN_APP_THREAD_ID);
  };

  const submissionPending = useRef(false);
  const primarySelection = pendingRecipient ?? selection;
  const dispatchComposed = async (
    input: ReturnType<typeof buildComposerHandoffInput>,
    sentDraft: ReturnType<typeof sentComposerDraft>,
    attachedBefore: ReturnType<typeof getAttachments>,
    clickedAt: number,
    sentFrom: ChatPlace,
  ): Promise<AgentSendOutcome> => {
    const delivered = (newerIsPending = false) => {
      recordOnboardingUsedAgents();
      sentDraft.delivered((isAllOf) => {
        if (newerIsPending) return 'newer-send-pending';
        const input = inputRef.current;
        if (input && attachedBefore === getAttachments() && isAllOf(input.getContent())) {
          setLaunchError(null);
          setSelectionExpanded(false);
        }
        return 'cleared';
      }, attachedBefore);
    };
    if (input === null) {
      toast.show({ title: t`Couldn't send your prompt — please try again.`, tone: 'error' });
      return 'not-sent';
    }
    if (pendingAttachments.length > 0 && !isThreadSelected) {
      toast.show({
        title: t`This agent doesn't accept attachments — remove them or choose an in-app agent.`,
        tone: 'error',
      });
      return 'not-sent';
    }
    if (isThreadSelected) {
      const sequence = ++launchSequence.current;
      alertLaunch.current = sequence;
      let ownTurn = true;
      return new Promise<AgentSendOutcome>((resolve) => {
        startAgentThreadForInput(input, {
          ...(pick === null && enabledOverridesOnTheirWay()
            ? {}
            : { agent: { source: selection.agent.source, id: selection.agent.id } }),
          clickedAt,
          entryPoint: 'composer',
          sentFrom,
          filesLost: () => filesLost(attachedBefore),
          parking: sentDraft.parking(
            () => {
              ownTurn = false;
              resolve('held');
            },
            () => {
              if (sequence === alertLaunch.current) setLaunchError(null);
            },
          ),
          onSettled: (started, message) => {
            const newerIsPending = !ownTurn && submissionPending.current;
            ownTurn = false;
            if (started === true) delivered(newerIsPending);
            else if (started === false) sentDraft.failed();
            resolve(started === true ? 'sent' : started === 'forwarded' ? 'forwarded' : 'not-sent');
            if (sequence !== alertLaunch.current) return;
            setLaunchError(
              started
                ? null
                : (message ?? t`Message not sent. Your draft was kept. Reconnect and try again.`),
            );
          },
        });
      });
    }
    if (selectedCli !== null && terminalLaunch !== null) {
      const sequence = ++launchSequence.current;
      alertLaunch.current = sequence;
      setLaunchError(null);
      return new Promise<AgentSendOutcome>((resolve) => {
        try {
          terminalLaunch.launchInTerminal(
            input,
            selectedCli,
            (started) => {
              if (started) delivered();
              else sentDraft.failed();
              resolve(started ? 'sent' : 'not-sent');
              if (!started && sequence === alertLaunch.current)
                setLaunchError(t`Message not sent. Your draft was kept. Try again.`);
            },
            () => {
              if (sequence !== launchSequence.current || !sentDraft.resume()) return false;
              if (sequence === alertLaunch.current) setLaunchError(null);
              return true;
            },
          );
        } catch {
          toast.show({ title: t`Couldn't open the terminal — please try again.`, tone: 'error' });
          resolve('not-sent');
        }
      });
    }
    if (resolvedTarget === null) {
      toast.show({
        title: t`No agent is set up yet — pick one from the send menu.`,
        tone: 'error',
      });
      return 'not-sent';
    }
    return dispatch(resolvedTarget.id, input, {
      installState: states[resolvedTarget.id],
      checkInstalled: refreshInstalledAgents,
      draft: sentDraft,
      onRetryOpened: () => delivered(),
    }).then((outcome): AgentSendOutcome => {
      if (!outcome.ok) return 'not-sent';
      delivered();
      return 'sent';
    });
  };

  const composeCurrentInput = (
    submission: NonNullable<Awaited<ReturnType<typeof prepareSubmission>>>,
    {
      instruction,
      mentions,
      attachments: mentionAttachments = [],
      titleHint,
    }: Pick<ReturnType<ComposerMentionInputHandle['getContent']>, 'instruction' | 'mentions'> & {
      readonly attachments?: readonly AttachmentPart[];
      readonly titleHint?: string;
    },
    brain: typeof workspace,
  ) => {
    const titleHintField = titleHint === undefined ? {} : { titleHint };
    const mentionByPath = new Map<string, AttachmentPart>();
    for (const part of mentionAttachments) {
      if (
        (part.kind === 'project-file' || part.kind === 'folder') &&
        !mentionByPath.has(part.path)
      ) {
        mentionByPath.set(part.path, part);
      }
    }
    const splitThreadMentions = (paths: readonly string[]) => {
      if (!isThreadSelected) {
        return {
          safeMentions: paths,
          triggerAttachments: [] as AttachmentPart[],
        };
      }
      const safeMentions: string[] = [];
      const triggerAttachments: AttachmentPart[] = [];
      for (const path of paths) {
        if (hasPromptExpansionTrigger(path)) {
          triggerAttachments.push(
            mentionByPath.get(path) ?? { kind: 'project-file', path, name: pageTitleOf(path) },
          );
        } else {
          safeMentions.push(path);
        }
      }
      return { safeMentions, triggerAttachments };
    };
    const allMentions = [...new Set([...fileChips, ...mentions])];
    if (isThreadSelected && resolveSlashTokenHint(instruction, agentCommands)?.kind === 'known') {
      const { safeMentions, triggerAttachments } = splitThreadMentions(allMentions);
      return buildThreadLaunchInput({
        description: instruction,
        scenario: 'existing-repo',
        mentions: safeMentions,
        attachments: [...triggerAttachments, ...submission.attachments],
        attachmentDraftId: submission.attachmentDraftId,
        ...titleHintField,
      });
    }
    if (folderMode && !pinnedSelection) {
      const { safeMentions, triggerAttachments } = splitThreadMentions(
        allMentions.filter((path) => path !== folderPath),
      );
      const includeFolder = allMentions.includes(folderPath);
      const offloadFolder =
        includeFolder && isThreadSelected && hasPromptExpansionTrigger(folderPath);
      const folderAttachment: AttachmentPart[] = offloadFolder
        ? [mentionByPath.get(folderPath) ?? { kind: 'folder', path: folderPath, name: folderPath }]
        : [];
      return buildComposerHandoffInput({
        documentPath: null,
        ...(includeFolder && !offloadFolder ? { folderRelativePath: folderPath } : {}),
        workspace: brain,
        instruction,
        mentions: safeMentions,
        attachments: [...triggerAttachments, ...folderAttachment, ...submission.attachments],
        attachmentDraftId: submission.attachmentDraftId,
        ...titleHintField,
      });
    }

    const selection =
      pinnedSelection && !isThreadSelected
        ? selectionSnapshotToCompose(pinnedSelection)
        : undefined;
    const selectionDoc = pinnedSelection?.documentPath ?? null;
    const leadPath = pinnedSelection
      ? selectionDoc
      : fileChips.includes(activeFilePath)
        ? (documentPath ?? null)
        : null;
    const offloadLead =
      isThreadSelected && leadPath !== null && hasPromptExpansionTrigger(leadPath);
    const keepLeadInMentions = offloadLead && leadPath !== null && mentions.includes(leadPath);
    const { safeMentions, triggerAttachments } = splitThreadMentions(
      keepLeadInMentions ? allMentions : allMentions.filter((path) => path !== leadPath),
    );
    const leadAttachments: AttachmentPart[] = [];
    if (pinnedSelection && isThreadSelected) {
      leadAttachments.push(passageAttachment(pinnedSelection));
    } else if (offloadLead && !keepLeadInMentions) {
      leadAttachments.push({
        kind: 'project-file',
        path: leadPath,
        name: pageTitleOf(leadPath),
        open: true,
      });
    }
    const attachments = [...leadAttachments, ...triggerAttachments, ...submission.attachments];
    return buildComposerHandoffInput({
      documentPath: offloadLead ? null : leadPath,
      ...(leadPath !== null && !offloadLead ? { docRelativePath: leadPath } : {}),
      workspace: brain,
      instruction,
      mentions: safeMentions,
      selection,
      attachments,
      attachmentDraftId: submission.attachmentDraftId,
      ...titleHintField,
    });
  };

  const submit = async () => {
    const clickedAt = clickStamp();
    const sentFrom = shownChatPlace();
    const record = (outcome: AgentSendOutcome): void =>
      recordAgentSend({ composer: 'launcher', outcome });
    if (pickUnavailable) showPicker(true);
    if (!canSend) return record('unavailable');
    if (submissionPending.current) return record('duplicate');
    if (pickUnsure) return setOwedSend({ place: shownPlace, quoted: pinnedSelection });
    const rawDoc = inputRef.current?.getDoc() ?? null;
    const content =
      !isThreadSelected || rawDoc === null
        ? (inputRef.current?.getContent() ?? {
            instruction: '',
            mentions: [],
            attachments: [],
          })
        : readComposerPromptDoc(rawDoc);
    const draftWords =
      'displayInstruction' in content ? content.displayInstruction : content.instruction;
    if (promptIsOnItsWay(draftWords)) return record('duplicate');
    submissionPending.current = true;
    setPendingRecipient(selection);
    const sentDraft = sentComposerDraft(inputRef.current?.getDoc() ?? null, {
      words: draftWords,
    });
    sending.current = sentDraft;
    const operation = async (): Promise<AgentSendOutcome> => {
      const brainShown = getBrainScopeSignal();
      const brain =
        isThreadSelected || composerBrain(workspace) !== null
          ? workspace
          : ((await readShownLocalBrainFolder().catch(
              (error: unknown) =>
                void console.warn('[composer] reading the brain folder failed:', error),
            )) ?? null);
      if (brainShown.aborted) return 'not-sent';
      const submission =
        window.okDesktop?.chatAttachments !== undefined ||
        window.okDesktop?.project?.checkTargetExists !== undefined
          ? await prepareSubmission()
          : { attachments: getAttachments(), attachmentDraftId: undefined };
      if (submission === null) return 'attachments-failed';
      if (isEmpty && pinnedSelection === null && submission.attachments.length === 0)
        return 'empty';
      return dispatchComposed(
        composeCurrentInput(submission, content, brain),
        sentDraft,
        submission.attachments,
        clickedAt,
        sentFrom,
      );
    };
    await operation()
      .then(
        (outcome) => {
          if (outcome === 'forwarded') sentDraft.release();
          else sentDraft.failed();
          record(outcome);
        },
        (error: unknown) => {
          sentDraft.failed();
          record('failed');
          console.error('[agent-thread] the send failed before the chat could start', error);
          reportUnsent(t`Message not sent. Your draft was kept. Reconnect and try again.`);
        },
      )
      .finally(() => {
        submissionPending.current = false;
        setPendingRecipient(null);
      });
  };

  const manuallyDismissed = dismissed && !onAutoFoldChange;
  const sendOnceSure = useEffectEvent(() => {
    setOwedSend(null);
    void submit();
  });
  useEffect(() => {
    if (owedSend === null) return;
    if (manuallyDismissed || owedSend.place !== shownPlace || owedSend.quoted !== pinnedSelection)
      setOwedSend(null);
    else if (!pickUnsure && pendingUploads.length === 0) sendOnceSure();
  }, [owedSend, manuallyDismissed, shownPlace, pinnedSelection, pickUnsure, pendingUploads.length]);

  if (manuallyDismissed) return null;

  let pinnedLabel = '';
  let pinnedPreview = '';
  if (pinnedSelection) {
    const basename = pinnedSelection.documentPath.split('/').pop() ?? '';
    const { lineCount, sourceLineStart } = pinnedSelection;
    pinnedLabel =
      sourceLineStart !== undefined
        ? selectionChipLabel(pinnedSelection, basename)
        : lineCount > 1
          ? t`${basename} (${plural(lineCount, { one: '# line', other: '# lines' })})`
          : t`${basename} (selection)`;
    pinnedPreview =
      lightRenderMarkdownPreview(pinnedSelection.markdown) || pinnedSelection.markdown.trim();
  }

  const takeFiles = (files: readonly File[]): void => {
    if (!attachmentsAccepted) {
      inputRef.current?.refuseDrop(
        dropRefusalReason ?? t`This composer doesn't accept attachments.`,
      );
      return;
    }
    void ingestFiles(files);
  };

  const cardContent = (
    <Composer.Frame
      ref={cardRef}
      onFocusCapture={() => setIsInBox(true)}
      onBlurCapture={leaveBox}
      onPointerMove={(event) => {
        if (event.buttons === 0) setIsInBox(true);
      }}
      onPointerLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) leaveBox();
      }}
      onPasteFiles={takeFiles}
      onDropFiles={takeFiles}
      data-testid="ask-ai-composer-card"
      className={cn(
        'pointer-events-auto group relative flex flex-col gap-1.5 rounded-2xl border border-border/60 bg-card px-3 py-2 shadow-sm',
        mismatch && 'opacity-50',
      )}
    >
      {!folderMode ? (
        <Button
          type="button"
          variant="outline"
          aria-label={t`Collapse Ask AI`}
          onClick={() => onDismiss?.()}
          data-testid="ask-ai-collapse"
          className="-top-2.5 -translate-x-1/2 absolute left-1/2 z-10 h-5 w-10 rounded-md p-0 text-muted-foreground opacity-0 shadow-sm transition-opacity hover:text-foreground focus-visible:opacity-100 group-focus-within:opacity-100 group-hover:opacity-100 dark:bg-background dark:hover:bg-muted"
        >
          <ChevronDown className="size-3.5" aria-hidden />
        </Button>
      ) : null}
      <ComposerContextChips
        files={fileChips}
        onRemoveFile={(path) => setComposerContext({ dismissedFiles: [...dismissedFiles, path] })}
      >
        {pinnedSelection ? (
          <>
            <span
              data-testid="composer-selection-pill"
              title={pinnedLabel}
              className="group/chip inline-flex max-w-[16rem] items-center gap-1 rounded-md border bg-muted/40 py-0.5 pr-1.5 pl-1 text-muted-foreground text-xs"
            >
              <Button
                type="button"
                variant="ghost"
                size="icon"
                aria-label={t`Remove selection`}
                onClick={() => {
                  setComposerContext({ selection: null });
                  setSelectionExpanded(false);
                }}
                className="group/remove relative size-3.5 shrink-0 rounded-sm text-muted-foreground/80 hover:text-foreground"
              >
                <TextQuote
                  className="absolute top-1/2 left-1/2 size-3 -translate-x-1/2 -translate-y-1/2 opacity-100 transition-opacity duration-150 ease-out group-hover/chip:opacity-0 group-focus-within/chip:opacity-0 motion-reduce:transition-none"
                  aria-hidden
                />
                <X
                  className="absolute top-1/2 left-1/2 size-3 -translate-x-1/2 -translate-y-1/2 opacity-0 transition-opacity duration-150 ease-out group-hover/chip:opacity-100 group-focus-within/chip:opacity-100 motion-reduce:transition-none"
                  aria-hidden
                />
              </Button>
              <Button
                type="button"
                variant="link-muted"
                aria-expanded={selectionExpanded}
                aria-label={`${pinnedLabel} ${selectionExpanded ? t`Hide selection preview` : t`Show selection preview`}`}
                onClick={() => setSelectionExpanded((open) => !open)}
                data-testid="composer-selection-peek"
                className="h-auto min-h-0 min-w-0 shrink justify-start px-0 py-0 text-left text-xs"
              >
                <span className="min-w-0 truncate">{pinnedLabel}</span>
              </Button>
            </span>
            {selectionExpanded && pinnedPreview !== '' ? (
              <p
                ref={previewRef}
                style={isInBox ? undefined : { height: heldPreviewHeight }}
                className="max-h-24 w-full basis-full overflow-y-auto overscroll-contain whitespace-pre-wrap text-2xs text-muted-foreground subtle-scrollbar"
                data-testid="composer-selection-preview"
              >
                {pinnedPreview}
              </p>
            ) : null}
          </>
        ) : null}
      </ComposerContextChips>
      {problem !== null ? (
        <div key={launchError.attempt} role="alert" className="text-sm text-destructive">
          {problem}
        </div>
      ) : null}
      {pendingAttachments.length > 0 ||
      pendingUploads.length > 0 ||
      refusedAttachments.length > 0 ? (
        <PendingImageStrip
          testIdPrefix="ask-ai"
          images={pendingAttachments}
          refused={refusedAttachments}
          onRemoveRefused={removeRefused}
          uploads={pendingUploads}
          onRemove={removePendingAttachment}
        />
      ) : null}
      {pendingAttachments.length > 0 && dropRefusalReason !== null ? (
        <p aria-hidden="true" className="px-1 pb-1 text-muted-foreground text-xs">
          {dropRefusalReason}
        </p>
      ) : null}
      <span
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="composer-submission-status"
      >
        {showSubmissionPending ? t`Sending` : ''}
      </span>
      <span
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="composer-passage-status"
      >
        {passageChanges > 0 ? (
          <span key={passageChanges}>{t`Your question will include a different passage.`}</span>
        ) : null}
      </span>
      <div
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="composer-attachment-status"
      >
        {pendingAttachments.length > 0 && dropRefusalReason !== null ? (
          dropRefusalReason
        ) : pendingUploads.length > 0 ? (
          <span>
            <Plural
              value={pendingUploads.length}
              one="Uploading # attachment"
              other="Uploading # attachments"
            />
          </span>
        ) : pendingAttachments.length > 0 ? (
          <span>
            <Plural
              value={pendingAttachments.length}
              one="# attachment is ready to send"
              other="# attachments are ready to send"
            />
          </span>
        ) : null}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Composer.AddMenu testId="ask-ai-add-to-prompt">
          <Composer.AttachFiles />
          <Composer.Mention />
          <Composer.Commands />
        </Composer.AddMenu>
        <div
          className="relative flex min-h-7 min-w-24 flex-[1_1_6rem] flex-col justify-center pointer-coarse:min-h-10"
          onFocusCapture={() => {
            if (selection.kind !== 'thread') return;
            prepareChatLaunch(selection.agent, threadClient);
          }}
        >
          <Composer.Input
            ariaLabel={t`Ask AI`}
            mentionRecency={{ currentPath: activeDocOrNull, recentPaths: [] }}
            attachmentDrop={attachmentDrop}
            onEmptyChange={setIsEmpty}
            onContentChange={(doc) => {
              setOwedSend(null);
              setComposerDraftDoc(doc);
              onPrefillContentChanged();
            }}
            onMentionsChange={setInlineMentions}
            onSubmit={submit}
            onEscape={() => {
              if (!returnFocus()) focusShownPage();
            }}
            initialDoc={savedDraftDoc ?? undefined}
            className="max-h-[200px] overflow-y-auto overscroll-contain text-base md:text-sm"
          />
          {isEmpty ? (
            <RotatingComposerPlaceholder
              phrases={placeholderPhrases}
              rotating={!reducedMotion}
              className="flex items-center px-0 py-0"
              testId="ask-ai-composer-placeholder"
            />
          ) : null}
        </div>
        <div className="ms-auto flex max-w-full min-w-0 items-center gap-1">
          {selection.kind === 'thread' ? (
            <Composer.NewChatSettings
              agent={selection.agent}
              menuAttributes={COMPOSER_PORTAL_ATTRIBUTES}
            />
          ) : null}
          <AgentSplitButton
            className="max-w-full min-w-0"
            primaryClassName="h-auto min-h-7 min-w-0 shrink whitespace-normal"
            primary={
              <>
                {primarySelection.kind === 'thread' ? (
                  <RegisteredAgentIcon
                    agentId={primarySelection.agent.id}
                    iconUrl={primarySelection.agent.iconUrl}
                    className="size-3.5"
                  />
                ) : primarySelection.kind === 'cli' ? (
                  <TargetIcon
                    id={cliIconTargetId(primarySelection.cli)}
                    className="size-3.5"
                    aria-hidden
                  />
                ) : primarySelection.kind === 'desktop' ? (
                  <TargetIcon id={primarySelection.target} className="size-3.5" aria-hidden />
                ) : null}
                <span className="min-w-0 break-words">
                  {primarySelection.kind === 'thread' ? (
                    <AskAgentNameLabel agentName={primarySelection.agent.name} />
                  ) : primarySelection.kind === 'cli' ? (
                    <span>
                      <Trans>Ask {TERMINAL_CLIS[primarySelection.cli].displayName} CLI</Trans>
                    </span>
                  ) : primarySelection.kind === 'desktop' ? (
                    <OpenDesktopAppLabel
                      displayName={getDisplayNameDefault(primarySelection.target)}
                    />
                  ) : pickUnavailable ? (
                    <span>
                      <Trans>Choose agent</Trans>
                    </span>
                  ) : (
                    <span>
                      <Trans>Ask</Trans>
                    </span>
                  )}
                </span>
                {primarySelection.kind === 'desktop' ? (
                  <ArrowUpRight aria-hidden className="size-3" />
                ) : null}
              </>
            }
            onPrimary={submit}
            primaryDisabled={!canSend && !pickUnavailable}
            primaryBusy={showSubmissionPending}
            primaryOpensMenu={pendingRecipient === null && pickUnavailable}
            enabledTargets={desktopAgents}
            selectedTargetId={isTerminalSelected ? null : (resolvedTarget?.id ?? null)}
            onSelectTarget={handleSelectAgent}
            threadAgents={enabledThreadAgents.map((agent) => ({
              key: `${agent.source}:${agent.id}`,
              id: agent.id,
              name: agent.name,
              ...(agent.iconUrl !== undefined ? { iconUrl: agent.iconUrl } : {}),
              selected:
                isThreadSelected &&
                selection.agent.source === agent.source &&
                selection.agent.id === agent.id,
              onSelect: () => handleSelectThreadAgent(agent),
            }))}
            onOpenSettings={configureAgents}
            menuOpen={pickerOpen}
            onMenuOpenChange={showPicker}
            terminals={cliRows}
            unavailableTerminals={clisWithoutTerminal}
            checkingForAgents={agentProbePending}
            menuAttributes={COMPOSER_PORTAL_ATTRIBUTES}
            triggerAriaLabel={t`Choose agent`}
            testIds={{
              group: 'ask-ai-agent-group',
              primary: 'ask-ai-send',
              trigger: 'ask-ai-agent-trigger',
              menu: 'ask-ai-agent-menu',
              option: (id) => `ask-ai-agent-option-${id}`,
              threadAgent: (key) => `ask-ai-agent-option-thread-${key}`,
              settings: 'ask-ai-agent-option-settings',
              terminal: (cli) =>
                cli === 'claude'
                  ? 'ask-ai-agent-option-terminal'
                  : `ask-ai-agent-option-terminal-${cli}`,
            }}
          />
        </div>
      </div>
    </Composer.Frame>
  );
  const card = (
    <Composer.Provider
      state={{
        empty: isEmpty,
        commands: agentCommands ?? SLASH_COMMANDS_OFF,
        pages: OPEN_BRAIN_PAGES,
      }}
      actions={{ attachFiles: attachmentsAccepted ? ingestFiles : null }}
      meta={{ inputRef }}
    >
      {cardContent}
    </Composer.Provider>
  );

  if (folderMode) {
    return (
      <div className="shrink-0 pt-2 pb-3" inert={mismatch} data-testid="bottom-composer">
        <div className="mx-auto w-full max-w-4xl px-6">{card}</div>
      </div>
    );
  }

  return (
    <div
      ref={overlayRef}
      inert={dismissed || mismatch}
      className={cn(
        dismissed && 'invisible',
        'pointer-events-none absolute inset-x-0 bottom-[var(--conflict-footer-height,0px)] z-20 pt-10 pb-2 editor-content-aligned',
        !overCanvas && 'bg-gradient-to-t from-background from-65% via-background to-transparent',
      )}
      data-testid="bottom-composer"
    >
      {card}
    </div>
  );
}
