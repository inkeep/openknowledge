import type { AttachmentPart } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type HandoffTarget,
  type TargetData,
  TERMINAL_CLIS,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { JSONContent } from '@tiptap/core';
import {
  type ReactNode,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { localBrainPath } from '@/cloud-web/this-computer-paths';
import { PendingImageStrip } from '@/components/acp/PendingImageStrip';
import { Composer } from '@/components/Composer';
import {
  clearComposerDraft,
  clearComposerWords,
  getComposerDraft,
  keepArrivalEditHere,
  promptIsOnItsWay,
  promptWaitsForAgent,
  putIntoQuestion,
  sentComposerDraft,
  setComposerDraftAgent,
  setComposerDraftDoc,
  subscribeComposerDraft,
  useDraftSettlement,
  useHoldsPromptOnItsWay,
  wordsChangedOutsideDraft,
} from '@/components/composer-draft-store';
import {
  type CreateScenario,
  useCreateSuggestions,
} from '@/components/empty-state/use-create-suggestions';
import { AgentLauncherButton } from '@/components/handoff/launcher/AgentLauncherButton';
import { NoAgentsNotice } from '@/components/handoff/launcher/NoAgentsNotice';
import {
  type LauncherTerminalCliSource,
  useAgentLauncherWithDefault,
} from '@/components/handoff/launcher/use-agent-launcher';
import { useClisWithoutTerminal } from '@/components/handoff/launcher/use-clis-without-terminal';
import {
  buildCreateHandoffInput,
  buildThreadLaunchInput,
  composerBrain,
  getDisplayNameDefault,
  startAgentThreadForInput,
  useHandoffDispatch,
} from '@/components/handoff/useHandoffDispatch';
import { Button } from '@/components/ui/base-button';
import { useLaunchError } from '@/components/use-launch-error';
import { useNoAgentsAttachmentHint } from '@/components/use-no-agents-attachment-hint';
import type {
  ComposerAttachmentDropPolicy,
  ComposerMentionInputHandle,
} from '@/editor/ComposerMentionInput';
import {
  composerDocHasContent,
  composerDocOf,
  readComposerDoc,
} from '@/editor/composer-mention/composer-doc';
import {
  type MentionPageSource,
  OPEN_BRAIN_PAGES,
} from '@/editor/composer-mention/composer-mention';
import { SLASH_COMMANDS_OFF } from '@/editor/composer-mention/composer-slash-command';
import { useComposerAttachments } from '@/editor/use-composer-attachments';
import { useAgentCommands } from '@/lib/acp/agent-commands';
import { prepareChatLaunch, shownChatPlace } from '@/lib/acp/chat-launch';
import { clickStamp } from '@/lib/acp/chat-open-timing';
import { enabledOverridesOnTheirWay } from '@/lib/acp/enabled-agents';
import { attachFilesAgainCopy } from '@/lib/acp/launch-agent-thread';
import {
  type LauncherRecipient,
  type LauncherSelection,
  launcherSelectionKey,
  launcherSelectionName,
  pickAwaitsAnswer,
} from '@/lib/acp/launcher-selection';
import type { RegisteredAgent } from '@/lib/acp/registered-agents';
import { useAgentThreadClient } from '@/lib/acp/thread-client';
import { getBrainScopeSignal, getShownBrain } from '@/lib/brain-scope';
import { VISIBLE_TARGETS } from '@/lib/handoff/targets';
import { hasValidPromptInput } from '@/lib/has-valid-prompt-input';
import {
  type ArrivalAsk,
  editHomeAsk,
  homeAskClickedAt,
  peekHomeAsk,
  releaseHomeArrival,
  settleHomeAsk,
  takeArrivalPrompt,
  useHomeArrivalShown,
} from '@/lib/home-ask';
import { readShownLocalBrainFolder } from '@/lib/local-brain-folder';
import { thisDeviceOnboardingStore, useOnboardingCardState } from '@/lib/onboarding-card-store';
import { recordOnboardingUsedAgents } from '@/lib/onboarding-signals';
import { toast } from '@/lib/toast';
import {
  parseStickyThreadAgent,
  TERMINAL_CLI_ID,
  terminalCliId,
  threadAgentId,
  useStickyAgent,
} from '@/lib/unified-agent-store';
import { useBrain } from '@/lib/use-brain';
import { cn } from '@/lib/utils';

type ArrivalPlan =
  | { readonly kind: 'send'; readonly route: LauncherRecipient }
  | { readonly kind: 'refuse'; readonly reason: string };

export interface ComposerHandOffAsk {
  readonly instruction: string;
  readonly doc: JSONContent | null;
  readonly files: readonly File[];
  readonly seedFilesNotReceived: readonly File[];
  readonly agent: string;
  readonly agentName: string;
}

export type ComposerHandOffOutcome =
  | { readonly kind: 'handed-off' }
  | { readonly kind: 'refused'; readonly reason: string };

interface CreatePromptComposerProps {
  readonly scenario: CreateScenario;
  readonly prompts?: CreateScenario;
  readonly className?: string;
  readonly actions?: ReactNode;
  readonly target?: ReactNode;
  readonly peek?: ReactNode;
  readonly onInputFocusChange?: (focused: boolean) => void;
  readonly onNoticeOnly?: () => void;
  readonly handOff?: (ask: ComposerHandOffAsk) => ComposerHandOffOutcome;
  readonly seedText?: string;
  readonly seedDoc?: JSONContent;
  readonly seedFiles?: readonly File[];
  readonly onChatStarted?: () => void;
  readonly onTransientDraftSent?: () => void;
  readonly onSeedReleased?: () => void;
  readonly onSeedFileRemoved?: (file: File) => void;
  readonly outsideApps?: boolean;
  readonly terminalCliSource?: LauncherTerminalCliSource['kind'];
  readonly pages?: MentionPageSource;
  readonly offersPrompts?: boolean;
}

interface ArrivalInInput {
  readonly id: string;
  readonly keepEdit: ReturnType<typeof keepArrivalEditHere>;
}

interface AskedArrival {
  readonly arrivalId: string;
  readonly content: string;
  readonly picks: number;
  readonly heldParts: readonly AttachmentPart[];
  readonly files: readonly File[];
}

function isAskBox(target: EventTarget): boolean {
  return target instanceof HTMLElement && target.isContentEditable;
}

function homeStillAsks(scenario: CreateScenario, words: string): boolean {
  return scenario === 'home' && peekHomeAsk()?.prompt === words;
}

export function CreatePromptComposer({
  scenario,
  prompts = scenario,
  className,
  actions,
  target,
  peek,
  onInputFocusChange,
  onNoticeOnly,
  handOff,
  seedText,
  seedDoc,
  seedFiles,
  onChatStarted,
  onTransientDraftSent,
  onSeedReleased,
  onSeedFileRemoved,
  outsideApps = true,
  terminalCliSource = 'window-terminal',
  pages = OPEN_BRAIN_PAGES,
  offersPrompts = true,
}: CreatePromptComposerProps) {
  const { t } = useLingui();
  const { dispatch } = useHandoffDispatch();
  const [folderUnreadable, setFolderUnreadable] = useState(false);
  const workspace = useBrain({ onUnreadable: () => setFolderUnreadable(true) });
  const stickyId = useStickyAgent();
  const clisWithoutTerminal = useClisWithoutTerminal();
  const transientDraft = onTransientDraftSent !== undefined;
  const [heldArrival, setHeldArrival] = useState<string | null>(null);
  const [unsavedPick, setUnsavedPick] = useState<string | null>(null);
  const unsavedPickByHand = useRef<string | null>(null);
  const savedPick = useSyncExternalStore(subscribeComposerDraft, () => getComposerDraft().agent);
  const [waitingArrival, setWaitingArrival] = useState<ArrivalAsk | null>(null);
  const holdsSavedDraft = !transientDraft && (heldArrival === null || waitingArrival !== null);
  const pick = holdsSavedDraft ? savedPick : unsavedPick;
  const launcher = useAgentLauncherWithDefault(stickyId, {
    pick,
    onPick: holdsSavedDraft
      ? setComposerDraftAgent
      : (agentId) => {
          unsavedPickByHand.current = agentId;
          setUnsavedPick(agentId);
        },
    outsideApps,
    terminalCliSource:
      terminalCliSource === 'confirmed'
        ? {
            kind: 'confirmed',
            clis: clisWithoutTerminal.confirmedClis,
            notRuledOut: clisWithoutTerminal.notRuledOutClis,
          }
        : { kind: terminalCliSource },
  });
  const {
    states,
    refresh: refreshInstalledAgents,
    terminalLaunch,
    settingsRead,
    selection,
    pickUnavailable,
    selectedCli,
    probeSettled,
    noAgents: noAgentsInstalled,
    discoveryFailed,
    retryDiscovery,
  } = launcher;
  const agentUnsure =
    pick === null
      ? !settingsRead
      : pickAwaitsAnswer(selection, {
          settingsRead,
          pickedHere: launcher.picks > 0,
          clisRead: !clisWithoutTerminal.firstProbePending,
        });
  const threadSelected = selection.kind === 'thread';
  const acceptsFiles = threadSelected;
  const agentCommands = useAgentCommands(threadSelected ? selection.agent.id : null);
  const commands = agentCommands ?? SLASH_COMMANDS_OFF;
  const selectedAgentId: HandoffTarget | null = launcher.selectedTarget;
  const cliSelected = selectedCli !== null;

  const inputRef = useRef<ComposerMentionInputHandle>(null);
  const arrivalInInput = useRef<ArrivalInInput | null>(null);
  const untouchedSeed = useRef<string | null>(null);
  const seedHeld = useRef(false);

  const [initialDraftDoc] = useState(() =>
    transientDraft ? undefined : (getComposerDraft().doc ?? undefined),
  );

  useDraftSettlement(
    inputRef,
    transientDraft ? undefined : untouchedSeed,
    onSeedReleased !== undefined,
  );

  const [launchError, setLaunchError] = useLaunchError();
  const launchSequence = useRef(0);
  const alertLaunch = useRef(0);
  const reportUnsent = (message: string) => {
    alertLaunch.current = 0;
    setLaunchError(message);
  };
  const threadClient = useAgentThreadClient();
  const startsEarly = scenario !== 'home';
  const {
    pendingAttachments,
    pendingUploads,
    refusedAttachments,
    removeRefused,
    fileOfRefused,
    prepareSubmission,
    getAttachments,
    filesLost,
    filesOf,
    clearSent,
    ingestFiles,
    removeAt: removePendingAttachment,
  } = useComposerAttachments({
    absPathOf:
      typeof window !== 'undefined' && window.okDesktop
        ? window.okDesktop.getPathForFile
        : undefined,
    workspaceContentDir: workspace?.contentDir,
    pathSeparator: workspace?.pathSeparator,
    keptElsewhere: (_part, file) =>
      file !== undefined && peekHomeAsk()?.files.includes(file) === true,
    ...(startsEarly ? { newChatFolder: threadClient.newChat } : {}),
    onError: (message, phase) => {
      if (phase === 'preparation') reportUnsent(message);
      else toast.show({ title: message, tone: 'error' });
    },
  });

  const addFiles: typeof ingestFiles = (files, signal) => {
    const attach = () => ingestFiles(files, signal);
    return holdsSavedDraft ? putIntoQuestion(attach, getAttachments) : attach();
  };

  const filesBelowPage = useSyncExternalStore(subscribeComposerDraft, () => {
    const { doc, files } = getComposerDraft();
    return doc === null ? 0 : (files?.count ?? 0);
  });
  const problem =
    launchError.text ??
    (holdsSavedDraft && filesBelowPage > pendingAttachments.length ? attachFilesAgainCopy() : null);

  const resolvedTarget: TargetData | null =
    selection.kind === 'desktop'
      ? (VISIBLE_TARGETS.find((target) => target.id === selection.target) ?? null)
      : null;
  const noAgentsHint = useNoAgentsAttachmentHint();
  const dropRefusalReason = ((): string | null => {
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
  const attachmentDrop: ComposerAttachmentDropPolicy = acceptsFiles
    ? {
        kind: 'accept',
        onFiles: (files) => {
          void addFiles(files);
        },
      }
    : {
        kind: 'refuse',
        ...(dropRefusalReason !== null ? { reason: dropRefusalReason } : {}),
      };

  const [isEmpty, setIsEmpty] = useState(true);

  const [emptySends, setEmptySends] = useState(0);

  function handleEmptyChange(nextEmpty: boolean) {
    setIsEmpty(nextEmpty);
    const text = inputRef.current?.getContent().instruction.trim();
    setHoldsOwnText(!nextEmpty && !suggestions.some(({ prompt }) => prompt === text));
    if (!nextEmpty) setEmptySends(0);
    if (nextEmpty && seedHeld.current) {
      seedHeld.current = false;
      releaseSeedFiles();
      onSeedReleased?.();
    }
  }

  const seedStaging = useRef<AbortController | null>(null);
  const attachSeedFiles = useEffectEvent(() => {
    if (seedStaging.current !== null || seedFiles === undefined || seedFiles.length === 0) return;
    seedStaging.current = new AbortController();
    void ingestFiles(seedFiles, seedStaging.current.signal);
  });

  function releaseSeedFiles() {
    if (seedStaging.current === null || seedFiles === undefined) return;
    seedStaging.current.abort();
    const seeded = new Set(seedFiles);
    const parts = getAttachments().filter((part) =>
      filesOf([part]).some((file) => seeded.has(file)),
    );
    if (parts.length > 0) clearSent(parts);
  }

  const receivedSeedFiles = useRef(new Set<File>());
  useEffect(() => {
    if (seedFiles === undefined) return;
    const seeded = new Set(seedFiles);
    for (const file of filesOf(pendingAttachments))
      if (seeded.has(file)) receivedSeedFiles.current.add(file);
  }, [pendingAttachments, seedFiles, filesOf]);

  const suggestions = useCreateSuggestions(prompts);
  const { usedAgents } = useOnboardingCardState(thisDeviceOnboardingStore).steps;
  const [holdsOwnText, setHoldsOwnText] = useState(initialDraftDoc !== undefined);

  const submissionPending = useRef(false);
  const [pendingRecipient, setPendingRecipient] = useState<LauncherSelection | null>(null);
  const [sendOwed, setSendOwed] = useState(false);
  const [keepsWaitingPrompt, setKeepsWaitingPrompt] = useState(
    () =>
      !transientDraft &&
      promptWaitsForAgent(
        readComposerDoc(initialDraftDoc ?? null).instruction || (seedText?.trim() ?? ''),
      ),
  );
  const holdsPromptOnItsWay = useHoldsPromptOnItsWay(
    inputRef,
    heldArrival === null ? 'shown' : 'home',
  );
  const showSubmissionPending = pendingRecipient !== null || sendOwed || holdsPromptOnItsWay;

  function endArrival(askId: string, sent: string) {
    const input = inputRef.current;
    const held = arrivalInInput.current;
    if (held?.id === askId) {
      arrivalInInput.current = null;
      setHeldArrival(null);
      const stored = input === null ? peekHomeAsk() : null;
      const edit = stored?.id === askId ? (stored.doc ?? null) : null;
      if (edit !== null && JSON.stringify(readComposerDoc(edit)) !== sent)
        held.keepEdit(edit, unsavedPickByHand.current);
      const savedDraft = getComposerDraft().doc;
      const inBox = input?.getDoc() ?? null;
      if (composerDocHasContent(inBox) && JSON.stringify(input?.getContent()) !== sent) {
        if (savedDraft === null) setComposerDraftDoc(inBox);
        else input?.prependDoc(savedDraft);
        if (savedDraft === null || unsavedPickByHand.current !== null)
          setComposerDraftAgent(unsavedPickByHand.current);
      } else if (savedDraft !== null) input?.setDoc(savedDraft);
    }
    settleHomeAsk(askId);
  }

  function sentPrompt() {
    const doc = inputRef.current?.getDoc() ?? null;
    const words = inputRef.current?.getContent().instruction ?? '';
    const standsInBox = () => inputRef.current?.getContent().instruction === words;
    if (transientDraft) return sentComposerDraft(null, { words, standsElsewhere: standsInBox });
    const arrival = arrivalInInput.current?.id ?? null;
    if (arrival === null)
      return sentComposerDraft(doc, {
        words,
        standsElsewhere: (left) =>
          standsInBox() || (left === null && homeStillAsks(scenario, words)),
      });
    const ask = peekHomeAsk();
    const written = ask?.id === arrival ? ask : { doc, prompt: words, agent: null };
    return sentComposerDraft(written.doc ?? doc, {
      words: written.prompt,
      writtenOn: 'home',
      agent: unsavedPickByHand.current ?? written.agent,
      standsElsewhere: () => standsInBox() || peekHomeAsk()?.prompt === words,
      elsewhere: {
        read() {
          const box = arrivalInInput.current?.id === arrival ? inputRef.current : null;
          if (box !== null) {
            const inBox = box.getDoc();
            return { doc: composerDocHasContent(inBox) ? inBox : null, isOpen: true };
          }
          const stored = peekHomeAsk();
          return stored?.id === arrival
            ? { doc: stored.doc ?? composerDocOf(stored.prompt), isOpen: false }
            : null;
        },
        write(left) {
          const box = arrivalInInput.current?.id === arrival ? inputRef.current : null;
          return box === null
            ? editHomeAsk(arrival, readComposerDoc(left).instruction, left)
            : box.setDoc(left);
        },
      },
    });
  }

  function clearSentPrompt() {
    if (onTransientDraftSent) {
      onTransientDraftSent();
      return;
    }
    if (arrivalInInput.current === null) {
      clearComposerWords();
      inputRef.current?.clear();
      return;
    }
    inputRef.current?.clear();
    const savedDraft = getComposerDraft().doc;
    if (savedDraft !== null) inputRef.current?.setDoc(savedDraft);
    arrivalInInput.current = null;
    setHeldArrival(null);
  }

  function clearSentBox(
    sent: string,
    arrival: string | null,
    attached: ReturnType<typeof getAttachments>,
    releaseSeed?: () => void,
  ) {
    const unedited = sent === JSON.stringify(inputRef.current?.getContent());
    const unchanged = unedited && attached === getAttachments();
    if (unchanged) {
      setLaunchError(null);
      clearSentPrompt();
    }
    if (unchanged || (unedited && window.okDesktop !== undefined)) clearSent(attached);
    if (arrival !== null) endArrival(arrival, sent);
    releaseSeed?.();
    return unchanged || inputRef.current === null ? 'cleared' : 'holds-newer-draft';
  }

  async function launchThread(
    agent: RegisteredAgent,
    home?: {
      readonly clickedAt: number | undefined;
      readonly refusal: () => string | null;
    },
  ) {
    const clickedAt = home?.clickedAt ?? clickStamp();
    if (pendingUploads.length > 0 || submissionPending.current) return;
    submissionPending.current = true;
    const sentFrom = shownChatPlace();
    const named =
      home === undefined && pick === null && enabledOverridesOnTheirWay() ? null : agent;
    setPendingRecipient(named === null ? { kind: 'none' } : { kind: 'thread', agent: named });
    const sentDraft = sentPrompt();
    const operation = async () => {
      const carriedArrival = arrivalInInput.current?.id ?? null;
      const before = JSON.stringify(inputRef.current?.getContent());
      const { instruction, mentions } = inputRef.current?.getContent() ?? {
        instruction: '',
        mentions: [],
      };
      if (!hasValidPromptInput(instruction, mentions, false)) {
        setEmptySends((sends) => sends + 1);
        return;
      }
      const releaseSeed = seedHeld.current ? onSeedReleased : undefined;
      const submission =
        window.okDesktop?.chatAttachments !== undefined ||
        window.okDesktop?.project?.checkTargetExists !== undefined
          ? await prepareSubmission()
          : { attachments: getAttachments(), attachmentDraftId: undefined };
      if (submission === null) return;
      const input = buildThreadLaunchInput({
        description: instruction,
        scenario,
        mentions,
        attachments: submission.attachments,
        attachmentDraftId: submission.attachmentDraftId,
      });
      const refusal = home?.refusal() ?? null;
      if (refusal !== null) {
        reportUnsent(refusal);
        return;
      }
      const sequence = ++launchSequence.current;
      alertLaunch.current = sequence;
      const attachedBefore = submission.attachments;
      let ownTurn = true;
      await new Promise<void>((resolve) => {
        startAgentThreadForInput(input, {
          ...(named === null ? {} : { agent: { source: named.source, id: named.id } }),
          clickedAt,
          entryPoint: home === undefined ? 'empty-state' : 'home',
          sentFrom,
          filesLost: () => filesLost(attachedBefore),
          parking: sentDraft.parking(
            () => {
              ownTurn = false;
              setKeepsWaitingPrompt(true);
              resolve();
            },
            () => {
              if (sequence === alertLaunch.current) setLaunchError(null);
            },
          ),
          onSettled: (started, message) => {
            const newerIsPending = !ownTurn && submissionPending.current;
            ownTurn = false;
            if (started === true) {
              recordOnboardingUsedAgents();
              onChatStarted?.();
              sentDraft.delivered(() =>
                newerIsPending
                  ? 'newer-send-pending'
                  : clearSentBox(before, carriedArrival, attachedBefore, releaseSeed),
              );
            } else if (started === 'forwarded') {
              sentDraft.release();
              if (carriedArrival !== null) endArrival(carriedArrival, before);
            } else sentDraft.failed();
            resolve();
            if (sequence !== alertLaunch.current) return;
            setLaunchError(
              started
                ? null
                : (message ?? t`Message not sent. Your draft was kept. Reconnect and try again.`),
            );
          },
        });
      });
    };
    await operation()
      .catch((error: unknown) => {
        console.error('[agent-thread] the send failed before the chat could start', error);
        reportUnsent(t`Message not sent. Your draft was kept. Reconnect and try again.`);
      })
      .finally(() => {
        sentDraft.failed();
        submissionPending.current = false;
        setPendingRecipient(null);
      });
  }

  function refusesAttachments(): boolean {
    if (pendingAttachments.length === 0 && pendingUploads.length === 0) return false;
    toast.show({
      title: t`This agent doesn't accept attachments — remove them or choose an in-app agent.`,
      tone: 'error',
    });
    return true;
  }

  function launchCli(cli: TerminalCli, brain = workspace) {
    if (submissionPending.current || terminalLaunch === null) return;
    const { instruction, mentions } = inputRef.current?.getContent() ?? {
      instruction: '',
      mentions: [],
    };
    if (!hasValidPromptInput(instruction, mentions, false)) {
      setEmptySends((sends) => sends + 1);
      return;
    }
    if (refusesAttachments()) return;
    const input = buildCreateHandoffInput({
      workspace: brain,
      description: instruction,
      scenario,
      mentions,
    });
    if (input === null) {
      setLaunchError(t`Couldn't send your prompt — please try again.`);
      return;
    }
    const carriedArrival = arrivalInInput.current?.id ?? null;
    const releaseSeed = seedHeld.current ? onSeedReleased : undefined;
    const sent = JSON.stringify(inputRef.current?.getContent());
    const attached = getAttachments();
    const sentDraft = sentPrompt();
    const sequence = ++launchSequence.current;
    alertLaunch.current = sequence;
    submissionPending.current = true;
    setPendingRecipient({ kind: 'cli', cli });
    setLaunchError(null);
    try {
      terminalLaunch.launchInTerminal(
        input,
        cli,
        (started) => {
          submissionPending.current = false;
          setPendingRecipient(null);
          if (!started) {
            sentDraft.failed();
            if (sequence === alertLaunch.current)
              setLaunchError(t`Message not sent. Your draft was kept. Try again.`);
            return;
          }
          recordOnboardingUsedAgents();
          onChatStarted?.();
          sentDraft.delivered(() => clearSentBox(sent, carriedArrival, attached, releaseSeed));
        },
        () => {
          if (sequence !== launchSequence.current || !sentDraft.resume()) return false;
          submissionPending.current = true;
          setPendingRecipient({ kind: 'cli', cli });
          if (sequence === alertLaunch.current) setLaunchError(null);
          return true;
        },
      );
    } catch (error) {
      sentDraft.failed();
      submissionPending.current = false;
      setPendingRecipient(null);
      throw error;
    }
  }

  function handleCreate(targetId: HandoffTarget, brain = workspace) {
    if (submissionPending.current) return;
    const { instruction, mentions } = inputRef.current?.getContent() ?? {
      instruction: '',
      mentions: [],
    };
    if (!hasValidPromptInput(instruction, mentions, false)) {
      setEmptySends((sends) => sends + 1);
      return;
    }
    if (refusesAttachments()) return;
    const input = buildCreateHandoffInput({
      workspace: brain,
      description: instruction,
      scenario,
      mentions,
    });
    if (input === null) {
      setLaunchError(t`Couldn't send your prompt — please try again.`);
      return;
    }
    const carriedArrival = arrivalInInput.current?.id ?? null;
    const before = JSON.stringify(inputRef.current?.getContent());
    const attached = getAttachments();
    const sentDraft = sentPrompt();
    const opened = () => {
      recordOnboardingUsedAgents();
      sentDraft.delivered(() => clearSentBox(before, carriedArrival, attached));
    };
    let downloadOffered = false;
    const handoff = dispatch(targetId, input, {
      onDownloadOffered: () => {
        downloadOffered = true;
      },
      installState: states[targetId],
      checkInstalled: refreshInstalledAgents,
      draft: sentDraft,
      onRetryOpened: opened,
      ...(carriedArrival === null ? {} : { failureShownBy: 'caller' as const }),
    });
    setLaunchError(null);
    const appName = getDisplayNameDefault(targetId);
    submissionPending.current = true;
    setPendingRecipient({ kind: 'desktop', target: targetId });
    const settle = () => {
      submissionPending.current = false;
      setPendingRecipient(null);
    };
    void handoff.then(
      (outcome) => {
        settle();
        if (!outcome.ok) {
          sentDraft.failed();
          if (carriedArrival !== null && !downloadOffered)
            setLaunchError(t`Not sent: ${appName} didn't open. Send again when you're ready.`);
          return;
        }
        opened();
      },
      (error: unknown) => {
        sentDraft.failed();
        settle();
        console.error('[handoff] hand-off threw before the app could open', {
          target: targetId,
          detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        });
        setLaunchError(t`Not sent`);
      },
    );
  }

  function handedOff(): boolean {
    if (handOff === undefined || selection.kind === 'none' || selection.kind === 'terminal')
      return false;
    const { instruction, mentions } = inputRef.current?.getContent() ?? {
      instruction: '',
      mentions: [],
    };
    const agent = launcherSelectionKey(selection);
    const agentName = launcherSelectionName(selection);
    if (!hasValidPromptInput(instruction, mentions, false) || agentName === null) return false;
    if (!threadSelected && refusesAttachments()) return true;
    const files = filesOf(getAttachments());
    const outcome = handOff({
      instruction: instruction.trim(),
      doc: inputRef.current?.getDoc() ?? null,
      files,
      seedFilesNotReceived: (seedFiles ?? []).filter(
        (file) => !receivedSeedFiles.current.has(file) && !files.includes(file),
      ),
      agent,
      agentName,
    });
    if (outcome.kind === 'refused') {
      setLaunchError(outcome.reason);
      return true;
    }
    setLaunchError(null);
    clearSentPrompt();
    clearSent();
    return true;
  }

  async function readFolder() {
    submissionPending.current = true;
    setPendingRecipient(selection);
    const folder = await readShownLocalBrainFolder().catch(
      (error: unknown) => void console.warn('[composer] reading the brain folder failed:', error),
    );
    submissionPending.current = false;
    setPendingRecipient(null);
    return folder;
  }

  async function sendOutsideApp() {
    const brainShown = getBrainScopeSignal();
    const sent = JSON.stringify(inputRef.current?.getContent());
    const brain = composerBrain(workspace) === null ? await readFolder() : workspace;
    if (brainShown.aborted || sent !== JSON.stringify(inputRef.current?.getContent())) return;
    if (cliSelected) launchCli(selectedCli, brain);
    else if (selectedAgentId !== null) handleCreate(selectedAgentId, brain);
  }

  function handleSubmit() {
    if (submissionPending.current || pendingUploads.length > 0) return;
    const waitsAsAChat = threadSelected && pick === null && handOff === undefined;
    const { instruction, mentions } = inputRef.current?.getContent() ?? {
      instruction: '',
      mentions: [],
    };
    if (agentUnsure && !waitsAsAChat && hasValidPromptInput(instruction, mentions, false)) {
      setSendOwed(true);
      return;
    }
    if (pickUnavailable) {
      launcher.showPicker(true);
      return;
    }
    if (promptIsOnItsWay(instruction, arrivalInInput.current === null ? 'shown' : 'home')) return;
    if (handedOff()) return;
    if (selection.kind === 'thread') {
      launchThread(selection.agent);
    } else {
      void sendOutsideApp();
    }
  }

  const sendOnceSure = useEffectEvent(() => {
    setSendOwed(false);
    handleSubmit();
  });
  useEffect(() => {
    if (sendOwed && !agentUnsure && pendingUploads.length === 0) sendOnceSure();
  }, [sendOwed, agentUnsure, pendingUploads.length]);

  function arrivalRoute(arrival: ArrivalAsk): LauncherRecipient | null {
    const agent = launcher.threadAgents.find((agent) => threadAgentId(agent) === arrival.agent);
    if (agent !== undefined) return { kind: 'thread', agent };
    const target =
      launcher.desktopTargets.find(({ id }) => id === arrival.agent)?.id ??
      launcher.unansweredTargets.find((id) => id === arrival.agent);
    if (target !== undefined) return { kind: 'desktop', target };
    const brain = getShownBrain();
    if (
      terminalLaunch === null ||
      brain?.kind !== 'local' ||
      localBrainPath(brain.brain.brainId) !== arrival.brainPath.replace(/\/+$/, '')
    )
      return null;
    const cli = clisWithoutTerminal.confirmedClis.find(
      (cli) => terminalCliId(cli) === arrival.agent,
    );
    return cli === undefined ? null : { kind: 'cli', cli };
  }

  function dropHomeAgent(homeAgent: string): string {
    const picked = unsavedPickByHand.current;
    setUnsavedPick(picked);
    const brainAgent = launcherSelectionName(
      picked === null ? launcher.defaultSelection : selection,
    );
    return brainAgent === null
      ? t`Not sent: ${homeAgent} isn't available in this brain, and no other agent is turned on. Turn one on, then send.`
      : t`Not sent: ${homeAgent} isn't available in this brain, which would use ${brainAgent}. Choose an agent, then send.`;
  }

  const turnedOffReason = useEffectEvent((agentId: string, homeAgent: string) =>
    launcher.threadAgents.some((agent) => threadAgentId(agent) === agentId)
      ? null
      : dropHomeAgent(homeAgent),
  );

  const sendArrival = useEffectEvent((route: LauncherRecipient, arrival: ArrivalAsk) => {
    switch (route.kind) {
      case 'thread':
        void launchThread(route.agent, {
          clickedAt: homeAskClickedAt(arrival),
          refusal: () => turnedOffReason(threadAgentId(route.agent), arrival.agentName),
        });
        return;
      case 'desktop':
        handleCreate(route.target);
        return;
      case 'cli':
        launchCli(route.cli);
        return;
      default: {
        const exhaustive: never = route;
        throw new Error(`Unhandled Home recipient: ${String(exhaustive)}`);
      }
    }
  });

  const sendStagedArrival = useEffectEvent((staged: NonNullable<typeof arrivalStaged>) => {
    const { asked } = staged;
    const parts = getAttachments();
    const files = filesOf(parts);
    if (
      arrivalInInput.current?.id === asked.arrivalId &&
      JSON.stringify(inputRef.current?.getContent()) === asked.content &&
      launcher.picks === asked.picks &&
      parts.length === asked.heldParts.length + asked.files.length &&
      asked.heldParts.every((part) => parts.includes(part)) &&
      asked.files.every((file) => files.includes(file))
    )
      sendArrival(staged.route, staged.arrival);
  });

  const filesDidNotArrive = t`Not sent: the files you picked on Home didn't come through. Attach them again, then send.`;
  const [arrivalStaged, setArrivalStaged] = useState<{
    readonly route: LauncherRecipient;
    readonly arrival: ArrivalAsk;
    readonly asked: AskedArrival;
  } | null>(null);
  const receiveArrival = useEffectEvent((arrival: ArrivalAsk) => {
    arrivalInInput.current = { id: arrival.id, keepEdit: keepArrivalEditHere() };
    if (arrival.doc === undefined || inputRef.current?.setDoc(arrival.doc) !== true)
      inputRef.current?.setText(arrival.prompt);
    unsavedPickByHand.current = null;
    setUnsavedPick(arrival.agent);
    const route = arrivalRoute(arrival);
    const plan: ArrivalPlan =
      route === null
        ? { kind: 'refuse', reason: dropHomeAgent(arrival.agentName) }
        : arrival.files.length !== arrival.fileCount
          ? { kind: 'refuse', reason: filesDidNotArrive }
          : { kind: 'send', route };
    if (arrival.files.length === 0) {
      if (plan.kind === 'refuse') setLaunchError(plan.reason);
      else sendArrival(plan.route, arrival);
      return;
    }
    const before = getAttachments().length;
    const asked: AskedArrival = {
      arrivalId: arrival.id,
      content: JSON.stringify(inputRef.current?.getContent()),
      picks: launcher.picks,
      heldParts: getAttachments(),
      files: arrival.files,
    };
    void ingestFiles(arrival.files).then(() => {
      if (getAttachments().length - before !== arrival.files.length)
        setLaunchError(filesDidNotArrive);
      else if (plan.kind === 'refuse') setLaunchError(plan.reason);
      else setArrivalStaged({ route: plan.route, arrival, asked });
    });
  });

  const homeAskShown = useHomeArrivalShown();
  useEffect(() => {
    if (!homeAskShown || transientDraft) return;
    const arrival = takeArrivalPrompt(window.location.pathname);
    if (arrival === null) return;
    setHeldArrival(arrival.id);
    setWaitingArrival(arrival);
  }, [homeAskShown, transientDraft]);

  const cliCheckHolds =
    waitingArrival !== null &&
    clisWithoutTerminal.probePending &&
    waitingArrival.agent.startsWith(`${TERMINAL_CLI_ID}:`)
      ? waitingArrival
      : null;
  const folderHolds =
    waitingArrival !== null &&
    parseStickyThreadAgent(waitingArrival.agent) === null &&
    !folderUnreadable &&
    composerBrain(workspace) === null;
  const arrivalCanLand =
    probeSettled &&
    (selection.kind !== 'none' || pickUnavailable || noAgentsInstalled) &&
    cliCheckHolds === null &&
    !folderHolds &&
    pendingRecipient === null;
  useEffect(() => {
    if (waitingArrival === null || !arrivalCanLand) return;
    setWaitingArrival(null);
    receiveArrival(waitingArrival);
  }, [waitingArrival, arrivalCanLand]);

  useEffect(() => {
    if (heldArrival === null) return;
    return () => releaseHomeArrival(heldArrival);
  }, [heldArrival]);

  useEffect(() => {
    if (arrivalStaged === null || pendingUploads.length > 0) return;
    setArrivalStaged(null);
    sendStagedArrival(arrivalStaged);
  }, [arrivalStaged, pendingUploads.length]);

  useEffect(() => {
    const input = inputRef.current;
    if (input === null) {
      seedHeld.current = false;
      untouchedSeed.current = null;
      return;
    }
    if (noAgentsInstalled && !keepsWaitingPrompt) return;
    if (seedText === undefined || seedText === '') {
      if (untouchedSeed.current !== null) input.clear();
      untouchedSeed.current = null;
      return;
    }
    if (input.getContent().instruction.trim() !== '') return;
    seedHeld.current = true;
    untouchedSeed.current = seedText;
    if (seedDoc === undefined || !input.setDoc(seedDoc)) input.setText(seedText);
    attachSeedFiles();
    if (transientDraft) input.focus();
  }, [seedText, seedDoc, noAgentsInstalled, keepsWaitingPrompt, transientDraft]);

  const noticeOnly =
    noAgentsInstalled && pendingRecipient === null && heldArrival === null && !keepsWaitingPrompt;
  const notifyNoticeOnly = useEffectEvent(() => onNoticeOnly?.());
  useLayoutEffect(() => {
    if (noticeOnly) notifyNoticeOnly();
  }, [noticeOnly]);

  function applySuggestion(prompt: string) {
    inputRef.current?.setText(prompt);
    inputRef.current?.focus();
  }

  const noAgentsTestIds = { notice: 'create-no-agents', configure: 'create-configure-agents' };
  const onRetryDiscovery = discoveryFailed ? retryDiscovery : undefined;
  if (noticeOnly) {
    if (actions === undefined && target === undefined)
      return (
        <NoAgentsNotice
          className={className}
          testIds={noAgentsTestIds}
          onRetry={onRetryDiscovery}
        />
      );
    return (
      <div className={cn('flex w-full flex-col gap-3', className)}>
        <NoAgentsNotice testIds={noAgentsTestIds} onRetry={onRetryDiscovery} />
        <div className="flex items-center gap-2">
          {target}
          {actions === undefined ? null : <div className="ms-auto">{actions}</div>}
        </div>
      </div>
    );
  }

  const showsSuggestions =
    offersPrompts && scenario !== 'skill' && (scenario === 'new-project' || !usedAgents);
  const checkingCli = cliCheckHolds?.agentName;

  const canCreate = pendingRecipient !== null || pickUnavailable || selection.kind !== 'none';

  const takeFiles = (files: readonly File[]): void => {
    if (!acceptsFiles) {
      inputRef.current?.refuseDrop(
        dropRefusalReason ?? t`This composer doesn't accept attachments.`,
      );
      return;
    }
    void addFiles(files);
  };
  const addsToPrompt = acceptsFiles || pages.kind !== 'none';

  return (
    <Composer.Provider
      state={{ empty: isEmpty, commands, pages }}
      actions={{ attachFiles: acceptsFiles ? addFiles : null }}
      meta={{ inputRef }}
    >
      <div className={cn('flex w-full flex-col gap-3', className)}>
        {noAgentsInstalled ? (
          <NoAgentsNotice testIds={noAgentsTestIds} onRetry={onRetryDiscovery} />
        ) : null}
        <div className={cn('relative isolate', noAgentsInstalled && peek !== undefined && 'mt-5')}>
          {peek}
          <Composer.Frame
            onPasteFiles={takeFiles}
            onDropFiles={takeFiles}
            data-testid="create-prompt-card"
            className={cn(
              'flex w-full flex-col rounded-2xl border border-border/60 bg-card shadow-sm',
              peek !== undefined && 'relative z-10',
            )}
          >
            <div
              className="contents"
              onFocusCapture={(event) => {
                if (isAskBox(event.target)) onInputFocusChange?.(true);
                if (startsEarly && selection.kind === 'thread')
                  prepareChatLaunch(selection.agent, threadClient);
              }}
              onBlurCapture={(event) => {
                if (isAskBox(event.target)) onInputFocusChange?.(false);
              }}
            >
              <Composer.Input
                ariaLabel={
                  scenario === 'skill' ? t`Describe the skill you want to create` : t`Ask an agent`
                }
                placeholder={
                  scenario === 'skill'
                    ? t`A PR reviewer, a release-notes writer, a deploy checklist...`
                    : t`Ask anything, or describe what you want to make`
                }
                attachmentDrop={attachmentDrop}
                onEmptyChange={handleEmptyChange}
                onContentChange={(doc) => {
                  setSendOwed(false);
                  const arrival = arrivalInInput.current;
                  if (arrival !== null)
                    editHomeAsk(arrival.id, readComposerDoc(doc).instruction, doc);
                  if (transientDraft || arrival !== null) {
                    wordsChangedOutsideDraft();
                    return;
                  }
                  if (
                    untouchedSeed.current !== null &&
                    inputRef.current?.getContent().instruction.trim() ===
                      untouchedSeed.current.trim()
                  )
                    return;
                  untouchedSeed.current = null;
                  if (composerDocHasContent(doc)) setComposerDraftDoc(doc);
                  else if (getComposerDraft().doc !== null) clearComposerDraft();
                }}
                onSubmit={handleSubmit}
                initialDoc={initialDraftDoc}
                className="create-prompt-input max-h-96 overflow-y-auto px-4 py-3 text-sm leading-relaxed subtle-scrollbar"
              />
            </div>
            {problem !== null ? (
              <div key={launchError.attempt} role="alert" className="text-sm text-destructive">
                {problem}
              </div>
            ) : null}
            <p
              role="status"
              aria-live="polite"
              className="px-4 text-muted-foreground text-xs not-empty:pb-1"
            >
              {checkingCli !== undefined
                ? t`Checking that ${checkingCli} is on this computer before sending your prompt from Home.`
                : folderHolds
                  ? t`Finding this brain's folder before sending your prompt from Home.`
                  : null}
            </p>
            {pendingAttachments.length > 0 ||
            pendingUploads.length > 0 ||
            refusedAttachments.length > 0 ? (
              <PendingImageStrip
                testIdPrefix="create-prompt"
                images={pendingAttachments}
                refused={refusedAttachments}
                onRemoveRefused={(id) => {
                  const file = fileOfRefused(id);
                  if (file !== undefined && seedFiles?.includes(file)) onSeedFileRemoved?.(file);
                  removeRefused(id);
                }}
                uploads={pendingUploads}
                onRemove={(index) => {
                  for (const file of filesOf(pendingAttachments.slice(index, index + 1)))
                    if (seedFiles?.includes(file)) onSeedFileRemoved?.(file);
                  removePendingAttachment(index);
                }}
              />
            ) : null}
            {pendingAttachments.length > 0 && dropRefusalReason !== null ? (
              <p aria-hidden="true" className="px-4 pb-1 text-muted-foreground text-xs">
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
            <div className="flex flex-wrap items-center justify-between gap-2 px-2 pb-2">
              <div className="flex min-w-0 items-center gap-1">
                {addsToPrompt ? (
                  <Composer.AddMenu testId="create-add-to-prompt">
                    <Composer.AttachFiles />
                    <Composer.Mention />
                    <Composer.Commands />
                  </Composer.AddMenu>
                ) : null}
                {target}
                {emptySends > 0 && isEmpty ? (
                  <p
                    key={emptySends}
                    role="alert"
                    className="text-1sm text-destructive"
                    data-testid="create-input-required"
                  >
                    <Trans>Type a question or request to continue</Trans>
                  </p>
                ) : null}
              </div>
              {!canCreate ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled
                  className="gap-1.5 text-[13.5px]"
                  data-testid="create-with-agent"
                >
                  <Trans>Create</Trans>
                </Button>
              ) : (
                <div className="flex min-w-0 items-center gap-1">
                  {selection.kind === 'thread' ? (
                    <Composer.NewChatSettings agent={selection.agent} />
                  ) : null}
                  <AgentLauncherButton
                    launcher={launcher}
                    onSend={handleSubmit}
                    sendDisabled={pendingUploads.length > 0}
                    pendingRecipient={
                      pendingRecipient ?? (sendOwed && pick === null ? { kind: 'none' } : null)
                    }
                    busy={showSubmissionPending}
                    unavailableTerminals={
                      terminalCliSource === 'window-terminal' && scenario !== 'home'
                        ? clisWithoutTerminal
                        : undefined
                    }
                    testIds={{
                      primary: 'create-with-agent',
                      trigger: 'create-with-agent-menu',
                      menu: 'create-with-agent-options',
                      option: (id) => `create-agent-option-${id}`,
                      threadAgent: (key) => `create-agent-option-thread-${key}`,
                      terminal: (cli) => `create-with-cli-${cli}`,
                      settings: 'create-agent-option-settings',
                    }}
                  />
                </div>
              )}
            </div>
          </Composer.Frame>
        </div>
        {showsSuggestions || actions !== undefined ? (
          <div
            className={cn(
              'flex flex-wrap items-center gap-2',
              scenario === 'home' && 'justify-center',
            )}
          >
            {showsSuggestions ? (
              <div className={cn('contents', holdsOwnText && 'invisible')}>
                <span className="text-1sm text-muted-foreground">
                  <Trans>Try a prompt</Trans>
                </span>
                {suggestions.map((suggestion) => {
                  const Icon = suggestion.icon;
                  return (
                    <Button
                      key={suggestion.id}
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => applySuggestion(suggestion.prompt)}
                      className="gap-1.5 rounded-md font-normal text-muted-foreground hover:text-foreground"
                      data-testid={`create-suggestion-${suggestion.id}`}
                    >
                      <Icon className="size-3.5" aria-hidden="true" />
                      {suggestion.label}
                    </Button>
                  );
                })}
              </div>
            ) : null}
            {actions === undefined ? null : <div className="ms-auto">{actions}</div>}
          </div>
        ) : null}
      </div>
    </Composer.Provider>
  );
}
