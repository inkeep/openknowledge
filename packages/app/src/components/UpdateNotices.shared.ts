import { releaseUrlFor } from '@inkeep/openknowledge-core/cloud-constants';
import { MANUAL_CHECK_NOTICE_EXPIRY_MS } from '@inkeep/openknowledge-core/constants/manual-update-check';
import type {
  OkUpdateCheckFailure,
  OkUpdateCheckOutcome,
  OkUpdateDownloadProgressInfo,
  OkUpdateRelaunchBlockedReason,
  OkUpdateWaitingChat,
  OkUpdateWaitingForAgentsInfo,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { createElement } from 'react';
import { appDownloadUrl } from '@/lib/app-download-url';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { pageShowsUpdate } from '@/lib/page-update-offer';
import type { UpdateCheckAnswer } from '@/lib/update-activity';
import { checkForUpdates, updateCheckAnswered, updateCheckAnswerOwed } from '@/lib/update-check';
import type { UpdateBlobMood } from './UpdateBlob';

function installFailedBody(version: string): MessageDescriptor {
  return msg`Couldn't install version ${version}`;
}

function stillOnBody(version: string): MessageDescriptor {
  return msg`You're still on ${version}.`;
}

export function appendErrorDetail(body: MessageDescriptor, err: unknown) {
  return { body, detail: err instanceof Error ? err.message : undefined };
}

export function updateNoticeText(
  notice: Pick<UpdateNotice, 'body' | 'detail'>,
  translate: (message: MessageDescriptor) => string,
): string {
  const body = translate(notice.body);
  return notice.detail ? `${body}: ${notice.detail}` : body;
}

export function toastABody(version: string): MessageDescriptor {
  return msg`Version ${version} is ready`;
}

function toastBBody(version: string): MessageDescriptor {
  return msg`Updated to version ${version}`;
}

export function downloadingBody(version: string): MessageDescriptor {
  return msg`Downloading version ${version}`;
}

function checkFailureBody(reason: OkUpdateCheckFailure): MessageDescriptor {
  switch (reason) {
    case 'offline':
      return msg`Couldn't check for updates because this device is offline.`;
    case 'timed-out':
      return msg`Couldn't check for updates because the update server took too long to respond.`;
    case 'restart-needed':
      return msg`OpenKnowledge can't check again until it restarts. Quit and reopen it, then check again.`;
    case 'download-failed':
      return msg`The update couldn't be downloaded.`;
    case 'other':
      return msg`Couldn't check for updates.`;
  }
}

export function checkAnswerBody(answer: UpdateCheckAnswer): MessageDescriptor {
  switch (answer.kind) {
    case 'ready':
      return toastABody(answer.version);
    case 'manual-download': {
      const { version } = answer;
      return version === null
        ? msg`This copy of OpenKnowledge can't update itself.`
        : msg`Version ${version} is available to download.`;
    }
    case 'none-newer':
      return msg`No newer version was found.`;
    case 'failed':
      return checkFailureBody(answer.reason);
  }
}

export const gettingLatestBody = msg`Getting the latest version…`;

export const stoppingAgentsBody = msg`Stopping agents…`;

export const relaunchingBody = msg`Relaunching to update…`;

export const relaunchingDescription = msg`This can take a minute or two.`;

function toastEBody(currentBuild: string): MessageDescriptor {
  return msg`Your settings and recent brains were saved by a newer build than this one (v${currentBuild}). Reset to defaults to continue.`;
}

type UpdateAction =
  | { kind: 'act' | 'retry'; label: MessageDescriptor; onClick: () => void; keepOpen?: boolean }
  | {
      kind: 'external';
      label: MessageDescriptor;
      href: string;
      onClick?: never;
      onOpenFailure?: () => void;
      keepOpen?: boolean;
    };

export interface UpdateNoticeChat {
  id: string;
  title: string;
  why: MessageDescriptor;
  emphasized: boolean;
  brain: OkUpdateWaitingChat['brain'];
}

export function waitingChatReason(why: OkUpdateWaitingChat['why']): MessageDescriptor {
  switch (why) {
    case 'needs-you':
      return msg`Waiting on you`;
    case 'background-command':
      return msg`Running a background command`;
    case 'working':
      return msg`Working`;
  }
}

export interface UpdateNotice {
  id: string;
  body: MessageDescriptor;
  detail?: string;
  description?: MessageDescriptor;
  chats?: readonly UpdateNoticeChat[];
  mood?: UpdateBlobMood;
  showsDownloadProgress?: boolean;
  action?: UpdateAction;
  secondaryAction?: UpdateAction;
  onDismiss?: () => void;
  variant?: 'info' | 'error' | 'success';
  priority: number;
  dismissible?: boolean;
  persistent?: boolean;
  offerStep?: 'checking' | 'ready' | 'relaunching';
}

export interface ReadyUpdate {
  version: string;
  relaunch: () => void;
}

export type DownloadProgress = OkUpdateDownloadProgressInfo;

function hasPublicReleaseNotes(version: string): boolean {
  return !version.includes('-cloud.');
}

export function pickActiveNotice(notices: readonly UpdateNotice[]): UpdateNotice | null {
  if (notices.length === 0) return null;
  let active = notices[0];
  if (!active) return null;
  for (let i = 1; i < notices.length; i++) {
    const n = notices[i];
    if (n && n.priority < active.priority) active = n;
  }
  return active;
}

const PRIORITY_SCHEMA_INCOMPATIBILITY = 0;
const PRIORITY_STUCK_HINT = 0;
const PRIORITY_RELAUNCH_ERROR = 1;
const PRIORITY_MANUAL_RECOVERY = 2;
const PRIORITY_RELAUNCH_IN_PROGRESS = 3;
const PRIORITY_WAITING_FOR_AGENTS = 3;
const PRIORITY_MANUAL_CHECK = 4;
const PRIORITY_UPDATE_DOWNLOADED = 5;
const PRIORITY_WHATS_NEW = 6;

const UPDATE_CHECKING_NOTICE_ID = 'update-checking';

const MANUAL_CHECK_AUTO_DISMISS_MS = MANUAL_CHECK_NOTICE_EXPIRY_MS;

const DOWNLOAD_FAILED = {
  kind: 'failed',
  reason: 'download-failed',
} as const satisfies OkUpdateCheckOutcome;

function endsDownload(outcome: OkUpdateCheckOutcome | undefined): boolean {
  switch (outcome?.kind) {
    case 'downloading':
    case 'ready':
    case 'manual-download':
      return true;
    default:
      return false;
  }
}

type InstallFailureRecovery = { noticeId: string; restore: () => void };

type AddNoticeFn = (notice: UpdateNotice) => void;

type DismissNoticeFn = (id: string) => void;

export function attachUpdateSubscribers(
  bridge: OkDesktopBridge,
  addNotice: AddNoticeFn,
  dismissNotice: DismissNoticeFn = () => {},
  manualCheckAutoDismissMs: number = MANUAL_CHECK_AUTO_DISMISS_MS,
  onReadyUpdate: (ready: ReadyUpdate | null) => void = () => {},
  onDownloadProgress: (progress: DownloadProgress | null) => void = () => {},
): { detach: () => void; requestRelaunch: (version: string) => void } {
  const unsubscribers: Array<() => void> = [];
  let relaunchPending: { recovery: InstallFailureRecovery | undefined } | null = null;
  let downloadedVersion: string | null | undefined;
  let manualRecovery: InstallFailureRecovery | undefined;
  let manualCheckAutoDismissTimer: ReturnType<typeof setTimeout> | null = null;
  let installStage: 'getting-latest' | 'relaunching' | null = null;
  let downloadingVersion: string | null = null;
  let followedDownload: string | null = null;

  const downloadedNoticeId = 'update-downloaded';
  const noLongerPendingNoticeId = 'update-no-longer-pending';
  const waitingNoticeId = 'update-waiting-for-agents';
  let closedWaitVersion: string | null = null;
  const manualCheckNoticeId = UPDATE_CHECKING_NOTICE_ID;
  const checkAnswerNoticeId = 'update-check-answer';
  const relaunchingNotice: UpdateNotice = {
    id: downloadedNoticeId,
    body: relaunchingBody,
    description: relaunchingDescription,
    mood: 'sleep',
    priority: PRIORITY_RELAUNCH_IN_PROGRESS,
    dismissible: false,
    offerStep: 'relaunching',
  };

  const eligibleRecovery = (
    candidate: InstallFailureRecovery | undefined = manualRecovery,
  ): InstallFailureRecovery | undefined => (candidate === manualRecovery ? candidate : undefined);

  const setDownloadedVersion = (version: string | null | undefined): void => {
    const was = typeof downloadedVersion === 'string' ? downloadedVersion : null;
    const next = typeof version === 'string' ? version : null;
    downloadedVersion = version;
    if (was === next) return;
    onReadyUpdate(next === null ? null : { version: next, relaunch: () => requestRelaunch(next) });
  };

  const dismissProgressNotice = (): void => {
    installStage = null;
    downloadingVersion = null;
    dismissNotice(downloadedNoticeId);
  };

  const invalidateRecovery = (): void => {
    if (manualRecovery) dismissNotice(manualRecovery.noticeId);
    manualRecovery = undefined;
  };

  const cancelRelaunch = (): void => {
    bridge.update.cancelRelaunch().catch((err: unknown) => {
      console.warn('[update-notice] cancelling the relaunch rejected', err);
    });
  };

  const forgetClosedWait = (): void => {
    if (closedWaitVersion === null) return;
    closedWaitVersion = null;
    if (typeof downloadedVersion !== 'string') dismissNotice(downloadedNoticeId);
  };

  const armReadyNotice = (): void => {
    const version = downloadedVersion ?? closedWaitVersion;
    if (relaunchPending || typeof version !== 'string') return;
    const onDismiss = (): void => {
      bridge.update.dismissDownloaded(version).catch((err: unknown) => {
        console.warn('[update-notice] dismissing the ready-to-install card failed', err);
      });
    };
    if (closedWaitVersion !== null) {
      addNotice({
        persistent: true,
        id: downloadedNoticeId,
        body: toastABody(version),
        description: msg`Installs when your agents finish.`,
        priority: PRIORITY_UPDATE_DOWNLOADED,
        onDismiss,
        action: {
          kind: 'act',
          label: msg`Cancel update`,
          keepOpen: true,
          onClick: cancelRelaunch,
        },
      });
      return;
    }
    addNotice({
      persistent: true,
      id: downloadedNoticeId,
      body: toastABody(version),
      description: msg`Relaunch to finish.`,
      mood: 'hop',
      priority: PRIORITY_UPDATE_DOWNLOADED,
      offerStep: 'ready',
      onDismiss,
      action: {
        kind: 'act',
        label: msg`Relaunch`,
        onClick: () => requestRelaunch(version),
      },
      ...(hasPublicReleaseNotes(version) && {
        secondaryAction: {
          kind: 'external',
          label: msg`What's new`,
          href: releaseUrlFor(version),
          keepOpen: true,
        },
      }),
    });
  };

  const showBlockedNotice = (
    version: string,
    reason: OkUpdateRelaunchBlockedReason | 'settings-unreadable',
    recovery?: InstallFailureRecovery,
  ): void => {
    const id = `relaunch-error-${version}`;
    addNotice({
      persistent: true,
      id,
      body:
        reason === 'settings-unreadable'
          ? msg`Automatic updates are paused until this device's settings file can be read.`
          : reason === 'cloud-recovery-held'
            ? msg`Couldn't install the update while Cloud sync has unsaved edits. Keep the background process running and restore access to local storage before trying again.`
            : msg`Couldn't confirm that Cloud sync stopped. The update hasn't started. Try again.`,
      variant: 'error',
      priority: PRIORITY_RELAUNCH_ERROR,
      action: {
        kind: 'retry',
        label: msg`Try again`,
        onClick: () => requestRelaunch(version, recovery),
      },
    });
  };

  const showWaitingNotice = ({ version, phase, chats }: OkUpdateWaitingForAgentsInfo): void => {
    if (phase === 'ended') {
      forgetClosedWait();
      relaunchPending = null;
      installStage = null;
      dismissNotice(waitingNoticeId);
      armReadyNotice();
      return;
    }
    if (phase === 'stopping') {
      forgetClosedWait();
      addNotice({
        id: waitingNoticeId,
        body: stoppingAgentsBody,
        priority: PRIORITY_WAITING_FOR_AGENTS,
        dismissible: false,
      });
      return;
    }
    if (closedWaitVersion !== null) return;
    addNotice({
      persistent: true,
      id: waitingNoticeId,
      body: msg`Update installs when your agents finish`,
      priority: PRIORITY_WAITING_FOR_AGENTS,
      chats: chats.map((chat) => ({
        id: chat.threadId,
        title: chat.title,
        why: waitingChatReason(chat.why),
        emphasized: chat.why === 'needs-you',
        brain: chat.brain,
      })),
      onDismiss: () => {
        closedWaitVersion = version;
        armReadyNotice();
      },
      action: {
        kind: 'act',
        label: msg`Relaunch now`,
        keepOpen: true,
        onClick: () => {
          bridge.update.relaunchNow({ agents: 'stop' }).catch((err: unknown) => {
            console.warn('[update-notice] relaunch now rejected', err);
          });
        },
      },
      secondaryAction: {
        kind: 'act',
        label: msg`Cancel`,
        onClick: cancelRelaunch,
      },
    });
  };

  const requestRelaunch = (version: string, recovery?: InstallFailureRecovery): void => {
    if (relaunchPending) return;
    forgetClosedWait();
    const attempt = { recovery: eligibleRecovery(recovery) };
    relaunchPending = attempt;
    dismissNotice(`relaunch-error-${version}`);
    dismissNotice(attempt.recovery?.noticeId ?? `install-failed-${version}`);
    addNotice(relaunchingNotice);
    const failed = () => {
      const recovery = eligibleRecovery(attempt.recovery);
      const failedVersion = downloadedVersion ?? version;
      dismissProgressNotice();
      recovery?.restore();
      armReadyNotice();
      addNotice({
        persistent: true,
        id: `relaunch-error-${failedVersion}`,
        body: msg`Couldn't start the update. Try again.`,
        variant: 'error',
        priority: PRIORITY_RELAUNCH_ERROR,
        action: {
          kind: 'retry',
          label: msg`Try again`,
          onClick: () => requestRelaunch(failedVersion, recovery),
        },
      });
    };
    bridge.update.relaunchNow().then(
      (result) => {
        if (relaunchPending !== attempt) return;
        const recovery = eligibleRecovery(attempt.recovery);
        if (result.ok) {
          if (result.status === 'installing') return;
          dismissProgressNotice();
          if (result.status === 'waiting-for-agents') {
            relaunchPending = null;
            armReadyNotice();
            return;
          }
          relaunchPending = null;
          if (result.status === 'not-pending') {
            setDownloadedVersion(null);
            invalidateRecovery();
          } else {
            recovery?.restore();
            armReadyNotice();
          }
          return;
        }
        if (result.reason === 'already-installing') return;
        relaunchPending = null;
        dismissProgressNotice();
        showBlockedNotice(downloadedVersion ?? version, result.reason, recovery);
        recovery?.restore();
        armReadyNotice();
      },
      () => {
        if (relaunchPending !== attempt) return;
        relaunchPending = null;
        failed();
      },
    );
  };

  const showCheckAnswer = (
    answer: Exclude<UpdateCheckAnswer, { kind: 'ready' }>,
    description?: MessageDescriptor,
  ): void => {
    const notice = {
      id: checkAnswerNoticeId,
      body: checkAnswerBody(answer),
      description,
      priority: PRIORITY_MANUAL_CHECK,
    };
    if (answer.kind === 'none-newer') {
      addNotice({ ...notice, mood: 'done', variant: 'success' });
      return;
    }
    const download = {
      kind: 'external',
      label: msg`Download`,
      href: appDownloadUrl(bridge),
      onOpenFailure: () => showCheckAnswer(answer, msg`Couldn't open the link.`),
    } as const;
    if (answer.kind === 'manual-download') {
      addNotice({ ...notice, persistent: true, action: download });
      return;
    }
    addNotice({
      ...notice,
      persistent: true,
      variant: 'error',
      ...(answer.reason === 'restart-needed'
        ? { action: download }
        : {
            action: {
              kind: 'retry',
              label: msg`Check again`,
              keepOpen: true,
              onClick: () => {
                checkForUpdates(bridge, { from: 'update-notice' }).catch((err: unknown) => {
                  console.warn('[update-notice] check again rejected', err);
                });
              },
            },
            secondaryAction: download,
          }),
    });
  };

  const showCheckOutcome = (
    settled: OkUpdateCheckOutcome | undefined,
    runningDownload: string | undefined,
  ): void => {
    const owed = updateCheckAnswerOwed();
    const downloadEnded = followedDownload !== null && followedDownload !== runningDownload;
    if (!owed && !downloadEnded) return;
    updateCheckAnswered();
    if (downloadEnded) followedDownload = null;
    const outcome = owed || endsDownload(settled) ? settled : DOWNLOAD_FAILED;
    if (outcome?.kind === 'downloading') {
      const { version, percent } = outcome;
      followedDownload = version;
      onDownloadProgress(percent === undefined ? null : { version, percent });
      addNotice({
        id: checkAnswerNoticeId,
        body: downloadingBody(version),
        showsDownloadProgress: true,
        persistent: true,
        priority: PRIORITY_MANUAL_CHECK,
        offerStep: 'checking',
      });
      return;
    }
    if (outcome === undefined || outcome.kind === 'ready' || pageShowsUpdate()) {
      dismissNotice(checkAnswerNoticeId);
      if (outcome?.kind === 'ready' && installStage === null) armReadyNotice();
      return;
    }
    showCheckAnswer(outcome);
  };

  unsubscribers.push(
    bridge.onUpdateDownloaded(({ version }) => {
      setDownloadedVersion(version);
      if (version !== null && followedDownload !== null) {
        followedDownload = null;
        dismissNotice(checkAnswerNoticeId);
      }
      const noticeId = downloadedNoticeId;
      if (version === null) {
        invalidateRecovery();
        if (!relaunchPending) dismissNotice(noticeId);
        return;
      }
      dismissNotice(noLongerPendingNoticeId);
      if (!relaunchPending) {
        installStage = null;
        downloadingVersion = null;
      }
      armReadyNotice();
    }),
  );

  unsubscribers.push(
    bridge.onUpdateRelaunching(() => {
      forgetClosedWait();
      dismissNotice(waitingNoticeId);
      installStage = 'relaunching';
      downloadingVersion = null;
      addNotice(relaunchingNotice);
    }),
  );

  unsubscribers.push(
    bridge.onUpdateFetchingLatest(() => {
      installStage = 'getting-latest';
      downloadingVersion = null;
      onDownloadProgress(null);
      addNotice({
        id: downloadedNoticeId,
        body: gettingLatestBody,
        mood: 'look',
        priority: PRIORITY_RELAUNCH_IN_PROGRESS,
        dismissible: false,
        offerStep: 'relaunching',
      });
    }),
  );

  unsubscribers.push(
    bridge.onUpdateDownloadProgress(({ version, percent }) => {
      if (installStage === 'getting-latest' || followedDownload === version)
        onDownloadProgress({ version, percent });
      if (installStage !== 'getting-latest') return;
      if (downloadingVersion === version) return;
      downloadingVersion = version;
      addNotice({
        id: downloadedNoticeId,
        body: downloadingBody(version),
        showsDownloadProgress: true,
        priority: PRIORITY_RELAUNCH_IN_PROGRESS,
        dismissible: false,
        offerStep: 'relaunching',
      });
    }),
  );

  unsubscribers.push(
    bridge.onUpdateRelaunchFailed(({ version, message, downloadUrl, dismissPending, reason }) => {
      if (
        downloadUrl &&
        !dismissPending &&
        reason !== 'no-longer-pending' &&
        downloadedVersion === null
      )
        setDownloadedVersion(undefined);
      if (dismissPending || reason === 'no-longer-pending') {
        setDownloadedVersion(null);
        invalidateRecovery();
      }
      const recovery = eligibleRecovery();
      relaunchPending = null;
      forgetClosedWait();
      dismissNotice(waitingNoticeId);
      dismissProgressNotice();
      armReadyNotice();
      if (
        reason === 'cloud-recovery-held' ||
        reason === 'cloud-drain-incomplete' ||
        reason === 'settings-unreadable'
      ) {
        showBlockedNotice(version, reason, recovery);
        recovery?.restore();
        return;
      }
      if (reason === 'no-longer-pending') {
        addNotice({
          persistent: true,
          id: noLongerPendingNoticeId,
          body: msg`This update is no longer ready to install.`,
          priority: PRIORITY_RELAUNCH_ERROR,
          action: {
            kind: 'act',
            label: msg`Check for updates`,
            onClick: () => {
              dismissNotice(noLongerPendingNoticeId);
              checkForUpdates(bridge, { from: 'update-notice' }).catch((err: unknown) => {
                console.warn(
                  '[update-notice] check-for-updates from no-longer-pending rejected',
                  err,
                );
              });
            },
          },
        });
        return;
      }
      if (downloadUrl && !dismissPending) {
        invalidateRecovery();
        const failedId = `install-failed-${version}`;
        const offeredRecovery: InstallFailureRecovery = {
          noticeId: failedId,
          restore: () => armFailedNotice(),
        };
        const armFailedNotice = (description?: MessageDescriptor): void => {
          addNotice({
            persistent: true,
            id: failedId,
            body: installFailedBody(version),
            description: description ?? stillOnBody(bridge.appVersion),
            variant: 'error',
            priority: PRIORITY_MANUAL_RECOVERY,
            action: {
              kind: 'retry',
              label: msg`Try again`,
              onClick: () => requestRelaunch(version, offeredRecovery),
            },
            secondaryAction: {
              kind: 'external',
              label: msg`Download`,
              href: downloadUrl,
              onOpenFailure: () => armFailedNotice(msg`Couldn't open the link.`),
            },
          });
        };
        manualRecovery = offeredRecovery;
        armFailedNotice();
        return;
      }
      const failure = msg`Relaunch failed — please restart manually`;
      addNotice({
        id: `relaunch-error-${version}`,
        body: failure,
        detail: message,
        variant: 'error',
        priority: PRIORITY_RELAUNCH_ERROR,
      });
      recovery?.restore();
    }),
  );

  unsubscribers.push(bridge.onUpdateWaitingForAgents(showWaitingNotice));

  unsubscribers.push(
    bridge.onWhatsNew(({ version, releaseUrl, reconnectAiTools }) => {
      const noticeId = `whats-new-${version}`;
      addNotice({
        id: noticeId,
        body: toastBBody(version),
        description: reconnectAiTools
          ? {
              ...msg`AI tools that were open during the update may have disconnected. In Claude Code, type ${{ command: '/mcp' }}, select OpenKnowledge and choose Reconnect. Restart other AI tools.`,
              values: { command: createElement('bdi', { dir: 'ltr', translate: 'no' }, '/mcp') },
            }
          : undefined,
        persistent: reconnectAiTools,
        action: {
          kind: 'external',
          label: msg`What's new`,
          href: releaseUrl,
          keepOpen: reconnectAiTools,
        },
        mood: 'done',
        variant: 'success',
        priority: PRIORITY_WHATS_NEW,
        onDismiss: () => {
          void bridge.update.dismissWhatsNew(version);
        },
      });
    }),
  );

  unsubscribers.push(
    bridge.onWhatsNewDismissed(({ version }) => {
      dismissNotice(`whats-new-${version}`);
    }),
  );

  unsubscribers.push(
    bridge.onUpdateStuckHint(({ downloadUrl }) => {
      addNotice({
        persistent: true,
        id: 'update-stuck-hint',
        body: msg`Updates paused`,
        priority: PRIORITY_STUCK_HINT,
        action: { kind: 'external', label: msg`Download`, href: downloadUrl },
      });
    }),
  );

  unsubscribers.push(
    bridge.onUpdateManualCheck((info) => {
      if (info.phase === 'settled') {
        if (manualCheckAutoDismissTimer !== null) {
          clearTimeout(manualCheckAutoDismissTimer);
          manualCheckAutoDismissTimer = null;
        }
        dismissNotice(manualCheckNoticeId);
        showCheckOutcome(info.outcome, info.runningDownload);
        return;
      }
      if (manualCheckAutoDismissTimer !== null) clearTimeout(manualCheckAutoDismissTimer);
      if (updateCheckAnswerOwed()) dismissNotice(checkAnswerNoticeId);
      addNotice({
        id: manualCheckNoticeId,
        body: msg`Checking for updates…`,
        mood: 'look',
        priority: PRIORITY_MANUAL_CHECK,
        offerStep: 'checking',
        dismissible: false,
      });
      manualCheckAutoDismissTimer = setTimeout(() => {
        manualCheckAutoDismissTimer = null;
        console.warn('[update-notice] manual check notice expired without settled', {
          ms: manualCheckAutoDismissMs,
        });
        dismissNotice(manualCheckNoticeId);
      }, manualCheckAutoDismissMs);
    }),
  );

  const detach = () => {
    relaunchPending = null;
    manualRecovery = undefined;
    for (const off of unsubscribers) off();
    if (manualCheckAutoDismissTimer !== null) clearTimeout(manualCheckAutoDismissTimer);
  };
  return { detach, requestRelaunch };
}

type SchemaIncompatibilityDiagnostic = NonNullable<
  Awaited<ReturnType<OkDesktopBridge['state']['query']>>['schemaIncompatibility']
>;

export function addSchemaIncompatibilityNotice(
  bridge: OkDesktopBridge,
  diagnostic: SchemaIncompatibilityDiagnostic,
  addNotice: AddNoticeFn,
  dismissNotice: DismissNoticeFn = () => {},
): void {
  const noticeId = `schema-incompatibility-${diagnostic.persistedSchemaVersion}`;
  const showNotice = (content: Pick<UpdateNotice, 'body' | 'detail'>, variant?: 'error'): void => {
    addNotice({
      persistent: true,
      id: noticeId,
      ...content,
      variant,
      priority: PRIORITY_SCHEMA_INCOMPATIBILITY,
      action: {
        kind: 'act',
        label: msg`Reset to defaults`,
        onClick: () => {
          bridge.state.resetIncompatible().then(
            () => dismissNotice(noticeId),
            (err: unknown) =>
              showNotice(
                appendErrorDetail(msg`Recovery action failed — please try again`, err),
                'error',
              ),
          );
        },
      },
    });
  };
  showNotice({ body: toastEBody(diagnostic.currentBuild) });
}
