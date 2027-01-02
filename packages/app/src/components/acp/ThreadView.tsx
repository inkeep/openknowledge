import { groupAgentConfig } from '@inkeep/openknowledge-core/acp/agent-config';
import { deriveAgentPosture } from '@inkeep/openknowledge-core/acp/agent-posture';
import {
  type AttachmentPart,
  exitStderrWindow,
  isCommentRequestAttachment,
  type QueuedMessage,
  type SessionConfigOption,
  type SteerMessage,
  type SteerMode,
  type ThreadAuthMethod,
  type ThreadConsentDecision,
  type ThreadEvent,
  type ThreadExitDiagnosis,
  type ThreadFailureDetail,
  type ThreadInfo,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { replaceRequest } from '@inkeep/openknowledge-core/handoff';
import type { BrainTrustAnswer } from '@inkeep/openknowledge-core/settings';
import { isSameAgent, threadAgentSessionId } from '@inkeep/openknowledge-core/types/awareness';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { plural } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { JSONContent } from '@tiptap/core';
import {
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  File as FileIcon,
  FileText,
  FolderInput,
  Globe,
  History,
  Info,
  Link2,
  ListPlus,
  MousePointer2,
  Plus,
  RotateCcw,
  Search,
  ShieldAlert,
  Shuffle,
  Sparkles,
  Square,
  SquarePen,
  Terminal as TerminalIcon,
  Trash2,
  TriangleAlert,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import {
  type ComponentProps,
  type CSSProperties,
  createContext,
  type Dispatch,
  type DragEvent,
  Fragment,
  type MouseEvent,
  type ReactNode,
  type Ref,
  type RefObject,
  type SetStateAction,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import { Composer } from '@/components/Composer';
import {
  COMPOSER_SETTINGS_TONE_TEXT,
  ComposerSettingsSummary,
  ComposerSettingsTrigger,
} from '@/components/ComposerSettingsTrigger';
import { AGENT_DEFAULT_VALUE, composerSettingsParts } from '@/components/composer-settings-parts';
import { CopyButton } from '@/components/copy/CopyButton';
import { CopyContent } from '@/components/copy/CopyContent';
import { renderFilePath } from '@/components/entity-name';
import { isExternalFileDrag } from '@/components/file-tree-adapter';
import { subscribeToSignInTerminalExits } from '@/components/handoff/sign-in-terminal-events';
import {
  requestTerminalCommandLaunch,
  requestTerminalLaunch,
} from '@/components/handoff/terminal-launch-events';
import {
  type ListedPageFilenames,
  ListedPageFilenamesContext,
  useOptionalPageList,
} from '@/components/PageListContext';
import { RotatingComposerPlaceholder } from '@/components/RotatingComposerPlaceholder';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  COLLAPSIBLE_CONTENT_MOTION,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/base-dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Progress } from '@/components/ui/base-progress';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '@/components/ui/message-scroller';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { useListedDocExt } from '@/components/use-document-editor-kind';
import { WorkingAvatar } from '@/components/WorkingAvatar';
import type { ComposerMentionInputHandle } from '@/editor/ComposerMentionInput';
import { composerDocHasContent } from '@/editor/composer-mention/composer-doc';
import {
  type MentionRecency,
  NO_MENTION_PAGES,
  OPEN_BRAIN_PAGES,
} from '@/editor/composer-mention/composer-mention';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import { isAuthoritativeListing } from '@/editor/listed-file-targets';
import { currentDocumentIndex, subscribeDocumentIndex } from '@/editor/page-list-cache';
import {
  type RefusedComposerAttachment,
  useComposerAttachments,
} from '@/editor/use-composer-attachments';
import { agentDisplayName } from '@/lib/acp/agent-display';
import { readAgentCatalogOnOpen } from '@/lib/acp/catalog';
import { launchChat } from '@/lib/acp/chat-launch';
import { chatOpenTimings, clickStamp } from '@/lib/acp/chat-open-timing';
import { exitSummary } from '@/lib/acp/exit-summary';
import { formatCompactTokens } from '@/lib/acp/format-compact-tokens';
import { terminalLaunchAvailable, useHarnessTerminalCli } from '@/lib/acp/harness-terminal-cli';
import { isChatHeldAcrossBrains } from '@/lib/acp/held-chats';
import { collectAllFiles, logAttachmentRejection } from '@/lib/acp/image-attachment';
import { computeDiffRows, gitPatchRows } from '@/lib/acp/inline-diff';
import { handOverDraftLeftInUnsentChat } from '@/lib/acp/launch-agent-thread';
import {
  type BrainFileAttachment,
  isOpenPage,
  openFileAttachment,
  openFilePath,
  withOpenFile,
} from '@/lib/acp/open-file-attachment';
import {
  commentPassageAttachment,
  isPassageAttachment,
  outgoingMessage,
} from '@/lib/acp/passage-attachment';
import { shownPrintedOutput } from '@/lib/acp/printed-output';
import { removedOpenFile, saveRemovedOpenFile } from '@/lib/acp/removed-open-files';
import {
  type RestagedAttachments,
  type RestagedAttachmentsFailure,
  restageAttachments,
} from '@/lib/acp/restage-attachments';
import { formatShellCommand, revealHiddenCharacters } from '@/lib/acp/shell-command-format';
import { parseSignInOutput, shortenUrl } from '@/lib/acp/sign-in-output';
import {
  type StepKind,
  stepRunFailures,
  stepRunLabel,
  stepTallyOf,
  unapprovedCommands,
} from '@/lib/acp/step-run-copy';
import { renderTerminalText } from '@/lib/acp/terminal-text';
import { thoughtPreview } from '@/lib/acp/thought-preview';
import { threadAttachmentPaths } from '@/lib/acp/thread-attachment-paths';
import {
  ThreadAttachmentsUnavailableError,
  ThreadChannelUnavailableError,
  ThreadCreateError,
  ThreadResumeError,
  ThreadRetryError,
  threadInstallFailureOf,
  threadRefusalOf,
  useAgentThread,
  useAgentThreadClient,
  useAgentThreadConnection,
  useAgentThreadDeliversOpenFile,
  useAgentThreadModel,
} from '@/lib/acp/thread-client';
import { withDraftFiles } from '@/lib/acp/thread-draft-files';
import {
  flushStagedThreadDraft,
  flushStagedThreadDraftContent,
  hasStagedStoredThreadDraft,
  registerThreadDraftReader,
  requestThreadDraftSend,
  stageThreadDraft,
  stageThreadDraftContent,
  subscribeStagedThreadDraft,
  subscribeStagedThreadDraftContent,
  subscribeThreadDraftSend,
  type ThreadDraftContent,
} from '@/lib/acp/thread-draft-staging';
import {
  keepHandedOverThreadDraft,
  loadStoredThreadDraft,
  releaseHandedOverThreadDraft,
  removeStoredThreadDraft,
  threadDraftPlace,
  useThreadDraftAutosave,
} from '@/lib/acp/thread-draft-storage';
import {
  agentActivityLabel,
  type EndedTurn,
  type ItemSpan,
  type PermissionOutcome,
  type RenderedItem,
  type RenderedPermission,
  type RenderedTerminal,
  type RenderedToolCall,
  resolvePermissionOutcome,
  SKIPPED_ATTACHMENT,
  type ThreadRenderModel,
  threadHasUserMessage,
} from '@/lib/acp/thread-event-model';
import {
  promptFailureHeadline,
  startFailureExplanation,
  threadInstallFailureCopy,
  threadInstallFailureHeadline,
} from '@/lib/acp/thread-install-failure-copy';
import { threadMachineTelemetry } from '@/lib/acp/thread-machine-telemetry';
import {
  threadChannelDroppedCopy,
  threadChannelUnavailableCopy,
  threadRefusalCopy,
} from '@/lib/acp/thread-refusal-copy';
import {
  describeToolCall,
  describeToolPurpose,
  type ToolCallGlyph,
} from '@/lib/acp/tool-call-display';
import { isUnfinishedToolStatus } from '@/lib/acp/tool-call-status';
import { toolFailureHint } from '@/lib/acp/tool-failure-hint';
import {
  jsonMarkdown,
  looksLikeMarkdown,
  prettyJson,
  type ToolOutputMode,
  toolOutputMode,
} from '@/lib/acp/tool-output-format';
import {
  foldedRows,
  type SegmentRow,
  type StepRun,
  segmentRows,
  splitAtSteers,
  type TranscriptEntry,
  transcriptSegments,
} from '@/lib/acp/transcript-segments';
import {
  dropFirstMessage,
  type FirstMessage,
  heldFirstMessage,
  holdFirstMessage,
  moveUnsentFirstMessage,
  restageFailureCopy,
  restageFailureNeedsNewChat,
  sendHeldFirstMessage,
  sendHeldFirstMessageInNewChat,
  useFirstMessageView,
} from '@/lib/acp/unsent-first-message';
import {
  claimUnsentQuestion,
  saveUnsentQuestion,
  useHasUnsentQuestion,
} from '@/lib/acp/unsent-questions';
import { useDraftFilesAutosave } from '@/lib/acp/use-draft-files-autosave';
import { currentRoute, routeHref } from '@/lib/app-route';
import {
  brainScopeLeaving,
  getBrainScopeLeaveCount,
  getBrainScopeSignal,
  useShownBrain,
} from '@/lib/brain-scope';
import {
  documentPathFromHash,
  hashFromDocOrArtifactName,
  hashFromDocPath,
  pushPreviewHash,
} from '@/lib/doc-hash';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { lastInputWasTouch, trackInputModality } from '@/lib/input-modality';
import type { AgentSendOutcome } from '@/lib/local-diagnostics/diagnostic-entry';
import { recordAgentSend } from '@/lib/local-diagnostics/recorder';
import { recordOnboardingUsedAgents } from '@/lib/onboarding-signals';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { usePlaceIsLive } from '@/lib/pinned-place';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { useReportBug } from '@/lib/report-bug';
import { formatSpanDuration } from '@/lib/time-display';
import { toast } from '@/lib/toast';
import { formatToolList, formatUnitList } from '@/lib/tool-list-format';
import { useBrain } from '@/lib/use-brain';
import { cn } from '@/lib/utils';
import {
  followAgentForMessage,
  registerChatDrivenFollow,
  releaseMessageStartedFollow,
  stopFollowingAgent,
  useFollowedAgent,
} from '@/presence/follow-target-store';
import { showSettingNotSaved } from '@/settings/kit/setting-not-saved-toast';
import { useSetting } from '@/settings/root/use-setting';
import { AgentChoiceSub, ThreadAgentChoiceContext } from './AgentChoiceSub';
import { AgentMarkdown } from './AgentMarkdown';
import { AgentReplyActions } from './AgentReplyActions';
import { type AgentTurnCopy, agentTurnCopies } from './agent-turn-copy';
import { BinaryConsentPrompt } from './BinaryConsentPrompt';
import { type ChatDraft, newChatDraft, ThreadComposerLayout, useChatRoot } from './ChatDraft';
import { setChatFileLinkScope } from './chat-file-links';
import { useChatSpeech } from './chat-speech';
import { CHAT_COLUMN_CLASS, CHAT_WIDTHS, useChatWidth } from './chat-width';
import {
  COMPOSER_SEND_MACHINE,
  composerSendBusy,
  composerSendLabel,
  isLatestDispatch,
  sentPayloadKey,
} from './composer-send-state';
import {
  ConfigOptionRows,
  deriveModeSurface,
  isShowableConfigOption,
  selectOptionHeaderText,
  speedHeaderText,
} from './config-menu-items';
import { buildDocPathResolver } from './doc-path-links';
import {
  DocPathResolverContext,
  HeldPlacePagesContext,
  type PlacePages,
} from './doc-path-links-context';
import { ElicitationPrompt } from './ElicitationPrompt';
import {
  decideFollowNavigation,
  type FollowNavState,
  INITIAL_FOLLOW_NAV_STATE,
  latestFollowTarget,
  loadFollowFilePref,
  saveFollowFilePref,
  useFollowFilePref,
} from './follow-file';
import { fileMentionLinks } from './mention-links';
import { MentionRecencyContext } from './mention-recency-context';
import { NewChatSettingsItems, StaleSettingsNotice, useNewChatSettings } from './new-chat-settings';
import { PassageCard } from './PassageCard';
import { type ImagePreview, ImagePreviewContext, PendingImageStrip } from './PendingImageStrip';
import { PlanChecklist } from './PlanChecklist';
import { appendPresenceWrite, latestThreadWrite, type PresenceWrite } from './presence-follow';
import { RegisteredAgentIcon } from './RegisteredAgentIcon';
import { ReplySelectionAction } from './ReplySelectionAction';
import { useSteerCopy } from './steer-copy';
import { ThreadSavedLogNotice } from './ThreadSavedLogNotice';
import { TurnElapsed } from './TurnElapsed';
import { TurnEndLine, TurnFold, TurnSteps } from './TurnEndLine';
import {
  clickableAuthMethods,
  isThreadResumable,
  manualAuthMethods,
  type ThreadAuthActionKind,
  type ThreadAuthOffer,
  type ThreadAuthOfferWithoutSignIn,
  threadAuthHistoryOffer,
  threadAuthOffer,
  threadAuthOfferWithoutSignInMethods,
} from './thread-auth-offer';
import {
  type RecoveryFailureCode,
  recoveryInFlight,
  runningRecoveryAction,
  THREAD_RECOVERY_MACHINE,
} from './thread-recovery-state';
import {
  isSignInWaitingStatus,
  threadStartState,
  transitionThreadStart,
} from './thread-start-state';
import { type PlanAnswer, stopRequested, TURN_REQUEST_MACHINE } from './thread-turn-request-state';
import { transcriptItemId, turnEndItemId } from './transcript-item-id';
import { UnsentFirstMessageBar } from './UnsentFirstMessageBar';
import {
  type EditDraft,
  editableMessage,
  type ResendTarget,
  UserMessageActions,
  UserMessageEditor,
  waitingQuestion,
} from './UserMessageActions';
import { useDelayedInstallStatus } from './use-delayed-install-status';
import { useThreadMachine } from './use-thread-machine';
import {
  runningToolDisplay,
  useThinkingLine,
  type WorkingStatus,
  workingStatus,
} from './working-status';

function turnPartId(turnIndex: number, part: number): string {
  return part === 0 ? turnEndItemId(turnIndex) : `${turnEndItemId(turnIndex)}-${part}`;
}

const CANCEL_STALL_MS = 10_000;

const COMPLETION_CHECK_MS = 1_400;

const TOOL_ICONS: Record<ToolCallGlyph, typeof Wrench> = {
  read: FileText,
  edit: SquarePen,
  delete: Trash2,
  move: FolderInput,
  search: Search,
  execute: TerminalIcon,
  think: Sparkles,
  fetch: Globe,
  switch_mode: Shuffle,
  link: Link2,
  history: History,
  install: Download,
  restore: RotateCcw,
  other: Wrench,
};

function passagesOf(parts: readonly AttachmentPart[]): string {
  return JSON.stringify(parts.filter(isPassageAttachment));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeFailure(err: unknown, agentName: string): string {
  if (err instanceof ThreadChannelUnavailableError)
    return err.code === 'channel-dropped'
      ? threadChannelDroppedCopy()
      : threadChannelUnavailableCopy();
  const reason = threadRefusalOf(err);
  if (reason !== null) return threadRefusalCopy(reason, agentName);
  const installReason = threadInstallFailureOf(err);
  return installReason === null
    ? errorText(err)
    : `${threadInstallFailureCopy(installReason, agentName)} ${startFailureExplanation({ reason: 'connect', installReason }) ?? errorText(err)}`;
}

function isSignInFailureShownInThread(err: unknown): boolean {
  return (
    err instanceof Error &&
    'code' in err &&
    (err.code === 'agent-exited' || err.code === 'spawn-failed')
  );
}

function isRetryFailureShownInThread(err: unknown): boolean {
  return err instanceof ThreadRetryError && err.code === 'spawn-failed';
}

function channelFailureCode(err: unknown): RecoveryFailureCode {
  return err instanceof ThreadChannelUnavailableError ? err.code : 'internal';
}

function resumeFailureCode(err: unknown): RecoveryFailureCode {
  return err instanceof ThreadResumeError ? err.code : channelFailureCode(err);
}

function retryFailureCode(err: unknown): RecoveryFailureCode {
  return err instanceof ThreadRetryError ? err.code : channelFailureCode(err);
}

const RETRYABLE_FAILURE_REASONS: ReadonlySet<ThreadFailureDetail['reason']> = new Set([
  'connect',
  'session-setup',
  'auth-required',
]);

function isRetryableFailure(failure: ThreadFailureDetail): boolean {
  return RETRYABLE_FAILURE_REASONS.has(failure.reason);
}

const ROOT_CAUSE_PATTERN =
  /^\s*(?:npm\s+(?:error|ERR!)\s+\S|error:\s*\S|Error:\s*\S|fatal:\s*\S|panic:\s*\S)/;
function extractRootCauseLine(machineDetail: string): string | null {
  const lines = machineDetail.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]?.trim() ?? '';
    if (line !== '' && ROOT_CAUSE_PATTERN.test(line)) return line;
  }
  return null;
}

const STDERR_ERROR_PATTERN = /^\s*(?:npm\s+(?:error|ERR!)|error:|Error:|fatal:|panic:)/;
const STDERR_WARN_PATTERN = /^\s*(?:npm\s+warn|warning:|warn:)/;
function highlightStderr(machineDetail: string): ReactNode {
  const lines = machineDetail.split('\n');
  return lines.map((line, i) => {
    const key = `${i}:${line.slice(0, 32)}`;
    const cls = STDERR_ERROR_PATTERN.test(line)
      ? 'text-destructive'
      : STDERR_WARN_PATTERN.test(line)
        ? 'text-warning'
        : '';
    return (
      <span key={key} className={cls}>
        {line}
        {i < lines.length - 1 ? '\n' : ''}
      </span>
    );
  });
}

type DisclosurePart = 'body' | 'input' | 'output' | 'edit';

interface ChosenOpen {
  readonly open: boolean | null;
  readonly choose: (open: boolean, keepStill: Element | null) => void;
}

type DisclosureMemory = (part: DisclosurePart) => ChosenOpen;

type ChosenParts = Readonly<Partial<Record<DisclosurePart, boolean>>>;

type ScrollApi = ReturnType<typeof useMessageScroller>;

const hasRoomBelow = (viewport: HTMLDivElement): boolean =>
  viewport.querySelector('[data-message-scroller-spacer]:not([hidden])') !== null;

const holdStill = (
  viewportRef: RefObject<HTMLDivElement | null>,
  scrollApiRef: RefObject<ScrollApi | null>,
  keepStill: Element | null,
  change: () => void,
): void => {
  const viewport = viewportRef.current;
  const item = keepStill?.closest<HTMLElement>('[data-message-id]');
  const itemId = item?.dataset.messageId;
  if (viewport === null || keepStill === null || item == null || itemId === undefined) {
    flushSync(change);
    return;
  }
  const top = keepStill.getBoundingClientRect().top;
  const spacerShowing = hasRoomBelow(viewport);
  flushSync(change);
  const heldScrollTop = viewport.scrollTop + keepStill.getBoundingClientRect().top - top;
  if (!spacerShowing && heldScrollTop >= viewport.scrollHeight - viewport.clientHeight - 1) {
    scrollApiRef.current?.scrollToEnd();
    return;
  }
  const offsetInItem = keepStill.getBoundingClientRect().top - item.getBoundingClientRect().top;
  const closingPanels = item.querySelectorAll<HTMLElement>(
    '[data-slot="trace-collapsible-content"][data-closed]',
  );
  for (const panel of closingPanels) panel.style.display = 'none';
  scrollApiRef.current?.scrollToMessage(itemId, {
    align: 'start',
    scrollMargin: top - offsetInItem - viewport.getBoundingClientRect().top,
  });
  for (const panel of closingPanels) panel.style.removeProperty('display');
};

interface StrandedMessage {
  readonly text: string;
  readonly sentText?: string;
  readonly attachments: readonly AttachmentPart[];
  readonly seq: number;
}

function latestSignInNoticeIndex(items: readonly RenderedItem[]): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (
      item?.kind === 'notice' &&
      item.superseded !== true &&
      item.failure?.reason === 'auth-required'
    ) {
      return index;
    }
  }
  return -1;
}

function latestOfferNoticeIndex(
  items: readonly RenderedItem[],
  offerKind: ThreadAuthOfferWithoutSignIn['kind'],
): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== 'notice' || item.superseded === true) continue;
    const reason = item.failure?.reason;
    if (reason === 'auth-required') return index;
    if (reason === 'exited' && offerKind === 'new-chat') return index;
  }
  return -1;
}

function latestStartFailureHeadline(
  items: readonly RenderedItem[],
  agentName: string,
): string | null {
  const notice = items.findLast(
    (item) => item.kind === 'notice' && item.superseded !== true && item.failure !== null,
  );
  if (notice?.kind !== 'notice' || notice.failure === null) return null;
  const headline = threadInstallFailureHeadline(notice.failure, agentName);
  const explanation = startFailureExplanation(notice.failure);
  return headline !== null && explanation !== null
    ? `${headline} ${explanation}`
    : (headline ?? explanation);
}

function latestCrashExit(items: readonly RenderedItem[]): ThreadExitDiagnosis | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind !== 'notice' || item.superseded === true) continue;
    if (item.failure?.reason === 'exited' && item.failure.exit !== undefined) {
      return item.failure.exit;
    }
  }
  return null;
}

function strandedMessageBeforeSignIn(items: readonly RenderedItem[]): StrandedMessage | null {
  const notice = items[latestSignInNoticeIndex(items)];
  if (notice?.kind !== 'notice' || notice.hadAgentOutput) return null;
  const seq = notice.shownUserMessageSeq;
  if (seq === undefined) return null;
  const item = items.find(
    (candidate) =>
      candidate.kind === 'message' && candidate.role === 'user' && candidate.seq === seq,
  );
  if (item?.kind !== 'message' || item.role !== 'user') return null;
  return {
    text: item.text,
    ...(item.sentText === undefined ? {} : { sentText: item.sentText }),
    attachments: item.attachments ?? [],
    seq,
  };
}

function latestTurnStart(events: readonly ThreadEvent[]): number {
  for (let seq = events.length - 1; seq >= 0; seq -= 1) {
    if (events[seq]?.kind === 'turn_started') return seq;
  }
  return -1;
}

type UserMessage = Extract<RenderedItem, { role: 'user' }>;

function isUnsentQuestion(item: RenderedItem): item is UserMessage & { unsent: true } {
  return item.kind === 'message' && item.role === 'user' && item.unsent === true;
}

function firstMessageOf({ text, sentText, attachments }: UserMessage): FirstMessage {
  return {
    content: sentText ?? text,
    ...(sentText === undefined ? {} : { shownAs: text }),
    ...(attachments === undefined ? {} : { attachments }),
  };
}

function amendedFirstMessage(question: UserMessage, text: string): FirstMessage {
  if (text === question.text) return firstMessageOf(question);
  const { sentText } = question;
  const content =
    sentText === undefined || text.trim() === ''
      ? null
      : replaceRequest(sentText, question.text, text);
  return content === null ? { content: text } : { content, shownAs: text };
}

function withToggled<Key>(set: ReadonlySet<Key>, key: Key): ReadonlySet<Key> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

function segmentRowKey(row: SegmentRow<StepKind>): string {
  return row.kind === 'steps' ? row.run.id : transcriptItemId(row.entry.item, row.entry.modelIndex);
}

interface RunChoice {
  readonly open: boolean;
  readonly seq: number;
}

function composerInstruction(handle: ComposerMentionInputHandle | null): string {
  return handle?.getContent().instruction.trim() ?? '';
}

interface ChatVisit {
  readonly placeIsLive: boolean;
}

interface StagedSend {
  readonly kind: 'draft' | 'parts';
  readonly parts: readonly AttachmentPart[];
  readonly visit: ChatVisit | null;
}

type DraftRecoveryProblem =
  | RestagedAttachmentsFailure
  | ThreadCreateError
  | 'disconnected'
  | 'unconfirmed'
  | 'unavailable';

export function ThreadView({
  draft,
  info,
  active = true,
}: {
  info: ThreadInfo;
  active?: boolean;
  draft?: ChatDraft;
}): ReactNode {
  const { t, i18n } = useLingui();
  const state = useAgentThread(info.threadId);
  const client = useAgentThreadClient();
  const draftBrain = useShownBrain();
  const workspace = useBrain();
  const [ownDraft] = useState(() => newChatDraft());
  const box = draft ?? ownDraft;
  const inlineRef = useRef<ComposerMentionInputHandle>(null);
  const composerRef = draft?.input ?? inlineRef;
  useEffect(trackInputModality, []);
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const settingsTriggerRef = useRef<HTMLButtonElement>(null);
  const [imagePreview, setImagePreview] = useState<ImagePreview | null>(null);
  const transcriptViewport = useRef<HTMLDivElement>(null);
  const scrollApiRef = useRef<ScrollApi | null>(null);
  const runToggles = useRef(new Map<string, HTMLButtonElement>());
  const turnEndToggles = useRef(new Map<number, HTMLButtonElement>());
  const [runChoices, setRunChoices] = useState<ReadonlyMap<string, RunChoice>>(
    () => new Map<string, RunChoice>(),
  );
  const runChoice = (run: StepRun<StepKind>): RunChoice | null =>
    run.steps.reduce<RunChoice | null>((latest, step) => {
      const choice = runChoices.get(transcriptItemId(step.item, step.modelIndex));
      return choice !== undefined && (latest === null || choice.seq > latest.seq) ? choice : latest;
    }, null);
  const runExpanded = (run: StepRun<StepKind>): boolean => runChoice(run)?.open === true;
  const toggleRun = (run: StepRun<StepKind>): void => {
    const stepIds = run.steps.map((step) => transcriptItemId(step.item, step.modelIndex));
    const open = !runExpanded(run);
    holdStill(transcriptViewport, scrollApiRef, runToggles.current.get(run.id) ?? null, () =>
      setRunChoices((previous) => {
        const seq = Math.max(0, ...[...previous.values()].map((choice) => choice.seq)) + 1;
        const next = new Map(previous);
        for (const id of stepIds) next.set(id, { open, seq });
        return next;
      }),
    );
  };
  const [chosenOpen, setChosenOpen] = useState<ReadonlyMap<string, ChosenParts>>(
    () => new Map<string, ChosenParts>(),
  );
  const [editDrafts] = useState<EditDraft['drafts']>(() => new Map());
  const [unfoldedTurns, setUnfoldedTurns] = useState<ReadonlySet<number>>(() => new Set<number>());
  const focusedStepRef = useRef<{ readonly element: Element; readonly row: string } | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [dropNotice, setDropNotice] = useState<{ text: string; id: number } | null>(null);
  const dropNoticeIdRef = useRef(0);
  const attachments = useComposerAttachments({
    threadId: info.threadId,
    threadDraftId: info.attachmentDraftId,
    surface: 'agent-chat',
    absPathOf: window.okDesktop?.getPathForFile,
    workspaceContentDir: workspace?.contentDir,
    pathSeparator: workspace?.pathSeparator,
    onError: (text) => {
      dropNoticeIdRef.current += 1;
      setDropNotice({ text, id: dropNoticeIdRef.current });
    },
  });
  const {
    pendingAttachments,
    pendingUploads,
    refusedAttachments,
    removeRefused,
    removeAt: removePendingAttachment,
    clear: clearPendingAttachments,
  } = attachments;
  useEffect(() => {
    const frame = requestAnimationFrame(() => chatOpenTimings.markPainted(info.threadId));
    return () => cancelAnimationFrame(frame);
  }, [info.threadId]);
  useEffect(() => {
    if (dropNotice === null) return;
    const timer = setTimeout(() => setDropNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [dropNotice]);
  const imagesAccepted = info.promptCapabilities?.image === true;
  const uploadsPending = pendingUploads.length > 0;
  const composerText = (): string => composerInstruction(composerRef.current);
  const saveDraftSoon = useThreadDraftAutosave(info.threadId, client);
  const saveComposerDraftSoon = (
    doc: JSONContent | null | undefined,
    change?: 'sent-part-taken-out',
  ): void => {
    if (doc == null) return;
    saveDraftSoon(
      { doc, passages: attachments.getAttachments().filter(isPassageAttachment) },
      change,
    );
  };
  const saveDraftWithAttachments = useEffectEvent(() =>
    saveComposerDraftSoon(composerRef.current?.getDoc()),
  );
  const savedPassages = useRef(passagesOf(pendingAttachments));
  useEffect(() => {
    const passages = passagesOf(pendingAttachments);
    if (savedPassages.current === passages) return;
    savedPassages.current = passages;
    saveDraftWithAttachments();
  }, [pendingAttachments]);
  const { restoreFiles, saveFilesSoon, dropWaitingFiles } = useDraftFilesAutosave(
    info.threadId,
    client,
  );
  const saveAttachedFiles = useEffectEvent(() => saveFilesSoon(attachments.getAttachments()));
  useLayoutEffect(() => saveAttachedFiles());
  const restoreStoredDraft = (): void => {
    const composer = composerRef.current;
    if (
      composer === null ||
      composerDocHasContent(composer.getDoc()) ||
      hasStagedStoredThreadDraft(info.threadId)
    )
      return;
    const stored = loadStoredThreadDraft(threadDraftPlace(info.threadId, draftBrain));
    if (stored !== null) composer.setDoc(stored.doc, 'restore');
    const held = attachments.getAttachments();
    const missing = withDraftFiles(
      held.some(isPassageAttachment) ? [] : (stored?.passages ?? []),
      held.every(isPassageAttachment) ? restoreFiles() : [],
    );
    if (missing.length > 0) attachments.appendParts(missing);
  };
  const takeOverDraft = useEffectEvent((waiting: ChatDraft) => {
    const given = waiting.handOver();
    if (given?.edited === false) {
      handOverDraftLeftInUnsentChat(info.threadId, draftBrain, client);
      return;
    }
    if (given === null && attachments.getAttachments().length > 0) return;
    const source = given ?? loadStoredThreadDraft(threadDraftPlace(info.threadId, draftBrain));
    const parts = withDraftFiles(source?.passages ?? [], restoreFiles());
    if (parts.length > 0) attachments.appendParts(parts);
    if (given !== null) saveComposerDraftSoon(composerRef.current?.getDoc());
  });
  const clearSentDraft = (
    draftKey: string,
    doc: string | null,
    sent: ReturnType<ComposerMentionInputHandle['followSent']> | undefined,
  ): void => {
    const composer = composerRef.current;
    if (composer === null || !isLatestDispatch(currentComposerSend(), draftKey)) return;
    if (doc !== JSON.stringify(composer.getDoc())) {
      const nextIsLeaving = currentComposerSend().inFlight.some(
        ({ dispatch }) => dispatch === null,
      );
      if (!nextIsLeaving) sent?.takeOut();
      return;
    }
    composer.clear('sent');
    removeStoredThreadDraft(threadDraftPlace(info.threadId, draftBrain));
  };
  const uploads = useRef(new Set<Promise<void>>());
  const ingestFiles = async (files: readonly File[]): Promise<void> => {
    const upload = (selected: readonly File[]) => {
      const task = attachments.ingestFiles(selected);
      uploads.current.add(task);
      return task.finally(() => uploads.current.delete(task));
    };
    if (window.okDesktop !== undefined || imagesAccepted) return upload(files);
    const accepted = files.filter((file) => {
      if (!file.type.startsWith('image/')) return true;
      logAttachmentRejection('agent-chat', file, { kind: 'images-not-accepted' });
      return false;
    });
    if (accepted.length !== files.length) {
      const agentName = agentDisplayName(info.agent.name);
      toast.show({ title: t`${agentName} doesn't accept image attachments.`, tone: 'error' });
    }
    return upload(accepted);
  };
  const showDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (!isExternalFileDrag(event)) return;
    event.preventDefault();
    if (event.type === 'dragover') event.dataTransfer.dropEffect = 'copy';
    setDragActive(true);
  };
  const dropTarget = {
    onDragEnter: showDrop,
    onDragOver: showDrop,
    onDragLeave: (event: DragEvent<HTMLDivElement>) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      setDragActive(false);
    },
    onDrop: (event: DragEvent<HTMLDivElement>) => {
      if (!isExternalFileDrag(event)) return;
      event.preventDefault();
      setDragActive(false);
      const files = collectAllFiles(event.dataTransfer);
      if (files.length === 0) {
        dropNoticeIdRef.current += 1;
        setDropNotice({
          text: t`Folders and empty files can't be attached — drop the files themselves.`,
          id: dropNoticeIdRef.current,
        });
        return;
      }
      void ingestFiles(files);
    },
  };
  const { rootRef, rendersRoot } = useChatRoot();
  const followFile = useFollowFilePref();
  const chatWidth = useChatWidth();
  const followedAgent = useFollowedAgent();
  const followingAgent =
    followedAgent !== null &&
    isSameAgent(followedAgent.agentId, threadAgentSessionId(info.threadId));
  const initialSeqRef = useRef<number | null>(null);
  const followNavRef = useRef<FollowNavState>(INITIAL_FOLLOW_NAV_STATE);
  const prevTurnActiveRef = useRef(false);
  const prevFollowingAgentRef = useRef(followingAgent);

  const handedOverPlace = useEffectEvent(() => threadDraftPlace(info.threadId, draftBrain));
  const readPendingAttachments = useEffectEvent(() => attachments.getAttachments());
  const appendStagedAttachments = useEffectEvent((content: ThreadDraftContent) =>
    attachments.appendParts(content.attachments, content.images, content.refused),
  );
  const replacePendingAttachments = useEffectEvent((parts: readonly AttachmentPart[]) => {
    clearPendingAttachments();
    attachments.appendParts(parts);
  });

  const [machineTelemetry] = useState(() => threadMachineTelemetry(info.threadId));
  const {
    state: composerSend,
    send: sendComposer,
    snapshot: currentComposerSend,
  } = useThreadMachine(COMPOSER_SEND_MACHINE, machineTelemetry);
  const [stagedSends, setStagedSends] = useState<readonly StagedSend[]>([]);
  const activeVisit = useRef<ChatVisit | null>(null);
  const sendingParts = useRef<readonly AttachmentPart[] | null>(null);
  const heldSend = useRef<StagedSend | null>(null);
  const stageSend = useEffectEvent((followOnAccept: boolean) => {
    const visit = followOnAccept ? activeVisit.current : null;
    const sending = sendingParts.current;
    const held = heldSend.current;
    const current = attachments.getAttachments();
    setStagedSends((queue) => {
      if (sending === null && held === null && queue.length === 0)
        return [{ kind: 'draft', parts: current, visit }];
      const assigned = new Set(
        [sending ?? [], held?.parts ?? [], ...queue.map((entry) => entry.parts)]
          .flat()
          .map(attachments.selectionOf),
      );
      return [
        ...queue,
        {
          kind: 'parts',
          visit,
          parts: current.filter((part) => !assigned.has(attachments.selectionOf(part))),
        },
      ];
    });
  });
  const holdsDetachedDraft = useEffectEvent(
    () => client.getThread(info.threadId)?.detachedDraft === true,
  );
  const holdDetachedSend = useEffectEvent((followOnAccept: boolean) => {
    heldSend.current = {
      kind: 'draft',
      parts: attachments.getAttachments(),
      visit: followOnAccept ? activeVisit.current : null,
    };
    sendComposer({ kind: 'send-held' });
    recordAgentSend({
      composer: 'thread',
      outcome: 'held',
      status: info.status,
      archived: info.archived === true,
    });
  });
  const [removedOpenFilePath, setRemovedOpenFilePath] = useState(() =>
    removedOpenFile(threadDraftPlace(info.threadId, draftBrain)),
  );
  const readRemovedOpenFile = useEffectEvent(() => removedOpenFilePath);
  useEffect(() => {
    saveRemovedOpenFile(handedOverPlace(), removedOpenFilePath);
  }, [removedOpenFilePath]);

  const [restore, setRestore] = useState<DraftRecoveryProblem | 'retrying' | null>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const restoreMessage = useRef<HTMLSpanElement>(null);
  const keepDraftButton = useRef<HTMLButtonElement>(null);
  const focusRecoveryOnFailure = useRef(false);
  const restoring = useRef(false);
  const stillSelected = (part: AttachmentPart): boolean =>
    attachments.getAttachments().includes(part) ||
    (heldFirstMessage(info.threadId)?.message.attachments ?? []).includes(part);
  const failedPartRemoved = (problem: DraftRecoveryProblem): boolean =>
    typeof problem === 'object' &&
    !(problem instanceof ThreadCreateError) &&
    problem.name !== null &&
    !stillSelected(problem.part);
  const recoveryRetryable = (problem: DraftRecoveryProblem): boolean => {
    if (problem instanceof ThreadCreateError) return problem.code !== 'unknown-agent';
    return (
      typeof problem === 'string' ||
      !restageFailureNeedsNewChat(problem) ||
      failedPartRemoved(problem)
    );
  };
  const detachedDraftCanReopen = useEffectEvent(
    () => restore === null || restore === 'retrying' || recoveryRetryable(restore),
  );

  useEffect(() => {
    return registerThreadDraftReader(info.threadId, () => ({
      text: composerInstruction(composerRef.current),
      doc: composerRef.current?.getDoc() ?? null,
      attachments: readPendingAttachments(),
      removedOpenFilePath: readRemovedOpenFile(),
      uploadsPending,
    }));
  }, [info.threadId, uploadsPending, composerRef]);

  useEffect(() => {
    const stopStaging = subscribeStagedThreadDraft(info.threadId, (text) => {
      return composerRef.current?.appendText(text) ?? false;
    });
    const stopStagingContent = subscribeStagedThreadDraftContent(info.threadId, (content) => {
      const accepted =
        content.doc === undefined || (composerRef.current?.setDoc(content.doc) ?? false);
      if (accepted && content.removedOpenFilePath !== undefined)
        setRemovedOpenFilePath(content.removedOpenFilePath);
      if (accepted && (content.attachments.length > 0 || (content.refused?.length ?? 0) > 0)) {
        appendStagedAttachments(content);
      }
      if (accepted) releaseHandedOverThreadDraft(handedOverPlace());
      if (accepted && content.focusOnRestore && document.activeElement === document.body)
        composerRef.current?.focus();
      return accepted;
    });
    if (draft) takeOverDraft(draft);
    const stopSending = subscribeThreadDraftSend(info.threadId, (followOnAccept) => {
      if (!holdsDetachedDraft()) stageSend(followOnAccept);
      else if (detachedDraftCanReopen()) holdDetachedSend(followOnAccept);
    });
    return () => {
      stopSending();
      stopStagingContent();
      stopStaging();
    };
  }, [info.threadId, draft, composerRef]);

  const transcriptCaughtUp = state !== null && state.lastSeq >= info.lastSeq;
  const questionPlace = threadDraftPlace(info.threadId, draftBrain);
  const questionIsUnsent = useHasUnsentQuestion(questionPlace);
  const heldAfterUpdate = info.heldAfterUpdate ?? 0;
  const waitingForQuestion = questionIsUnsent && !transcriptCaughtUp;
  const heldQueue = info.heldForUpdate ? info.queue : undefined;
  const questionEvents =
    questionIsUnsent && (heldQueue || heldAfterUpdate > 0) ? state?.events : undefined;
  const connection = useAgentThreadConnection();
  const takenHeldRef = useRef<string | null>(null);
  useEffect(() => {
    const threadId = info.threadId;
    const settleHeldQuestion = (messages: readonly QueuedMessage[]) => {
      for (const { resendOfSeq } of messages) {
        if (resendOfSeq === undefined) continue;
        const original = questionEvents?.[resendOfSeq];
        if (original?.kind === 'user_message' && original.beforeReady)
          saveUnsentQuestion(threadDraftPlace(threadId, draftBrain), false);
      }
    };
    if (heldQueue) settleHeldQuestion(heldQueue);
    if (heldAfterUpdate <= 0 || connection !== 'open' || waitingForQuestion) return;
    const claim = `${info.threadId}:${heldAfterUpdate}`;
    if (takenHeldRef.current === claim) return;
    takenHeldRef.current = claim;
    void client
      .takeHeldAfterUpdate(threadId, (messages) => {
        stageHeldMessages(threadId, messages);
        settleHeldQuestion(messages);
      })
      .then((answered) => {
        if (!answered && takenHeldRef.current === claim) takenHeldRef.current = null;
      });
  }, [
    client,
    info.threadId,
    heldQueue,
    draftBrain,
    heldAfterUpdate,
    questionEvents,
    waitingForQuestion,
    connection,
  ]);

  useEffect(() => {
    if (window.okDesktop !== undefined || info.promptCapabilities == null || imagesAccepted) return;
    const kept = pendingAttachments.filter((part) => part.kind !== 'image');
    if (kept.length === pendingAttachments.length) return;
    replacePendingAttachments(kept);
    const agentName = agentDisplayName(info.agent.name);
    toast.show({ title: t`${agentName} doesn't accept image attachments.`, tone: 'error' });
  }, [info.promptCapabilities, imagesAccepted, pendingAttachments, info.agent.name, t]);

  const model = useAgentThreadModel(info.threadId);
  const status = info.status;
  const agentName = agentDisplayName(info.agent.name);
  const failRecovery = (problem: DraftRecoveryProblem): void => {
    const focused = document.activeElement;
    if (
      focused !== null &&
      (focused === keepDraftButton.current ||
        (focused === restoreButton.current && !recoveryRetryable(problem)))
    )
      focusRecoveryOnFailure.current = true;
    if (currentComposerSend().heldUntilReady) {
      heldSend.current = null;
      sendComposer({ kind: 'hold-released' });
      recordAgentSend({
        composer: 'thread',
        outcome: 'hold-dropped',
        status,
        archived: info.archived === true,
      });
    }
    setRestore(problem);
  };
  useLayoutEffect(() => {
    if (restore === null || restore === 'retrying' || !focusRecoveryOnFailure.current) return;
    focusRecoveryOnFailure.current = false;
    (restoreButton.current ?? restoreMessage.current)?.focus();
  }, [restore]);
  const paneOwnsFocus = (): boolean => {
    const root = rootRef.current;
    const focused = document.activeElement;
    if (root === null || focused === null) return false;
    return (root.closest('[role="tabpanel"]') ?? root).contains(focused);
  };
  const recoverDraft = useEffectEvent(async () => {
    if (restoring.current || !state?.detachedDraft) return;
    restoring.current = true;
    const { threadId } = info;
    const scope = isChatHeldAcrossBrains(threadId)
      ? new AbortController().signal
      : getBrainScopeSignal();
    const stillWanted = () => !scope.aborted && client.getThread(threadId) === state;
    const bridge = client.attachmentChannel();
    const separator = window.okDesktop?.platform === 'win32' ? '\\' : '/';
    let first: readonly AttachmentPart[];
    let draft: readonly AttachmentPart[];
    let selected: AttachmentPart[];
    let prepared: RestagedAttachments;
    for (;;) {
      first = heldFirstMessage(threadId)?.message.attachments ?? [];
      draft = attachments.getAttachments();
      selected = [...first, ...draft];
      prepared = await restageAttachments(selected, bridge, separator);
      if (!stillWanted() || prepared.kind !== 'failed' || !failedPartRemoved(prepared)) break;
    }
    const discard = () => {
      if (!scope.aborted && prepared.kind === 'restaged')
        void bridge
          ?.dispatch({ kind: 'discard', draftId: prepared.attachmentDraftId })
          .catch(() => null);
    };
    if (!stillWanted()) {
      discard();
      return;
    }
    if (prepared.kind === 'failed') {
      restoring.current = false;
      failRecovery(prepared);
      return;
    }
    const created = await client
      .createDraftReplacement(
        info,
        prepared.kind === 'restaged' ? prepared.attachmentDraftId : undefined,
        stillWanted,
        scope,
      )
      .catch((error: unknown) => {
        discard();
        restoring.current = false;
        if (!stillWanted()) return null;
        if (error instanceof ThreadCreateError && error.correlated) failRecovery(error);
        else if (error instanceof ThreadAttachmentsUnavailableError)
          failRecovery({ kind: 'failed', name: null, reason: 'unavailable' });
        else if (
          error instanceof ThreadChannelUnavailableError &&
          error.code === 'channel-unavailable'
        )
          failRecovery('disconnected');
        else failRecovery('unconfirmed');
        return null;
      });
    if (created === null) return;
    const parts = prepared.kind === 'kept' ? selected : prepared.attachments;
    const copies = new Map(draft.map((part, index) => [part, parts[first.length + index]]));
    let problem: DraftRecoveryProblem = 'unavailable';
    while (stillWanted() && client.isUsableReplacement(created.threadId)) {
      if (uploads.current.size > 0) {
        await Promise.all(uploads.current);
        continue;
      }
      const current = attachments.getAttachments();
      const added = current.filter((part) => !copies.has(part));
      if (added.length === 0) {
        const doc = composerRef.current?.getDoc() ?? undefined;
        const place = threadDraftPlace(created.threadId, draftBrain);
        const removedPath = readRemovedOpenFile();
        const moved = current.map((part) => copies.get(part) ?? part);
        const kept =
          place !== null &&
          keepHandedOverThreadDraft(place, {
            doc,
            attachments: moved,
            removedOpenFilePath: removedPath,
            movedFromThreadId: threadId,
          });
        if (kept) dropWaitingFiles();
        stageThreadDraftContent(created.threadId, {
          ...(kept ? { storedAsDraft: true } : {}),
          doc,
          removedOpenFilePath: removedPath,
          focusOnRestore: paneOwnsFocus(),
          images: attachments.draftImages(),
          attachments: moved,
          refused: attachments.getRefused(),
        });
        moveUnsentFirstMessage(threadId, created.threadId, parts.slice(0, first.length));
        const visit = heldSend.current?.visit;
        const followOnAccept = visit?.placeIsLive === true && visit === activeVisit.current;
        client.replaceDraftTab(info, created);
        if (currentComposerSend().heldUntilReady)
          requestThreadDraftSend(created.threadId, followOnAccept);
        return;
      }
      const extra = await restageAttachments(added, bridge, separator, {
        draftId: created.attachmentDraftId,
      });
      if (extra.kind === 'failed') {
        const live = attachments.getAttachments();
        if (added.some((part) => !live.includes(part))) continue;
        problem = extra;
        break;
      }
      const copied = extra.kind === 'kept' ? added : extra.attachments;
      for (const [index, part] of copied.entries()) copies.set(added[index], part);
    }
    client.abandonDraftReplacement(created.threadId);
    restoring.current = false;
    if (stillWanted()) failRecovery(problem);
  });

  const detached = state?.detachedDraft === true;
  const retryingDraft = restore === 'retrying';
  const shouldRecover = detached && (restore === null || retryingDraft);
  useEffect(() => {
    if (shouldRecover) void recoverDraft();
  }, [shouldRecover]);

  function recoveryMessage(problem: DraftRecoveryProblem): string {
    if (problem === 'disconnected') return threadChannelUnavailableCopy();
    if (problem === 'unconfirmed')
      return t`Couldn't confirm that the chat reopened. Check Chat history before trying again.`;
    if (problem === 'unavailable' || failedPartRemoved(problem))
      return t`Couldn't reopen the chat. Your draft was kept. Try again.`;
    if (!(problem instanceof ThreadCreateError))
      return restageFailureCopy(
        problem,
        i18n,
        problem.name !== null && attachments.getAttachments().includes(problem.part)
          ? 'in-input'
          : 'held',
      );
    if (problem.installReason !== null)
      return threadInstallFailureCopy(problem.installReason, agentName);
    if (problem.code === 'capacity')
      return t`Couldn't reopen the chat. Close another chat or try again later.`;
    if (problem.code === 'unknown-agent')
      return t`${agentName} is unavailable. Copy your draft into a new chat with another agent.`;
    return t`Couldn't reopen the chat. Your draft was kept. Try again.`;
  }

  const archived = info.archived === true;
  const turnActive = model?.turnActive === true && !archived;
  const lastTurn = model?.turns.at(-1);
  const thinkingLine = useThinkingLine(turnActive);
  const {
    state: recovery,
    send: sendRecovery,
    snapshot: currentRecovery,
  } = useThreadMachine(THREAD_RECOVERY_MACHINE, machineTelemetry);
  const displayedStartStatus = useDelayedInstallStatus(status);
  const [startState, setStartState] = useState(() => threadStartState(status));
  const nextStartState = transitionThreadStart(startState, status);
  if (nextStartState !== startState) setStartState(nextStartState);
  const startOutcome = startState.outcome;
  const waitingForStartApproval = status === 'awaiting_permission' && !turnActive;
  const startStatusMessage =
    displayedStartStatus === 'installing'
      ? t`Installing ${agentName}…`
      : displayedStartStatus === 'spawning'
        ? t`Starting ${agentName}…`
        : startOutcome === 'ready'
          ? t`${agentName} is ready`
          : startOutcome === 'failed'
            ? (latestStartFailureHeadline(model?.items ?? [], agentName) ??
              t`${agentName} couldn't start`)
            : '';
  const hasRecoverablePromptFailure =
    !archived &&
    status === 'error' &&
    (model?.items ?? []).some(
      (item) =>
        item.kind === 'notice' && item.superseded !== true && item.failure?.reason === 'prompt',
    );
  const resumable = isThreadResumable(info);
  const canPrompt = archived
    ? !recoveryInFlight(recovery) && resumable
    : (status === 'ready' || hasRecoverablePromptFailure) && !turnActive;
  const signingIn = status === 'authenticating';
  const awaitingSignIn = isSignInWaitingStatus(status);
  const canRetry = !archived && (status === 'error' || awaitingSignIn);
  const terminalCli = useHarnessTerminalCli(info.agent.id);
  const terminalAvailable = terminalLaunchAvailable();
  const [revertedModelIndices, setRevertedModelIndices] = useState<ReadonlySet<number>>(new Set());
  const canQueue = !archived && (turnActive || status === 'running');
  const pageList = useOptionalPageList();
  const placeIsLive = usePlaceIsLive();
  useLayoutEffect(() => {
    if (!active) return;
    activeVisit.current = { placeIsLive };
    return () => {
      activeVisit.current = null;
    };
  }, [active, placeIsLive]);
  const shownBrain = useShownBrain();
  const listedPageFilenames = use(ListedPageFilenamesContext);
  const heldPlacePages = use(HeldPlacePagesContext);
  const livePages: PlacePages | null =
    pageList === null || pageList.loading
      ? null
      : {
          documentIndex: pageList.documentIndex,
          listedPageFilenames: isAuthoritativeListing(pageList) ? listedPageFilenames : undefined,
        };
  const pagesInUse = placeIsLive ? livePages : heldPlacePages;
  const cloudPageFilenames =
    workspace === null && shownBrain?.kind === 'cloud'
      ? pagesInUse?.listedPageFilenames
      : undefined;
  const docPathResolver =
    pagesInUse === null
      ? null
      : buildDocPathResolver({ workspace, documentIndex: pagesInUse.documentIndex });
  if (placeIsLive) {
    setChatFileLinkScope({
      workspace,
      isListedFile: (relPath) =>
        pageList?.assetPaths.has(relPath) === true || pageList?.filePaths.has(relPath) === true,
    });
  }
  const transcriptFollowTarget = model !== null ? latestFollowTarget(model.items, workspace) : null;

  const documentContext = useOptionalDocumentContext();
  const systemProvider = documentContext?.systemProvider ?? null;
  const activePath = documentContext?.activePath ?? null;
  const activeTarget = documentContext?.activeTarget ?? null;
  const activePathForContext = openFilePath(activeTarget);
  const openDocExt = useListedDocExt(activePathForContext);
  const currentOpenFile = openFileAttachment(activeTarget, openDocExt);
  const openPath = currentOpenFile?.path ?? activePathForContext;
  const [besidePath, setBesidePath] = useState(openPath);
  if (openPath !== null && openPath !== besidePath && !composerSend.heldUntilReady) {
    setBesidePath(openPath);
    if (besidePath === removedOpenFilePath) setRemovedOpenFilePath(null);
  }
  const hostDeliversOpenFile = useAgentThreadDeliversOpenFile();
  const openFile =
    hostDeliversOpenFile && currentOpenFile !== null && currentOpenFile.path !== removedOpenFilePath
      ? currentOpenFile
      : null;
  const [presenceWrites, setPresenceWrites] = useState<ReadonlyArray<PresenceWrite>>([]);
  useEffect(() => {
    if (!turnActive) {
      setPresenceWrites([]);
      return;
    }
    const awareness: unknown = systemProvider?.awareness;
    const observe = () => {
      const write = latestThreadWrite(awareness, info.threadId, Date.now());
      if (write !== null) setPresenceWrites((previous) => appendPresenceWrite(previous, write));
    };
    observe();
    const listenable =
      typeof awareness === 'object' &&
      awareness !== null &&
      typeof (awareness as { on?: unknown }).on === 'function' &&
      typeof (awareness as { off?: unknown }).off === 'function'
        ? (awareness as {
            on(event: 'change', handler: () => void): void;
            off(event: 'change', handler: () => void): void;
          })
        : null;
    listenable?.on('change', observe);
    return () => listenable?.off('change', observe);
  }, [turnActive, systemProvider, info.threadId]);

  const followTarget =
    transcriptFollowTarget ??
    (presenceWrites.length > 0 ? (presenceWrites[presenceWrites.length - 1]?.doc ?? null) : null);
  const lastSeq = state?.lastSeq ?? null;
  const {
    state: turnRequest,
    send: sendTurnRequest,
    snapshot: currentTurnRequest,
  } = useThreadMachine(TURN_REQUEST_MACHINE, machineTelemetry);
  const cancelPending = stopRequested(turnRequest);
  const working: WorkingStatus = cancelPending
    ? { text: t`Stopping…` }
    : workingStatus(model === null ? null : runningToolDisplay(model), thinkingLine);
  const cancelStalled = turnRequest.kind === 'stop-stalled';

  const currentTurn = latestTurnStart(state?.events ?? []);
  useEffect(() => {
    sendTurnRequest({ kind: 'turn-observed', turn: currentTurn, active: turnActive });
  }, [currentTurn, turnActive, sendTurnRequest]);

  const stopping = turnRequest.kind === 'stopping';
  useEffect(() => {
    if (!stopping || !turnActive) return;
    const timer = setTimeout(
      () => sendTurnRequest({ kind: 'stop-stall-elapsed' }),
      CANCEL_STALL_MS,
    );
    return () => clearTimeout(timer);
  }, [stopping, turnActive, sendTurnRequest]);

  const requestCancel = (): void => {
    if (sendTurnRequest({ kind: 'stop-requested', turn: currentTurn }) === null) return;
    if (client.cancel(info.threadId) === 'channel-unavailable') {
      sendTurnRequest({ kind: 'stop-not-sent' });
    }
  };

  const trackBrain = () => {
    const scope = getBrainScopeSignal();
    const leaves = getBrainScopeLeaveCount();
    return () =>
      mountedRef.current &&
      !scope.aborted &&
      leaves === getBrainScopeLeaveCount() &&
      !brainScopeLeaving();
  };

  const requestSteer = async (): Promise<void> => {
    if (uploadsPending) return;
    const visit = activeVisit.current;
    const doc = JSON.stringify(composerRef.current?.getDoc());
    const draftKey = JSON.stringify([
      doc,
      attachments.getAttachments().map(attachments.selectionOf),
    ]);
    if (sendComposer({ kind: 'draft-submitted', draftKey, via: 'steer' }) === null) return;
    const sent = composerRef.current?.followSent();
    const stillHere = trackBrain();
    const operation = async () => {
      const text = composerText();
      const content = composerRef.current?.getContent();
      const ready =
        window.okDesktop?.chatAttachments === undefined &&
        window.okDesktop?.project?.checkTargetExists === undefined
          ? pendingAttachments
          : await attachments.prepareToSend();
      if (ready === null || !stillHere()) return;
      const parts = [...(content?.attachments ?? []), ...ready];
      if (text === '' && parts.length === 0) return;
      sendComposer({ kind: 'draft-dispatched', draftKey });
      const supportsCommentRequests = parts.some(isCommentRequestAttachment)
        ? client.getSupportsCommentRequests()
        : undefined;
      const message = outgoingMessage(
        text,
        parts,
        supportsCommentRequests === undefined ? undefined : { supportsCommentRequests },
      );
      const outgoing = withOpenFile(message.attachments, openFile);
      const receipt =
        message.shownAs === undefined
          ? await client.steerAndConfirm(
              info.threadId,
              message.text,
              outgoing.length > 0 ? outgoing : undefined,
            )
          : await client.steerAndConfirm(
              info.threadId,
              message.text,
              outgoing.length > 0 ? outgoing : undefined,
              message.shownAs,
            );
      if (receipt.kind !== 'accepted') {
        sendComposer({
          kind: 'message-not-sent',
          notSent: receipt,
          payloadKey: sentPayloadKey(message.text, message.attachments, message.shownAs),
        });
        return;
      }
      attachments.clearSent(ready);
      clearSentDraft(draftKey, doc, sent);
      sendComposer({ kind: 'message-accepted' });
      followAgentOnSend(visit);
      scrollApiRef.current?.scrollToEnd();
    };
    await operation().finally(() => {
      sent?.stop();
      sendComposer({ kind: 'draft-settled', draftKey });
    });
  };

  useEffect(() => {
    if (lastSeq !== null && initialSeqRef.current === null) initialSeqRef.current = lastSeq;
  }, [lastSeq]);

  useEffect(() => {
    if (!canRetry) sendRecovery({ kind: 'retry-withdrawn' });
  }, [canRetry, sendRecovery]);

  const releaseSendFollow = useEffectEvent(() => {
    releaseMessageStartedFollow(threadAgentSessionId(info.threadId));
  });

  const questionSeq = model?.items.findLast(
    (item) => item.kind === 'message' && item.role === 'user',
  )?.seq;
  const liveQuestionSeq =
    questionSeq !== undefined && questionSeq > (state?.replayThroughSeq ?? Number.POSITIVE_INFINITY)
      ? questionSeq
      : null;
  useEffect(() => {
    if (liveQuestionSeq === null) return;
    const frame = requestAnimationFrame(() => {
      const viewport = transcriptViewport.current;
      if (viewport === null || viewport.clientHeight === 0 || hasRoomBelow(viewport)) return;
      scrollApiRef.current?.scrollToEnd();
    });
    return () => cancelAnimationFrame(frame);
  }, [liveQuestionSeq]);

  useEffect(() => {
    if (turnActive && !prevTurnActiveRef.current) {
      followNavRef.current = { ...followNavRef.current, yielded: false, reArmed: true };
    }
    if (!turnActive && prevTurnActiveRef.current) releaseSendFollow();
    prevTurnActiveRef.current = turnActive;
  }, [turnActive]);

  useEffect(() => {
    if (followingAgent && !prevFollowingAgentRef.current) {
      followNavRef.current = INITIAL_FOLLOW_NAV_STATE;
    }
    prevFollowingAgentRef.current = followingAgent;
  }, [followingAgent]);

  useEffect(() => {
    if (!active) return;
    return registerChatDrivenFollow(info.threadId);
  }, [active, info.threadId]);

  const followDocumentIndex = useSyncExternalStore(
    subscribeDocumentIndex,
    currentDocumentIndex,
    currentDocumentIndex,
  );
  useEffect(() => {
    if (!active || !placeIsLive || !followingAgent || followTarget === null || !turnActive) return;
    if (initialSeqRef.current === null || lastSeq === null || lastSeq <= initialSeqRef.current) {
      return;
    }
    if (isOverlayLayerOpen()) return;
    const currentDoc = documentPathFromHash(currentRoute(), followDocumentIndex);
    const decision = decideFollowNavigation(followTarget, currentDoc, followNavRef.current);
    followNavRef.current = decision.state;
    if (decision.navigateTo !== null)
      pushPreviewHash(hashFromDocOrArtifactName(decision.navigateTo));
  }, [active, placeIsLive, followingAgent, followTarget, turnActive, lastSeq, followDocumentIndex]);

  const followAgentOnSend = (visit: ChatVisit | null): void => {
    if (!visit?.placeIsLive || visit !== activeVisit.current || !loadFollowFilePref()) return;
    followAgentForMessage({
      agentId: threadAgentSessionId(info.threadId),
      name: agentDisplayName(info.agent.name),
    });
  };

  const toggleFollow = (): void => {
    const next = !followFile;
    saveFollowFilePref(next);
    if (!next) stopFollowingAgent(threadAgentSessionId(info.threadId));
  };

  const showSubmissionPending = composerSendBusy(composerSend);
  const agentStarting =
    !archived &&
    !(recovery.kind === 'resuming' && showSubmissionPending) &&
    (status === 'installing' || status === 'spawning' || waitingForStartApproval);
  const canHoldUntilReady = agentStarting && !showSubmissionPending && !composerSend.heldUntilReady;
  const sendError =
    composerSend.notSent === null
      ? null
      : composerSend.notSent.kind === 'not-sent'
        ? t`Message not sent. Your draft was kept. Reconnect and try again.`
        : composerSend.notSent.kind === 'unconfirmed'
          ? t`Your message may already have been sent. Check the chat before you send it again.`
          : composerSend.notSent.reason === null
            ? composerSend.notSent.message
            : threadRefusalCopy(composerSend.notSent.reason, agentName);

  const resumeThreadNow = (
    text?: string,
    failureText: string | null = null,
    attachments?: readonly AttachmentPart[],
    shownAs?: string,
  ): Promise<boolean> => {
    const clickedAt = clickStamp();
    if (sendRecovery({ kind: 'resume-requested', prompt: failureText }) === null) {
      return Promise.resolve(false);
    }
    scrollApiRef.current?.scrollToEnd();
    const resumed =
      shownAs === undefined
        ? client.resumeThread(info.threadId, text, attachments, clickedAt)
        : client.resumeThread(info.threadId, text, attachments, clickedAt, shownAs);
    return resumed.then(
      () => {
        sendRecovery({ kind: 'resume-succeeded' });
        return true;
      },
      (err: unknown) => {
        sendRecovery({
          kind: 'resume-failed',
          code: resumeFailureCode(err),
          message: describeFailure(err, agentName),
        });
        return false;
      },
    );
  };

  const retryAgent = (): Promise<{ readonly info?: ThreadInfo; readonly failure?: string }> => {
    const retrying = sendRecovery({ kind: 'retry-requested' });
    if (retrying?.kind !== 'retrying') return Promise.resolve({});
    const { attempt } = retrying;
    return client.retryThread(info.threadId).then(
      (next) => {
        if (currentRecovery().attempt !== attempt) return {};
        sendRecovery({ kind: 'retry-settled', attempt });
        return { info: next };
      },
      (err: unknown) => {
        if (isRetryFailureShownInThread(err)) {
          sendRecovery({ kind: 'retry-settled', attempt });
          return {};
        }
        const failure = describeFailure(err, agentName);
        sendRecovery({
          kind: 'retry-failed',
          attempt,
          code: retryFailureCode(err),
          detail: failure,
        });
        return { failure };
      },
    );
  };

  const sendText = async (
    visit: ChatVisit | null,
    text: string,
    failureText: string | null = text,
    attachments: readonly AttachmentPart[] = [],
    {
      shownAs,
      payloadKey = sentPayloadKey(text, attachments, shownAs),
      resendOfSeq,
    }: {
      readonly shownAs?: string;
      readonly payloadKey?: string;
      readonly resendOfSeq?: number;
    } = {},
  ): Promise<boolean> => {
    const parts = attachments.length > 0 ? attachments : undefined;
    if (!archived) {
      const stillHere = trackBrain();
      const confirm = () =>
        resendOfSeq !== undefined
          ? client.promptAndConfirm(info.threadId, text, parts, shownAs, resendOfSeq)
          : shownAs === undefined
            ? client.promptAndConfirm(info.threadId, text, parts)
            : client.promptAndConfirm(info.threadId, text, parts, shownAs);
      const mayRestart =
        hasRecoverablePromptFailure && currentTurnRequest().kind !== 'answering-plan';
      let receipt = await confirm();
      if (
        mayRestart &&
        receipt.kind === 'refused' &&
        receipt.reason === 'no-session' &&
        stillHere() &&
        client.getThread(info.threadId)?.info.status === 'error'
      ) {
        const restart = await retryAgent();
        if (!stillHere() || currentRecovery().kind === 'retry-failed') return false;
        if (restart.info !== undefined) receipt = await confirm();
        else if (restart.failure !== undefined)
          receipt = { ...receipt, reason: null, message: restart.failure };
      }
      if (receipt.kind !== 'accepted') {
        sendComposer({ kind: 'message-not-sent', notSent: receipt, payloadKey });
        return false;
      }
      sendComposer({ kind: 'message-accepted' });
      followAgentOnSend(visit);
      scrollApiRef.current?.scrollToEnd();
      return true;
    }
    return resumeThreadNow(text, failureText, parts, shownAs).then((resumed) => {
      if (resumed) followAgentOnSend(visit);
      return resumed;
    });
  };

  const firstMessageRegionRef = useRef<HTMLDivElement>(null);
  const firstMessageFocusedRef = useRef(false);
  const focusStillWithFirstMessage = (): boolean => {
    if (!firstMessageFocusedRef.current || activeVisit.current === null) return false;
    const focused = document.activeElement;
    return (
      focused === null ||
      focused === document.body ||
      firstMessageRegionRef.current?.contains(focused) === true
    );
  };
  const focusAfterFirstMessage = (): void => {
    firstMessageFocusedRef.current = false;
    if (!archived && status === 'exited') {
      firstMessageRegionRef.current
        ?.closest<HTMLElement>('[data-agent-thread-root]')
        ?.querySelector<HTMLElement>('[data-auth-offer-kind]')
        ?.focus();
      return;
    }
    composerRef.current?.focus();
  };
  useEffect(() => {
    const region = firstMessageRegionRef.current;
    if (region === null) return;
    const focusIn = (): void => {
      firstMessageFocusedRef.current = true;
    };
    const focusOut = (event: FocusEvent): void => {
      if (event.relatedTarget instanceof Node && !region.contains(event.relatedTarget))
        firstMessageFocusedRef.current = false;
    };
    region.addEventListener('focusin', focusIn);
    region.addEventListener('focusout', focusOut);
    return () => {
      region.removeEventListener('focusin', focusIn);
      region.removeEventListener('focusout', focusOut);
    };
  }, []);
  const questionWasUnsent = useRef(questionIsUnsent);
  useEffect(() => {
    const card = heldFirstMessage(info.threadId);
    if (
      questionWasUnsent.current &&
      !questionIsUnsent &&
      card?.sendingFrom === null &&
      !card.edited
    )
      dropFirstMessage(info.threadId);
    questionWasUnsent.current = questionIsUnsent;
  }, [questionIsUnsent, info.threadId]);
  const settleQuestion = () => saveUnsentQuestion(questionPlace, false);
  const claimQuestion = () =>
    claimUnsentQuestion(
      questionPlace,
      questionIsUnsent && !heldFirstMessage(info.threadId)?.edited,
      () => dropFirstMessage(info.threadId),
    );
  const historyIncomplete = info.savedLog?.state === 'incomplete';
  const unsentNote = !questionIsUnsent
    ? null
    : historyIncomplete
      ? t`This chat's history wasn't fully saved, so your message may already have been sent.`
      : t`Your message wasn't sent.`;
  const firstMessage = useFirstMessageView(
    info.threadId,
    {
      events: state?.events ?? [],
      archived,
      exited: status === 'exited',
      transcriptCaughtUp,
      historyIncomplete,
      canPrompt,
      composerBusy: composerSendBusy(composerSend),
      rosterCount: () => client.getRosterCount(),
      agentName,
    },
    () => {
      settleQuestion();
      recordOnboardingUsedAgents();
      if (focusStillWithFirstMessage()) focusAfterFirstMessage();
      else firstMessageFocusedRef.current = false;
    },
  );
  const unsentFirstMessage = firstMessage.unsent;

  const sendFirstMessage = (): void => {
    const visit = activeVisit.current;
    sendHeldFirstMessage(
      info.threadId,
      client,
      state?.events.length ?? 0,
      (settle) => {
        const refocus = visit === activeVisit.current && focusStillWithFirstMessage();
        settle();
        recordOnboardingUsedAgents();
        followAgentOnSend(visit);
        scrollApiRef.current?.scrollToEnd();
        if (refocus) focusAfterFirstMessage();
      },
      claimQuestion(),
    );
  };

  const keepRemovedPageOutOf = ({ threadId }: ThreadInfo): void =>
    saveRemovedOpenFile(threadDraftPlace(threadId, draftBrain), removedOpenFilePath);

  const sendFirstMessageInNewChat = (): void => {
    sendHeldFirstMessageInNewChat(
      info,
      client,
      (request) =>
        launchChat({
          ...request,
          owner: { brain: draftBrain, client },
          onCreated: keepRemovedPageOutOf,
        }),
      state?.events.length ?? 0,
      claimQuestion(),
    );
  };

  const discardFirstMessage = (): void => {
    const refocus = focusStillWithFirstMessage();
    settleQuestion();
    dropFirstMessage(info.threadId);
    if (refocus) focusAfterFirstMessage();
  };

  const resendMessage = async (
    text: string,
    target: ResendTarget,
    attachments: readonly AttachmentPart[],
    shownAs?: string,
  ): Promise<boolean> => {
    const supportsCommentRequests = attachments.some(isCommentRequestAttachment)
      ? client.getSupportsCommentRequests()
      : undefined;
    const message = outgoingMessage(
      text,
      attachments,
      supportsCommentRequests === undefined ? undefined : { supportsCommentRequests },
    );
    const visibleAs = message.shownAs ?? shownAs;
    if (target.kind === 'this-thread') {
      return sendText(
        activeVisit.current,
        message.text,
        null,
        message.attachments,
        visibleAs === undefined ? undefined : { shownAs: visibleAs },
      );
    }
    const launched = await launchChat({
      owner: { brain: draftBrain, client },
      agent: { source: target.agent.source, id: target.agent.id },
      agentName: target.agent.name,
      entryPoint: 'thread-view',
      prompt: message.text,
      ...(visibleAs === undefined ? {} : { titleHint: visibleAs }),
      attachments: message.attachments,
    });
    return launched.kind === 'started';
  };

  const resendUnsentQuestion =
    (question: UserMessage): typeof resendMessage =>
    async (text, target, parts) => {
      const newChatWith = target.kind === 'new-thread' ? target.agent : undefined;
      const message = { ...amendedFirstMessage(question, text), attachments: parts };
      const offered = editableMessage(question.text, question.attachments);
      const asked = outgoingMessage(offered.text, offered.attachments);
      holdFirstMessage(info.threadId, message, {
        ...(newChatWith === undefined ? {} : { newChatWith }),
        edited: sentPayloadKey(text, parts) !== sentPayloadKey(asked.text, asked.attachments),
      });
      if (newChatWith !== undefined) sendFirstMessageInNewChat();
      else {
        sendFirstMessage();
        composerRef.current?.focusEnd();
      }
      return true;
    };

  const submitDraft = async (
    visit: ChatVisit | null,
    holdUntilReady: boolean,
    only?: readonly AttachmentPart[],
    exclude?: readonly AttachmentPart[],
  ): Promise<void> => {
    const record = (outcome: AgentSendOutcome): void =>
      recordAgentSend({ composer: 'thread', outcome, status, archived });
    if (uploadsPending && only === undefined) return record('uploads-pending');
    const text = only === undefined ? composerText() : '';
    const content = only === undefined ? composerRef.current?.getContent() : undefined;
    const excluded = exclude === undefined || exclude.length === 0 ? null : new Set(exclude);
    const selected =
      only === undefined
        ? excluded === null
          ? attachments.getAttachments()
          : attachments.getAttachments().filter((part) => !excluded.has(part))
        : attachments.stillSelectedOf(only);
    if (!(canPrompt || canQueue) && holdUntilReady) {
      const hasDraft = text !== '' || (content?.attachments.length ?? 0) > 0 || selected.length > 0;
      if (hasDraft) {
        heldSend.current = { kind: only === undefined ? 'draft' : 'parts', parts: selected, visit };
        sendComposer({ kind: 'send-held' });
      }
      return record(hasDraft ? 'held' : 'empty');
    }
    const doc = only === undefined ? JSON.stringify(composerRef.current?.getDoc()) : null;
    const draftKey = JSON.stringify([doc, selected.map(attachments.selectionOf)]);
    if (sendComposer({ kind: 'draft-submitted', draftKey, via: 'send' }) === null)
      return record('duplicate');
    const sent = only === undefined ? composerRef.current?.followSent() : undefined;
    sendingParts.current = selected;
    const stillHere = trackBrain();
    const operation = async (): Promise<AgentSendOutcome> => {
      const folderReading = attachments.folderReading();
      if (folderReading !== null) await folderReading;
      const ready =
        window.okDesktop?.chatAttachments === undefined &&
        window.okDesktop?.project?.checkTargetExists === undefined
          ? attachments.stillSelectedOf(selected)
          : await attachments.prepareToSend(selected);
      if (ready === null) return 'attachments-failed';
      if (!stillHere()) return 'not-sent';
      const parts = [...(content?.attachments ?? []), ...ready];
      if (!(canPrompt || canQueue)) return 'unavailable';
      if (text === '' && parts.length === 0) return 'empty';
      if (only === undefined) heldSend.current = null;
      sendComposer({ kind: 'draft-dispatched', draftKey });
      const supportsCommentRequests = parts.some(isCommentRequestAttachment)
        ? client.getSupportsCommentRequests()
        : undefined;
      const message = outgoingMessage(
        text,
        parts,
        supportsCommentRequests === undefined ? undefined : { supportsCommentRequests },
      );
      if (
        !(await sendText(
          visit,
          message.text,
          message.shownAs ?? message.text,
          withOpenFile(message.attachments, openFile),
          {
            ...(message.shownAs === undefined ? {} : { shownAs: message.shownAs }),
            payloadKey: sentPayloadKey(message.text, message.attachments, message.shownAs),
          },
        ))
      )
        return 'not-sent';
      recordOnboardingUsedAgents();
      if (only !== undefined) attachments.clearSent(only);
      else {
        attachments.clearSent(ready);
        clearSentDraft(draftKey, doc, sent);
      }
      return 'sent';
    };
    await operation()
      .then(record, (error: unknown) => {
        record('failed');
        throw error;
      })
      .finally(() => {
        sent?.stop();
        sendingParts.current = null;
        sendComposer({ kind: 'draft-settled', draftKey });
      });
  };

  const submit = (): Promise<void> => submitDraft(activeVisit.current, canHoldUntilReady);
  const sendHeldDraft = useEffectEvent((held: StagedSend | null) => {
    if (held?.kind === 'parts') {
      void submitDraft(held.visit, agentStarting, held.parts);
      return;
    }
    const reserved = stagedSends.flatMap((entry) => entry.parts);
    void submitDraft(
      held?.visit ?? null,
      agentStarting,
      undefined,
      reserved.length > 0 ? reserved : undefined,
    );
  });
  const sendRequestedDraft = useEffectEvent((request: StagedSend) => {
    void submitDraft(
      request.visit,
      agentStarting || awaitingSignIn,
      request.kind === 'parts' ? request.parts : undefined,
    );
  });
  const sendInFlight = composerSend.inFlight.some((entry) => entry.via === 'send');
  const heldUntilReady = composerSend.heldUntilReady;
  useEffect(() => {
    const [next] = stagedSends;
    if (next === undefined || sendInFlight || heldUntilReady) return;
    setStagedSends((queue) => queue.slice(1));
    sendRequestedDraft(next);
  }, [stagedSends, sendInFlight, heldUntilReady]);
  const movingToAnotherAgent =
    use(ThreadAgentChoiceContext)?.switchingThreads.has(info.threadId) === true;
  useEffect(() => {
    if (!heldUntilReady) {
      heldSend.current = null;
      return;
    }
    if (canPrompt || canQueue) {
      if (uploadsPending || movingToAnotherAgent) return;
      const held = heldSend.current;
      heldSend.current = null;
      sendComposer({ kind: 'hold-released' });
      sendHeldDraft(held);
    } else if (!detached && (archived || status === 'error' || status === 'exited')) {
      heldSend.current = null;
      sendComposer({ kind: 'hold-released' });
      recordAgentSend({ composer: 'thread', outcome: 'hold-dropped', status, archived });
    }
  }, [
    heldUntilReady,
    canPrompt,
    canQueue,
    archived,
    detached,
    status,
    uploadsPending,
    movingToAnotherAgent,
    sendComposer,
  ]);

  const retryThread = (): void => {
    const visit = activeVisit.current;
    const stillHere = trackBrain();
    const stranded =
      awaitingSignIn && model !== null && info.acpPreview !== 'v2'
        ? strandedMessageBeforeSignIn(model.items)
        : null;
    void retryAgent().then((restart) => {
      if (stranded === null || restart.info?.status !== 'ready' || !stillHere()) return;
      void sendText(
        visit,
        stranded.sentText ?? stranded.text,
        stranded.text,
        stranded.attachments,
        {
          ...(stranded.sentText === undefined ? {} : { shownAs: stranded.text }),
          resendOfSeq: stranded.seq,
        },
      );
    });
  };

  const retryAfterSignInTerminal = useEffectEvent(() => {
    if (status === 'auth_required') retryThread();
  });
  useEffect(
    () =>
      subscribeToSignInTerminalExits((threadId) => {
        if (threadId === info.threadId) retryAfterSignInTerminal();
      }),
    [info.threadId],
  );

  const authenticateThread = async (methodId: string): Promise<void> => {
    await client.authenticateThread(info.threadId, methodId);
  };

  const startFreshThread = (): void => {
    const starting = sendRecovery({ kind: 'new-chat-requested' });
    if (starting?.kind !== 'starting-new-chat') return;
    const undeliveredPrompt = starting.fallback?.prompt ?? null;
    const draftText = composerText();
    void launchChat({
      owner: { brain: draftBrain, client },
      agent: { source: info.agent.source, id: info.agent.id },
      agentName: info.agent.name,
      entryPoint: 'thread-view',
      ...(undeliveredPrompt === null && draftText !== ''
        ? { stageDraft: draftText }
        : { prompt: undeliveredPrompt }),
      onCreated: keepRemovedPageOutOf,
    }).then((launched) => {
      sendRecovery({ kind: 'new-chat-settled', started: launched.kind === 'started' });
    });
  };

  const runningAuthAction = runningRecoveryAction(recovery);
  const composerDisabled = archived ? runningAuthAction !== null : status === 'exited';
  const canQuoteReply =
    active &&
    !composerDisabled &&
    !heldUntilReady &&
    !stagedSends.some((send) => send.kind === 'draft');
  const answerPlan = (answer: PlanAnswer, text: string): void => {
    if (sendTurnRequest({ kind: 'plan-answered', answer, turn: currentTurn }) === null) return;
    void sendText(activeVisit.current, text).then((accepted) => {
      if (!accepted) sendTurnRequest({ kind: 'plan-answer-not-sent' });
    });
  };
  const authActionAnnouncement = (kind: ThreadAuthActionKind): string => {
    switch (kind) {
      case 'resume':
        return t`Resuming the chat`;
      case 'retry':
        return t`Retrying`;
      case 'new-chat':
        return t`Starting ${agentName}…`;
      case 'terminal-sign-in':
        return '';
      default: {
        const exhaustive: never = kind;
        void exhaustive;
        return '';
      }
    }
  };
  const runAuthAction = (kind: ThreadAuthActionKind, terminalMethod?: ThreadAuthMethod): void => {
    switch (kind) {
      case 'resume':
        void resumeThreadNow();
        return;
      case 'retry':
        retryThread();
        return;
      case 'new-chat':
        startFreshThread();
        return;
      case 'terminal-sign-in':
        if (terminalMethod === undefined) {
          if (terminalCli != null)
            requestTerminalLaunch('', terminalCli, { signInThreadId: info.threadId });
        } else {
          void client
            .terminalAuthLaunch(info.threadId, terminalMethod.id)
            .then((launch) => {
              requestTerminalCommandLaunch({
                label: terminalMethod.name,
                command: launch,
                signInThreadId: info.threadId,
              });
            })
            .catch((err: unknown) => {
              toast.show({
                title: t`Sign-in failed: ${describeFailure(err, agentName)}`,
                tone: 'error',
              });
            });
        }
        return;
      default: {
        const exhaustive: never = kind;
        void exhaustive;
      }
    }
  };

  const [tally] = useState(() => {
    const tallies = new WeakMap<RenderedToolCall, ReturnType<typeof stepTallyOf>>();
    return (call: RenderedToolCall) => {
      let result = tallies.get(call);
      if (!result) {
        result = stepTallyOf(call);
        tallies.set(call, result);
      }
      return result;
    };
  });
  const foldedEntries =
    model === null
      ? []
      : model.items.flatMap((item, modelIndex) => {
          if (item.kind === 'notice' && item.superseded === true) return [];
          if (!isUnsentQuestion(item)) return [{ item, modelIndex }];
          if (firstMessage.held !== null) return [];
          const itemId = transcriptItemId(item, modelIndex);
          const changedHere = chosenOpen.get(itemId)?.edit === true && editDrafts.has(itemId);
          return questionIsUnsent || changedHere ? [{ item, modelIndex }] : [];
        });
  const visibleEntries = foldedEntries.filter(
    (entry) =>
      !revertedModelIndices.has(entry.modelIndex) &&
      !(
        entry.item.kind === 'permission' &&
        entry.item.mergedIntoToolCall &&
        entry.item.resolved !== null
      ),
  );
  const visibleItems = visibleEntries.map((entry) => entry.item);
  const toolsLive = !archived && !cancelPending;
  const shownEntries = visibleEntries.map((entry) =>
    !toolsLive && entry.item.kind === 'tool_call' && isUnfinishedToolStatus(entry.item.status)
      ? { ...entry, item: { ...entry.item, status: 'stopped' as const } }
      : entry,
  );
  const segments =
    model === null
      ? []
      : transcriptSegments(
          shownEntries,
          model.turns,
          revertedModelIndices,
          tally,
          model.supersededAttemptEnds,
        );
  const joinedChoices = segments
    .flatMap((segment) => segmentRows(segment))
    .flatMap((row) => {
      if (row.kind !== 'steps') return [];
      const choice = runChoice(row.run);
      if (choice === null) return [];
      return row.run.steps
        .map((step) => transcriptItemId(step.item, step.modelIndex))
        .filter((id) => !runChoices.has(id))
        .map((id) => [id, choice] as const);
    });
  if (joinedChoices.length > 0) setRunChoices(new Map([...runChoices, ...joinedChoices]));
  const foldedTurns: ReadonlySet<number> = new Set(
    segments.flatMap((segment) =>
      segment.end !== null &&
      foldedRows(segment).length > 0 &&
      !unfoldedTurns.has(segment.end.turnIndex)
        ? [segment.end.turnIndex]
        : [],
    ),
  );
  useLayoutEffect(() => {
    const focused = focusedStepRef.current;
    if (focused === null || focused.element.isConnected) return;
    focusedStepRef.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const holder = segments
      .flatMap((segment) => segmentRows(segment))
      .find(
        (row) =>
          row.kind === 'steps' &&
          row.run.steps.some(
            (step) => transcriptItemId(step.item, step.modelIndex) === focused.row,
          ),
      );
    const rowKey = holder === undefined ? focused.row : segmentRowKey(holder);
    const end =
      segments.find(
        (segment) =>
          segment.end !== null && foldedRows(segment).some((row) => segmentRowKey(row) === rowKey),
      )?.end ?? null;
    const successor =
      end !== null && foldedTurns.has(end.turnIndex)
        ? turnEndToggles.current.get(end.turnIndex)
        : (runToggles.current.get(rowKey) ??
          transcriptViewport.current
            ?.querySelector(`[data-turn-step="${CSS.escape(rowKey)}"]`)
            ?.querySelector<HTMLElement>('button, [tabindex]'));
    successor?.focus({ preventScroll: true });
  });
  useEffect(() => {
    let drawn: Element | null = null;
    const drawSelectionStart = (): void => {
      const start = document.getSelection()?.anchorNode;
      const element = start instanceof Element ? start : start?.parentElement;
      const row = element?.closest('[data-turn-step]') ?? null;
      if (row === drawn) return;
      drawn?.removeAttribute('data-selection-start');
      row?.setAttribute('data-selection-start', '');
      drawn = row;
    };
    document.addEventListener('selectionchange', drawSelectionStart);
    return () => {
      document.removeEventListener('selectionchange', drawSelectionStart);
      drawn?.removeAttribute('data-selection-start');
    };
  }, []);
  const noteTranscriptFocus = (target: Element): void => {
    const row = target.closest('[data-turn-step]')?.getAttribute('data-turn-step') ?? null;
    focusedStepRef.current = row === null ? null : { element: target, row };
  };
  const noteTranscriptBlur = (left: Element): void => {
    queueMicrotask(() => {
      if (focusedStepRef.current?.element === left && left.isConnected && document.hasFocus()) {
        focusedStepRef.current = null;
      }
    });
  };
  let retryNoticeIndex = -1;
  if (canRetry) {
    for (let index = visibleItems.length - 1; index >= 0; index -= 1) {
      const item = visibleItems[index];
      if (item?.kind === 'notice' && item.failure !== null && isRetryableFailure(item.failure)) {
        retryNoticeIndex = index;
        break;
      }
    }
  }
  const authHistoryOffer = threadAuthHistoryOffer(agentName);
  const authOffer: ThreadAuthOfferWithoutSignIn = threadAuthOfferWithoutSignInMethods({
    archived,
    resumable,
    status,
    agent: info.agent,
    terminalCli,
  });
  const authOfferNoticeIndex =
    authOffer.actionLabel === null ? -1 : latestOfferNoticeIndex(visibleItems, authOffer.kind);
  let restoreNoticeIndex = -1;
  if (!archived && status !== 'exited') {
    for (let index = visibleItems.length - 1; index >= 0; index -= 1) {
      const item = visibleItems[index];
      if (item?.kind !== 'notice') continue;
      const reason = item.failure?.reason;
      if (reason === 'prompt' || (reason === 'auth-required' && canPrompt)) {
        restoreNoticeIndex = index;
        break;
      }
    }
  }
  const restoreFailedPromptToComposer = (visibleNoticeIndex: number): void => {
    const notice = visibleEntries[visibleNoticeIndex];
    if (notice?.item.kind !== 'notice' || model === null) return;
    const noticeModelIndex = notice.modelIndex;
    const seq = notice.item.shownUserMessageSeq;
    for (let index = noticeModelIndex - 1; index >= 0; index -= 1) {
      const item = model.items[index];
      if (item?.kind === 'message' && item.role === 'user') {
        if (seq !== undefined && item.seq !== seq) continue;
        const restored = editableMessage(item.text, item.attachments);
        attachments.appendParts(restored.attachments.filter(isChosenAttachment));
        if (restored.text !== '') {
          composerRef.current?.appendText(restored.text);
          scrollApiRef.current?.scrollToEnd();
        }
        composerRef.current?.focusEnd();
        setRevertedModelIndices((prev) => {
          const next = new Set(prev);
          next.add(index);
          next.add(noticeModelIndex);
          return next;
        });
        return;
      }
    }
  };

  const replayPending = state === null || state.lastSeq < state.replayThroughSeq;
  const canAnswerRequests = !archived && status !== 'exited' && status !== 'error';
  const turnCopies = agentTurnCopies(
    visibleItems,
    archived && !replayPending ? undefined : model?.openTurn,
  );
  let lastUserTurnIndex = -1;
  for (let index = visibleItems.length - 1; index >= 0; index -= 1) {
    const item = visibleItems[index];
    if (item?.kind === 'message' && item.role === 'user') {
      lastUserTurnIndex = index;
      break;
    }
  }

  const unsentIndex = visibleItems.findIndex(isUnsentQuestion);

  const renderThreadItem = (
    rendered: ThreadRenderModel,
    { item, modelIndex, index }: TranscriptEntry,
    inToolRun: boolean,
  ): ReactNode => {
    const itemId = transcriptItemId(item, modelIndex);
    return (
      <ThreadItem
        cloudPageFilenames={cloudPageFilenames}
        item={item}
        threadId={info.threadId}
        agent={info.agent}
        actionable={canAnswerRequests}
        onAnswered={() => {
          if (!lastInputWasTouch()) composerRef.current?.focus();
        }}
        onTrustAsked={setAskedTrust}
        displayed={active}
        streaming={turnActive && index === visibleItems.length - 1}
        turnCopy={turnCopies.get(index)}
        terminals={rendered.terminals}
        permissionsByToolCall={rendered.permissionsByToolCall}
        span={
          item.kind === 'tool_call'
            ? rendered.toolCallSpans[item.toolCallId]
            : rendered.thoughtSpans[modelIndex]
        }
        inToolRun={inToolRun}
        itemId={itemId}
        chosen={chosenOpen.get(itemId)}
        setChosenOpen={setChosenOpen}
        editDrafts={editDrafts}
        transcriptViewport={transcriptViewport}
        scrollApiRef={scrollApiRef}
        showRetry={index === retryNoticeIndex}
        onRetry={retryThread}
        showRestore={index === restoreNoticeIndex}
        onRestore={() => restoreFailedPromptToComposer(index)}
        authOffer={index === authOfferNoticeIndex ? authOffer : authHistoryOffer}
        onAuthAction={runAuthAction}
        runningAuthAction={runningAuthAction}
        onResend={isUnsentQuestion(item) ? resendUnsentQuestion(item) : resendMessage}
        canSendHere={(canPrompt || canQueue) && !(archived && isUnsentQuestion(item))}
        isLatestUserTurn={index === lastUserTurnIndex}
        unsentNote={unsentNote}
      />
    );
  };

  const renderSegmentRow = (
    rendered: ThreadRenderModel,
    row: SegmentRow<StepKind>,
    place: 'own' | 'turn' | 'fold',
  ): ReactNode => {
    const key = segmentRowKey(row);
    const run = row.kind === 'steps' && row.run.steps.length > 1 ? row.run : null;
    const entry = row.kind === 'entry' ? row.entry : row.run.steps[0];
    const toolCall = run === null ? entry.item.kind === 'tool_call' : run.summary.toolCalls > 0;
    const shared = {
      'data-tool-call': toolCall ? '' : undefined,
      'data-turn-step': key,
    };
    let content: ReactNode;
    if (run === null) {
      content = renderThreadItem(rendered, entry, false);
    } else {
      const lastStep = run.steps[run.steps.length - 1];
      content = (
        <StepRunRow
          ref={(node) => {
            if (node === null) return;
            runToggles.current.set(run.id, node);
            return () => {
              runToggles.current.delete(run.id);
            };
          }}
          run={run}
          thoughtMs={thoughtRunMs(run, rendered.thoughtSpans)}
          streaming={turnActive && lastStep.index === visibleItems.length - 1}
          expanded={runExpanded(run)}
          onToggle={() => toggleRun(run)}
        >
          {run.steps.map((step) => (
            <Fragment key={transcriptItemId(step.item, step.modelIndex)}>
              {renderThreadItem(rendered, step, true)}
            </Fragment>
          ))}
        </StepRunRow>
      );
    }
    // STOP: keep auto and the transition together. Without the transition, a click can crash the renderer. See "Paint locks" in editor/README.md.
    const sizing = cn(
      'flex min-w-0 flex-col',
      place === 'fold'
        ? '[content-visibility:visible]'
        : '[contain-intrinsic-size:auto_10rem] [content-visibility:auto] [transition:content-visibility_0s_32ms_allow-discrete] focus-within:[content-visibility:visible] data-selection-start:[content-visibility:visible]',
    );
    if (place !== 'own') {
      return (
        <div key={key} className={sizing} {...shared}>
          {content}
        </div>
      );
    }
    return (
      <MessageScrollerItem
        key={key}
        messageId={key}
        className={sizing}
        scrollAnchor={entry.item.kind === 'message' && entry.item.role === 'user'}
        {...shared}
      >
        {content}
      </MessageScrollerItem>
    );
  };

  const workingRow = (
    <Fragment key="working">
      {status === 'awaiting_permission' ? (
        <div
          className="flex items-center gap-2 px-1 py-1 text-muted-foreground text-sm shimmer shimmer-color-foreground"
          data-testid="agent-thread-awaiting-permission"
        >
          <span>{t`Waiting for your answer`}</span>
        </div>
      ) : (
        <WorkingAvatar
          status={working.text}
          statusVerbatim={working.verbatim}
          detail={working.preview}
          className="px-1 py-1"
          testId="agent-thread-working"
        >
          {lastTurn !== undefined && lastTurn.outcome === undefined ? (
            <TurnElapsed key={lastTurn.startedAt} startedAt={lastTurn.startedAt} />
          ) : null}
        </WorkingAvatar>
      )}
    </Fragment>
  );

  const renderTurn = (turnIndex: number, children: ReactNode, part = 0): ReactNode => (
    <MessageScrollerItem
      key={turnPartId(turnIndex, part)}
      messageId={turnPartId(turnIndex, part)}
      className="flex flex-col gap-4 [content-visibility:visible] [&>[data-tool-call]+[data-tool-call]]:-mt-1"
      data-testid="agent-thread-turn"
    >
      {children}
    </MessageScrollerItem>
  );

  const resumeFailure =
    recovery.kind === 'resume-failed'
      ? recovery.failure
      : recovery.kind === 'starting-new-chat'
        ? recovery.fallback
        : null;
  const resumeFailureMessage = !archived
    ? ''
    : !resumable
      ? t`${agentName} can't pick this chat back up. The transcript is kept, so start a new chat to continue.`
      : resumeFailure !== null
        ? t`Couldn't resume this chat: ${resumeFailure.message}`
        : '';

  const newChatOfferInTranscript = authOffer.kind === 'new-chat' && authOfferNoticeIndex !== -1;
  const crashExit = archived || startOutcome === 'failed' ? null : latestCrashExit(visibleItems);
  const crashHeadline = t`${agentName} stopped unexpectedly.`;
  const crashAnnouncement = crashExit === null ? '' : `${crashHeadline} ${exitSummary(crashExit)}`;
  const failureMessage =
    resumeFailureMessage || crashAnnouncement || (startOutcome === 'failed' && startStatusMessage);
  const [askedTrust, setAskedTrust] = useState<string | null>(null);

  const items = visibleItems;
  const mentionRecency: MentionRecency = {
    currentPath: activePath,
    recentPaths: threadAttachmentPaths(items),
  };
  const signInNoticeIndex = awaitingSignIn && !archived ? latestSignInNoticeIndex(items) : -1;
  const signInNotice = signInNoticeIndex === -1 ? undefined : items[signInNoticeIndex];
  const authPrompt: ThreadFailureDetail | null =
    signInNotice?.kind === 'notice' ? signInNotice.failure : null;
  const signInOffer =
    authPrompt === null
      ? null
      : threadAuthOffer({
          authMethods: authPrompt.authMethods ?? [],
          agent: info.agent,
          terminalCli,
          terminalAvailable,
        });
  const progress =
    runningAuthAction !== null
      ? authActionAnnouncement(runningAuthAction)
      : signingIn
        ? t`Signing in to ${agentName}`
        : failureMessage || startStatusMessage;
  useChatSpeech({
    root: rootRef,
    state,
    model,
    agentName,
    segments,
    info,
    canAnswerRequests,
    progress,
    failed: progress === failureMessage,
    recovery: recovery.kind,
    askedTrust,
    signIn:
      status === 'auth_required' && signInOffer !== null
        ? { notice: signInNotice, headline: signInOffer.headline }
        : null,
  });
  const fallbackNotice =
    info.acpPreview === 'v1'
      ? t`ACP v2 isn't available for ${agentName}. This chat uses ACP v1.`
      : null;
  const switchesInPlace =
    !archived &&
    model !== null &&
    !threadHasUserMessage(model) &&
    lastUserTurnIndex === -1 &&
    firstMessage.held === null &&
    (info.queue ?? []).length === 0;

  return (
    <MentionRecencyContext value={mentionRecency}>
      <ImagePreviewContext.Provider value={setImagePreview}>
        <ImagePreviewDialog
          preview={imagePreview}
          onOpenChange={(open) => !open && setImagePreview(null)}
        />
        <div
          {...(rendersRoot ? { ...dropTarget, ref: rootRef, 'data-agent-thread-root': '' } : {})}
          className={cn(
            'flex min-h-0 flex-1 flex-col text-(--ok-agent-thread-text)',
            rendersRoot && 'relative',
          )}
          style={{ '--ok-chat-column': CHAT_WIDTHS[chatWidth].maxWidth } as CSSProperties}
          data-thread-recovery-state={recovery.kind}
          data-thread-turn-request-state={turnRequest.kind}
          data-composer-send-state={composerSendLabel(composerSend)}
        >
          <DocPathResolverContext value={docPathResolver}>
            <ThreadHeader info={info} followFile={followFile} onToggleFollow={toggleFollow} />
            {model?.markdownPlan ? (
              <div
                className={cn(CHAT_COLUMN_CLASS, 'max-h-40 overflow-auto px-4 py-2')}
                data-testid="agent-markdown-plan"
              >
                <AgentMarkdown text={model.markdownPlan} />
              </div>
            ) : null}
            {model !== null && model.plan.length > 0 ? (
              <div className={CHAT_COLUMN_CLASS}>
                <PlanChecklist
                  plan={model.plan}
                  focusAnswer={
                    turnRequest.kind === 'plan-answer-unsent' ? turnRequest.answer : null
                  }
                  approval={
                    canPrompt &&
                    !archived &&
                    !model.planOutlivedAgent &&
                    recovery.kind !== 'retrying' &&
                    turnRequest.kind !== 'answering-plan'
                      ? {
                          onApprove: () =>
                            answerPlan('approve', 'Approve. Please proceed with the plan.'),
                          onAskChanges: () => {
                            const prefix = t`In the plan above, please `;
                            const composer = composerRef.current;
                            if (
                              composer !== null &&
                              !composer.getContent().instruction.endsWith(prefix)
                            ) {
                              composer.appendText(prefix);
                            }
                            composer?.focusEnd();
                          },
                          onReject: () =>
                            answerPlan(
                              'reject',
                              'Reject. Please stop and do not proceed with this plan.',
                            ),
                        }
                      : undefined
                  }
                />
              </div>
            ) : null}
            {authPrompt !== null || model === null || visibleItems.length === 0 ? (
              <div
                className={cn(
                  'flex min-h-0 flex-1 flex-col overflow-y-auto py-2 subtle-scrollbar scroll-fade-mask',
                  unsentFirstMessage !== null && 'min-h-20',
                )}
                data-testid="agent-thread-transcript"
              >
                <div className={cn(CHAT_COLUMN_CLASS, 'flex-1 px-5')}>
                  {authPrompt !== null && signInOffer !== null ? (
                    <div className="flex min-h-full flex-col items-center justify-center">
                      {model === null || unsentIndex === -1 ? null : (
                        <div className="w-full">
                          {renderThreadItem(
                            model,
                            { ...visibleEntries[unsentIndex], index: unsentIndex },
                            false,
                          )}
                        </div>
                      )}
                      <ThreadAuthPrompt
                        failure={authPrompt}
                        offer={signInOffer}
                        agent={info.agent}
                        agentName={agentName}
                        signingIn={signingIn}
                        signInOutput={info.signInOutput}
                        showRetry={canRetry}
                        onRetry={retryThread}
                        onAuthAction={runAuthAction}
                        runningAuthAction={runningAuthAction}
                        onAuthenticate={authenticateThread}
                      />
                    </div>
                  ) : (
                    <ThreadEmptyState
                      status={status}
                      displayedStartStatus={displayedStartStatus}
                      justSettled={startOutcome === 'ready'}
                      archived={archived}
                      replayPending={replayPending}
                      agent={info.agent}
                      authOffer={authOffer}
                      onAuthAction={runAuthAction}
                      runningAuthAction={runningAuthAction}
                    />
                  )}
                </div>
              </div>
            ) : (
              <MessageScrollerProvider autoScroll defaultScrollPosition="last-anchor">
                <ScrollToEndBridge apiRef={scrollApiRef} />
                <MessageScroller
                  className={cn('min-h-0 flex-1', unsentFirstMessage !== null && 'min-h-20')}
                >
                  <MessageScrollerViewport
                    ref={transcriptViewport}
                    aria-label={t`Agent transcript`}
                    className="pt-6 pb-4 subtle-scrollbar scroll-fade-mask"
                    data-testid="agent-thread-transcript"
                  >
                    <MessageScrollerContent
                      aria-live="off"
                      className={cn(
                        CHAT_COLUMN_CLASS,
                        'gap-4 px-5 [&>[data-tool-call]+[data-tool-call]]:-mt-1',
                      )}
                      onFocus={(event) => noteTranscriptFocus(event.target)}
                      onBlur={(event) => noteTranscriptBlur(event.target)}
                    >
                      {[
                        ...segments.flatMap((segment, index) => {
                          const lead = segment.lead.map((row) =>
                            renderSegmentRow(model, row, 'own'),
                          );
                          if (segment.end === null) {
                            const live = turnActive && index === segments.length - 1;
                            if (!live) {
                              return [
                                ...lead,
                                ...segment.rest.map((row) => renderSegmentRow(model, row, 'own')),
                              ];
                            }
                            const liveTurn = model.turns.length - 1;
                            const [before, steers] = splitAtSteers(segment.rest);
                            return [
                              ...lead,
                              ...(steers.length === 0
                                ? []
                                : [
                                    renderTurn(
                                      liveTurn,
                                      before.map((row) => renderSegmentRow(model, row, 'turn')),
                                    ),
                                  ]),
                              ...steers.flatMap(({ steer, work }, at) => [
                                renderSegmentRow(model, steer, 'own'),
                                ...(at < steers.length - 1
                                  ? work.length === 0
                                    ? []
                                    : [
                                        renderTurn(
                                          liveTurn,
                                          work.map((row) => renderSegmentRow(model, row, 'turn')),
                                          at + 1,
                                        ),
                                      ]
                                  : []),
                              ]),
                              renderTurn(
                                liveTurn,
                                [
                                  ...(steers.at(-1)?.work ?? before).map((row) =>
                                    renderSegmentRow(model, row, 'turn'),
                                  ),
                                  workingRow,
                                ],
                                steers.length,
                              ),
                            ];
                          }
                          const { turn, turnIndex } = segment.end;
                          const reply = segment.reply.map((row) =>
                            renderSegmentRow(model, row, 'turn'),
                          );
                          const hasSteps = segment.work.length > 0 || segment.steers.length > 0;
                          const endLine = (
                            <TurnDetails
                              key="turn-end"
                              value={segment.work.map((row) =>
                                renderSegmentRow(model, row, 'fold'),
                              )}
                            >
                              <FinishedTurn
                                turn={turn}
                                turnIndex={turnIndex}
                                failed={segment.failed}
                                attempted={
                                  hasSteps
                                    ? unapprovedCommands(
                                        foldedRows(segment),
                                        model.permissionsByToolCall,
                                        tally,
                                      )
                                    : null
                                }
                                open={hasSteps ? !foldedTurns.has(turnIndex) : null}
                                turnEndToggles={turnEndToggles}
                                transcriptViewport={transcriptViewport}
                                scrollApiRef={scrollApiRef}
                                setUnfoldedTurns={setUnfoldedTurns}
                              />
                            </TurnDetails>
                          );
                          if (!hasSteps) {
                            return [...lead, renderTurn(turnIndex, [...reply, endLine])];
                          }
                          const after = [
                            ...segment.waiting.map((row) => renderSegmentRow(model, row, 'turn')),
                            ...reply,
                          ];
                          return [
                            ...lead,
                            renderTurn(turnIndex, [
                              endLine,
                              ...(segment.steers.length === 0 ? after : []),
                            ]),
                            ...segment.steers.flatMap(({ steer, work }, at) => {
                              const last = at === segment.steers.length - 1;
                              const shown = [
                                ...(foldedTurns.has(turnIndex) || work.length === 0
                                  ? []
                                  : [
                                      <TurnSteps key="turn-steps">
                                        {work.map((row) => renderSegmentRow(model, row, 'fold'))}
                                      </TurnSteps>,
                                    ]),
                                ...(last ? after : []),
                              ];
                              return [
                                renderSegmentRow(model, steer, 'own'),
                                ...(shown.length === 0
                                  ? []
                                  : [renderTurn(turnIndex, shown, at + 1)]),
                              ];
                            }),
                          ];
                        }),
                        ...(turnActive && segments.at(-1)?.end !== null
                          ? [renderTurn(model.turns.length - 1, workingRow)]
                          : []),
                      ]}
                      {!turnActive && (status === 'installing' || status === 'spawning') ? (
                        <div
                          className="flex items-center gap-2 px-1 py-1 text-muted-foreground text-sm"
                          data-testid="agent-thread-starting"
                        >
                          <Spinner className="size-3.5" aria-hidden="true" />
                          <span className="shimmer shimmer-color-foreground">
                            {startStatusMessage}
                          </span>
                        </div>
                      ) : null}
                    </MessageScrollerContent>
                  </MessageScrollerViewport>
                  <MessageScrollerButton direction="end" />
                </MessageScroller>
                {canQuoteReply ? (
                  <ReplySelectionAction
                    key={info.threadId}
                    rootRef={rootRef}
                    composerRef={composerRef}
                  />
                ) : null}
              </MessageScrollerProvider>
            )}
            <div className={cn(CHAT_COLUMN_CLASS, 'flex min-h-0 flex-col')}>
              <div role="status" aria-live="polite" data-testid="agent-thread-drop-notice">
                {sendError !== null ? (
                  <div
                    key={`send-error-${composerSend.failures}`}
                    role="alert"
                    className="chat-composer-notice border-destructive/30 bg-destructive/5 text-destructive"
                  >
                    {sendError}
                  </div>
                ) : null}
                {dropNotice !== null ? (
                  <div key={dropNotice.id} className="chat-composer-info">
                    {dropNotice.text}
                  </div>
                ) : uploadsPending ? (
                  <p className="sr-only">
                    <Plural
                      value={pendingUploads.length}
                      one="Uploading # attachment"
                      other="Uploading # attachments"
                    />
                  </p>
                ) : null}
              </div>
              <ThreadSavedLogNotice issue={info.savedLog} />
              <div
                aria-live="polite"
                aria-atomic="false"
                className="max-h-24 shrink overflow-y-auto"
              >
                {!archived &&
                  state?.liveNotices?.map(({ severity, text }) => (
                    <div key={severity + ':' + text} className="chat-composer-inset">
                      <AgentNoticeCard
                        item={{ kind: 'agent_notice', source: 'agent', severity, text, seq: 0 }}
                      />
                    </div>
                  ))}
              </div>
              <div role="status" aria-live="polite">
                {fallbackNotice &&
                  !archived &&
                  !replayPending &&
                  model !== null &&
                  (!threadHasUserMessage(model) ||
                    (info.acpPreviewDefault &&
                      state?.events.findLast((event) => event.kind === 'user_message')
                        ?.beforeReady)) && (
                    <div
                      className="flex items-start gap-2 chat-composer-info"
                      data-testid="agent-thread-preview-fallback"
                    >
                      <Info
                        aria-hidden="true"
                        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                      />
                      <span>{fallbackNotice}</span>
                    </div>
                  )}
              </div>
              <StaleSettingsNotice info={info} />
              {info.steer !== undefined && !archived ? (
                <div
                  className="flex items-center gap-2 chat-composer-info"
                  data-testid="agent-thread-steer-pending"
                >
                  <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="max-w-2/3">{t`Steering — waiting for the current run to stop…`}</span>
                  <span className="min-w-0 flex-1 truncate text-foreground/80">
                    <WaitingMessageLabel message={info.steer} />
                  </span>
                </div>
              ) : null}
              <div role="status" aria-live="polite" data-testid="agent-thread-send-held-region">
                {composerSend.heldUntilReady ? (
                  <div
                    className="flex items-center gap-2 chat-composer-info"
                    data-testid="agent-thread-send-held"
                  >
                    <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="flex-1">{t`Sends when ${agentName} is ready`}</span>
                    <Button
                      ref={keepDraftButton}
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-6 shrink-0 text-xs"
                      onClick={() => {
                        heldSend.current = null;
                        setStagedSends([]);
                        sendComposer({ kind: 'hold-released' });
                        recordAgentSend({
                          composer: 'thread',
                          outcome: 'hold-withdrawn',
                          status,
                          archived,
                        });
                        composerRef.current?.focus();
                      }}
                      data-testid="agent-thread-send-held-cancel"
                    >
                      {t`Keep as draft`}
                    </Button>
                  </div>
                ) : null}
              </div>
              <span
                className="sr-only"
                role="status"
                aria-live="polite"
                aria-atomic="true"
                data-testid="agent-thread-unsent-first-message-status"
              >
                {firstMessage.announcement}
              </span>
              <div
                ref={firstMessageRegionRef}
                className="min-h-0 overflow-y-auto subtle-scrollbar"
                data-testid="agent-thread-unsent-first-message-region"
              >
                {unsentFirstMessage !== null ? (
                  <UnsentFirstMessageBar
                    message={unsentFirstMessage.message}
                    headline={unsentFirstMessage.headline}
                    note={unsentFirstMessage.note}
                    offer={unsentFirstMessage.offer}
                    sending={unsentFirstMessage.sending}
                    problem={unsentFirstMessage.problem}
                    onSend={
                      unsentFirstMessage.offer === 'new-chat'
                        ? sendFirstMessageInNewChat
                        : sendFirstMessage
                    }
                    onDiscard={discardFirstMessage}
                  />
                ) : null}
              </div>
              <div role="status" aria-live="polite" data-testid="agent-thread-stop-unsent-region">
                {turnRequest.kind === 'stop-unsent' && turnActive ? (
                  <div
                    className="flex items-center gap-2 chat-composer-warning"
                    data-testid="agent-thread-stop-unsent"
                  >
                    <span className="flex-1">
                      {t`Couldn't reach ${agentName} to stop it. Check your connection, then try again.`}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="h-6 shrink-0 text-xs"
                      onClick={() => {
                        requestCancel();
                        if (currentTurnRequest().kind !== 'stop-unsent')
                          composerRef.current?.focus();
                      }}
                      data-testid="agent-thread-stop-retry"
                    >
                      {t`Try again`}
                    </Button>
                  </div>
                ) : null}
              </div>
              {cancelStalled && turnActive ? (
                <div
                  className="flex items-center gap-2 chat-composer-warning"
                  data-testid="agent-thread-cancel-stalled"
                >
                  <span className="flex-1">
                    {t`The agent isn't stopping. Force stop closes this chat and quits the agent.`}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="destructive"
                    className="h-6 text-xs"
                    onClick={() => client.closeThread(info.threadId)}
                    data-testid="agent-thread-force-stop"
                  >
                    {t`Force stop`}
                  </Button>
                </div>
              ) : null}
              {recovery.kind === 'retry-failed' && canRetry ? (
                <RetryFailedNotice
                  key={recovery.attempt}
                  agentName={agentName}
                  detail={recovery.detail}
                />
              ) : null}
              {resumeFailureMessage !== '' && !newChatOfferInTranscript ? (
                <div
                  className="flex flex-wrap items-center justify-end gap-2 chat-composer-warning"
                  data-testid="agent-thread-resume-failed"
                >
                  <span className="flex-auto">{resumeFailureMessage}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="h-auto min-h-6 max-w-full whitespace-normal text-xs"
                    disabled={runningAuthAction !== null}
                    aria-busy={runningAuthAction === 'new-chat'}
                    onClick={startFreshThread}
                    data-testid="agent-thread-resume-fallback-new"
                  >
                    {runningAuthAction === 'new-chat' ? (
                      <Spinner className="size-3" aria-hidden="true" />
                    ) : null}
                    <span>{t`New chat with ${agentName}`}</span>
                  </Button>
                </div>
              ) : null}
              {detached && restore !== null ? (
                <div className="flex flex-wrap items-center gap-2 chat-composer-notice">
                  <span>
                    <span role="status" data-testid="agent-thread-draft-recovery-status">
                      {retryingDraft ? t`Retrying…` : ''}
                    </span>
                    <span ref={restoreMessage} role="alert" tabIndex={-1}>
                      {retryingDraft ? '' : recoveryMessage(restore)}
                    </span>
                  </span>
                  {retryingDraft || recoveryRetryable(restore) ? (
                    <Button
                      ref={restoreButton}
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={retryingDraft}
                      focusableWhenDisabled
                      aria-busy={retryingDraft}
                      onClick={() => setRestore('retrying')}
                    >
                      {t`Try again`}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <ThreadComposer
                box={box}
                dropTarget={dropTarget}
                info={info}
                composerRef={composerRef}
                settingsTriggerRef={settingsTriggerRef}
                composerDisabled={composerDisabled}
                onComposerReady={() => {
                  flushStagedThreadDraft(info.threadId);
                  flushStagedThreadDraftContent(info.threadId);
                  restoreStoredDraft();
                }}
                onComposerContentChange={saveComposerDraftSoon}
                mentionRecency={mentionRecency}
                onSubmit={submit}
                submissionBusy={showSubmissionPending}
                canPrompt={canPrompt}
                canQueue={canQueue}
                canHoldUntilReady={canHoldUntilReady}
                turnActive={turnActive}
                cancelPending={cancelPending}
                onCancel={requestCancel}
                onSteer={requestSteer}
                status={status}
                archived={archived}
                runningAuthAction={runningAuthAction}
                usage={model?.tokenUsage ?? null}
                pendingAttachments={pendingAttachments}
                pendingUploads={pendingUploads}
                refusedAttachments={refusedAttachments}
                onRemoveRefused={removeRefused}
                imagesAccepted={info.promptCapabilities?.image}
                onIngestImageFiles={ingestFiles}
                onIngestAllFiles={ingestFiles}
                onRemovePendingAttachment={removePendingAttachment}
                openFile={openFile}
                onRemoveOpenFile={(path) => {
                  setRemovedOpenFilePath(path);
                  composerRef.current?.focus();
                }}
                agentRow={
                  <>
                    <AgentChoiceSub
                      threadId={info.threadId}
                      agent={info.agent}
                      inPlace={switchesInPlace}
                      uploading={uploadsPending}
                    />
                    {info.agent.version && (
                      <DropdownMenuGroup>
                        <DropdownMenuLabel className="font-normal text-muted-foreground">{t`${info.agent.name} version ${info.agent.version}`}</DropdownMenuLabel>
                      </DropdownMenuGroup>
                    )}
                    {fallbackNotice && (
                      <DropdownMenuGroup>
                        <DropdownMenuLabel className="whitespace-normal font-normal text-muted-foreground">
                          {fallbackNotice}
                        </DropdownMenuLabel>
                      </DropdownMenuGroup>
                    )}
                    {info.acpPreviewAvailable && !fallbackNotice && (
                      <DropdownMenuItem
                        data-testid="agent-thread-preview"
                        onClick={() => {
                          void launchChat({
                            owner: { brain: draftBrain, client },
                            agent: { source: info.agent.source, id: info.agent.id },
                            agentName: info.agent.name,
                            entryPoint: 'thread-view',
                            acpPreview: true,
                          });
                        }}
                      >
                        <span className="min-w-0 truncate">
                          <Trans>New chat</Trans> · {ACP_PREVIEW_LABEL}
                        </span>
                        <span className="ms-auto rounded bg-muted px-1.5 py-0.5 text-muted-foreground text-xs">
                          <Trans>Beta</Trans>
                        </span>
                      </DropdownMenuItem>
                    )}
                  </>
                }
              />
            </div>
            {dragActive ? <ChatPanelDropOverlay onDismiss={() => setDragActive(false)} /> : null}
          </DocPathResolverContext>
        </div>
      </ImagePreviewContext.Provider>
    </MentionRecencyContext>
  );
}

function PermissionPostureBadge({ info }: { info: ThreadInfo }): ReactNode {
  const { t } = useLingui();
  if (deriveAgentPosture(info.agent.id, info.modes) !== 'autonomous') return null;
  const label = t`${info.agent.name} acts without asking — OpenKnowledge can't add permission prompts for it`;
  const focusRing =
    'inline-flex rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50';
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a status indicator whose detail lives in its tooltip must be focusable or keyboard users can never surface it — same rationale as the tooltip-on-disabled-button span wrapper.
            tabIndex={0}
            role="img"
            aria-label={label}
            className={focusRing}
          />
        }
      >
        <span className="inline-flex shrink-0 text-warning" data-testid="agent-thread-posture">
          <ShieldAlert className="size-3.5" aria-hidden="true" />
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-64">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

const ACP_PREVIEW_LABEL = 'ACP v2';

function ThreadHeader({
  info,
  followFile,
  onToggleFollow,
}: {
  info: ThreadInfo;
  followFile: boolean;
  onToggleFollow: () => void;
}): ReactNode {
  const { t } = useLingui();
  return (
    <div className="flex items-center gap-2 px-3 pb-1.5 pt-0">
      <span
        className="min-w-0 truncate font-medium text-1sm"
        title={info.agent.version ? t`${info.agent.name} version ${info.agent.version}` : undefined}
      >
        {info.title}
      </span>
      {info.acpPreview === 'v2' && (
        <span
          className="shrink-0 text-muted-foreground text-xs tabular-nums"
          data-testid="agent-thread-protocol"
        >
          {ACP_PREVIEW_LABEL}
        </span>
      )}
      <div className="ms-auto flex shrink-0 items-center gap-1.5">
        <PermissionPostureBadge info={info} />
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className={cn(
                  'rounded-md',
                  followFile
                    ? 'bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary'
                    : 'text-muted-foreground',
                )}
                aria-pressed={followFile}
                aria-label={t`Follow the agent's edits`}
                onClick={onToggleFollow}
                data-testid="agent-thread-follow-toggle"
              />
            }
          >
            <MousePointer2
              className={cn('size-3.5', followFile && 'fill-current')}
              aria-hidden="true"
            />
          </TooltipTrigger>
          <TooltipContent side="bottom">{t`Follow the agent's edits`}</TooltipContent>
        </Tooltip>
      </div>
    </div>
  );
}

function AgentSettingsPopover({
  info,
  turnActive,
  agentRow,
  onReportProblem,
  triggerRef,
}: {
  info: ThreadInfo;
  turnActive: boolean;
  agentRow: ReactNode;
  onReportProblem?: () => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const { i18n, t } = useLingui();
  const agentLogo = (
    <RegisteredAgentIcon
      agentId={info.agent.id}
      iconUrl={info.agent.iconUrl}
      className="size-3.5"
    />
  );
  const client = useAgentThreadClient();
  const newChats = useNewChatSettings(info);
  const applyConfig = (option: SessionConfigOption, value: string | boolean): void => {
    newChats.pickedOption(option, value, client.setConfigOption(info.threadId, option.id, value));
  };
  const configOptions = (info.configOptions ?? []).filter(isShowableConfigOption);
  const modeSurface = deriveModeSurface(info);
  const showLegacyModes = modeSurface !== null && modeSurface.configId === null;
  const agentName = agentDisplayName(info.agent.name);
  if (configOptions.length === 0 && !showLegacyModes) {
    const headerSummary = agentName;
    const settled =
      info.status === 'ready' ||
      info.status === 'running' ||
      (info.status === 'awaiting_permission' && turnActive) ||
      info.status === 'exited';
    const reason = settled
      ? t`${info.agent.name} doesn't offer any settings to adjust`
      : t`${info.agent.name} hasn't reported its settings yet`;
    return (
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <ComposerSettingsTrigger
              ref={triggerRef}
              label={t`Agent settings — ${headerSummary}`}
              testId="agent-thread-settings"
              tone="muted"
              className="max-w-48 gap-1"
            />
          }
        >
          {agentLogo}
          <span className={cn('truncate', COMPOSER_SETTINGS_TONE_TEXT.muted)}>{t`Settings`}</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-60"
          data-bug-report-launcher=""
          data-testid="agent-thread-settings-popover"
        >
          {agentRow}
          <DropdownMenuGroup>
            <DropdownMenuLabel className="font-normal text-muted-foreground">
              {reason}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          {onReportProblem !== undefined ? <ReportProblemItem onSelect={onReportProblem} /> : null}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  const legacyModeName = showLegacyModes ? modeSurface.currentName : undefined;

  const {
    primary: primarySelect,
    effort: effortSelect,
    speed: speedOption,
  } = composerSettingsParts(configOptions);
  const triggerText =
    (primarySelect !== undefined
      ? selectOptionHeaderText(info.agent.id, primarySelect)
      : legacyModeName) || t`Settings`;
  const effortText =
    effortSelect !== undefined && effortSelect.currentValue !== AGENT_DEFAULT_VALUE
      ? selectOptionHeaderText(info.agent.id, effortSelect)
      : null;
  const speedText =
    speedOption === undefined
      ? null
      : speedHeaderText(info.agent.id, speedOption, speedOption.currentValue);
  const headerSummary = formatUnitList(
    [agentName, triggerText, speedText, effortText].filter((part): part is string => part !== null),
    i18n.locale,
  );
  const settingsLabel =
    info.archived === true
      ? t`Agent settings — ${headerSummary} — changes apply when you pick this conversation back up`
      : t`Agent settings — ${headerSummary}`;

  return (
    <DropdownMenu onOpenChange={readAgentCatalogOnOpen}>
      <DropdownMenuTrigger
        render={
          <ComposerSettingsTrigger
            ref={triggerRef}
            label={settingsLabel}
            testId="agent-thread-settings"
            className="min-w-0 max-w-sm shrink gap-1.5"
          />
        }
      >
        {agentLogo}
        <ComposerSettingsSummary
          primary={triggerText}
          speed={speedText}
          effort={effortText}
          testIdPrefix="agent-thread"
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-60"
        data-bug-report-launcher=""
        data-testid="agent-thread-settings-popover"
      >
        {info.archived === true ? (
          <DropdownMenuGroup>
            <DropdownMenuLabel
              className="font-normal text-muted-foreground"
              data-testid="agent-thread-settings-archived-hint"
            >
              {t`Applies when you pick this conversation back up`}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
        ) : null}
        {agentRow}
        <ConfigOptionRows
          agentId={info.agent.id}
          options={configOptions}
          legacyModes={showLegacyModes ? modeSurface : null}
          onSelectOption={applyConfig}
          onSelectMode={(modeId) => {
            newChats.pickedMode(modeId, client.setMode(info.threadId, modeId));
          }}
        />
        <NewChatSettingsItems info={info} settings={newChats} />
        {onReportProblem !== undefined ? <ReportProblemItem onSelect={onReportProblem} /> : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ReportProblemItem({ onSelect }: { onSelect: () => void }): ReactNode {
  const { t } = useLingui();
  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={onSelect} data-testid="agent-thread-report-problem">
        {t`Report a problem with this chat…`}
      </DropdownMenuItem>
    </>
  );
}

function ThreadTranscriptSkeleton(): ReactNode {
  const { t } = useLingui();
  const [announced, setAnnounced] = useState('');
  useEffect(() => {
    setAnnounced(t`Loading the chat`);
  }, [t]);
  return (
    <div className="flex flex-col gap-6 pt-2">
      <div aria-live="polite" className="sr-only" role="status">
        {announced}
      </div>
      <div aria-hidden="true" className="flex flex-col gap-6">
        <div className="flex justify-end">
          <Skeleton className="h-12 w-3/5 rounded-2xl rounded-ee-xs" />
        </div>
        <div className="flex flex-col gap-2">
          <Skeleton className="h-3.5 w-11/12" />
          <Skeleton className="h-3.5 w-4/5" />
          <Skeleton className="h-3.5 w-2/3" />
        </div>
        <div className="flex justify-end">
          <Skeleton className="h-8 w-2/5 rounded-2xl rounded-ee-xs" />
        </div>
        <div className="flex flex-col gap-2">
          <Skeleton className="h-3.5 w-5/6" />
          <Skeleton className="h-3.5 w-3/4" />
        </div>
      </div>
    </div>
  );
}

function ThreadAuthOfferButton({
  offer,
  describedBy,
  runningAuthAction,
  onAction,
}: {
  offer: ThreadAuthOfferWithoutSignIn;
  describedBy?: string;
  runningAuthAction: ThreadAuthActionKind | null;
  onAction: (kind: ThreadAuthActionKind) => void;
}): ReactNode {
  if (offer.actionLabel === null) return null;
  const busy = runningAuthAction === offer.kind;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-6 text-xs"
      disabled={runningAuthAction !== null}
      aria-busy={busy}
      aria-describedby={describedBy}
      onClick={() => onAction(offer.kind)}
      data-testid="agent-thread-auth-action"
      data-auth-offer-kind={offer.kind}
    >
      {busy ? <Spinner className="size-3" aria-hidden="true" /> : null}
      {offer.actionLabel}
    </Button>
  );
}

function ThreadEmptyState({
  status,
  displayedStartStatus,
  justSettled,
  archived,
  replayPending,
  agent,
  authOffer,
  onAuthAction,
  runningAuthAction,
}: {
  status: ThreadInfo['status'];
  displayedStartStatus: ThreadInfo['status'];
  justSettled: boolean;
  archived: boolean;
  replayPending: boolean;
  agent: ThreadInfo['agent'];
  authOffer: ThreadAuthOfferWithoutSignIn;
  onAuthAction: (kind: ThreadAuthActionKind) => void;
  runningAuthAction: ThreadAuthActionKind | null;
}): ReactNode {
  const { t } = useLingui();
  const agentName = agentDisplayName(agent.name);
  const guidanceId = useId();
  const [showSettle, setShowSettle] = useState(justSettled);
  const [previousJustSettled, setPreviousJustSettled] = useState(justSettled);
  if (previousJustSettled !== justSettled) {
    setPreviousJustSettled(justSettled);
    if (justSettled) setShowSettle(true);
  }

  if (archived) {
    return replayPending ? <ThreadTranscriptSkeleton /> : null;
  }

  if (status === 'ready') {
    return (
      <div className="flex h-full items-center justify-center px-6">
        <div
          className={cn('flex items-center gap-2.5', showSettle && 'animate-agent-ready-settle')}
          data-testid="agent-thread-ready"
          onAnimationEnd={(event) => {
            if (event.target === event.currentTarget) setShowSettle(false);
          }}
        >
          <RegisteredAgentIcon agentId={agent.id} iconUrl={agent.iconUrl} className="size-6" />
          <p className="text-foreground/70 text-center text-base">{t`What should we work on?`}</p>
        </div>
      </div>
    );
  }

  if (authOffer.actionLabel !== null) {
    const waitingOnSignIn = isSignInWaitingStatus(status);
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center"
        data-testid="agent-thread-auth-offer"
      >
        <RegisteredAgentIcon
          agentId={agent.id}
          iconUrl={agent.iconUrl}
          className={cn('size-12', !waitingOnSignIn && 'opacity-25 grayscale')}
        />
        <p id={guidanceId} className="text-muted-foreground text-sm wrap-anywhere">
          {authOffer.headline} {authOffer.guidance}
        </p>
        <ThreadAuthOfferButton
          offer={authOffer}
          describedBy={authOffer.guidance === undefined ? undefined : guidanceId}
          runningAuthAction={runningAuthAction}
          onAction={onAuthAction}
        />
      </div>
    );
  }

  const loadingMessage =
    displayedStartStatus === 'installing'
      ? t`Installing ${agentName}…`
      : displayedStartStatus === 'spawning'
        ? t`Starting ${agentName}…`
        : status === 'authenticating'
          ? t`Signing in to ${agentName}…`
          : t`Connecting to ${agentName}…`;
  return (
    <div
      className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center"
      data-testid="agent-thread-starting-empty-state"
    >
      <RegisteredAgentIcon
        agentId={agent.id}
        iconUrl={agent.iconUrl}
        className="size-8 animate-agent-mark-breathe opacity-25 grayscale motion-reduce:animate-none"
      />
      <p className="shimmer-subtle text-sm">{loadingMessage}</p>
    </div>
  );
}

function ScrollToEndBridge({
  apiRef,
}: {
  apiRef: RefObject<ReturnType<typeof useMessageScroller> | null>;
}): null {
  const api = useMessageScroller();
  useEffect(() => {
    apiRef.current = api;
    return () => {
      apiRef.current = null;
    };
  }, [api, apiRef]);
  return null;
}

const TurnDetails = createContext<ReactNode>(null);

function TurnWork(): ReactNode {
  return use(TurnDetails);
}

function FinishedTurn({
  turn,
  turnIndex,
  failed,
  attempted,
  open,
  turnEndToggles,
  transcriptViewport,
  scrollApiRef,
  setUnfoldedTurns,
}: {
  turn: EndedTurn;
  turnIndex: number;
  failed: number;
  attempted: string | null;
  open: boolean | null;
  turnEndToggles: RefObject<Map<number, HTMLButtonElement>>;
  transcriptViewport: RefObject<HTMLDivElement | null>;
  scrollApiRef: RefObject<ScrollApi | null>;
  setUnfoldedTurns: Dispatch<SetStateAction<ReadonlySet<number>>>;
}): ReactNode {
  if (open === null) return <TurnEndLine turn={turn} />;
  const toggleTurn = (): void => {
    holdStill(transcriptViewport, scrollApiRef, turnEndToggles.current.get(turnIndex) ?? null, () =>
      setUnfoldedTurns((previous) => withToggled(previous, turnIndex)),
    );
  };
  return (
    <TurnFold
      turn={turn}
      failed={failed}
      attempted={attempted}
      open={open}
      onToggle={toggleTurn}
      triggerRef={(node) => {
        if (node === null) return;
        turnEndToggles.current.set(turnIndex, node);
        return () => {
          turnEndToggles.current.delete(turnIndex);
        };
      }}
    >
      <TurnWork />
    </TurnFold>
  );
}

function ThreadItem({
  cloudPageFilenames,
  item,
  threadId,
  onAnswered,
  onTrustAsked,
  agent,
  actionable,
  displayed,
  streaming,
  turnCopy,
  terminals,
  permissionsByToolCall,
  span,
  inToolRun,
  itemId,
  chosen,
  setChosenOpen,
  editDrafts,
  transcriptViewport,
  scrollApiRef,
  showRetry,
  onRetry,
  showRestore,
  onRestore,
  authOffer,
  onAuthAction,
  runningAuthAction,
  onResend,
  canSendHere,
  isLatestUserTurn,
  unsentNote,
}: {
  cloudPageFilenames?: ListedPageFilenames;
  item: RenderedItem;
  threadId: string;
  onAnswered: () => void;
  onTrustAsked: (requestId: string | null) => void;
  agent: ThreadInfo['agent'];
  actionable: boolean;
  displayed: boolean;
  streaming: boolean;
  turnCopy: AgentTurnCopy | undefined;
  terminals: Record<string, RenderedTerminal>;
  permissionsByToolCall: Record<string, RenderedPermission>;
  span: ItemSpan | undefined;
  inToolRun: boolean;
  itemId: string;
  chosen: ChosenParts | undefined;
  setChosenOpen: Dispatch<SetStateAction<ReadonlyMap<string, ChosenParts>>>;
  editDrafts: EditDraft['drafts'];
  transcriptViewport: RefObject<HTMLDivElement | null>;
  scrollApiRef: RefObject<ScrollApi | null>;
  showRetry: boolean;
  onRetry: () => void;
  showRestore: boolean;
  onRestore: () => void;
  authOffer: ThreadAuthOfferWithoutSignIn;
  onAuthAction: (kind: ThreadAuthActionKind) => void;
  runningAuthAction: ThreadAuthActionKind | null;
  onResend: (
    text: string,
    target: ResendTarget,
    attachments: readonly AttachmentPart[],
    shownAs?: string,
  ) => Promise<boolean>;
  canSendHere: boolean;
  isLatestUserTurn: boolean;
  unsentNote: string | null;
}): ReactNode {
  const disclosure: DisclosureMemory = (part) => ({
    open: chosen?.[part] ?? null,
    choose: (open, keepStill) =>
      holdStill(transcriptViewport, scrollApiRef, keepStill, () =>
        setChosenOpen((previous) =>
          new Map(previous).set(itemId, { ...previous.get(itemId), [part]: open }),
        ),
      ),
  });
  switch (item.kind) {
    case 'message':
      return (
        <MessageBubble
          cloudPageFilenames={cloudPageFilenames}
          item={item}
          streaming={streaming}
          span={span}
          disclosure={disclosure}
          editDraft={{ drafts: editDrafts, key: itemId }}
          copyText={turnCopy?.text}
          copySentAt={turnCopy?.sentAt}
          editor={chosen?.edit ? { agent, onResend, canSendHere } : null}
          isLatestUserTurn={isLatestUserTurn}
          unsentNote={unsentNote}
        />
      );
    case 'tool_call':
      return (
        <ToolCallCard
          call={item}
          terminals={terminals}
          permission={permissionsByToolCall[item.toolCallId]}
          span={span}
          inToolRun={inToolRun}
          disclosure={disclosure}
        />
      );
    case 'permission':
      return (
        <PermissionPrompt
          onAnswered={onAnswered}
          item={item}
          threadId={threadId}
          actionable={actionable}
        />
      );
    case 'elicitation':
      return (
        <ElicitationPrompt
          onAnswered={onAnswered}
          item={item}
          threadId={threadId}
          actionable={actionable}
        />
      );
    case 'binary_consent':
      return (
        <BinaryConsentPrompt
          item={item}
          threadId={threadId}
          actionable={actionable}
          displayed={displayed}
        />
      );
    case 'runtime_consent':
      return (
        <RuntimeConsentPrompt
          onAnswered={onAnswered}
          item={actionable || item.resolved !== null ? item : { ...item, resolved: 'closed' }}
          threadId={threadId}
        />
      );
    case 'project_trust':
      return (
        <ProjectTrustPrompt
          onAnswered={onAnswered}
          onAsked={onTrustAsked}
          item={actionable || item.decision !== null ? item : { ...item, decision: 'closed' }}
          threadId={threadId}
        />
      );
    case 'project_config_changed':
      return <ProjectConfigChangeLine item={item} agentId={agent.id} />;
    case 'pi_bridge':
      return (
        <PiBridgeConsentPrompt
          onAnswered={onAnswered}
          item={actionable || item.decision !== null ? item : { ...item, decision: 'closed' }}
          threadId={threadId}
        />
      );
    case 'notice':
      return (
        <ThreadNotice
          item={item}
          agentName={agentDisplayName(agent.name)}
          showRetry={showRetry}
          onRetry={onRetry}
          showRestore={showRestore}
          onRestore={onRestore}
          authOffer={authOffer}
          onAuthAction={onAuthAction}
          runningAuthAction={runningAuthAction}
        />
      );
    case 'agent_notice':
      return <AgentNoticeCard item={item} />;
    case 'divider':
      return <ThreadDivider label={item.label} />;
  }
}

function ThreadDivider({
  label,
}: Pick<Extract<RenderedItem, { kind: 'divider' }>, 'label'>): ReactNode {
  const { t } = useLingui();
  const text = {
    'continued-after-update': t`Stopped for an update, then continued`,
    'agent-started-over': t`The agent started over and doesn't have the earlier messages`,
  } satisfies Record<typeof label, string>;
  return (
    <div
      className="flex items-center gap-3 py-1 text-xs text-muted-foreground"
      data-testid="agent-thread-divider"
    >
      <span aria-hidden="true" className="h-px min-w-6 flex-1 bg-border" />
      <span className="text-center">{text[label]}</span>
      <span aria-hidden="true" className="h-px min-w-6 flex-1 bg-border" />
    </div>
  );
}

function AgentNoticeCard({
  item,
}: {
  item: Extract<RenderedItem, { kind: 'agent_notice' }>;
}): ReactNode {
  const { t } = useLingui();
  if (item.source !== 'codex_legacy')
    return (
      <div
        role="note"
        className="whitespace-pre-wrap rounded-md border px-2 py-1.5 text-xs wrap-break-word"
      >
        {item.activityId && (
          <div className="flex justify-between gap-2">
            <span className="truncate font-medium">
              {item.source === 'compaction' ? t`Context compaction` : item.label || t`Subagent`}
            </span>
            <span className="text-muted-foreground">{agentActivityLabel(item.status)}</span>
          </div>
        )}
        {item.severity === 'warning' && <p className="font-medium text-warning">{t`Warning`}</p>}
        {item.severity === 'error' && <p className="font-medium text-destructive">{t`Error`}</p>}
        {item.text}
      </div>
    );
  return (
    <div
      role="note"
      className="rounded-md border border-warning/40 px-2 py-1.5 text-xs"
      data-testid="agent-thread-agent-notice"
    >
      <p className="flex items-center gap-1.5 font-medium text-warning">
        <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" />
        {t`Warning`}
      </p>
      <div className="mt-1 wrap-break-word text-foreground">
        <AgentMarkdown text={item.text} />
      </div>
    </div>
  );
}

function ThoughtLabel({ ms }: { ms: number | null }): ReactNode {
  const { t, i18n } = useLingui();
  if (ms === null) return t`Thinking`;
  const duration = formatSpanDuration(ms, i18n.locale);
  return (
    <Trans>
      Thought for <span className="normal-case">{duration}</span>
    </Trans>
  );
}

const THOUGHT_TOGGLE_CLASS =
  'h-auto w-full justify-start gap-1 px-0 py-0.5 font-medium text-[10px] uppercase tracking-wide';

function ThoughtToggleContent({
  expanded,
  ms,
  preview,
  labelTestId,
}: {
  expanded: boolean;
  ms: number | null;
  preview: string | null;
  labelTestId?: string;
}): ReactNode {
  const Chevron = expanded ? ChevronDown : ChevronRight;
  return (
    <>
      <Chevron className="size-3 rtl:-scale-x-100" aria-hidden="true" />
      <span data-testid={labelTestId}>
        <ThoughtLabel ms={ms} />
      </span>
      {expanded || preview === null ? null : (
        <bdi
          data-testid="agent-thread-thought-preview"
          className="min-w-0 flex-1 truncate text-start font-normal text-xs normal-case italic tracking-normal"
        >
          {preview}
        </bdi>
      )}
    </>
  );
}

function ThoughtBlock({
  item,
  streaming,
  span,
  chosen,
}: {
  item: Extract<RenderedItem, { kind: 'message' }>;
  streaming: boolean;
  span: ItemSpan | undefined;
  chosen: ChosenOpen;
}): ReactNode {
  const endedAt = span?.endedAt ?? null;
  const open = chosen.open ?? false;
  return (
    <div data-testid="agent-thread-thought">
      <Button
        type="button"
        variant="link-muted"
        size="sm"
        aria-expanded={open}
        onClick={(event) => chosen.choose(!open, event.currentTarget)}
        data-testid="agent-thread-thought-toggle"
        className={THOUGHT_TOGGLE_CLASS}
      >
        <ThoughtToggleContent
          expanded={open}
          ms={span === undefined || endedAt === null ? null : endedAt - span.startedAt}
          preview={thoughtPreview(item.text, streaming)}
        />
      </Button>
      {open ? (
        <div className="px-1 text-muted-foreground text-xs italic **:not-[.katex,.katex_*]:font-normal! **:not-[.katex,.katex_*]:text-xs!">
          <AgentMarkdown text={item.text} />
        </div>
      ) : null}
    </div>
  );
}

function SignInOutput({ output }: { output?: string[] }): ReactNode {
  const { t } = useLingui();
  const parsed = output === undefined || output.length === 0 ? null : parseSignInOutput(output);
  if (
    parsed === null ||
    (parsed.code === undefined && parsed.url === undefined && parsed.lines.length === 0)
  ) {
    return null;
  }
  const { code, url, lines } = parsed;

  return (
    <div
      className="mt-1 flex flex-col items-center gap-1.5"
      data-testid="agent-thread-sign-in-output"
    >
      {code !== undefined ? (
        <CopyContent
          text={code}
          label={t`Copy the code ${code}`}
          className="h-auto py-1.5 font-mono text-base tracking-[0.2em]"
        >
          {code}
        </CopyContent>
      ) : null}
      {url !== undefined ? (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="text-muted-foreground text-xs underline underline-offset-2 hover:text-foreground"
          onClick={(e) => dispatchExternalLinkClick(e, url)}
          onAuxClick={(e) => dispatchExternalLinkClick(e, url)}
          data-testid="agent-thread-sign-in-url"
        >
          {shortenUrl(url)}
        </a>
      ) : null}
      {lines.length > 0 ? (
        <p className="select-text text-muted-foreground text-xs">{lines.join(' ')}</p>
      ) : null}
    </div>
  );
}

function SignInMethodButtons({
  methods,
  pendingId,
  disabled,
  describedBy,
  onChoose,
}: {
  methods: readonly ThreadAuthMethod[];
  pendingId?: string | null;
  disabled: boolean;
  describedBy: (method: ThreadAuthMethod) => string | undefined;
  onChoose: (method: ThreadAuthMethod) => void;
}): ReactNode {
  const { t } = useLingui();
  return (
    <div className="flex w-full flex-col gap-1.5">
      {methods.map((method, index) => (
        <Button
          key={method.id}
          type="button"
          size="sm"
          variant={index === 0 ? 'default' : 'outline-mono'}
          className="h-auto min-h-(--btn-h) w-full whitespace-normal py-0.5 wrap-anywhere"
          disabled={disabled}
          aria-describedby={describedBy(method)}
          onClick={() => onChoose(method)}
          data-testid="agent-thread-auth-method"
          data-auth-method-id={method.id}
        >
          {pendingId === method.id ? <Spinner className="size-3.5" aria-hidden="true" /> : null}
          {methods.length === 1 ? t`Sign in with ${method.name}` : method.name}
        </Button>
      ))}
    </div>
  );
}

function ThreadAuthPrompt({
  failure,
  offer,
  agent,
  agentName,
  signingIn,
  signInOutput,
  showRetry,
  onRetry,
  onAuthenticate,
  onAuthAction,
  runningAuthAction,
}: {
  failure: ThreadFailureDetail;
  offer: ThreadAuthOffer;
  agent: ThreadInfo['agent'];
  agentName: string;
  signingIn: boolean;
  signInOutput?: string[];
  showRetry: boolean;
  onRetry: () => void;
  onAuthenticate: (methodId: string) => Promise<void>;
  onAuthAction: (kind: ThreadAuthActionKind, terminalMethod?: ThreadAuthMethod) => void;
  runningAuthAction: ThreadAuthActionKind | null;
}): ReactNode {
  const { t } = useLingui();
  const [showDetail, setShowDetail] = useState(false);
  const [authPending, setAuthPending] = useState<string | null>(null);
  const guidanceId = useId();
  const authMethods = failure.authMethods ?? [];
  const signInMethods = clickableAuthMethods(authMethods);
  const terminalMethods = offer.kind === 'none' ? [] : (offer.terminalMethods ?? []);
  const terminalChoices =
    offer.kind === 'sign-in' || terminalMethods.length > 1 ? terminalMethods : [];
  const buttonMethods = [...signInMethods, ...terminalChoices];
  const guidance = offer.guidance;
  const describedBy = guidance === undefined ? undefined : guidanceId;
  const manualMethods = manualAuthMethods(authMethods).filter(
    (method) => !terminalChoices.includes(method),
  );
  const agentMessage = failure.agentMessage ?? '';
  const machineDetail = failure.machineDetail ?? '';
  const framedRetry = showRetry && machineDetail === '' && !signingIn && authMethods.length > 0;
  const signIn = (methodId: string): void => {
    setAuthPending(methodId);
    void onAuthenticate(methodId)
      .catch((err: unknown) => {
        if (isSignInFailureShownInThread(err)) return;
        toast.show({ title: t`Sign-in failed: ${describeFailure(err, agentName)}`, tone: 'error' });
      })
      .finally(() => setAuthPending(null));
  };
  return (
    <div
      className="mx-auto flex w-full max-w-72 flex-col items-center gap-4 px-2 py-6 text-center"
      data-testid="agent-thread-notice"
    >
      <RegisteredAgentIcon agentId={agent.id} iconUrl={agent.iconUrl} className="size-12" />
      <div className="flex flex-col gap-1">
        {signingIn ? (
          <>
            <p className="shimmer shimmer-color-foreground font-medium text-muted-foreground text-sm">{t`Signing in to ${agentName}…`}</p>
            <SignInOutput output={signInOutput} />
          </>
        ) : (
          <>
            <p className="font-medium text-foreground text-sm">{offer.headline}</p>
            {agentMessage !== '' ? (
              <p className="text-muted-foreground text-1sm">{agentMessage}</p>
            ) : null}
          </>
        )}
      </div>
      {!signingIn && buttonMethods.length > 0 ? (
        <SignInMethodButtons
          methods={buttonMethods}
          pendingId={authPending}
          disabled={authPending !== null || runningAuthAction !== null}
          describedBy={(method) => (terminalChoices.includes(method) ? describedBy : undefined)}
          onChoose={(method) =>
            terminalChoices.includes(method)
              ? onAuthAction('terminal-sign-in', method)
              : signIn(method.id)
          }
        />
      ) : null}
      {!signingIn && buttonMethods.length === 0 && offer.kind === 'terminal-sign-in' ? (
        <ThreadAuthOfferButton
          offer={offer}
          describedBy={describedBy}
          runningAuthAction={runningAuthAction}
          onAction={(kind) => onAuthAction(kind, terminalMethods[0])}
        />
      ) : null}
      {!signingIn && guidance !== undefined ? (
        <p id={guidanceId} className="select-text text-muted-foreground text-xs wrap-anywhere">
          {guidance}
        </p>
      ) : null}
      {!signingIn && manualMethods.length > 0 ? (
        <ul className="flex flex-col gap-1 text-muted-foreground text-xs">
          {manualMethods.map((method) => (
            <li key={method.id} data-testid="agent-thread-auth-manual">
              {method.description !== undefined && method.description !== ''
                ? `${method.name} — ${method.description}`
                : method.name}
            </li>
          ))}
        </ul>
      ) : null}
      {showRetry || machineDetail !== '' ? (
        <div className={cn('flex items-center', framedRetry ? 'gap-1.5' : 'gap-3')}>
          {framedRetry ? (
            <span className="text-muted-foreground text-xs">{t`Already signed in?`}</span>
          ) : null}
          {showRetry ? (
            <Button
              type="button"
              variant="link-muted"
              size="xs"
              className="h-auto p-0"
              disabled={runningAuthAction !== null}
              aria-describedby={
                !signingIn && (offer.kind === 'retry' || offer.kind === 'none')
                  ? describedBy
                  : undefined
              }
              onClick={onRetry}
              data-testid="agent-thread-retry"
            >
              {runningAuthAction === 'retry' ? (
                <>
                  <Spinner className="size-3" aria-hidden="true" />
                  <span>{t`Retrying…`}</span>
                </>
              ) : (
                t`Try again`
              )}
            </Button>
          ) : null}
          {machineDetail !== '' ? (
            <Button
              type="button"
              variant="link-muted"
              size="xs"
              className="h-auto p-0"
              onClick={() => setShowDetail((open) => !open)}
              aria-expanded={showDetail}
              data-testid="agent-thread-notice-details-toggle"
            >
              {showDetail ? t`Hide details` : t`Show details`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {showDetail && machineDetail !== '' ? (
        <pre
          className="w-full overflow-x-auto whitespace-pre-wrap rounded-md bg-muted/50 p-2 text-left font-mono text-[10px] text-muted-foreground"
          data-testid="agent-thread-notice-details"
        >
          {machineDetail}
        </pre>
      ) : null}
    </div>
  );
}

function RetryFailedNotice({
  agentName,
  detail,
}: {
  agentName: string;
  detail: string;
}): ReactNode {
  const { t } = useLingui();
  const [showDetail, setShowDetail] = useState(false);
  return (
    <div
      className="flex flex-col gap-1 chat-composer-notice border-destructive/30 bg-destructive/5 text-destructive"
      data-testid="agent-thread-retry-failed"
    >
      <div className="flex items-center gap-2">
        <span className="flex-1" role="alert" data-testid="agent-thread-retry-failed-headline">
          {t`Couldn't restart ${agentName}.`}
        </span>
        {detail !== '' ? (
          <Button
            type="button"
            variant="link-muted"
            size="sm"
            className="h-auto shrink-0 p-0 font-medium text-[11px] underline"
            onClick={() => setShowDetail((open) => !open)}
            aria-expanded={showDetail}
            data-testid="agent-thread-retry-failed-details-toggle"
          >
            {showDetail ? t`Hide details` : t`Show details`}
          </Button>
        ) : null}
      </div>
      {showDetail && detail !== '' ? (
        <pre
          className="overflow-x-auto whitespace-pre-wrap font-mono text-[10px]"
          data-testid="agent-thread-retry-failed-details"
        >
          {detail}
        </pre>
      ) : null}
    </div>
  );
}

function ThreadNotice({
  item,
  agentName,
  showRetry,
  onRetry,
  showRestore,
  onRestore,
  authOffer,
  onAuthAction,
  runningAuthAction,
}: {
  item: Extract<RenderedItem, { kind: 'notice' }>;
  agentName: string;
  showRetry: boolean;
  onRetry: () => void;
  showRestore: boolean;
  onRestore: () => void;
  authOffer: ThreadAuthOfferWithoutSignIn;
  onAuthAction: (kind: ThreadAuthActionKind) => void;
  runningAuthAction: ThreadAuthActionKind | null;
}): ReactNode {
  const { t } = useLingui();
  const [showDetail, setShowDetail] = useState(false);
  const failure = item.failure;
  const failureHeadline = (detail: ThreadFailureDetail): string => {
    switch (detail.reason) {
      case 'auth-required':
        return authOffer.headline;
      case 'connect':
        return threadInstallFailureHeadline(detail, agentName) ?? t`${agentName} couldn't start.`;
      case 'session-setup':
        return t`${agentName} couldn't start a conversation.`;
      case 'prompt':
        return promptFailureHeadline(item, agentName);
      case 'exited':
        return t`${agentName} stopped unexpectedly.`;
      default:
        detail satisfies never;
        return t`${agentName} couldn't start.`;
    }
  };
  const headline = failure === null ? null : failureHeadline(failure);
  const explanation = startFailureExplanation(failure);
  const rootCauseLine =
    explanation === null && failure?.machineDetail !== undefined && failure.machineDetail !== ''
      ? extractRootCauseLine(
          failure.reason === 'exited'
            ? exitStderrWindow(failure.machineDetail)
            : failure.machineDetail,
        )
      : null;
  return (
    <div
      className={cn(
        'rounded-md border px-2 py-1.5 text-xs',
        item.tone === 'error'
          ? 'border-destructive/30 bg-destructive/5 text-destructive'
          : 'border-warning/30 bg-warning/5 text-warning',
      )}
      data-testid="agent-thread-notice"
      data-notice-attempts={item.attempts}
    >
      {failure === null ? (
        item.refusedPath === undefined ? (
          item.text
        ) : (
          renderLocalizedMessage(SKIPPED_ATTACHMENT, { path: renderFilePath(item.refusedPath) })
        )
      ) : (
        <>
          <p>
            {headline}
            {item.attempts > 1 ? (
              <span className="ms-1.5" data-testid="agent-thread-notice-attempts">
                {t`(${plural(item.attempts, { one: '# attempt', other: '# attempts' })})`}
              </span>
            ) : null}
          </p>
          {explanation !== null ? (
            <p className="mt-1 opacity-80">{explanation}</p>
          ) : failure.agentMessage !== undefined && failure.agentMessage !== '' ? (
            <p className="mt-1">{failure.agentMessage}</p>
          ) : null}
          {failure.reason === 'exited' && failure.exit !== undefined ? (
            <p className="mt-1 opacity-80" data-testid="agent-thread-notice-exit-summary">
              {exitSummary(failure.exit)}
            </p>
          ) : null}
          {rootCauseLine !== null ? (
            <p
              className="mt-1 overflow-x-auto whitespace-pre-wrap break-all font-mono text-[11px]"
              data-testid="agent-thread-notice-root-cause"
            >
              {rootCauseLine}
            </p>
          ) : null}
          {failure.machineDetail !== undefined && failure.machineDetail !== '' ? (
            <>
              <Button
                type="button"
                variant="link-muted"
                size="sm"
                className="mt-1 h-auto p-0 font-medium text-[11px] underline"
                onClick={() => setShowDetail((open) => !open)}
                aria-expanded={showDetail}
                data-testid="agent-thread-notice-details-toggle"
              >
                {showDetail ? t`Hide details` : t`Show details`}
              </Button>
              {showDetail ? (
                <pre
                  className="mt-1 overflow-x-auto whitespace-pre-wrap font-mono text-[10px]"
                  data-testid="agent-thread-notice-details"
                >
                  {highlightStderr(failure.machineDetail)}
                </pre>
              ) : null}
            </>
          ) : null}
          {(failure.reason === 'auth-required' && !showRetry) ||
          (failure.reason === 'exited' && authOffer.kind === 'new-chat') ? (
            <div className="mt-1.5">
              <ThreadAuthOfferButton
                offer={authOffer}
                runningAuthAction={runningAuthAction}
                onAction={onAuthAction}
              />
            </div>
          ) : null}
          {showRetry ? (
            <div className="mt-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 text-xs"
                disabled={runningAuthAction !== null}
                onClick={onRetry}
                data-testid="agent-thread-retry"
              >
                {runningAuthAction === 'retry' ? (
                  <>
                    <Spinner className="size-3" aria-hidden="true" />
                    <span>{t`Retrying…`}</span>
                  </>
                ) : (
                  t`Try again`
                )}
              </Button>
            </div>
          ) : null}
          {showRestore ? (
            <div className="mt-1.5">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-6 text-xs"
                onClick={onRestore}
                data-testid="agent-thread-restore"
              >
                {t`Edit and resend`}
              </Button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

function MessageBubble({
  cloudPageFilenames,
  item,
  streaming,
  span,
  disclosure,
  editDraft,
  copyText,
  copySentAt,
  editor,
  isLatestUserTurn,
  unsentNote,
}: {
  cloudPageFilenames?: ListedPageFilenames;
  item: Extract<RenderedItem, { kind: 'message' }>;
  streaming?: boolean;
  span?: ItemSpan;
  disclosure: DisclosureMemory;
  editDraft: EditDraft;
  copyText?: string;
  copySentAt?: number;
  editor: null | {
    agent: ThreadInfo['agent'];
    onResend: (
      text: string,
      target: ResendTarget,
      attachments: readonly AttachmentPart[],
      shownAs?: string,
    ) => Promise<boolean>;
    canSendHere: boolean;
  };
  isLatestUserTurn: boolean;
  unsentNote: string | null;
}): ReactNode {
  const edit = disclosure('edit');
  const editing = editor !== null;
  const [restoreFocus, setRestoreFocus] = useState(false);
  const editSession = useRef(0);
  const openEditor = (): void => {
    editSession.current += 1;
    edit.choose(true, null);
  };
  const closeEditor = (restore: boolean): void => {
    editSession.current += 1;
    editDraft.drafts.delete(editDraft.key);
    edit.choose(false, null);
    setRestoreFocus(restore);
  };
  if (item.role === 'thought') {
    return (
      <ThoughtBlock
        item={item}
        streaming={streaming === true}
        span={span}
        chosen={disclosure('body')}
      />
    );
  }
  if (item.role !== 'user') {
    return (
      <div
        className="group/agent-reply w-full wrap-break-word text-sm text-foreground"
        data-testid="agent-thread-agent-message"
      >
        <div data-agent-reply-body="">
          <AgentMarkdown
            className="[&_[data-streamdown=code-block-header]]:select-none [&_[data-streamdown=code-block-actions]]:select-none"
            text={item.text}
            cloudPageFilenames={cloudPageFilenames}
            streaming={streaming === true}
          />
        </div>
        {copyText === undefined || copySentAt === undefined ? null : (
          <AgentReplyActions text={copyText} sentAt={copySentAt} />
        )}
      </div>
    );
  }
  const attachments = item.attachments;
  const passages = attachments?.filter(isPassageAttachment) ?? [];
  const editable = editableMessage(item.text, attachments);
  return (
    <div
      className={cn(
        'group/user-message my-3 ms-auto flex flex-col',
        editing ? 'w-full' : 'max-w-[85%]',
      )}
    >
      <div
        className={cn(
          'wrap-break-word rounded-2xl rounded-ee-xs bg-muted text-sm text-foreground',
          editing ? 'p-2' : 'px-3 py-1.5',
        )}
        data-testid="agent-thread-user-message"
      >
        {editing ? (
          <UserMessageEditor
            initialText={editable.text}
            initialAttachments={editable.attachments}
            draft={editDraft}
            currentAgent={editor.agent}
            canSendHere={editor.canSendHere}
            onCancel={() => closeEditor(true)}
            onSend={async (text, target, chips, shownAs) => {
              const session = editSession.current;
              if (!(await editor.onResend(text, target, chips, shownAs))) return;
              if (editSession.current !== session) return;
              closeEditor(target.kind === 'this-thread');
            }}
          />
        ) : (
          <>
            <AgentMarkdown text={item.text} mentionLinks={fileMentionLinks(attachments ?? [])} />
            {attachments !== undefined && attachments.length > 0 ? (
              <UserMessageAttachments attachments={attachments} />
            ) : null}
          </>
        )}
      </div>
      {item.unsent === true && unsentNote !== null ? (
        <p
          className="mt-1 text-end text-xs text-muted-foreground"
          data-testid="agent-thread-user-message-unsent"
        >
          {unsentNote}
        </p>
      ) : null}
      {editing ? null : (
        <UserMessageActions
          text={item.text}
          passages={passages}
          sentAt={item.unsent === true ? undefined : item.sentAt}
          alwaysVisible={isLatestUserTurn}
          restoreFocus={restoreFocus}
          onEdit={openEditor}
        />
      )}
    </div>
  );
}

function OpenFileChip({
  file,
  onRemove,
}: {
  file: BrainFileAttachment;
  onRemove: () => void;
}): ReactNode {
  const { t } = useLingui();
  const page = isOpenPage(file);
  const Icon = page ? FileText : FileIcon;
  const name = file.name;
  return (
    <div className="flex px-3 pt-2" data-testid="agent-thread-open-file">
      <span
        className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md border border-input bg-muted py-0.5 ps-2 pe-0.5 text-xs"
        title={file.path}
      >
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 truncate font-medium">{name}</span>
        <span className="shrink-0 text-muted-foreground">
          {page ? t`Current page` : t`Current file`}
        </span>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          onClick={onRemove}
          aria-label={t`Don't send ${name}`}
          className="size-5 rounded-sm p-0"
          data-testid="agent-thread-open-file-remove"
        >
          <X className="size-3" aria-hidden="true" />
        </Button>
      </span>
    </div>
  );
}

function ImagePreviewDialog({
  preview,
  onOpenChange,
}: {
  preview: ImagePreview | null;
  onOpenChange: (open: boolean) => void;
}): ReactNode {
  const { t } = useLingui();
  const [shown, setShown] = useState(preview);
  if (preview !== null && preview !== shown) setShown(preview);
  return (
    <Dialog open={preview !== null} onOpenChange={onOpenChange}>
      {shown === null ? null : (
        <DialogContent
          className="flex [--ok-dialog-max-height:min(90dvh,900px)] items-center justify-center bg-background p-2 sm:max-w-[min(90vw,1000px)]"
          data-testid="agent-thread-image-preview"
        >
          <DialogTitle className="sr-only">
            {shown.name === '' ? t`Image preview` : shown.name}
          </DialogTitle>
          <img
            src={shown.src}
            alt={shown.name}
            className="max-h-[min(85dvh,850px)] max-w-full rounded object-contain"
            draggable={false}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

const attachmentKeys = new WeakMap<object, string>();
let attachmentKeyCounter = 0;
function keyForAttachment(attachment: AttachmentPart): string {
  const existing = attachmentKeys.get(attachment);
  if (existing !== undefined) return existing;
  attachmentKeyCounter += 1;
  const key = `att-${attachmentKeyCounter}`;
  attachmentKeys.set(attachment, key);
  return key;
}

function isChosenAttachment(part: AttachmentPart): boolean {
  return part.kind !== 'project-file' || part.open !== true;
}

function UserMessageAttachments({
  attachments,
}: {
  attachments: readonly AttachmentPart[];
}): ReactNode {
  const { t } = useLingui();
  const openPreview = use(ImagePreviewContext);
  const placeIsLive = usePlaceIsLive();
  const livePages = useOptionalPageList();
  const heldPages = use(HeldPlacePagesContext);
  const documentIndex = (placeIsLive ? livePages : heldPages)?.documentIndex ?? null;
  return (
    <div
      className="mt-1.5 flex flex-wrap justify-end gap-1.5"
      data-testid="agent-thread-user-message-attachments"
    >
      {attachments.map((attachment) => {
        const key = keyForAttachment(attachment);
        if (attachment.kind === 'image') {
          const src = `data:${attachment.mimeType};base64,${attachment.data}`;
          return (
            <Button
              key={key}
              type="button"
              variant="ghost"
              onClick={() => openPreview?.({ src, name: attachment.name })}
              disabled={openPreview === null}
              className="inline-flex size-10 items-center justify-center overflow-hidden rounded-md border border-input bg-background p-0 hover:bg-background focus-visible:ring-2"
              title={attachment.name}
              aria-label={attachment.name}
              data-attachment-kind="image"
            >
              <img
                src={src}
                alt={attachment.name}
                className="h-full w-full object-cover"
                draggable={false}
              />
            </Button>
          );
        }
        if (isCommentRequestAttachment(attachment)) {
          if (attachment.passage.kind === 'current') {
            return (
              <PassageCard
                key={key}
                passage={commentPassageAttachment(attachment.docPath, attachment.passage.text)}
                placement="message"
                testId="agent-thread-user-message-passage"
              />
            );
          }
          const parsedPath =
            attachment.docPath !== '' ? DocumentPathSchema.safeParse(attachment.docPath) : null;
          const docPath = parsedPath?.success ? parsedPath.data : null;
          const documentPath = docPath === null ? undefined : documentIndex?.listedPath(docPath);
          const chipLabel = escapeNameForDisplay(attachment.docTitle || attachment.docPath);
          if (docPath !== null && documentPath !== undefined) {
            return (
              <a
                key={key}
                href={placeIsLive ? routeHref(hashFromDocPath(docPath)) : hashFromDocPath(docPath)}
                className="composer-mention-chip text-primary-on-tint! underline decoration-primary/40 underline-offset-2 hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                title={t`Open ${documentPath}`}
                data-attachment-kind="comment-request"
              >
                <span className="composer-mention-label">{chipLabel}</span>
              </a>
            );
          }
          return (
            <span
              key={key}
              className="composer-mention-chip"
              title={escapeNameForDisplay(attachment.docPath)}
              data-attachment-kind="comment-request"
            >
              <span className="composer-mention-label">{chipLabel}</span>
            </span>
          );
        }
        if (isPassageAttachment(attachment)) {
          return (
            <PassageCard
              key={key}
              passage={attachment}
              placement="message"
              testId="agent-thread-user-message-passage"
            />
          );
        }
        if (attachment.kind === 'blob') {
          return (
            <span
              key={key}
              className="composer-mention-chip"
              title={attachment.name}
              data-attachment-kind="blob"
            >
              <span className="composer-mention-label">{attachment.name}</span>
            </span>
          );
        }
        const label =
          attachment.kind === 'project-file' && attachment.open === true
            ? `${attachment.name || attachment.path} · ${isOpenPage(attachment) ? t`Current page` : t`Current file`}`
            : `@${attachment.name || attachment.path}`;
        const path =
          (attachment.kind === 'file' || attachment.kind === 'project-file') &&
          attachment.path !== ''
            ? DocumentPathSchema.parse(attachment.path)
            : null;
        const documentPath = path === null ? undefined : documentIndex?.listedPath(path);
        if (path !== null && documentPath !== undefined) {
          return (
            <a
              key={key}
              href={placeIsLive ? routeHref(hashFromDocPath(path)) : hashFromDocPath(path)}
              className="composer-mention-chip text-primary-on-tint! underline decoration-primary/40 underline-offset-2 hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              title={t`Open ${documentPath}`}
              data-attachment-kind={attachment.kind}
            >
              <span className="composer-mention-label">{label}</span>
            </a>
          );
        }
        return (
          <span
            key={key}
            className="composer-mention-chip"
            title={attachment.path}
            data-attachment-kind={attachment.kind}
          >
            <span className="composer-mention-label">{label}</span>
          </span>
        );
      })}
    </div>
  );
}

const TOOL_MARKDOWN_CLASS =
  '[&_pre]:text-[11px]! [&_code]:text-[11px]! [&_[data-streamdown=code-block-body]]:p-2! [&_[data-streamdown=code-block-body]]:max-h-none!';

interface ToolTooltipText {
  purpose: string | null;
  id: string;
}

function toolTooltipText(
  call: Pick<RenderedToolCall, 'title' | 'toolKind' | 'rawInput' | 'identity'>,
  labelText: string,
): ToolTooltipText | null {
  const purpose = describeToolPurpose(call);
  if (purpose === null && call.title === labelText) return null;
  return { purpose, id: call.title };
}

function toolTitleText(text: ToolTooltipText | null): string | undefined {
  if (text === null) return undefined;
  return text.purpose === null ? text.id : `${text.purpose}\n${text.id}`;
}

function ToolTooltipContent({ text }: { text: ToolTooltipText }): ReactNode {
  return (
    <TooltipContent
      side="top"
      align="start"
      sideOffset={6}
      arrow={false}
      className="max-w-72 flex-col items-start border border-border bg-popover text-popover-foreground shadow-md"
      data-testid="agent-thread-tool-tooltip"
    >
      {text.purpose !== null ? <span className="font-medium">{text.purpose}</span> : null}
      <span
        className="line-clamp-3 font-mono text-[10px] text-muted-foreground wrap-anywhere"
        dir="ltr"
      >
        {text.id}
      </span>
    </TooltipContent>
  );
}

function ToolOutputBlock({ text, mode }: { text: string; mode: ToolOutputMode }): ReactNode {
  const body = stripWrappingFence(text);
  const json = prettyJson(body);
  if (json !== null) {
    return (
      <div data-testid="agent-thread-tool-json">
        <JsonText json={json} />
      </div>
    );
  }
  if (mode === 'markdown' || (mode === 'auto' && looksLikeMarkdown(body))) {
    return (
      <div className="rounded bg-muted/50 px-2 py-1" data-testid="agent-thread-tool-markdown">
        <AgentMarkdown text={body} className={TOOL_MARKDOWN_CLASS} untrusted />
      </div>
    );
  }
  return <PlainOutput text={body} />;
}

const COLORED_JSON_LIMIT = 20_000;

function JsonText({ json }: { json: string }): ReactNode {
  const { t } = useLingui();
  return json.length > COLORED_JSON_LIMIT ? (
    <div dir="ltr" className="relative">
      <PlainOutput text={json} className="pe-9" />
      <div className="absolute end-0 top-0">
        <CopyButton text={json} label={t`Copy code`} />
      </div>
    </div>
  ) : (
    <AgentMarkdown text={jsonMarkdown(json)} className={TOOL_MARKDOWN_CLASS} untrusted />
  );
}

function PlainOutput({ text, className }: { text: string; className?: string }): ReactNode {
  return (
    <pre
      dir="ltr"
      className={cn(
        'overflow-x-auto whitespace-pre-wrap break-words rounded bg-muted/50 px-2 py-1 font-mono text-[11px]',
        className,
      )}
    >
      {text}
    </pre>
  );
}

function CappedToolBody({
  chosen,
  children,
}: {
  chosen: ChosenOpen;
  children: ReactNode;
}): ReactNode {
  const { t } = useLingui();
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [overflowing, setOverflowing] = useState<boolean | null>(null);
  const showAll = chosen.open ?? false;
  useLayoutEffect(() => {
    if (showAll) return;
    const body = bodyRef.current;
    const content = contentRef.current;
    if (body === null || content === null) return;
    const measure = (): void => setOverflowing(body.scrollHeight > body.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [showAll]);
  const capped = !showAll && overflowing === true;
  return (
    <>
      <div
        ref={bodyRef}
        className={cn(
          !showAll && 'max-h-80 overflow-y-auto subtle-scrollbar',
          capped && 'scroll-fade-mask-bottom',
        )}
        data-testid="agent-thread-tool-body"
        data-capped={capped ? 'true' : undefined}
      >
        <div ref={contentRef} className="flex flex-col gap-1.5">
          {children}
        </div>
      </div>
      {showAll || overflowing !== false ? (
        <Button
          type="button"
          variant="link-muted"
          size="sm"
          className="h-auto self-start px-1 py-0.5 font-medium text-[10px] uppercase tracking-wide"
          onClick={(event) =>
            chosen.choose(!showAll, showAll ? event.currentTarget : bodyRef.current)
          }
          aria-expanded={showAll}
          data-testid="agent-thread-tool-show-all"
        >
          {showAll ? t`Show less` : t`Show all`}
        </Button>
      ) : null}
    </>
  );
}

function formatRawInput(rawInput: unknown): string | null {
  if (rawInput === undefined || rawInput === null) return null;
  if (
    typeof rawInput === 'object' &&
    !Array.isArray(rawInput) &&
    Object.keys(rawInput).length === 0
  ) {
    return null;
  }
  let text: string | undefined;
  try {
    text = JSON.stringify(rawInput, null, 2);
  } catch {
    return null;
  }
  return text ?? null;
}

function stripWrappingFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return text;
  const lines = trimmed.split('\n');
  if (lines.length < 2 || lines[lines.length - 1]?.trim() !== '```') return text;
  return lines.slice(1, -1).join('\n');
}

const STEP_ICONS: Record<StepKind, typeof Wrench> = {
  command: TerminalIcon,
  edit: SquarePen,
  read: FileText,
  search: Search,
  delete: Trash2,
  move: FolderInput,
  fetch: Globe,
  other: Wrench,
};

function thoughtRunMs(run: StepRun<StepKind>, spans: Record<number, ItemSpan>): number | null {
  let total = 0;
  for (const step of run.steps) {
    const span = spans[step.modelIndex];
    if (span === undefined || span.endedAt === null) return null;
    total += span.endedAt - span.startedAt;
  }
  return total;
}

function isClipped(element: HTMLElement | null): boolean {
  return element !== null && element.scrollWidth > element.clientWidth;
}

function StepRunRow({
  ref,
  run,
  thoughtMs,
  streaming,
  expanded,
  onToggle,
  children,
}: {
  ref: Ref<HTMLButtonElement>;
  run: StepRun<StepKind>;
  thoughtMs: number | null;
  streaming: boolean;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}): ReactNode {
  const { i18n } = useLingui();
  const stepsId = useId();
  const { summary } = run;
  const lastStep = run.steps[run.steps.length - 1];
  const Icon = STEP_ICONS[summary.kinds[0]?.kind ?? 'other'];
  const Chevron = expanded ? ChevronDown : ChevronRight;
  const label = stepRunLabel(summary, i18n.locale);
  const labelElement = useRef<HTMLSpanElement>(null);
  const toolRun = summary.toolCalls > 0;
  return (
    <div className="text-xs" data-testid="agent-thread-step-run">
      <Tooltip
        disabled={!toolRun}
        onOpenChange={(open, details) => {
          if (open && !isClipped(labelElement.current)) details.cancel();
        }}
      >
        <TooltipTrigger
          render={
            <Button
              ref={ref}
              type="button"
              variant={toolRun ? 'ghost' : 'link-muted'}
              size="sm"
              aria-expanded={expanded}
              aria-controls={expanded ? stepsId : undefined}
              onClick={onToggle}
              data-testid="agent-thread-step-run-toggle"
              className={
                toolRun
                  ? 'h-auto w-full justify-start gap-1.5 rounded-md px-2 py-1.5 font-normal'
                  : THOUGHT_TOGGLE_CLASS
              }
            >
              {toolRun ? (
                <>
                  <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span
                    ref={labelElement}
                    className={
                      expanded
                        ? 'min-w-0 text-start whitespace-normal break-words'
                        : 'min-w-0 truncate'
                    }
                    data-testid="agent-thread-step-run-label"
                  >
                    {label}
                  </span>
                  <span className="ms-auto flex shrink-0 items-center gap-1.5">
                    {summary.failed > 0 ? (
                      <Badge
                        variant="destructive"
                        className="px-1.5 py-0 text-[10px]"
                        data-testid="agent-thread-step-run-failed"
                      >
                        {stepRunFailures(summary.failed)}
                      </Badge>
                    ) : null}
                    {summary.unfinished > 0 ? (
                      <Spinner className="size-3.5 text-muted-foreground" aria-hidden="true" />
                    ) : null}
                    <Chevron
                      className="size-3 shrink-0 text-muted-foreground rtl:-scale-x-100"
                      aria-hidden="true"
                    />
                  </span>
                </>
              ) : (
                <ThoughtToggleContent
                  expanded={expanded}
                  ms={thoughtMs}
                  preview={
                    lastStep.item.kind === 'message'
                      ? thoughtPreview(lastStep.item.text, streaming)
                      : null
                  }
                  labelTestId="agent-thread-step-run-label"
                />
              )}
            </Button>
          }
        />
        <TooltipContent side="top" align="start">
          {label}
        </TooltipContent>
      </Tooltip>
      {expanded ? (
        <div
          id={stepsId}
          className="ms-2 mt-1 flex flex-col gap-1 border-border/60 border-s ps-2"
          data-testid="agent-thread-step-run-steps"
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

function ToolCallCard({
  call,
  terminals,
  permission,
  span,
  inToolRun,
  disclosure,
}: {
  call: RenderedToolCall;
  terminals: Record<string, RenderedTerminal>;
  permission?: RenderedPermission;
  span?: ItemSpan;
  inToolRun: boolean;
  disclosure: DisclosureMemory;
}): ReactNode {
  const { t, i18n } = useLingui();
  const chosen = disclosure('body');
  const failed = call.status === 'failed' || call.deniedFailure === true;
  const open = chosen.open ?? (failed && !inToolRun);
  const prevStatusRef = useRef(call.status);
  const rowButtonRef = useRef<HTMLButtonElement>(null);
  const focusedInBodyRef = useRef<Element | null>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const [completedLive, setCompletedLive] = useState(false);
  const [checkVisible, setCheckVisible] = useState(false);
  useEffect(() => {
    const card = cardRef.current;
    if (card === null) return;
    const noteFocus = (event: FocusEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      focusedInBodyRef.current =
        target !== null && rowButtonRef.current?.contains(target) !== true ? target : null;
    };
    const noteLeave = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && card.contains(next)) return;
      if (next !== null) {
        focusedInBodyRef.current = null;
        return;
      }
      const left = event.target;
      queueMicrotask(() => {
        if (left instanceof Element && left.isConnected && focusedInBodyRef.current === left)
          focusedInBodyRef.current = null;
      });
    };
    card.addEventListener('focusin', noteFocus);
    card.addEventListener('focusout', noteLeave);
    return () => {
      card.removeEventListener('focusin', noteFocus);
      card.removeEventListener('focusout', noteLeave);
    };
  }, []);
  useLayoutEffect(() => {
    if (open) return;
    const focused = focusedInBodyRef.current;
    focusedInBodyRef.current = null;
    if (focused === null || focused.isConnected) return;
    if (document.activeElement === null || document.activeElement === document.body) {
      rowButtonRef.current?.focus();
    }
  }, [open]);
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = call.status;
    if (prev === call.status) return;
    if (prev !== 'completed' && call.status === 'completed') {
      setCompletedLive(true);
      setCheckVisible(true);
      const timer = setTimeout(() => setCheckVisible(false), COMPLETION_CHECK_MS);
      return () => clearTimeout(timer);
    }
  }, [call.status]);
  const toggleOpen = (event: MouseEvent<HTMLButtonElement>): void => {
    chosen.choose(!open, event.currentTarget);
  };
  const display = describeToolCall(call);
  const Icon = TOOL_ICONS[display.glyph];
  const callTerminals = call.terminalIds
    .map((id) => terminals[id])
    .filter((terminal): terminal is RenderedTerminal => terminal !== undefined);
  const rawInput = formatRawInput(call.rawInput);
  const printed = callTerminals.length > 0 ? '' : shownPrintedOutput(call);
  const failureText = call.status === 'failed' ? (call.content.join('\n') || printed).trim() : '';
  const failureHint = toolFailureHint(
    call.deniedFailure ? { ...call, status: 'failed' } : call,
    permission,
  );
  const hasBody =
    call.diffs.length > 0 ||
    call.content.length > 0 ||
    printed !== '' ||
    call.locations.length > 0 ||
    callTerminals.length > 0 ||
    rawInput !== null ||
    failureHint !== null;
  const expanded = open && hasBody;
  const outputMode = toolOutputMode(call);
  const tooltip = toolTooltipText(call, display.text);
  const row = (
    <>
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <bdi
        translate={display.verbatim ? 'no' : undefined}
        className="min-w-0 truncate"
        data-testid="agent-thread-tool-title"
      >
        {display.text}
      </bdi>
      {display.preview === undefined ? null : (
        <bdi
          translate="no"
          className="min-w-0 flex-1 truncate text-muted-foreground"
          data-testid="agent-thread-tool-preview"
        >
          {display.preview}
        </bdi>
      )}
      <span className="ms-auto flex shrink-0 items-center gap-1.5">
        {span === undefined ||
        span.endedAt === null ||
        isUnfinishedToolStatus(call.status) ? null : (
          <span
            className="text-muted-foreground tabular-nums"
            data-testid="agent-thread-tool-duration"
          >
            {formatSpanDuration(span.endedAt - span.startedAt, i18n.locale)}
          </span>
        )}
        <ToolStatusIndicator
          permission={permission}
          status={call.status}
          completedLive={completedLive}
          checkVisible={checkVisible}
        />
      </span>
    </>
  );
  const rowButton = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-auto w-full justify-start gap-1.5 rounded-md px-2 py-1.5 font-normal"
      onClick={toggleOpen}
      aria-expanded={open}
      ref={rowButtonRef}
    >
      {row}
    </Button>
  );
  return (
    <div
      className={cn('text-xs', expanded && 'rounded-md border border-border/60')}
      data-tool-call=""
      data-testid="agent-thread-tool-call"
      ref={cardRef}
      tabIndex={hasBody ? undefined : -1}
    >
      {hasBody ? (
        tooltip === null ? (
          rowButton
        ) : (
          <Tooltip>
            <TooltipTrigger render={rowButton} />
            <ToolTooltipContent text={tooltip} />
          </Tooltip>
        )
      ) : (
        <div
          className="flex w-full items-center gap-1.5 px-2 py-1.5"
          title={toolTitleText(tooltip)}
        >
          {row}
        </div>
      )}
      {expanded ? (
        <div className="flex flex-col gap-1.5 border-border/60 border-t px-2 py-1.5">
          <CappedToolBody chosen={disclosure('output')}>
            {call.diffs.map((diff, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: diffs are positional within a card
              <InlineDiff key={index} diff={diff} />
            ))}
            {callTerminals.map((terminal) => (
              <TerminalBlock
                key={terminal.terminalId}
                terminal={terminal}
                stopped={call.status === 'stopped'}
              />
            ))}
            {call.content.map((text, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: content blocks are positional
              <ToolOutputBlock key={index} text={text} mode={outputMode} />
            ))}
            {printed !== '' ? <PlainOutput text={printed} /> : null}
            {failureHint !== null || failureText !== '' ? (
              <div className="flex items-center gap-2" data-testid="agent-thread-tool-failure-help">
                <span className="flex-1 text-muted-foreground">{failureHint}</span>
                {failureText !== '' ? (
                  <CopyButton text={failureText} label={t`Copy error`} />
                ) : null}
              </div>
            ) : null}
            {rawInput !== null ? (
              <RawInputBlock text={rawInput} chosen={disclosure('input')} />
            ) : null}
            {call.locations.length > 0 ? (
              <div className="flex flex-wrap gap-1 text-muted-foreground">
                {call.locations.map((loc, index) => (
                  <span
                    // biome-ignore lint/suspicious/noArrayIndexKey: locations are positional
                    key={index}
                    className="rounded bg-muted/50 px-1 py-0.5 font-mono text-[11px]"
                  >
                    {loc.path}
                    {loc.line !== undefined ? <span>{`:${loc.line}`}</span> : ''}
                  </span>
                ))}
              </div>
            ) : null}
          </CappedToolBody>
        </div>
      ) : null}
    </div>
  );
}

const OUTCOME_SYNONYM_NAMES = new Set([
  'accept',
  'allow',
  'approve',
  'decline',
  'deny',
  'no',
  'ok',
  'reject',
  'yes',
]);

function informativeOptionName(name: string | null): string | null {
  if (name === null) return null;
  const normalized = name.trim().toLocaleLowerCase();
  return normalized === '' || OUTCOME_SYNONYM_NAMES.has(normalized) ? null : name;
}

function usePermissionOutcomeLabel(): (outcome: PermissionOutcome) => string | null {
  const { t } = useLingui();
  return (outcome) => {
    if (outcome === null) return null;
    if (outcome.kind === 'dismissed') return t`Not answered`;
    const optionName = informativeOptionName(outcome.optionName);
    if (outcome.kind === 'approved') {
      if (outcome.auto) return t`Auto-approved`;
      return optionName !== null ? t`Approved — ${optionName}` : t`Approved`;
    }
    if (outcome.auto) return t`Auto-denied`;
    return optionName !== null ? t`Denied — ${optionName}` : t`Denied`;
  };
}

function ToolStatusIndicator({
  permission,
  status,
  completedLive,
  checkVisible,
}: {
  permission?: RenderedPermission;
  status: RenderedToolCall['status'];
  completedLive: boolean;
  checkVisible: boolean;
}): ReactNode {
  const { t } = useLingui();
  const outcomeLabel = usePermissionOutcomeLabel();
  const outcome = permission === undefined ? null : resolvePermissionOutcome(permission);
  if (
    status !== 'completed' &&
    (outcome?.kind === 'denied' || (outcome?.kind === 'dismissed' && status !== 'failed'))
  ) {
    return (
      <span className="shrink-0 text-muted-foreground" data-testid="agent-thread-tool-permission">
        {outcomeLabel(outcome)}
      </span>
    );
  }
  const labels: Record<RenderedToolCall['status'], string> = {
    pending: t`pending`,
    in_progress: t`running`,
    completed: t`done`,
    failed: t`failed`,
    stopped: t`stopped`,
  };
  const label = labels[status];
  return (
    <span className="flex shrink-0 items-center">
      <span
        className={
          permission !== undefined && isUnfinishedToolStatus(status)
            ? 'me-1.5 text-muted-foreground'
            : 'sr-only'
        }
      >
        {label}
      </span>
      <ToolStatusMark
        status={status}
        label={label}
        completedLive={completedLive}
        checkVisible={checkVisible}
      />
    </span>
  );
}

function ToolStatusMark({
  status,
  label,
  completedLive,
  checkVisible,
}: {
  status: RenderedToolCall['status'];
  label: string;
  completedLive: boolean;
  checkVisible: boolean;
}): ReactNode {
  switch (status) {
    case 'failed':
      return (
        <Badge
          variant="destructive"
          className="px-1.5 py-0 text-[10px]"
          aria-hidden="true"
          data-testid="agent-thread-tool-failed"
        >
          {label}
        </Badge>
      );
    case 'stopped':
      return (
        <Badge
          variant="gray"
          className="px-1.5 py-0 text-[10px]"
          aria-hidden="true"
          data-testid="agent-thread-tool-stopped"
        >
          {label}
        </Badge>
      );
    case 'pending':
    case 'in_progress':
      return (
        <Spinner
          className="size-3.5 text-muted-foreground"
          aria-hidden="true"
          data-testid="agent-thread-tool-spinner"
        />
      );
    case 'completed':
      return completedLive ? (
        <Check
          className={cn(
            'size-3.5 text-muted-foreground/70 transition-opacity duration-500 motion-reduce:transition-none',
            checkVisible ? 'opacity-100' : 'opacity-0',
          )}
          aria-hidden="true"
          data-testid="agent-thread-tool-check"
        />
      ) : null;
    default: {
      const exhaustive: never = status;
      void exhaustive;
      return null;
    }
  }
}

function InlineDiff({ diff }: { diff: RenderedToolCall['diffs'][number] }): ReactNode {
  const { t } = useLingui();
  const rows =
    'patch' in diff ? gitPatchRows(diff.patch) : computeDiffRows(diff.oldText, diff.newText);
  return (
    <div className="overflow-hidden rounded border border-border/60">
      {'path' in diff && (
        <div className="bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-muted-foreground">
          {diff.path}
        </div>
      )}
      <pre className="overflow-x-auto font-mono text-[11px] leading-snug">
        {rows.map((row, index) =>
          row.type === 'gap' ? (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: diff rows are positional
              key={index}
              className="select-none px-2 text-muted-foreground"
            >
              {t`⋯ ${row.count} unchanged lines`}
            </div>
          ) : (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: diff rows are positional
              key={index}
              className={cn(
                'px-2',
                row.type === 'add' && 'bg-success/10 text-success',
                row.type === 'del' && 'bg-destructive/10 text-destructive',
                row.type === 'ctx' && 'text-muted-foreground',
              )}
            >
              {row.type === 'ctx' ? (
                '  '
              ) : (
                <span role="img" aria-label={row.type === 'add' ? t`Added` : t`Removed`}>
                  {row.type === 'add' ? '+ ' : '- '}
                </span>
              )}
              {row.text}
            </div>
          ),
        )}
      </pre>
    </div>
  );
}

function TerminalBlock({
  terminal,
  stopped,
}: {
  terminal: RenderedTerminal;
  stopped: boolean;
}): ReactNode {
  const { t } = useLingui();
  const commandLine = [terminal.command, ...terminal.args].join(' ');
  const text = renderTerminalText(terminal.output);
  const exit = terminal.exit;
  const failed = exit !== null && (exit.signal !== null || exit.exitCode !== 0);
  return (
    <div
      className="overflow-hidden rounded border border-border/60"
      data-testid="agent-thread-terminal"
    >
      <div className="flex items-center gap-1.5 bg-muted/50 px-2 py-0.5">
        <TerminalIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="truncate font-mono text-[11px] text-muted-foreground" title={commandLine}>
          {commandLine}
        </span>
        <span className="ms-auto shrink-0">
          {exit === null && stopped ? (
            <span
              className="text-[10px] text-muted-foreground"
              data-testid="agent-thread-terminal-stopped"
            >
              {t`stopped`}
            </span>
          ) : exit === null ? (
            <span className="flex items-center gap-1 text-[10px] text-muted-foreground shimmer shimmer-color-foreground">
              <Spinner className="size-3" aria-hidden="true" />
              {t`running`}
            </span>
          ) : (
            <Badge
              variant={failed ? 'destructive' : 'secondary'}
              className="px-1.5 py-0 font-mono text-[10px]"
              data-testid="agent-thread-terminal-exit"
            >
              {exit.signal !== null ? exit.signal : t`exit ${exit.exitCode ?? 0}`}
            </Badge>
          )}
        </span>
      </div>
      {text.trim() !== '' || terminal.truncated ? (
        <pre
          dir="ltr"
          className="max-h-64 overflow-auto whitespace-pre-wrap break-words px-2 py-1 font-mono text-[11px] leading-snug"
        >
          {terminal.truncated ? <span>{`${t`… earlier output trimmed`}\n`}</span> : null}
          <span>{text}</span>
        </pre>
      ) : null}
    </div>
  );
}

function RawInputBlock({ text, chosen }: { text: string; chosen: ChosenOpen }): ReactNode {
  const { t } = useLingui();
  const open = chosen.open ?? false;
  return (
    <div data-testid="agent-thread-tool-raw-input">
      <Button
        type="button"
        variant="link-muted"
        size="sm"
        className="h-auto w-full justify-start gap-1 px-0 py-0.5 font-medium text-[10px] uppercase tracking-wide"
        onClick={(event) => chosen.choose(!open, event.currentTarget)}
        aria-expanded={open}
      >
        {open ? (
          <ChevronDown className="size-3" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3 rtl:-scale-x-100" aria-hidden="true" />
        )}
        <span>{t`Input`}</span>
      </Button>
      {open ? <JsonText json={text} /> : null}
    </div>
  );
}

function ShellCommandBlock({
  id,
  command,
  stdin,
  cwd,
  brain,
}: { id: string; command: string } & Pick<
  RenderedPermission,
  'stdin' | 'cwd' | 'brain'
>): ReactNode {
  const { t } = useLingui();
  const lines = formatShellCommand(command).map((line) => ({
    ...line,
    shown: revealHiddenCharacters(line.text),
  }));
  const details = [
    { label: t`Input`, value: stdin },
    { label: t`Folder`, value: cwd },
    { label: t`Brain`, value: brain },
  ].flatMap(({ label, value }) =>
    value === undefined ? [] : [{ label, value, shown: revealHiddenCharacters(value) }],
  );
  const concealed =
    lines.some((line) => line.shown !== line.text) ||
    details.some(({ value, shown }) => value !== shown);
  return (
    <div id={id} className="mb-1.5" data-testid="agent-thread-permission-command">
      <pre
        dir="ltr"
        translate="no"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- keyboard-focusable scroll container — a long command scrolls inside this bounded box, and Safari leaves overflow:auto elements out of the tab order.
        tabIndex={0}
        className="subtle-scrollbar max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/50 px-2 py-1 text-start font-mono text-[11px] leading-relaxed"
      >
        <code>
          {lines.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: shell lines are positional
            <Fragment key={index}>
              {index > 0 ? '\n' : null}
              <span className={line.continuation ? 'ps-4' : undefined}>{line.shown}</span>
            </Fragment>
          ))}
        </code>
      </pre>
      {details.map(({ label, shown }) => (
        <div key={label} className="mt-1 text-xs">
          <div className="text-muted-foreground">{label}</div>
          <pre
            translate="no"
            dir="ltr"
            className="whitespace-pre-wrap break-words rounded bg-muted/50 px-2 py-1 text-start font-mono text-[11px] leading-relaxed"
          >
            {shown || '""'}
          </pre>
        </div>
      ))}
      {concealed ? (
        <p className="mt-1 text-warning text-xs">
          {t`This command contains hidden characters that can make it look different from what runs. They are shown here as ⟨U+…⟩.`}
        </p>
      ) : null}
    </div>
  );
}

function PermissionPrompt({
  item,
  threadId,
  onAnswered,
  actionable,
}: {
  item: Extract<RenderedItem, { kind: 'permission' }>;
  threadId: string;
  onAnswered: () => void;
  actionable: boolean;
}): ReactNode {
  const { t } = useLingui();
  const outcomeLabel = usePermissionOutcomeLabel();
  const client = useAgentThreadClient();
  const outcome = resolvePermissionOutcome(item);
  const pending = outcome === null;

  const selectOption = (optionId: string | null): void => {
    const sent = client.respondPermission(
      threadId,
      item.requestId,
      optionId === null ? { kind: 'cancelled' } : { kind: 'selected', optionId },
    );
    if (sent) onAnswered();
  };

  const allowOptions = item.options.filter((option) => option.kind.startsWith('allow'));
  const rejectOptions = item.options.filter((option) => option.kind.startsWith('reject'));
  const primaryAllow = allowOptions.find((o) => o.kind === 'allow_once') ?? allowOptions[0];
  const secondaryAllows = allowOptions.filter((option) => option !== primaryAllow);
  const primaryReject = rejectOptions.find((o) => o.kind === 'reject_once') ?? rejectOptions[0];
  const denyOptions =
    primaryReject === undefined
      ? []
      : [primaryReject, ...rejectOptions.filter((option) => option !== primaryReject)];
  const titleId = useId();
  const commandId = useId();
  const describedBy = item.command !== null ? commandId : undefined;
  const denyDescribedBy = primaryAllow === undefined ? describedBy : undefined;

  const resolvedLabel = outcomeLabel(outcome);

  return (
    // biome-ignore lint/a11y/useSemanticElements: a permission card is a title, a command and decision buttons, not a form-control set, so <fieldset> would impose form-field semantics and chrome.
    <div
      className={cn(
        'rounded-md border px-2.5 py-2 text-sm',
        pending && actionable ? 'border-border bg-muted/30' : 'border-border/60 bg-muted/20',
      )}
      role="group"
      aria-labelledby={titleId}
      data-testid="agent-thread-permission"
    >
      <div id={titleId} className="mb-1.5 font-medium">
        {item.title}
      </div>
      {item.command !== null ? (
        <ShellCommandBlock
          id={commandId}
          command={item.command}
          stdin={item.stdin}
          cwd={item.cwd}
          brain={item.brain}
        />
      ) : null}
      {!pending ? (
        <div
          className="text-muted-foreground text-xs"
          data-testid="agent-thread-permission-outcome"
        >
          {resolvedLabel}
        </div>
      ) : !actionable ? (
        <div className="text-muted-foreground text-xs">{t`This request is no longer active.`}</div>
      ) : allowOptions.length > 1 || denyOptions.length > 1 ? (
        <div className="flex flex-col gap-1" data-testid="agent-thread-permission-stack">
          {(primaryAllow !== undefined ? [primaryAllow, ...secondaryAllows] : allowOptions).map(
            (option) => {
              const isPrimary = option === primaryAllow;
              return (
                <Button
                  key={option.optionId}
                  aria-describedby={isPrimary ? describedBy : undefined}
                  type="button"
                  size="sm"
                  variant={isPrimary ? 'default' : 'outline'}
                  className="h-auto w-full justify-start whitespace-normal py-1.5 text-start text-xs normal-case font-sans"
                  onClick={() => selectOption(option.optionId)}
                  data-testid={isPrimary ? 'agent-thread-permission-allow' : undefined}
                  data-permission-kind={option.kind}
                >
                  {option.name}
                </Button>
              );
            },
          )}
          <div
            className={cn(
              'flex flex-col gap-1',
              allowOptions.length > 0 && 'mt-1.5 border-border/40 border-t pt-1.5',
            )}
          >
            {denyOptions.length > 0 ? (
              denyOptions.map((option, index) => (
                <Button
                  key={option.optionId}
                  aria-describedby={index === 0 ? denyDescribedBy : undefined}
                  type="button"
                  size="sm"
                  variant={index === 0 ? 'outline' : 'ghost'}
                  className="h-auto w-full justify-start whitespace-normal py-1.5 text-start text-xs normal-case font-sans text-muted-foreground hover:text-foreground"
                  onClick={() => selectOption(option.optionId)}
                  data-testid={index === 0 ? 'agent-thread-permission-deny' : undefined}
                  data-permission-kind={option.kind}
                >
                  {option.name}
                </Button>
              ))
            ) : (
              <Button
                aria-describedby={denyDescribedBy}
                type="button"
                size="sm"
                variant="outline"
                className="h-auto w-full justify-start whitespace-normal py-1.5 text-start text-xs normal-case font-sans text-muted-foreground hover:text-foreground"
                onClick={() => selectOption(null)}
                data-testid="agent-thread-permission-deny"
              >
                {t`Deny`}
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {denyOptions.length > 0 ? (
            (() => {
              const only = denyOptions[0];
              return (
                <Button
                  aria-describedby={denyDescribedBy}
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-auto min-h-(--btn-h) min-w-0 max-w-full whitespace-normal py-1.5 text-start text-xs normal-case font-sans wrap-anywhere"
                  title={only.name}
                  onClick={() => selectOption(only.optionId)}
                  data-testid="agent-thread-permission-deny"
                  data-permission-kind={only.kind}
                >
                  {only.name}
                </Button>
              );
            })()
          ) : (
            <Button
              aria-describedby={denyDescribedBy}
              type="button"
              size="sm"
              variant="outline"
              className="text-xs"
              onClick={() => selectOption(null)}
              data-testid="agent-thread-permission-deny"
            >
              {t`Deny`}
            </Button>
          )}
          {primaryAllow !== undefined ? (
            <Button
              aria-describedby={describedBy}
              type="button"
              size="sm"
              className="h-auto min-h-(--btn-h) min-w-0 max-w-full whitespace-normal py-1.5 text-start text-xs normal-case font-sans wrap-anywhere"
              title={primaryAllow.name}
              onClick={() => selectOption(primaryAllow.optionId)}
              data-testid="agent-thread-permission-allow"
              data-permission-kind={primaryAllow.kind}
            >
              {primaryAllow.name}
            </Button>
          ) : null}
        </div>
      )}
    </div>
  );
}

type RefusedConsent = Exclude<ThreadConsentDecision, 'granted'>;

function RuntimeConsentPrompt({
  item,
  threadId,
  onAnswered,
}: {
  item: Extract<RenderedItem, { kind: 'runtime_consent' }>;
  threadId: string;
  onAnswered: () => void;
}): ReactNode {
  const { t } = useLingui();
  const client = useAgentThreadClient();
  const downloadLabelId = useId();

  if (item.resolved !== null && item.resolved !== 'granted') {
    const refused: Record<RefusedConsent, string> = {
      declined: t`Skipped downloading ${item.displayName}.`,
      timeout: t`The ${item.displayName} download request timed out.`,
      closed: t`The ${item.displayName} download request ended when the agent stopped.`,
    };
    return (
      <div
        className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
        data-testid="agent-thread-runtime-consent"
      >
        {refused[item.resolved]}
      </div>
    );
  }

  if (item.resolved === 'granted') {
    if (item.install === 'done') {
      return (
        <div
          className="flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
          data-testid="agent-thread-runtime-consent"
        >
          <Check className="size-3.5 shrink-0 text-success" aria-hidden="true" />
          <span>{t`Installed ${item.displayName} ${item.version}`}</span>
        </div>
      );
    }
    if (item.install === 'failed') {
      return (
        <div
          className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
          data-testid="agent-thread-runtime-consent"
        >
          {t`Couldn't finish installing ${item.displayName} — see below.`}
        </div>
      );
    }
    const pct = consentPercent(item.progress);
    return (
      <div
        className="rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 text-xs"
        data-testid="agent-thread-runtime-consent"
      >
        <div className="mb-1.5 flex items-center gap-1.5 text-muted-foreground">
          <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
          <span id={downloadLabelId}>{t`Downloading ${item.displayName} ${item.version}…`}</span>
        </div>
        <Progress
          value={pct}
          indeterminateFillPercent={40}
          aria-labelledby={downloadLabelId}
          className="[&_[data-slot=progress-track]]:h-1.5"
        />
        {pct !== null ? (
          <div
            aria-hidden="true"
            className="mt-1 text-[11px] text-muted-foreground"
          >{`${pct}%`}</div>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="rounded-md border border-info/40 px-2.5 py-2 text-sm"
      data-testid="agent-thread-runtime-consent"
    >
      <div className="mb-1 flex items-center gap-1.5 font-medium">
        <Download className="size-4 shrink-0" aria-hidden="true" />
        <span>
          {item.reason === 'damaged'
            ? t`${item.displayName} needs replacing`
            : t`${item.agentName} needs ${item.displayName}`}
        </span>
      </div>
      <p className="mb-2 text-muted-foreground text-xs">
        {item.reason === 'damaged'
          ? t`OpenKnowledge's own copy of ${item.displayName} is damaged and won't run. It can download a fresh copy of ${item.displayName} ${item.version} (about ${item.approxSizeMB} MB from ${item.sourceHost}) to replace it.`
          : item.reason === 'broken'
            ? t`This agent runs through ${item.provides}, which is installed but won't run — its ${item.displayName} looks broken. OpenKnowledge can download a private copy of ${item.displayName} ${item.version} (about ${item.approxSizeMB} MB from ${item.sourceHost}) that won't touch the rest of your system.`
            : t`This agent runs through ${item.provides}, which isn't installed. OpenKnowledge can download a private copy of ${item.displayName} ${item.version} (about ${item.approxSizeMB} MB from ${item.sourceHost}) that won't touch the rest of your system.`}
      </p>
      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          className="h-7 text-xs"
          onClick={() => {
            if (client.respondRuntimeConsent(threadId, item.requestId, { kind: 'granted' }))
              onAnswered();
          }}
          data-testid="agent-thread-runtime-consent-allow"
        >
          {t`Download ${item.displayName}`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline-mono"
          className="h-7 text-xs"
          onClick={() => {
            if (client.respondRuntimeConsent(threadId, item.requestId, { kind: 'declined' }))
              onAnswered();
          }}
          data-testid="agent-thread-runtime-consent-decline"
        >
          {t`Not now`}
        </Button>
      </div>
    </div>
  );
}

function PiBridgeOutcomeRow({
  outcome,
  bridgePath,
}: {
  outcome: NonNullable<Extract<RenderedItem, { kind: 'pi_bridge' }>['outcome']>;
  bridgePath: string;
}): ReactNode {
  const { t } = useLingui();
  const ready = outcome.state === 'ready';
  return (
    <div
      className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
      data-testid="agent-thread-pi-bridge"
    >
      <div className="flex items-start gap-1.5">
        {ready ? (
          <Check className="mt-px size-3.5 shrink-0 text-success" aria-hidden="true" />
        ) : null}
        <span>
          {outcome.state === 'ready'
            ? t`OpenKnowledge tools are available in this thread.`
            : outcome.state === 'foreign-file'
              ? t`OpenKnowledge tools are unavailable: a file OpenKnowledge didn't write is already at ${bridgePath}.`
              : outcome.state === 'unreadable-file'
                ? t`OpenKnowledge tools are unavailable: something is already at ${bridgePath} but couldn't be read, so OpenKnowledge left it alone.`
                : outcome.state === 'project-path-unavailable'
                  ? t`OpenKnowledge tools are unavailable because the brain folder is missing, inaccessible, or has changed. Check its location and permissions, then retry.`
                  : outcome.state === 'trust-failed'
                    ? t`Wrote the OpenKnowledge extension, but couldn't mark the folder trusted, so it won't load. This thread has no OpenKnowledge tools.`
                    : t`Couldn't write the OpenKnowledge extension. This thread has no OpenKnowledge tools.`}
        </span>
      </div>
      {outcome.detail !== null ? (
        <div className="mt-1 break-all font-mono text-[11px]">{outcome.detail}</div>
      ) : null}
    </div>
  );
}

function AgentConfigFileList({
  paths,
  more,
  agentId,
  className,
}: {
  paths: readonly string[];
  more: number;
  agentId: string | undefined;
  className: string;
}): ReactNode {
  const { t } = useLingui();
  return (
    <Collapsible className={className}>
      <CollapsibleTrigger
        className="group flex items-center gap-1 rounded-sm text-muted-foreground text-xs hover:text-foreground focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
        data-testid="agent-thread-project-trust-files"
      >
        <ChevronRight
          className="size-3.5 shrink-0 transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none rtl:rotate-180 rtl:group-data-panel-open:rotate-90"
          aria-hidden="true"
        />
        {t`Which files`}
      </CollapsibleTrigger>
      <CollapsibleContent className={COLLAPSIBLE_CONTENT_MOTION}>
        <dl className="mt-1.5 flex flex-col gap-1.5 ps-4 text-xs">
          {groupAgentConfig(paths, agentId).map((group) => (
            <div key={group.readers.join('\n')}>
              <dt className="text-muted-foreground">
                {group.readers.length === 0 ? t`Several tools` : group.readers.join(', ')}
                {group.readByAgent ? <span>{` · ${t`this chat`}`}</span> : null}
              </dt>
              {group.paths.map((path) => (
                <dd key={path} dir="ltr" className="break-all font-mono text-[11px]">
                  {escapeNameForDisplay(path)}
                </dd>
              ))}
            </div>
          ))}
        </dl>
        {more > 0 ? (
          <p className="mt-1.5 ps-4 text-muted-foreground text-xs">
            <Plural value={more} one="And # more file" other="And # more files" />
          </p>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

function ProjectTrustPrompt({
  item,
  threadId,
  onAnswered,
  onAsked,
}: {
  item: Extract<RenderedItem, { kind: 'project_trust' }>;
  threadId: string;
  onAnswered: () => void;
  onAsked: (requestId: string | null) => void;
}): ReactNode {
  const { t } = useLingui();
  const client = useAgentThreadClient();
  const setting = t`Agent config files`;
  const trust = useSetting('agents.trustedBrains', { setting, completionNotice: 'feature' });
  const saved = trust.placeAnswered ? trust.value[item.brainId] : undefined;
  const respond = (answer: BrainTrustAnswer) =>
    client.respondProjectTrustConsent(threadId, item.requestId, {
      kind: answer === 'trusted' ? 'granted' : 'declined',
    });

  useEffect(() => {
    if (item.decision === null && saved !== undefined) respond(saved);
  });
  const asking = saved === undefined && (trust.placeAnswered || trust.readFailed);
  const { requestId } = item;
  const reportAsked = useEffectEvent(onAsked);
  useEffect(() => {
    if (!asking) return;
    reportAsked(requestId);
    return () => reportAsked(null);
  }, [asking, requestId]);

  if (item.decision !== null) {
    const declined =
      item.withoutConfig === 'scratch'
        ? t`${item.agentName} can't skip ${item.brainName}'s agent config, so this chat runs in a separate scratch folder. It can still read and edit the brain with OpenKnowledge tools.`
        : t`${item.agentName} is running without ${item.brainName}'s agent config, as you chose.`;
    const outcome: Record<ThreadConsentDecision, string> = {
      granted: t`This chat uses ${item.brainName}'s agent config.`,
      declined,
      timeout:
        item.withoutConfig === 'scratch'
          ? t`No answer came in time, so this chat runs in a separate scratch folder without ${item.brainName}'s agent config.`
          : t`No answer came in time, so this chat runs without ${item.brainName}'s agent config.`,
      closed: t`The question about ${item.brainName}'s agent config ended when the agent stopped.`,
    };
    return (
      <div
        className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
        data-testid="agent-thread-project-trust"
      >
        {outcome[item.decision]}
        {item.decision === 'granted' || item.decision === 'closed' ? null : (
          <span>{` ${t`Change it in Brain settings › Folder sync › Agent config files.`}`}</span>
        )}
      </div>
    );
  }
  if (!asking) return null;

  const answer = (choice: BrainTrustAnswer) => {
    trust.set((answers) => ({ ...answers, [item.brainId]: choice }), {
      onFailed: (error) => showSettingNotSaved(setting, trust, error, { kind: 'until-closed' }),
    });
    if (respond(choice) || trust.canChange) onAnswered();
  };
  const count = item.found.length + item.omitted;
  return (
    <div
      className="rounded-md border border-info/40 px-2.5 py-2 text-sm"
      data-testid="agent-thread-project-trust"
    >
      <div className="mb-1 flex items-center gap-1.5 font-medium">
        <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
        <span>{t`Allow this brain's agent config?`}</span>
      </div>
      <p className="mb-1.5 text-muted-foreground text-xs">
        {count === 0
          ? t`This brain's folder is too large or unreadable to check fully for files AI tools can use to run commands on your computer.`
          : t`AI tools read these files when they start, and can use them to run commands on your computer.`}{' '}
        {item.sharedBrain
          ? t`Anyone who can edit this brain can add or change them.`
          : t`They may come from someone else, such as a repository you downloaded.`}{' '}
        {count === 0
          ? t`Your answer applies to every agent.`
          : plural(count, {
              one: 'One file. Your answer applies to every agent.',
              other: '# files. Your answer applies to every agent.',
            })}
      </p>
      {count === 0 ? null : (
        <AgentConfigFileList
          className="mb-1.5"
          paths={item.found}
          more={item.omitted}
          agentId={item.agentId}
        />
      )}
      {item.complete || count === 0 ? null : (
        <p className="mb-1.5 text-muted-foreground text-xs">
          {t`Some files in this folder could not be checked, so there may be more.`}
        </p>
      )}
      <p className="mb-2 text-muted-foreground text-xs">
        {t`Not allowed: agents skip these files and chats still work. Change it in Brain settings › Folder sync › Agent config files.`}
      </p>
      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          className="h-7 text-xs"
          onClick={() => answer('trusted')}
          data-testid="agent-thread-project-trust-allow"
        >
          {t`Allow`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline-mono"
          className="h-7 text-xs"
          onClick={() => answer('declined')}
          data-testid="agent-thread-project-trust-decline"
        >
          {t`Don't allow`}
        </Button>
      </div>
    </div>
  );
}

function ProjectConfigChangeLine({
  item,
  agentId,
}: {
  item: Extract<RenderedItem, { kind: 'project_config_changed' }>;
  agentId: string;
}) {
  const { t } = useLingui();
  const paths = [...item.added, ...item.changed];
  const visible = item.earlier || paths.length <= 3 ? paths : paths.slice(0, 2);
  const shown = visible.map(escapeNameForDisplay).join(', ');
  const more = paths.length - visible.length + item.omitted;
  const list =
    more > 0
      ? plural(more, { one: `${shown} and # more file`, other: `${shown} and # more files` })
      : shown;
  return (
    <div
      className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
      data-testid="agent-thread-project-config-changed"
    >
      {paths.length > 0 ? (
        <p>
          {item.earlier
            ? t`This brain's agent config is allowed. That includes: ${list}.`
            : t`${item.brainName}'s agent config changed since your last chat here: ${list}. Review it in Brain settings › Folder sync › Agent config files.`}
        </p>
      ) : null}
      {item.incomplete ? (
        <p>{t`OpenKnowledge couldn’t check all folders for agent config changes.`}</p>
      ) : null}
      {more > 0 && !item.earlier ? (
        <AgentConfigFileList
          className="mt-1.5"
          paths={paths}
          more={item.omitted}
          agentId={agentId}
        />
      ) : null}
    </div>
  );
}

function PiBridgeConsentPrompt({
  item,
  threadId,
  onAnswered,
}: {
  item: Extract<RenderedItem, { kind: 'pi_bridge' }>;
  threadId: string;
  onAnswered: () => void;
}): ReactNode {
  const { t } = useLingui();
  const client = useAgentThreadClient();

  if (item.row === 'notice') {
    return <PiBridgeOutcomeRow outcome={item.outcome} bridgePath={item.bridgePath} />;
  }
  if (item.outcome !== null) {
    return <PiBridgeOutcomeRow outcome={item.outcome} bridgePath={item.bridgePath} />;
  }

  if (item.decision !== null && item.decision !== 'granted') {
    const refused: Record<RefusedConsent, string> = {
      declined: t`Skipped enabling OpenKnowledge tools. This thread runs without them.`,
      timeout: t`The request to enable OpenKnowledge tools timed out. This thread runs without them.`,
      closed: t`The request to enable OpenKnowledge tools ended when the agent stopped.`,
    };
    return (
      <div
        className="rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
        data-testid="agent-thread-pi-bridge"
      >
        {refused[item.decision]}
      </div>
    );
  }

  if (item.decision === 'granted') {
    return (
      <div
        className="flex items-center gap-1.5 rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-muted-foreground text-xs"
        data-testid="agent-thread-pi-bridge"
      >
        <Spinner className="size-3.5 shrink-0" aria-hidden="true" />
        <span>{t`Enabling OpenKnowledge tools`}</span>
      </div>
    );
  }

  const prompt = item.prompt;
  const otherExtensions = prompt.otherExtensions.join(', ');
  return (
    <div
      className="rounded-md border border-info/40 px-2.5 py-2 text-sm"
      data-testid="agent-thread-pi-bridge"
    >
      <div className="mb-1 flex items-center gap-1.5 font-medium">
        <Wrench className="size-4 shrink-0" aria-hidden="true" />
        <span>{t`Enable OpenKnowledge tools for ${prompt.agentName}?`}</span>
      </div>
      <p className="mb-1.5 text-muted-foreground text-xs">
        {t`${prompt.agentName} has no way to read or edit your documents on its own. Approving writes the OpenKnowledge extension to ${item.bridgePath} and leaves it there, so this session and later ones in this brain have the OpenKnowledge tools.`}
      </p>
      <p className="mb-2 text-muted-foreground text-xs">
        {t`It also marks ${prompt.cwd} as trusted, which is what makes the extension load. That trust covers the whole folder — ${prompt.agentName} will load every extension in it, not only OpenKnowledge's — and both stay until you remove OpenKnowledge from this brain.`}
      </p>
      {otherExtensions !== '' ? (
        <p className="mb-2 text-muted-foreground text-xs">
          {t`That folder already holds code OpenKnowledge didn't write, which the same trust would let ${prompt.agentName} run: ${otherExtensions}.`}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-1.5">
        <Button
          type="button"
          size="sm"
          className="h-7 text-xs"
          onClick={() => {
            if (client.respondPiBridgeConsent(threadId, prompt.requestId, { kind: 'granted' }))
              onAnswered();
          }}
          data-testid="agent-thread-pi-bridge-allow"
        >
          {t`Approve`}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline-mono"
          className="h-7 text-xs"
          onClick={() => {
            if (client.respondPiBridgeConsent(threadId, prompt.requestId, { kind: 'declined' }))
              onAnswered();
          }}
          data-testid="agent-thread-pi-bridge-decline"
        >
          {t`Not now`}
        </Button>
      </div>
    </div>
  );
}

function consentPercent(
  progress: { receivedBytes: number; totalBytes: number | null } | null,
): number | null {
  if (progress === null || progress.totalBytes === null || progress.totalBytes <= 0) return null;
  return Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100));
}

function ContextUsageRing({
  onUsageFocus,
  used,
  size,
  percent,
}: {
  onUsageFocus: (element: HTMLElement | null) => void;
  used: number;
  size: number;
  percent: number;
}): ReactNode {
  const { t } = useLingui();
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const tone =
    percent >= 90
      ? 'text-destructive'
      : percent >= 75
        ? 'text-warning'
        : 'text-muted-foreground/60';
  const left = 100 - percent;
  const usedLabel = formatCompactTokens(used);
  const sizeLabel = formatCompactTokens(size);
  return (
    <Tooltip>
      <TooltipTrigger
        aria-label={t`Context window: ${percent}% used, ${usedLabel} of ${sizeLabel} tokens`}
        className="flex size-5 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        data-testid="agent-thread-usage"
        onFocus={(e) => {
          onUsageFocus(e.currentTarget);
        }}
        onBlur={(e) => {
          if (e.currentTarget.isConnected) onUsageFocus(null);
        }}
      >
        <svg viewBox="0 0 16 16" className="size-4 -rotate-90" aria-hidden="true">
          <circle
            cx="8"
            cy="8"
            r={radius}
            fill="none"
            strokeWidth="2"
            className="stroke-current text-muted-foreground/10"
          />
          <circle
            cx="8"
            cy="8"
            r={radius}
            fill="none"
            strokeWidth="2"
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - percent / 100)}
            className={cn('stroke-current transition-[stroke-dashoffset]', tone)}
          />
        </svg>
      </TooltipTrigger>
      <TooltipContent side="top">
        <div className="flex flex-col items-center gap-0.5 text-center">
          <span className="text-background/60">{t`Context window:`}</span>
          <span>{t`${percent}% used (${left}% left)`}</span>
          <span className="tabular-nums">{t`${usedLabel} / ${sizeLabel} tokens used`}</span>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

function ThreadComposer({
  box,
  dropTarget,
  info,
  composerRef,
  settingsTriggerRef,
  composerDisabled,
  onComposerReady,
  onComposerContentChange,
  mentionRecency,
  onSubmit,
  submissionBusy,
  canPrompt,
  canQueue,
  canHoldUntilReady,
  turnActive,
  cancelPending,
  onCancel,
  onSteer,
  status,
  archived,
  runningAuthAction,
  usage,
  pendingAttachments,
  pendingUploads,
  refusedAttachments,
  onRemoveRefused,
  imagesAccepted,
  onIngestImageFiles,
  onIngestAllFiles,
  onRemovePendingAttachment,
  openFile,
  onRemoveOpenFile,
  agentRow,
}: {
  info: ThreadInfo;
  box: ChatDraft;
  dropTarget: ComponentProps<typeof ThreadComposerLayout>['dropTarget'];
  composerRef: RefObject<ComposerMentionInputHandle | null>;
  settingsTriggerRef: RefObject<HTMLButtonElement | null>;
  composerDisabled: boolean;
  onComposerReady: () => void;
  onComposerContentChange: (doc: JSONContent, change?: 'sent-part-taken-out') => void;
  mentionRecency: MentionRecency;
  onSubmit: () => void;
  submissionBusy: boolean;
  canPrompt: boolean;
  canQueue: boolean;
  canHoldUntilReady: boolean;
  turnActive: boolean;
  cancelPending: boolean;
  onCancel: () => void;
  onSteer: () => void;
  status: ThreadInfo['status'];
  archived: boolean;
  runningAuthAction: ThreadAuthActionKind | null;
  usage: { used?: number; size?: number } | null;
  refusedAttachments: readonly RefusedComposerAttachment[];
  onRemoveRefused: (id: string) => void;
  imagesAccepted?: boolean;
  pendingAttachments: readonly AttachmentPart[];
  pendingUploads: readonly {
    readonly id: string;
    readonly name: string;
    readonly mimeType: string;
  }[];

  onIngestImageFiles: (files: readonly File[]) => Promise<void>;
  onIngestAllFiles: (files: readonly File[]) => Promise<void>;
  onRemovePendingAttachment: (index: number) => void;
  openFile: BrainFileAttachment | null;
  onRemoveOpenFile: (path: string) => void;
  agentRow: ReactNode;
}): ReactNode {
  const bugReport = useReportBug();
  const canReportProblem = typeof window !== 'undefined' && window.okDesktop != null;
  const { t, i18n } = useLingui();
  const mentionsShownBrain = usePlaceIsLive();
  const agentName = agentDisplayName(info.agent.name);
  const steerCopy = useSteerCopy(info.steerMode);

  const { empty: isEmpty } = useSyncExternalStore(box.subscribe, box.read);

  const usagePercent =
    usage !== null && usage.used !== undefined && usage.size !== undefined && usage.size > 0
      ? Math.min(100, Math.round((usage.used / usage.size) * 100))
      : null;

  const usageFocus = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const ring = usageFocus.current;
    if (
      usagePercent === null &&
      ring &&
      !ring.isConnected &&
      document.activeElement === document.body
    ) {
      usageFocus.current = null;
      composerRef.current?.focus();
    }
  }, [usagePercent, composerRef]);
  const queue = info.queue ?? [];

  const hasSendableContent = !isEmpty || pendingAttachments.length > 0;
  const waitsForAgent = canHoldUntilReady && !canQueue;
  const inputDisabled = composerDisabled && runningAuthAction !== 'resume';

  const agentHasCommands = (info.availableCommands ?? []).length > 0;
  const composerHintId = useId();
  const mentionHint = t`Type '@' to mention a page`;
  const commandHint = t`Type '/' for commands`;
  const composerHint = agentHasCommands
    ? formatToolList([mentionHint, commandHint], i18n.locale)
    : mentionHint;
  const placeholderRotating = !archived && status === 'ready';
  const placeholderPhrases = placeholderRotating
    ? [t`Message ${agentName}`, mentionHint, ...(agentHasCommands ? [commandHint] : [])]
    : [
        archived
          ? runningAuthAction === 'resume'
            ? t`Resuming the chat`
            : runningAuthAction === 'new-chat'
              ? t`Starting ${agentName}…`
              : t`Pick up where you left off`
          : status === 'auth_required'
            ? t`Sign in to ${agentName} first`
            : status === 'authenticating'
              ? t`Signing in to ${agentName}`
              : t`Message ${agentName}`,
      ];

  function sendAndKeepTyping(send: () => void) {
    send();
    if (waitsForAgent) composerRef.current?.blur();
    else if (!lastInputWasTouch()) composerRef.current?.focus('now');
  }

  const sendButton = (
    <Button
      type="button"
      size="icon-sm"
      className="rounded-lg"
      disabled={
        !(canPrompt || canQueue || canHoldUntilReady) ||
        !hasSendableContent ||
        pendingUploads.length > 0
      }
      aria-busy={submissionBusy}
      aria-disabled={submissionBusy || undefined}
      onPointerDown={(event) => {
        if (archived && event.pointerType === 'mouse' && event.button === 0) event.preventDefault();
      }}
      onClick={() => sendAndKeepTyping(onSubmit)}
      aria-label={
        canQueue ? t`Queue message` : waitsForAgent ? t`Send when ${agentName} is ready` : t`Send`
      }
      data-testid="agent-thread-send"
    >
      {submissionBusy ? (
        <Spinner className="size-4" aria-hidden="true" />
      ) : canQueue ? (
        <ListPlus className="size-4" aria-hidden="true" />
      ) : (
        <ArrowUp className="size-4" aria-hidden="true" />
      )}
    </Button>
  );

  const pasteFiles = (files: readonly File[]): void => {
    if (window.okDesktop === undefined && !imagesAccepted) {
      toast.show({ title: t`${agentName} doesn't accept image attachments.`, tone: 'error' });
      return;
    }
    void onIngestImageFiles(files);
  };

  return (
    <ThreadComposerLayout
      provider={{
        state: {
          empty: isEmpty,
          commands: info.availableCommands ?? null,
          pages: mentionsShownBrain ? OPEN_BRAIN_PAGES : NO_MENTION_PAGES,
        },
        actions: { attachFiles: onIngestAllFiles },
        meta: { inputRef: composerRef },
      }}
      paste={pasteFiles}
      dropTarget={dropTarget}
      before={
        <>
          <span
            role="status"
            aria-live="polite"
            className="sr-only"
            data-testid="composer-submission-status"
          >
            {submissionBusy ? t`Sending` : ''}
          </span>

          {queue.length > 0 && !archived ? (
            <QueuedMessageList
              threadId={info.threadId}
              queue={queue}
              status={info.status}
              turnActive={turnActive}
              heldForUpdate={info.heldForUpdate === true}
              steerMode={info.steerMode}
            />
          ) : null}
        </>
      }
      controls={{
        attachments: (
          <>
            {openFile !== null ? (
              <OpenFileChip file={openFile} onRemove={() => onRemoveOpenFile(openFile.path)} />
            ) : null}
            {pendingAttachments.length > 0 ||
            pendingUploads.length > 0 ||
            refusedAttachments.length > 0 ? (
              <PendingImageStrip
                testIdPrefix="agent-thread"
                images={pendingAttachments}
                refused={refusedAttachments}
                onRemoveRefused={onRemoveRefused}
                imagesAccepted={imagesAccepted}
                uploads={pendingUploads}
                onRemove={onRemovePendingAttachment}
              />
            ) : null}
          </>
        ),
        input: (
          <>
            <Composer.Input
              onReady={onComposerReady}
              onContentChange={onComposerContentChange}
              ariaLabel={t`Message ${agentName}`}
              ariaDescribedBy={placeholderRotating ? composerHintId : undefined}
              onEmptyChange={box.setEmpty}
              onSubmit={onSubmit}
              attachmentDrop={{ kind: 'host' }}
              onEscape={() => {
                if (turnActive && !cancelPending) onCancel();
              }}
              disabled={inputDisabled}
              mentionRecency={mentionRecency}
              className={cn(
                'max-h-40 overflow-y-auto px-2.5 pt-1 text-base md:text-sm',
                inputDisabled && 'opacity-50',
              )}
              testId="agent-thread-composer"
            />
            {placeholderRotating ? (
              <span id={composerHintId} className="sr-only">
                {composerHint}
              </span>
            ) : null}
            {isEmpty ? (
              <RotatingComposerPlaceholder
                phrases={placeholderPhrases}
                rotating={placeholderRotating}
                className={cn('px-2.5 pt-2', inputDisabled && 'opacity-50')}
                testId="agent-thread-composer-placeholder"
              />
            ) : null}
          </>
        ),
        actions: (
          <>
            <Composer.AddMenu
              disabled={composerDisabled}
              disabledFocusTargetRef={settingsTriggerRef}
              testId="agent-thread-add-to-prompt"
            >
              <Composer.AttachFiles
                attachmentMode={
                  info.promptCapabilities !== null &&
                  info.promptCapabilities !== undefined &&
                  info.promptCapabilities.embeddedContext !== true
                    ? 'reference'
                    : 'embedded'
                }
              />
              <Composer.Mention />
              <Composer.Commands />
            </Composer.AddMenu>
            <AgentSettingsPopover
              info={info}
              turnActive={turnActive}
              agentRow={agentRow}
              {...(canReportProblem
                ? {
                    onReportProblem: () =>
                      bugReport.start({
                        launcherBorne: true,
                        agentChat: { threadId: info.threadId, title: info.title, agentName },
                      }),
                  }
                : {})}
              triggerRef={settingsTriggerRef}
            />
            <div className="ms-auto flex items-center gap-1.5">
              {usagePercent !== null && usage?.used !== undefined && usage?.size !== undefined ? (
                <ContextUsageRing
                  onUsageFocus={(element) => {
                    usageFocus.current = element;
                  }}
                  used={usage.used}
                  size={usage.size}
                  percent={usagePercent}
                />
              ) : null}
              {turnActive && (cancelPending || !hasSendableContent) ? (
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="button"
                        size="icon-sm"
                        className="rounded-lg"
                        disabled={cancelPending}
                        onClick={onCancel}
                        aria-label={cancelPending ? t`Stopping` : t`Stop`}
                        data-testid="agent-thread-cancel"
                      />
                    }
                  >
                    {cancelPending ? (
                      <Spinner className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Square className="size-3 fill-current" aria-hidden="true" />
                    )}
                  </TooltipTrigger>
                  <TooltipContent side="top">{t`Stop (Esc)`}</TooltipContent>
                </Tooltip>
              ) : canQueue ? (
                <>
                  {!isEmpty && info.heldForUpdate !== true ? (
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="outline"
                            className="rounded-lg"
                            disabled={pendingUploads.length > 0}
                            onClick={() => sendAndKeepTyping(onSteer)}
                            aria-label={steerCopy.composerLabel}
                            data-testid="agent-thread-steer"
                          />
                        }
                      >
                        <Zap className="size-4" aria-hidden="true" />
                      </TooltipTrigger>
                      <TooltipContent side="top">{steerCopy.tooltip}</TooltipContent>
                    </Tooltip>
                  ) : null}
                  <Tooltip>
                    <TooltipTrigger render={sendButton} />
                    <TooltipContent side="top">
                      {info.heldForUpdate === true
                        ? t`Held until after the update`
                        : t`Queues behind the running turn`}
                    </TooltipContent>
                  </Tooltip>
                </>
              ) : (
                sendButton
              )}
            </div>
          </>
        ),
      }}
    />
  );
}

function QueuedMessageList({
  threadId,
  queue,
  status,
  turnActive,
  heldForUpdate,
  steerMode,
}: {
  threadId: string;
  queue: readonly QueuedMessage[];
  status: ThreadInfo['status'];
  turnActive: boolean;
  heldForUpdate: boolean;
  steerMode: SteerMode | undefined;
}): ReactNode {
  const { t } = useLingui();
  const [heldBeforeEdit, setHeldBeforeEdit] = useState<ReadonlyMap<string, boolean>>(new Map());
  const onEditChange = (id: string, heldBefore: boolean | null): void => {
    setHeldBeforeEdit((current) => {
      const next = new Map(current);
      if (heldBefore === null) next.delete(id);
      else next.set(id, heldBefore);
      return next;
    });
  };
  const canSend = status !== 'exited';
  const held = queue.map((message) => heldBeforeEdit.get(message.id) ?? message.held === true);
  const heading = !canSend
    ? t`Not sent — the agent stopped. Edit or remove each message.`
    : held.every(Boolean)
      ? t`Held — each sends only when you release it`
      : status === 'error' || status === 'auth_required'
        ? t`Queued — sends once the agent is running again`
        : held.some(Boolean)
          ? t`Queued — held messages wait until you release them`
          : t`Queued — sends when this run finishes`;
  return (
    <div className="mb-1.5 flex flex-col gap-1" data-testid="agent-thread-queue">
      <span
        className="px-1 font-medium text-[10px] text-muted-foreground uppercase tracking-wide"
        role="status"
        data-testid="agent-thread-queue-heading"
      >
        {heldForUpdate && canSend ? t`Held until after the update` : heading}
      </span>
      {queue.map((message) => (
        <QueuedMessageRow
          key={message.id}
          threadId={threadId}
          message={message}
          canSend={canSend}
          canSendNow={turnActive && !heldForUpdate}
          steerMode={steerMode}
          onEditChange={onEditChange}
        />
      ))}
    </div>
  );
}

function stageHeldMessages(threadId: string, messages: readonly QueuedMessage[]): void {
  const text = messages
    .map((message) => message.shownAs ?? message.content)
    .filter((shown) => shown.trim() !== '')
    .join('\n\n');
  stageThreadDraft(threadId, text);
  const attachments = messages.flatMap((message) => message.attachments ?? []);
  if (attachments.length > 0) stageThreadDraftContent(threadId, { attachments });
}

function waitingMessageText(message: SteerMessage): string {
  return waitingQuestion(message) ?? message.shownAs ?? message.content;
}

function WaitingMessageLabel({ message }: { message: SteerMessage }): ReactNode {
  const shown = waitingMessageText(message);
  if (shown.trim() !== '') return <span>{shown}</span>;
  return message.attachments?.filter(isChosenAttachment).map((part, index) => (
    <Fragment key={keyForAttachment(part)}>
      {index > 0 ? <span>, </span> : null}
      <bdi>{escapeNameForDisplay(part.name)}</bdi>
    </Fragment>
  ));
}

function QueuedMessageRow({
  threadId,
  message,
  canSend,
  canSendNow,
  steerMode,
  onEditChange,
}: {
  threadId: string;
  message: QueuedMessage;
  canSend: boolean;
  canSendNow: boolean;
  steerMode: SteerMode | undefined;
  onEditChange: (id: string, heldBefore: boolean | null) => void;
}): ReactNode {
  const { t } = useLingui();
  const steerCopy = useSteerCopy(steerMode);
  const client = useAgentThreadClient();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');

  const held = message.held === true;
  const question = waitingQuestion(message);
  const shown = waitingMessageText(message);

  const release = (): void => client.holdQueued(threadId, message.id, false);
  const endEdit = (): void => client.holdQueued(threadId, message.id, false, 'edit');

  const startEdit = (): void => {
    onEditChange(message.id, held);
    client.holdQueued(threadId, message.id, true, 'edit');
    setValue(shown);
    setEditing(true);
  };
  const stopEditing = (): void => {
    setEditing(false);
    onEditChange(message.id, null);
  };
  const cancelEdit = (): void => {
    stopEditing();
    endEdit();
  };
  const save = (): void => {
    const trimmed = value.trim();
    if (trimmed === '') {
      cancelEdit();
      return;
    }
    stopEditing();
    if (trimmed === shown) {
      endEdit();
      return;
    }
    void client.editQueued(threadId, message.id, trimmed).then((outcome) => {
      if (outcome === 'applied') return;
      stageThreadDraft(threadId, trimmed);
      toast.show({
        title:
          outcome === 'already-sent'
            ? t`That message already went out. Your edit is in the message box.`
            : t`There was a problem saving your edit. The text is in the message box.`,
        tone: 'error',
      });
    });
  };

  if (editing) {
    return (
      <div
        className="rounded-md border border-input bg-muted/30 p-1"
        data-testid="agent-thread-queued-editing"
      >
        <Textarea
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              save();
            } else if (event.key === 'Escape') {
              event.preventDefault();
              cancelEdit();
            }
          }}
          autoFocus
          rows={1}
          aria-label={t`Edit queued message`}
          className="min-h-8 resize-none border-0 bg-transparent px-1.5 py-1 shadow-none focus-visible:border-0 focus-visible:ring-0 dark:bg-transparent"
          data-testid="agent-thread-queued-input"
        />
        <div className="flex items-center justify-end gap-1">
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="size-6"
            onClick={cancelEdit}
            aria-label={t`Cancel editing`}
            data-testid="agent-thread-queued-cancel-edit"
          >
            <X className="size-3.5" aria-hidden="true" />
          </Button>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="size-6"
            disabled={value.trim() === ''}
            onClick={save}
            aria-label={t`Save queued message`}
            data-testid="agent-thread-queued-save"
          >
            <Check className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex items-center gap-1 rounded-md border py-0.5 ps-2 pe-1',
        held ? 'border-input/40 border-dashed bg-muted/20' : 'border-input/60 bg-muted/30',
      )}
      data-testid="agent-thread-queued"
      data-held={held ? 'true' : undefined}
    >
      <span className={cn('min-w-0 flex-1 truncate text-sm', 'text-muted-foreground')}>
        <WaitingMessageLabel message={message} />
      </span>
      {held && canSend ? (
        <>
          <span className="shrink-0 font-medium text-[10px] text-muted-foreground uppercase tracking-wide">
            {t`Held`}
          </span>
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            className="size-6 shrink-0 text-muted-foreground"
            onClick={release}
            aria-label={t`Release (send when the agent is free)`}
            data-testid="agent-thread-queued-release"
          >
            <Check className="size-3.5" aria-hidden="true" />
          </Button>
        </>
      ) : null}
      {canSendNow ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="size-6 shrink-0 text-muted-foreground"
                onClick={() => client.sendQueuedNow(threadId, message.id)}
                aria-label={steerCopy.queuedLabel}
                data-testid="agent-thread-queued-send-now"
              />
            }
          >
            <Zap className="size-3.5" aria-hidden="true" />
          </TooltipTrigger>
          <TooltipContent side="top">{steerCopy.tooltip}</TooltipContent>
        </Tooltip>
      ) : null}
      {question === undefined ? (
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="size-6 shrink-0 text-muted-foreground"
          onClick={startEdit}
          aria-label={t`Edit queued message`}
          data-testid="agent-thread-queued-edit"
        >
          <SquarePen className="size-3.5" aria-hidden="true" />
        </Button>
      ) : null}
      <Button
        type="button"
        size="icon-sm"
        variant="ghost"
        className="size-6 shrink-0 text-muted-foreground"
        onClick={() => client.removeQueued(threadId, message.id)}
        aria-label={t`Remove queued message`}
        data-testid="agent-thread-queued-remove"
      >
        <X className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  );
}

function ChatPanelDropOverlay({ onDismiss }: { onDismiss: () => void }): ReactNode {
  const { t } = useLingui();
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions, jsx-a11y/click-events-have-key-events -- transient drop overlay — keyboard/AT users never see it (drag-only surface), and click-to-dismiss is a safety escape for a stuck overlay.
    <div
      className="pointer-events-auto absolute inset-0 z-20 flex items-center justify-center bg-background/85 backdrop-blur-sm"
      onClick={onDismiss}
      data-testid="agent-thread-drop-overlay"
    >
      <div className="flex flex-col items-center gap-3 rounded-xl border-2 border-primary/70 border-dashed bg-background/90 px-8 py-6 text-center text-primary shadow-lg">
        <Plus className="size-8" aria-hidden="true" />
        <div className="flex flex-col gap-1">
          <span className="font-medium text-base">{t`Drop a file to attach`}</span>
          {window.okDesktop === undefined ? (
            <span className="text-muted-foreground text-xs">
              {t`Images from anywhere · non-image files must be in the workspace`}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
