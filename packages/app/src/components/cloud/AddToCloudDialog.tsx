import { cloudConvertWaitingFileCount } from '@inkeep/openknowledge-core/desktop-bridge';
import type { BrainAudience } from '@inkeep/openknowledge-core/public-api';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Building2, Lock } from 'lucide-react';
import { use, useEffect, useEffectEvent, useId, useReducer, useRef, useState } from 'react';
import { renderEntityName, renderFilePath } from '@/components/entity-name';
import { useFailureToast } from '@/components/failure-toast';
import {
  type AliasLookup,
  BrainUrlAnnouncement,
  BrainUrlPreview,
  URL_LINE_HEIGHT,
  useBrainAliasPreview,
} from '@/components/launcher/brain-url-preview';
import { DialogFailureMessage } from '@/components/notice-message';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/base-field';
import { Label } from '@/components/ui/base-label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { subscribeEditingResumed, useBrainOpenState } from '@/lib/brain-open-store';
import {
  CLOUD_CONVERT_INCLUDE_ALL,
  type CloudBrainNameProblem,
  type CloudConvertReadyPreview,
  CONVERT_STATUS_POLL_MS,
  cloudBrainNameProblem,
  isConvertStageTerminal,
} from '@/lib/cloud-convert';
import { reportCloudConvertStatus } from '@/lib/cloud-convert-running';
import type {
  CloudConvertPreview,
  CloudConvertStartResult,
  CloudConvertStatus,
  OkDesktopBridge,
} from '@/lib/desktop-bridge-types';
import { useDialogFocusReturn } from '@/lib/focus-return';
import { thisComputerLabel } from '@/lib/platform-labels';
import { desktopUpdateGuidance } from '@/lib/public-api-guidance';
import { REASON_COPY } from '@/lib/reason-copy';
import { workspaceNameAmong } from '@/lib/workspace-name';
import { AddToCloudProgress, CloudDestination } from './AddToCloudProgress';
import { AddToCloudReview, branchProblemsBlock, convertNeedsBranches } from './AddToCloudReview';
import { AddToCloudWaiting } from './AddToCloudWaiting';
import {
  cloudMoveProblem,
  PREVIEW_FAILURE_COPY,
  PROBLEM_COPY,
  planLimitRemedy,
  previewFailure,
  STAGE_LABELS,
  START_FAILURE_COPY,
} from './add-to-cloud-copy';
import { forgetAddToCloudResume, noteAddToCloudResume } from './add-to-cloud-resume';
import {
  type AddToCloudPreview,
  addToCloudStateLabel,
  attemptToDismiss,
  canResume,
  canStart,
  IDLE_ADD_TO_CLOUD,
  isHandoffPending,
  isPreviewBusy,
  isRunActive,
  previewOf,
  type SetupStep,
  type StartFailure,
  showsFolderStage,
  transitionAddToCloud,
} from './add-to-cloud-state';
import { branchSelections, initialBranchChoices } from './CloudFolderBranchPicker';
import { MoveStartAcceptedContext, reportMoveToSource } from './move-failure-arrival';

export type AddToCloudBridge = {
  readonly cloud: Pick<
    OkDesktopBridge['cloud'],
    | 'convertPreview'
    | 'convertAliasPreview'
    | 'convertStart'
    | 'convertStatus'
    | 'convertStop'
    | 'convertDismiss'
    | 'convertResume'
  >;
};

type AddToCloudStep = SetupStep | 'progress';

interface Destination {
  readonly workspaceId: string | null;
  readonly name: string;
  readonly teamAudience: BrainAudience;
}

const EMPTY_DESTINATION: Destination = { workspaceId: null, name: '', teamAudience: 'team' };

const UNREAD_REVIEW_MS = 500;

const NO_PREVIEW_YET: AddToCloudPreview = { kind: 'loading', previous: null };

type DestinationWorkspace = CloudConvertReadyPreview['workspaces'][number];

function pendingCreations(preview: CloudConvertReadyPreview | null, workspaceId: string | null) {
  return (preview?.pendingCreations ?? []).filter((entry) => entry.workspaceId === workspaceId);
}

function canReceive(preview: CloudConvertReadyPreview, workspace: DestinationWorkspace): boolean {
  return (
    workspace.canCreate ||
    (workspace.brainLimit !== undefined &&
      pendingCreations(preview, workspace.workspaceId).length > 0)
  );
}

function initialDestination(preview: CloudConvertReadyPreview): Destination {
  const workspace =
    preview.workspaces.find((entry) => entry.canCreate) ??
    preview.workspaces.find((entry) => canReceive(preview, entry));
  const workspaceId = workspace?.workspaceId ?? null;
  const name = preview.projectName;
  const audience = workspace?.kind === 'team' ? 'team' : 'restricted';
  const pending = workspace?.canCreate === false ? pendingCreations(preview, workspaceId) : [];
  const original =
    pending.find((entry) => entry.name === name.trim() && entry.audience === audience) ??
    pending[0];
  return {
    workspaceId,
    name: original?.name ?? name,
    teamAudience: workspace?.kind === 'team' && original ? original.audience : 'team',
  };
}

function audienceOf(value: string): BrainAudience {
  return value === 'restricted' ? 'restricted' : 'team';
}

async function readAndReportStatus(bridge: AddToCloudBridge): Promise<CloudConvertStatus | null> {
  const status = await bridge.cloud.convertStatus();
  reportCloudConvertStatus(status);
  if (status !== null) reportMoveToSource(status);
  return status;
}

async function readStatus(bridge: AddToCloudBridge): Promise<CloudConvertStatus | null> {
  try {
    return await readAndReportStatus(bridge);
  } catch (error) {
    console.warn('[AddToCloudDialog] convertStatus failed:', error);
    return null;
  }
}

async function readPreview(
  bridge: AddToCloudBridge,
  interactive: boolean,
  retryOf: string | null,
): Promise<CloudConvertPreview> {
  try {
    return await bridge.cloud.convertPreview({
      interactive,
      ...(retryOf === null ? {} : { retryOf }),
    });
  } catch (error) {
    console.warn('[AddToCloudDialog] convertPreview failed:', error);
    return { ok: false, reason: 'unavailable' };
  }
}

const NAME_PROBLEM_COPY: Record<CloudBrainNameProblem, MessageDescriptor> = {
  empty: msg`Enter a brain name.`,
  'too-long': msg`Use 120 characters or fewer.`,
};

interface AddToCloudDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onHide?: (status: CloudConvertStatus) => void;
  bridge: AddToCloudBridge;
  runFound?: CloudConvertStatus | null;
  signInOnOpen?: boolean;
}

export function AddToCloudDialog({
  open,
  onOpenChange,
  onHide,
  bridge,
  runFound = null,
  signInOnOpen = true,
}: AddToCloudDialogProps) {
  const { t } = useLingui();
  const recordMoveStartAccepted = use(MoveStartAcceptedContext);
  const idPrefix = useId();
  const destinationFormId = `${idPrefix}-destination-form`;
  const workspaceTriggerId = `${idPrefix}-workspace`;
  const updateNoteId = `${idPrefix}-workspace-update`;
  const workspaceErrorId = `${idPrefix}-workspace-error`;
  const earlierWorkspaceNoteId = `${idPrefix}-earlier-workspace-note`;
  const audienceTriggerId = `${idPrefix}-audience`;
  const replayNoteId = `${idPrefix}-replay-note`;
  const destinationErrorId = `${idPrefix}-destination-error`;
  const urlId = `${idPrefix}-url`;
  const blockersHeadingId = `${idPrefix}-blockers`;
  const branchProblemsId = `${idPrefix}-branch-problems`;
  const waitingIntroId = `${idPrefix}-waiting-intro`;
  const startErrorId = `${idPrefix}-start-error`;
  const stopErrorId = `${idPrefix}-stop-error`;
  const resumeErrorId = `${idPrefix}-resume-error`;
  const closeErrorId = `${idPrefix}-close-error`;

  const [state, send] = useReducer(transitionAddToCloud, IDLE_ADD_TO_CLOUD);
  const [draft, setDraft] = useState<Destination | null>(null);
  const destination = draft ?? EMPTY_DESTINATION;
  const [nameTouched, setNameTouched] = useState(false);
  const [destinationSubmitted, setDestinationSubmitted] = useState(false);
  const [reviewWhenChecked, setReviewWhenChecked] = useState(false);
  const [closing, setClosing] = useState<'idle' | 'pending' | 'failed'>('idle');
  const openPhase = useBrainOpenState().phase;

  const titleRef = useRef<HTMLHeadingElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const workspaceTriggerRef = useRef<HTMLButtonElement | null>(null);
  const focusNameOnReadyRef = useRef(false);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const startButtonRef = useRef<HTMLButtonElement | null>(null);
  const reviewOpenedAtRef = useRef(0);
  const checkingAgainRef = useRef(false);
  const timesLeftRef = useRef(0);
  const focusReturn = useDialogFocusReturn(open, popupRef);
  const signedInOnOpenRef = useRef(false);

  const [openedFor, setOpenedFor] = useState(false);
  if (open !== openedFor) {
    setOpenedFor(open);
    if (open) {
      send({ kind: 'opened' });
      if (runFound !== null) send({ kind: 'run-found', status: runFound });
      setDraft(null);
      setNameTouched(false);
      setDestinationSubmitted(false);
      setReviewWhenChecked(false);
      setClosing('idle');
    }
  }

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    focusNameOnReadyRef.current = true;
    signedInOnOpenRef.current = false;
    void readStatus(bridge).then((current) => {
      if (cancelled) return;
      send(current === null ? { kind: 'no-run-found' } : { kind: 'run-found', status: current });
    });
    return () => {
      cancelled = true;
    };
  }, [open, bridge]);

  const setup = state.kind === 'setup' ? state : null;
  const run = state.kind === 'running' ? state : null;
  const previewRequest = setup?.request ?? null;
  const retryOf = setup?.retryOf ?? null;
  const retried = retryOf === null ? {} : { retryOf };

  const signInRightAway = useEffectEvent((): boolean => {
    if (!signInOnOpen || signedInOnOpenRef.current) return false;
    signedInOnOpenRef.current = true;
    noteAddToCloudResume();
    send({ kind: 'preview-requested', interactive: true });
    return true;
  });

  useEffect(() => {
    if (!open || previewRequest === null) return;
    let cancelled = false;
    const { seq, interactive } = previewRequest;
    void readPreview(bridge, interactive, retryOf).then(async (result) => {
      if (cancelled) return;
      if (result.ok) {
        send({ kind: 'preview-loaded', seq, preview: result });
        setDraft((current) => current ?? initialDestination(result));
        return;
      }
      if (result.reason === 'converting') {
        const current = await readStatus(bridge);
        if (cancelled) return;
        const retriedMoveEnded =
          current?.attemptId === retryOf && isConvertStageTerminal(current.stage);
        if (current !== null && !retriedMoveEnded) {
          send({ kind: 'run-found', status: current });
          return;
        }
      }
      if (!interactive && result.reason === 'sign-in-required' && signInRightAway()) return;
      send({ kind: 'preview-failed', seq, failure: result });
    });
    return () => {
      cancelled = true;
    };
  }, [open, previewRequest, retryOf, bridge]);

  const runActive = isRunActive(state);
  const uploadPaused = run?.status?.problem === 'upload-paused';
  const retryRecovery = onHide !== undefined && run?.status?.problem === 'move-unconfirmed';
  const recovery = uploadPaused || retryRecovery;
  const hide = () => {
    if (onHide && run?.status) onHide(run.status);
    else onOpenChange(false);
  };
  const readProgress = useEffectEvent((next: CloudConvertStatus | null) => {
    if (recovery) {
      if (closing === 'pending') return;
      if (next?.attemptId !== run?.status?.attemptId) {
        hide();
        return;
      }
      if (next?.problem === run?.status?.problem) return;
    }
    if (next !== null) send({ kind: 'status-read', status: next });
  });

  const trackProgress = open ? runActive || recovery : runActive && !onHide;
  useEffect(() => {
    if (!trackProgress) return;
    let cancelled = false;
    let inFlight = false;
    const tick = () => {
      if (inFlight) return;
      inFlight = true;
      void readAndReportStatus(bridge)
        .then((next) => {
          if (!cancelled) readProgress(next);
        })
        .catch((error: unknown) => console.warn('[AddToCloudDialog] convertStatus failed:', error))
        .finally(() => {
          inFlight = false;
        });
    };
    tick();
    const timer = setInterval(tick, CONVERT_STATUS_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [trackProgress, bridge]);

  const step: AddToCloudStep = run !== null ? 'progress' : (setup?.step ?? 'destination');
  const previewState = setup?.preview ?? NO_PREVIEW_YET;
  const status = run?.status ?? null;
  const starting = setup?.start.kind === 'starting';
  const startError = setup?.start.kind === 'refused' ? setup.start.reason : null;
  const stop = run?.stop ?? null;
  const stopConfirmOpen = stop?.kind === 'confirming' || stop?.kind === 'stopping';
  const stopping = stop?.kind === 'stopping';
  const stopFailed = stop !== null && stop.kind !== 'stopping' && stop.failed;
  const resuming = run?.handoff.kind === 'resuming';
  const resumeFailure = run?.handoff.kind === 'failed' ? run.handoff.reason : null;
  const canStop = status?.canStop === true;
  const closePending = closing === 'pending';
  const closeFailed = closing === 'failed';

  const preview = setup !== null ? previewOf(setup.preview) : null;
  const workspaces = preview?.workspaces ?? [];
  const creatableWorkspaces =
    preview === null ? [] : workspaces.filter((workspace) => canReceive(preview, workspace));
  const hasUnfamiliarWorkspace = workspaces.some((workspace) => workspace.kind === null);
  const needsWorkspaceUpdate = creatableWorkspaces.length === 0 && hasUnfamiliarWorkspace;
  const creationBlocked = creatableWorkspaces.length === 0 && !hasUnfamiliarWorkspace;
  const closedByRole = workspaces.some(
    (workspace) =>
      workspace.kind !== null &&
      !workspace.canCreate &&
      !workspace.readOnly &&
      workspace.brainLimit === undefined,
  );
  const atBrainLimit = workspaces.some((workspace) => workspace.brainLimit !== undefined);
  const brainLimit = t`This workspace has reached its plan's brain limit.`;
  const checkDestination = t`Go back to check the workspace, brain name and access.`;
  const draftWorkspace = workspaces.find(
    (workspace) => workspace.workspaceId === destination.workspaceId,
  );
  const selectedWorkspace =
    draftWorkspace && preview && canReceive(preview, draftWorkspace) ? draftWorkspace : null;
  const earlierWorkspace =
    selectedWorkspace === null && creatableWorkspaces.length > 0 ? draftWorkspace : undefined;
  const focusOpenChoice = useEffectEvent(() => {
    if (!focusNameOnReadyRef.current) return;
    focusNameOnReadyRef.current = false;
    if (document.activeElement === nameInputRef.current) return;
    const needsWorkspace = retryOf !== null && selectedWorkspace === null;
    const picker = needsWorkspace ? workspaceTriggerRef.current : null;
    (picker ?? nameInputRef.current)?.focus();
  });
  const previewReady = setup?.preview.kind === 'ready';
  useEffect(() => {
    if (previewReady) focusOpenChoice();
  }, [previewReady]);
  const nameProblem = cloudBrainNameProblem(destination.name);
  const trimmedName = destination.name.trim();
  const showWorkspaceError =
    destinationSubmitted && selectedWorkspace === null && workspaces.length > 0;
  const showNameError = nameProblem !== null && (nameTouched || destinationSubmitted);
  const audience: BrainAudience =
    draftWorkspace?.kind === 'team' ? destination.teamAudience : 'restricted';
  const lookupAlias: AliasLookup = async (input) => {
    try {
      const result = await bridge.cloud.convertAliasPreview({ ...input, ...retried });
      if (result.ok) return result;
      return {
        ok: false,
        reason: result.reason === 'sign-in-required' ? 'signed-out' : result.reason,
      };
    } catch (error) {
      console.warn('[AddToCloudDialog] convertAliasPreview failed:', error);
      return { ok: false, reason: 'failed' };
    }
  };
  const originals = pendingCreations(preview, selectedWorkspace?.workspaceId ?? null);
  const pending = originals.find(
    (entry) => entry.name === trimmedName && entry.audience === audience,
  );
  const replayRequired = selectedWorkspace?.canCreate === false && pending === undefined;
  const destinationUnavailable = selectedWorkspace === null || replayRequired;
  const destinationError =
    draftWorkspace?.brainLimit !== undefined
      ? `${brainLimit} ${checkDestination}`
      : checkDestination;
  const aliasPreview = useBrainAliasPreview(
    lookupAlias,
    open && preview !== null && !destinationUnavailable ? selectedWorkspace.workspaceId : null,
    nameProblem === null ? trimmedName : '',
    pending?.alias ?? null,
    () => send({ kind: 'preview-requested', interactive: false }),
    () => {},
  );
  const alias =
    aliasPreview.preview.status === 'ready' || aliasPreview.preview.status === 'resumed'
      ? aliasPreview.preview.alias
      : null;
  const urlPrefix =
    preview !== null && !destinationUnavailable
      ? `${new URL(preview.account.origin).host}/${selectedWorkspace.alias}/`
      : null;
  const branchProposal = preview?.branches ?? null;
  const branchesNeeded = preview !== null && convertNeedsBranches(preview);
  const branchesBlocked = branchesNeeded && branchProposal?.confirmable !== true;
  const waiting = preview?.waiting ?? [];
  const blocked = preview !== null && (preview.blockers.length > 0 || branchesBlocked);
  const branchProblemsFirst = preview !== null && branchProblemsBlock(preview);
  const blockersDescriptionId = branchProblemsFirst
    ? `${blockersHeadingId} ${branchProblemsId}`
    : preview !== null && preview.blockers.length > 0
      ? blockersHeadingId
      : null;

  const previewBusy = isPreviewBusy(previewState);
  const failedPreview =
    previewState.kind === 'failed' ? previewFailure(previewState.failure, openPhase) : null;
  const previewFailureKind = failedPreview?.reason;
  const terminalStage =
    status !== null && isConvertStageTerminal(status.stage) ? status.stage : null;
  const handoffPending = isHandoffPending(status);
  const cloudWindowFailed = status?.problem === 'cloud-open-failed';
  const resumeFailedCopy =
    resumeFailure === 'busy'
      ? PREVIEW_FAILURE_COPY.converting
      : cloudWindowFailed
        ? msg`Couldn't open the cloud brain. Try again.`
        : PROBLEM_COPY.unexpected;

  const focusAfterStep = (next: AddToCloudStep) => {
    requestAnimationFrame(() => {
      if (next === 'destination' && nameInputRef.current !== null) {
        nameInputRef.current.focus();
        return;
      }
      titleRef.current?.focus();
    });
  };

  const requestPreview = (interactive: boolean) => {
    if (interactive) noteAddToCloudResume();
    send({ kind: 'preview-requested', interactive });
  };

  const checkAgain = () => {
    checkingAgainRef.current = true;
    requestPreview(false);
  };

  useEffect(() => {
    if (previewBusy || !checkingAgainRef.current) return;
    checkingAgainRef.current = false;
    requestAnimationFrame(() => {
      const popup = popupRef.current;
      if (popup === null) return;
      const focused = document.activeElement;
      const focusLost =
        focused === null ||
        focused === document.body ||
        focused === popup ||
        !popup.contains(focused);
      if (!focusLost) return;
      const start = startButtonRef.current;
      (start !== null && !start.disabled ? start : titleRef.current)?.focus();
    });
  }, [previewBusy]);

  const askAgainOnceOpen = useEffectEvent(() => {
    if (open) send({ kind: 'editing-resumed' });
  });
  useEffect(() => subscribeEditingResumed(askAgainOnceOpen), []);

  const leave = () => {
    timesLeftRef.current += 1;
    forgetAddToCloudResume();
    send({ kind: 'closed' });
    onOpenChange(false);
  };

  const closeDialog = async (leaveIfRefused = false) => {
    const attemptId = attemptToDismiss(state);
    if (attemptId !== null) {
      const timesLeft = timesLeftRef.current;
      let refused = false;
      setClosing('pending');
      try {
        await bridge.cloud.convertDismiss(attemptId);
      } catch (error) {
        console.warn('[AddToCloudDialog] convertDismiss failed:', error);
        refused = true;
      }
      if (timesLeftRef.current !== timesLeft) return;
      if (refused && !leaveIfRefused) {
        setClosing('failed');
        return;
      }
    }
    leave();
  };

  const onDialogOpenChange = (next: boolean) => {
    if (next) {
      onOpenChange(true);
      return;
    }
    if (starting || runActive || (recovery && closePending)) return;
    if (recovery) hide();
    else if (closePending) leave();
    else void closeDialog(closeFailed);
  };

  const editDestination = (change: Partial<Destination>) => {
    setReviewWhenChecked(false);
    setDraft({ ...destination, ...change });
  };

  const openReview = () => {
    reviewOpenedAtRef.current = performance.now();
    send({ kind: 'review-chosen' });
    focusAfterStep('review');
  };

  const onReview = () => {
    setDestinationSubmitted(true);
    if (preview === null) return;
    if (selectedWorkspace === null) {
      workspaceTriggerRef.current?.focus();
      return;
    }
    if (aliasPreview.preview.status === 'unavailable') {
      (workspaceTriggerRef.current ?? titleRef.current)?.focus();
      return;
    }
    if (
      nameProblem !== null ||
      replayRequired ||
      aliasPreview.preview.status === 'failed' ||
      aliasPreview.preview.status === 'forbidden'
    ) {
      nameInputRef.current?.focus();
      return;
    }
    if (alias === null) {
      setReviewWhenChecked(true);
      return;
    }
    openReview();
  };

  const aliasStatus = aliasPreview.preview.status;
  const reviewOnceChecked = useEffectEvent(() => {
    setReviewWhenChecked(false);
    if (alias === null) {
      nameInputRef.current?.focus();
      return;
    }
    openReview();
  });
  useEffect(() => {
    if (reviewWhenChecked && aliasStatus !== 'checking') reviewOnceChecked();
  }, [reviewWhenChecked, aliasStatus]);

  const onBack = () => {
    send({ kind: 'back-chosen' });
    focusAfterStep('destination');
  };

  const startable =
    setup !== null &&
    canStart(setup) &&
    !destinationUnavailable &&
    alias !== null &&
    !blocked &&
    !closePending;

  const onStart = async () => {
    if (!open || !startable || preview === null || selectedWorkspace === null || alias === null) {
      return;
    }
    send({ kind: 'start-chosen' });
    setClosing('idle');
    let result: CloudConvertStartResult | null = null;
    try {
      const branches =
        branchesNeeded && branchProposal !== null
          ? branchSelections(branchProposal, initialBranchChoices(branchProposal))
          : null;
      result = await bridge.cloud.convertStart({
        workspaceId: selectedWorkspace.workspaceId,
        name: trimmedName,
        alias,
        audience,
        include: CLOUD_CONVERT_INCLUDE_ALL,
        ...(branches === null ? {} : { branches }),
        maxFileBytes: preview.maxFileBytes,
        ...retried,
      });
    } catch (error) {
      console.warn('[AddToCloudDialog] convertStart failed:', error);
    }
    if (result?.ok) {
      recordMoveStartAccepted?.(result.attemptId);
      forgetAddToCloudResume();
      send({ kind: 'start-accepted' });
      focusAfterStep('progress');
      return;
    }
    const reason: StartFailure = result === null ? 'unexpected' : result.reason;
    send({ kind: 'start-refused', reason });
    if (reason === 'sign-in-required' || reason === 'invalid') focusAfterStep('destination');
  };

  const onRetry = () => {
    if (status?.destination) {
      const { audience: teamAudience, ...chosen } = status.destination;
      setDraft({ ...chosen, teamAudience });
    }
    setClosing('idle');
    setDestinationSubmitted(false);
    focusNameOnReadyRef.current = true;
    aliasPreview.refresh();
    send({ kind: 'retry-chosen' });
  };

  const resumable = run !== null && canResume(run) && !closePending;

  const onResume = async () => {
    if (!resumable || status === null) return;
    send({ kind: 'resume-chosen' });
    try {
      const result = await bridge.cloud.convertResume(status.attemptId);
      if (!result.ok) {
        if (result.reason === 'unavailable') {
          const current = await readAndReportStatus(bridge);
          send({ kind: 'resume-checked', attemptId: status.attemptId, status: current });
          return;
        }
        send({ kind: 'resume-failed', reason: result.reason });
        return;
      }
    } catch (error) {
      console.warn('[AddToCloudDialog] convertResume failed:', error);
      send({ kind: 'resume-failed', reason: 'unavailable' });
      return;
    }
    send({ kind: 'resume-sent' });
    focusAfterStep('progress');
  };

  const onConfirmStop = async () => {
    if (!status?.canStop) return;
    send({ kind: 'stop-confirmed' });
    try {
      await bridge.cloud.convertStop(status.attemptId);
    } catch (error) {
      console.warn('[AddToCloudDialog] convertStop failed:', error);
      send({ kind: 'stop-failed' });
      return;
    }
    send({ kind: 'stop-sent' });
  };

  const waitingFilesAtReady =
    status?.stage === 'ready' ? cloudConvertWaitingFileCount(status.waiting) : 0;
  const statusAnnouncement = (shown: CloudConvertStatus): string => {
    const stage = t(STAGE_LABELS[shown.stage]);
    if (shown.stage === 'stopped') return `${stage}. ${t`Your files are still on this computer.`}`;
    if (shown.stage === 'failed' || shown.stage === 'needs-attention')
      return `${stage}. ${cloudMoveProblem(shown, t)}`;
    if (waitingFilesAtReady > 0)
      return t`Ready. ${plural(waitingFilesAtReady, {
        one: '# file still needs attention.',
        other: '# files still need attention.',
      })}`;
    return shown.settingsNotMoved ? `${stage}.` : stage;
  };
  const settingsAnnouncement = status?.settingsNotMoved
    ? ` ${t`Brain settings still need attention.`}`
    : '';
  const announcement =
    step === 'progress'
      ? status === null
        ? t`Starting setup`
        : statusAnnouncement(status) + settingsAnnouncement
      : step === 'review'
        ? destinationUnavailable
          ? destinationError
          : t`Review what moves to the cloud`
        : t`Choose the workspace this brain moves into`;

  const title =
    step === 'progress'
      ? t`Moving this brain to the cloud`
      : step === 'review'
        ? t`Review what moves to the cloud`
        : t`Move this brain to a cloud workspace`;

  const workspacePickerShown = workspaces.length > 1 || selectedWorkspace === null;
  const namedWorkspace = workspacePickerShown ? null : selectedWorkspace;
  const workspaceName = namedWorkspace?.name ?? '';
  const thisComputer = thisComputerLabel(globalThis.window?.okDesktop?.platform, t);
  const destinationDescription =
    namedWorkspace !== null ? (
      preview?.projectKind === 'folder' ? (
        <Trans>
          It will appear in the {renderEntityName(workspaceName)} workspace instead of under{' '}
          {thisComputer}. Its folder stays where it is and syncs both ways.
        </Trans>
      ) : (
        <Trans>
          It will appear in the {renderEntityName(workspaceName)} workspace instead of under{' '}
          {thisComputer}.
        </Trans>
      )
    ) : preview?.projectKind === 'folder' ? (
      t`It will appear in the workspace instead of under ${thisComputer}. Its folder stays where it is and syncs both ways.`
    ) : (
      t`It will appear in the workspace instead of under ${thisComputer}.`
    );

  const targetName =
    draftWorkspace === undefined ? '' : workspaceNameAmong(workspaces, draftWorkspace);
  const reviewDescription =
    targetName.length === 0 ? (
      t`Check what moves to the cloud before you start.`
    ) : preview?.projectKind === 'folder' ? (
      <Trans>
        Check what moves to the {renderEntityName(targetName)} workspace. Its folder keeps syncing,
        and turning off folder sync later won't make it a local brain again.
      </Trans>
    ) : (
      <Trans>
        Check what moves to the {renderEntityName(targetName)} workspace. It will no longer appear
        under {thisComputer}.
      </Trans>
    );

  const description =
    step === 'progress'
      ? runActive || status === null
        ? t`Setup keeps going if you hide this window.`
        : t(STAGE_LABELS[status.stage])
      : step === 'review'
        ? reviewDescription
        : destinationDescription;

  const previewMessage =
    failedPreview !== null ? (
      failedPreview.reason !== 'git-rules-unreadable' ? (
        t(PREVIEW_FAILURE_COPY[failedPreview.reason])
      ) : (
        <Trans>
          Can't read the Git ignore rules in {renderFilePath(failedPreview.folder)}. Fix that
          repository's Git settings or move it out of the brain folder.
        </Trans>
      )
    ) : previewState.kind === 'signing-in' ? (
      t`Finish signing in using your browser.`
    ) : previewState.kind === 'loading' ? (
      t`Checking this brain`
    ) : null;
  const previewPanel =
    step !== 'destination' || preview !== null ? null : (
      <div
        className="flex items-start gap-3 rounded-md border border-border bg-muted/40 px-3 py-3 text-sm"
        data-testid="add-to-cloud-preview-state"
        data-state={previewState.kind}
      >
        {previewBusy ? <Spinner aria-hidden="true" role="presentation" className="mt-0.5" /> : null}
        <p className="min-w-0">{previewMessage}</p>
      </div>
    );

  useFailureToast(startError === null ? null : t(START_FAILURE_COPY[startError]));
  useFailureToast(stopFailed ? t`Couldn't stop setup. Try again.` : null);
  useFailureToast(resumeFailure !== null ? t(resumeFailedCopy) : null);
  const closeFailure = closeFailed
    ? t`Couldn't finish recovery. Check your connection and access to the original folder, then try again.`
    : null;
  useFailureToast(closeFailure);
  const startErrorBox =
    startError === null ? null : (
      <DialogFailureMessage>
        <div
          id={startErrorId}
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive"
          data-testid="add-to-cloud-start-error"
        >
          {t(START_FAILURE_COPY[startError])}
        </div>
      </DialogFailureMessage>
    );

  const workspaceUpdateNote = desktopUpdateGuidance(
    t`Update OpenKnowledge to see where you can create a brain.`,
  );
  const workspaceNote = (workspace: (typeof workspaces)[number]): string => {
    if (workspace.kind === null) return workspaceUpdateNote;
    if (workspace.readOnly) return t(REASON_COPY.workspace_read_only());
    if (workspace.brainLimit !== undefined)
      return `${brainLimit} ${planLimitRemedy(workspace.brainLimit.billing)}`;
    return t`You can't create brains in this workspace. Ask one of its admins for access.`;
  };
  const audienceChoices = {
    team: {
      value: 'team',
      label: t`Everyone in ${targetName}`,
      icon: Building2,
    },
    restricted: { value: 'restricted', label: t`Only people added`, icon: Lock },
  } as const;
  const audienceItems = Object.values(audienceChoices);
  const selectedAudience = audienceChoices[audience];
  const previousUrl = setup?.keptBrainUrl ?? null;
  const previewUrl = alias === null || urlPrefix === null ? null : urlPrefix + alias;

  const destinationBody =
    preview === null ? null : (
      <form
        id={destinationFormId}
        onSubmit={(event) => {
          event.preventDefault();
          onReview();
        }}
        className="flex flex-col gap-6"
        data-testid="add-to-cloud-destination"
      >
        {workspaces.length === 0 ? (
          <p className="text-1sm text-muted-foreground" data-testid="add-to-cloud-no-workspaces">
            <Trans>
              Your account isn't in any workspace yet. Ask a workspace admin to invite you, then try
              again.
            </Trans>
          </p>
        ) : workspacePickerShown ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor={workspaceTriggerId}>
              <Trans>Workspace</Trans>
            </Label>
            <Select
              items={workspaces.map((workspace) => ({
                value: workspace.workspaceId,
                label: workspaceNameAmong(workspaces, workspace),
              }))}
              value={selectedWorkspace?.workspaceId ?? null}
              onValueChange={(next) => {
                if (next !== null) editDestination({ workspaceId: next });
              }}
            >
              <SelectTrigger
                id={workspaceTriggerId}
                ref={workspaceTriggerRef}
                aria-invalid={showWorkspaceError || undefined}
                aria-describedby={
                  [
                    needsWorkspaceUpdate ? updateNoteId : null,
                    earlierWorkspace ? earlierWorkspaceNoteId : null,
                    showWorkspaceError ? workspaceErrorId : null,
                  ]
                    .filter((id) => id !== null)
                    .join(' ') || undefined
                }
                data-testid="add-to-cloud-workspaces"
              >
                <SelectValue placeholder={t`Choose a workspace`} />
              </SelectTrigger>
              <SelectContent>
                {workspaces.map((workspace) => (
                  <SelectItem
                    key={workspace.workspaceId}
                    value={workspace.workspaceId}
                    disabled={!canReceive(preview, workspace)}
                    aria-describedby={
                      canReceive(preview, workspace)
                        ? undefined
                        : `${idPrefix}-workspace-${workspace.workspaceId}-note`
                    }
                    data-testid={`add-to-cloud-workspace-${workspace.workspaceId}`}
                  >
                    <span className="flex min-w-0 flex-col">
                      <span className="break-words">
                        {workspaceNameAmong(workspaces, workspace)}
                      </span>
                      {canReceive(preview, workspace) ? null : (
                        <span
                          id={`${idPrefix}-workspace-${workspace.workspaceId}-note`}
                          className="text-1sm text-muted-foreground"
                        >
                          {workspaceNote(workspace)}
                        </span>
                      )}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {needsWorkspaceUpdate ? (
              <p id={updateNoteId} className="text-1sm text-muted-foreground">
                {workspaceUpdateNote}
              </p>
            ) : null}
            {earlierWorkspace ? (
              <p
                id={earlierWorkspaceNoteId}
                className="text-1sm text-muted-foreground wrap-anywhere"
              >
                {renderEntityName(earlierWorkspace.name)} · {workspaceNote(earlierWorkspace)}
              </p>
            ) : null}
            {creationBlocked && closedByRole && !atBrainLimit ? (
              <p className="text-1sm text-muted-foreground" data-testid="add-to-cloud-no-creatable">
                <Trans>
                  You can't create brains in any of your workspaces. Ask a workspace admin for
                  access.
                </Trans>
              </p>
            ) : null}
            {creationBlocked && atBrainLimit && !closedByRole ? (
              <p className="text-1sm text-muted-foreground" data-testid="add-to-cloud-no-creatable">
                <Trans>
                  Every workspace you can create brains in has reached its plan's brain limit.
                </Trans>
              </p>
            ) : null}
            {showWorkspaceError && creatableWorkspaces.length > 0 ? (
              <p id={workspaceErrorId} role="alert" className="text-1sm text-destructive">
                <Trans>Choose a workspace.</Trans>
              </p>
            ) : null}
          </div>
        ) : null}

        <Field invalid={showNameError}>
          <FieldLabel>
            <Trans>Brain name</Trans>
          </FieldLabel>
          <Input
            ref={nameInputRef}
            value={destination.name}
            onValueChange={(name) => {
              setNameTouched(true);
              editDestination({ name });
            }}
            autoComplete="off"
            data-testid="add-to-cloud-name"
          />
          {showNameError && nameProblem !== null ? (
            <FieldError match className={URL_LINE_HEIGHT} data-testid="add-to-cloud-name-error">
              {t(NAME_PROBLEM_COPY[nameProblem])}
            </FieldError>
          ) : replayRequired ? (
            <FieldDescription id={replayNoteId} role="status" className="text-foreground">
              {brainLimit}{' '}
              <Trans>To finish an earlier move, use its original name and access.</Trans>
              {originals.map((entry) => (
                <span
                  key={`${entry.audience}:${entry.alias}:${entry.name}`}
                  className="block wrap-anywhere"
                >
                  {renderEntityName(entry.name)} · {audienceChoices[entry.audience].label}
                </span>
              ))}
              {selectedWorkspace.brainLimit !== undefined ? (
                <span className="block">
                  <Trans>
                    To use different settings, start a new move when the workspace has room.
                  </Trans>{' '}
                  {planLimitRemedy(selectedWorkspace.brainLimit.billing)}
                </span>
              ) : null}
            </FieldDescription>
          ) : urlPrefix !== null ? (
            <BrainUrlPreview
              id={urlId}
              testId="add-to-cloud-url"
              proposed={previousUrl !== null}
              status={aliasPreview.preview.status}
              prefix={urlPrefix}
              alias={alias}
              retry={() => {
                aliasPreview.refresh();
                nameInputRef.current?.focus();
              }}
            />
          ) : null}
        </Field>
        <BrainUrlAnnouncement
          testId="add-to-cloud-url-announcement"
          text={
            nameProblem !== null || urlPrefix === null
              ? null
              : previewUrl !== null
                ? previousUrl === null
                  ? t`URL: ${previewUrl}`
                  : t`Proposed URL: ${previewUrl}`
                : aliasPreview.preview.status === 'unavailable'
                  ? t`This workspace is no longer available.`
                  : aliasPreview.preview.status === 'forbidden'
                    ? t`You don't have permission to create brains in this workspace.`
                    : aliasPreview.preview.status === 'failed'
                      ? t`Couldn't check the URL.`
                      : reviewWhenChecked
                        ? t`Checking the URL`
                        : null
          }
        />

        {selectedWorkspace?.kind === 'team' ? (
          <div className="flex flex-col gap-2">
            <Label htmlFor={audienceTriggerId}>
              <Trans>Who has access</Trans>
            </Label>
            <Select
              items={audienceItems}
              value={audience}
              onValueChange={(next) => {
                if (next !== null) editDestination({ teamAudience: audienceOf(next) });
              }}
            >
              <SelectTrigger
                id={audienceTriggerId}
                aria-describedby={replayRequired && !showNameError ? replayNoteId : undefined}
                data-testid="add-to-cloud-audience"
              >
                <SelectValue>
                  <span className="flex min-w-0 items-center gap-2">
                    <selectedAudience.icon aria-hidden="true" className="text-muted-foreground" />
                    <span className="truncate">{selectedAudience.label}</span>
                  </span>
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {audienceItems.map((choice) => (
                  <SelectItem key={choice.value} value={choice.value}>
                    <span className="flex items-center gap-2">
                      <choice.icon aria-hidden="true" className="text-muted-foreground" />
                      {choice.label}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </form>
    );

  const signInOffered =
    previewState.kind === 'signing-in' ||
    previewFailureKind === 'sign-in-required' ||
    previewFailureKind === 'sign-in-failed' ||
    previewFailureKind === 'account-deactivated';
  const retryPreviewOffered =
    previewFailureKind === 'git-rules-unreadable' ||
    previewFailureKind === 'unavailable' ||
    previewFailureKind === 'converting' ||
    previewFailureKind === 'different-account';

  return (
    <Dialog open={open} onOpenChange={onDialogOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        showCloseButton={!runActive && !starting && !(recovery && closePending)}
        data-add-to-cloud-state={addToCloudStateLabel(state)}
        ref={popupRef}
        initialFocus={() => {
          focusReturn.remember();
          return titleRef.current ?? true;
        }}
        finalFocus={() => focusReturn.restore()}
        onKeyDown={(event) => {
          if (step !== 'review' || event.key !== 'Enter' || event.repeat) return;
          if (event.timeStamp - reviewOpenedAtRef.current < UNREAD_REVIEW_MS) return;
          if (event.target === popupRef.current || event.target === titleRef.current) {
            void onStart();
          }
        }}
        data-testid="add-to-cloud-dialog"
      >
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
            {title}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-4">
          <div
            aria-live="polite"
            className={previewPanel === null ? 'sr-only' : undefined}
            data-testid="add-to-cloud-announcer"
          >
            {previewPanel ?? announcement}
          </div>
          {step === 'progress' ? (
            status === null ? (
              <div className="flex items-center gap-3 text-sm" data-testid="add-to-cloud-starting">
                <Spinner aria-hidden="true" role="presentation" />
                <Trans>Starting setup</Trans>
              </div>
            ) : (
              <>
                <AddToCloudProgress
                  status={status}
                  showFolderStage={showsFolderStage(run?.lastPreview ?? null)}
                />
                {status.stage === 'ready' ? (
                  <AddToCloudWaiting waiting={status.waiting} when="done" />
                ) : null}
              </>
            )
          ) : (
            <>
              {startErrorBox}
              {step === 'destination' && previousUrl !== null ? (
                <div className="text-sm">
                  <CloudDestination brainUrl={previousUrl} kind="previous" />
                </div>
              ) : null}
              {step === 'destination' ? destinationBody : null}
              {step === 'review' && preview !== null ? (
                <>
                  <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm wrap-anywhere">
                    <div>
                      <dt className="text-muted-foreground">
                        <Trans>Brain name</Trans>
                      </dt>
                      <dd>{renderEntityName(trimmedName)}</dd>
                    </div>
                    {draftWorkspace?.kind === 'team' ? (
                      <div>
                        <dt className="text-muted-foreground">
                          <Trans>Who has access</Trans>
                        </dt>
                        <dd>{selectedAudience.label}</dd>
                      </div>
                    ) : null}
                  </dl>
                  {destinationUnavailable ? (
                    <p id={destinationErrorId} className="text-sm">
                      {destinationError}
                    </p>
                  ) : null}
                  <AddToCloudReview
                    preview={preview}
                    blockersHeadingId={blockersHeadingId}
                    branchProblemsId={branchProblemsId}
                    checking={previewBusy}
                    onCheckAgain={checkAgain}
                    waitingSection={
                      <AddToCloudWaiting waiting={waiting} when="review" introId={waitingIntroId} />
                    }
                  />
                </>
              ) : null}
            </>
          )}
          {stopFailed ? (
            <DialogFailureMessage>
              <p
                id={stopErrorId}
                role="alert"
                className="text-1sm text-destructive"
                data-testid="add-to-cloud-stop-error"
              >
                <Trans>Couldn't stop setup. Try again.</Trans>
              </p>
            </DialogFailureMessage>
          ) : null}
          {resumeFailure !== null ? (
            <DialogFailureMessage>
              <p
                id={resumeErrorId}
                role="alert"
                className="text-1sm text-destructive"
                data-testid="add-to-cloud-resume-error"
              >
                {t(resumeFailedCopy)}
              </p>
            </DialogFailureMessage>
          ) : null}
          {closeFailure !== null ? (
            <DialogFailureMessage>
              <p
                id={closeErrorId}
                role="alert"
                className="text-1sm text-destructive"
                data-testid="add-to-cloud-close-error"
              >
                {closeFailure}
              </p>
            </DialogFailureMessage>
          ) : null}
        </DialogBody>

        <DialogFooter>
          {step === 'destination' ? (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={() => void closeDialog()}
                disabled={closePending}
                focusableWhenDisabled
                aria-describedby={closeFailed ? closeErrorId : undefined}
                aria-busy={closePending || undefined}
                data-testid="add-to-cloud-cancel"
              >
                {closePending ? <Spinner aria-hidden="true" role="presentation" /> : null}
                <span>
                  <Trans>Cancel</Trans>
                </span>
              </Button>
              {signInOffered ? (
                <Button
                  type="button"
                  onClick={() => requestPreview(true)}
                  disabled={previewState.kind === 'signing-in'}
                  data-testid="add-to-cloud-sign-in"
                >
                  <Trans>Sign in</Trans>
                </Button>
              ) : retryPreviewOffered ? (
                <Button
                  type="button"
                  onClick={() => requestPreview(false)}
                  data-testid="add-to-cloud-preview-retry"
                >
                  <Trans>Try again</Trans>
                </Button>
              ) : (
                <Button
                  type="submit"
                  form={destinationFormId}
                  disabled={preview === null || previewBusy || creatableWorkspaces.length === 0}
                  aria-describedby={needsWorkspaceUpdate ? updateNoteId : undefined}
                  aria-busy={reviewWhenChecked || undefined}
                  data-testid="add-to-cloud-review-button"
                >
                  {reviewWhenChecked ? <Spinner aria-hidden="true" role="presentation" /> : null}
                  <span>
                    <Trans>Review</Trans>
                  </span>
                </Button>
              )}
            </>
          ) : null}
          {step === 'review' ? (
            <>
              <Button
                type="button"
                variant="outline"
                onClick={onBack}
                disabled={starting}
                data-testid="add-to-cloud-back"
              >
                <Trans>Back</Trans>
              </Button>
              <Button
                ref={startButtonRef}
                type="button"
                onClick={() => void onStart()}
                disabled={!startable}
                aria-describedby={
                  destinationUnavailable
                    ? destinationErrorId
                    : (blockersDescriptionId ??
                      (startError !== null
                        ? startErrorId
                        : waiting.length > 0
                          ? waitingIntroId
                          : undefined))
                }
                data-testid="add-to-cloud-start"
              >
                {starting ? <Trans>Starting</Trans> : <Trans>Move to cloud</Trans>}
              </Button>
            </>
          ) : null}
          {step === 'progress' ? (
            <>
              {canStop ? (
                <Button
                  type="button"
                  variant="destructive"
                  className="sm:me-auto"
                  onClick={() => send({ kind: 'stop-chosen' })}
                  aria-describedby={stopFailed ? stopErrorId : undefined}
                  data-testid="add-to-cloud-stop"
                >
                  <Trans>Stop setup</Trans>
                </Button>
              ) : null}
              {runActive || recovery ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={hide}
                  disabled={closePending}
                  data-testid="add-to-cloud-hide"
                >
                  <Trans>Hide</Trans>
                </Button>
              ) : null}
              {!runActive ? (
                <Button
                  type="button"
                  variant={
                    uploadPaused
                      ? 'destructive'
                      : terminalStage === 'ready' || retryRecovery
                        ? 'default'
                        : 'outline'
                  }
                  onClick={() => void closeDialog()}
                  disabled={closePending}
                  focusableWhenDisabled
                  aria-describedby={closeFailed ? closeErrorId : undefined}
                  aria-busy={closePending || undefined}
                  data-testid="add-to-cloud-close"
                >
                  {closePending ? <Spinner aria-hidden="true" role="presentation" /> : null}
                  <span>
                    {uploadPaused ? (
                      <Trans>Cancel upload</Trans>
                    ) : retryRecovery ? (
                      <Trans>Try again</Trans>
                    ) : (
                      <Trans>Close</Trans>
                    )}
                  </span>
                </Button>
              ) : null}
              {handoffPending ? (
                <Button
                  onClick={() => void onResume()}
                  disabled={!resumable}
                  focusableWhenDisabled
                  aria-describedby={resumeFailure !== null ? resumeErrorId : undefined}
                  aria-busy={resuming || undefined}
                  data-testid="add-to-cloud-resume"
                >
                  {resuming ? <Spinner aria-hidden="true" role="presentation" /> : null}
                  <span>
                    {cloudWindowFailed ? <Trans>Open cloud brain</Trans> : <Trans>Try again</Trans>}
                  </span>
                </Button>
              ) : (terminalStage === 'needs-attention' || terminalStage === 'failed') &&
                !recovery &&
                status?.problem !== 'folder-release-pending' &&
                status?.problem !== 'journal-unreadable' ? (
                <Button
                  type="button"
                  onClick={onRetry}
                  disabled={closePending}
                  data-testid="add-to-cloud-retry"
                >
                  <Trans>Try again</Trans>
                </Button>
              ) : null}
              {terminalStage === 'stopped' ? (
                <Button
                  type="button"
                  onClick={onRetry}
                  disabled={closePending}
                  data-testid="add-to-cloud-start-again"
                >
                  <Trans>Start again</Trans>
                </Button>
              ) : null}
            </>
          ) : null}
        </DialogFooter>
      </DialogContent>

      <AlertDialog
        open={open && stopConfirmOpen}
        onOpenChange={(next) => {
          if (!next) send({ kind: 'stop-dismissed' });
        }}
      >
        <AlertDialogContent data-testid="add-to-cloud-stop-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Stop setup?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>
                Stopping won't delete the cloud brain. Your files stay on this computer.
              </Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={stopping} data-testid="add-to-cloud-stop-cancel">
              <Trans>Keep going</Trans>
            </AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              disabled={stopping}
              onClick={() => void onConfirmStop()}
              data-testid="add-to-cloud-stop-confirm-button"
            >
              {stopping ? <Trans>Stopping</Trans> : <Trans>Stop setup</Trans>}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Dialog>
  );
}
