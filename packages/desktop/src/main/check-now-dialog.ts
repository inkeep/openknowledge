import { NATIVE_MENU_LABELS } from '@inkeep/openknowledge-core/constants/native-menu-labels';
import type { BrowserWindow, MessageBoxOptions } from 'electron';
import {
  type CheckNowResult,
  type CheckNowResultResponse,
  MANUAL_CHECK_TIMED_OUT_MESSAGE,
  UPDATE_CHECK_FAILED_MESSAGE,
  UPDATE_DOWNLOAD_FAILED_MESSAGE,
} from './auto-updater.ts';
import type { ErrorDialogHost } from './error-dialog.ts';
import type { MenuTranslator } from './menu-translator.ts';

interface CheckNowDialogDeps {
  readonly host: ErrorDialogHost;
  readonly parent: BrowserWindow | null;
  readonly releasesUrl: string;
  readonly productName: string;
  readonly platform: NodeJS.Platform;
  readonly translate: MenuTranslator;
  openExternal(url: string): Promise<void>;
}

export function showCheckNowResultDialog(
  result: CheckNowResult,
  deps: CheckNowDialogDeps,
): undefined | Promise<CheckNowResultResponse> {
  const { host, parent, releasesUrl, translate } = deps;
  const show = (options: MessageBoxOptions) =>
    parent === null ? host.showMessageBox(options) : host.showMessageBox(parent, options);
  const offerManualDownload = (
    options: Pick<MessageBoxOptions, 'title' | 'message' | 'detail'>,
    type: MessageBoxOptions['type'] = 'info',
  ) =>
    show({
      type,
      buttons: [translate(NATIVE_MENU_LABELS.updateDownloadManually), 'OK'],
      defaultId: 0,
      cancelId: 1,
      ...options,
    }).then(async ({ response }) => {
      if (response === 0) await deps.openExternal(releasesUrl);
      return 'dismiss' as const;
    });
  const showWaitingForAgents = (version: string): void => {
    void show({
      type: 'info',
      buttons: ['OK'],
      defaultId: 0,
      title: translate(NATIVE_MENU_LABELS.updateWaitingForAgentsTitle),
      message: translate(NATIVE_MENU_LABELS.updateWaitingForAgentsMessage, { version }),
      detail: translate(NATIVE_MENU_LABELS.updateWaitingForAgentsDetail),
    });
  };
  if (result.kind === 'not-available') {
    void show({
      type: 'info',
      buttons: ['OK'],
      defaultId: 0,
      title: translate(NATIVE_MENU_LABELS.updateUpToDateTitle),
      message: translate(NATIVE_MENU_LABELS.updateUpToDateMessage),
      detail: translate(NATIVE_MENU_LABELS.updateUpToDateDetail, {
        version: result.currentVersion,
      }),
    });
  } else if (result.kind === 'release-not-listed') {
    return offerManualDownload({
      title: translate(NATIVE_MENU_LABELS.updateNotListedTitle),
      message: translate(NATIVE_MENU_LABELS.updateNotListedMessage),
      detail: translate(NATIVE_MENU_LABELS.updateNotListedDetail, {
        version: result.currentVersion,
        productName: deps.productName,
      }),
    });
  } else if (result.kind === 'ready-to-install') {
    switch (result.relaunch) {
      case 'available':
        return show({
          type: 'info',
          buttons: [
            translate(NATIVE_MENU_LABELS.updateReadyQuitAndRestart),
            translate(NATIVE_MENU_LABELS.updateReadyLater),
          ],
          defaultId: 0,
          cancelId: 1,
          title: translate(NATIVE_MENU_LABELS.updateReadyTitle),
          message: translate(NATIVE_MENU_LABELS.updateReadyMessage, {
            version: result.stagedVersion,
          }),
          detail: translate(
            deps.platform === 'linux'
              ? NATIVE_MENU_LABELS.updateReadyDetailLinux
              : result.installOnQuit === 'paused'
                ? NATIVE_MENU_LABELS.updateSettingsUnreadable
                : NATIVE_MENU_LABELS.updateReadyDetail,
          ),
        }).then(({ response }) => (response === 0 ? 'relaunch' : 'dismiss'));
      case 'waiting-for-agents':
        showWaitingForAgents(result.stagedVersion);
        return undefined;
      case 'installing':
        void show({
          type: 'info',
          buttons: ['OK'],
          defaultId: 0,
          title: translate(NATIVE_MENU_LABELS.updateReadyTitle),
          message: translate(NATIVE_MENU_LABELS.updateReadyMessage, {
            version: result.stagedVersion,
          }),
          detail: translate(NATIVE_MENU_LABELS.updateInstallingDetail),
        });
        return undefined;
      case 'not-pending':
        void show({
          type: 'info',
          buttons: ['OK'],
          defaultId: 0,
          title: translate(NATIVE_MENU_LABELS.updateDownloadedTitle),
          message: translate(NATIVE_MENU_LABELS.updateDownloadedMessage, {
            version: result.stagedVersion,
          }),
          detail: translate(
            deps.platform === 'linux'
              ? NATIVE_MENU_LABELS.updateDownloadedDetailLinux
              : NATIVE_MENU_LABELS.updateDownloadedDetail,
            { releasesUrl },
          ),
        });
        return undefined;
      default: {
        const _exhaustive: never = result.relaunch;
        return _exhaustive;
      }
    }
  } else if (result.kind === 'available') {
    if (result.download !== 'background') {
      return offerManualDownload({
        title: translate(NATIVE_MENU_LABELS.updateAvailableTitle),
        message: translate(NATIVE_MENU_LABELS.updateAvailableMessage, {
          version: result.latestVersion,
        }),
        detail: manualOfferDetail(result.download, translate),
      });
    }
    void show({
      type: 'info',
      buttons: ['OK'],
      defaultId: 0,
      title: translate(NATIVE_MENU_LABELS.updateAvailableTitle),
      message: translate(NATIVE_MENU_LABELS.updateAvailableMessage, {
        version: result.latestVersion,
      }),
      detail: translate(NATIVE_MENU_LABELS.updateAvailableDetail),
    });
  } else if (result.kind === 'updater-inactive') {
    void show({
      type: 'info',
      buttons: ['OK'],
      defaultId: 0,
      title: translate(NATIVE_MENU_LABELS.updateInactiveTitle),
      message: translate(NATIVE_MENU_LABELS.updateInactiveMessage),
      detail: translate(NATIVE_MENU_LABELS.updateInactiveDetail, { releasesUrl }),
    });
  } else if (result.kind === 'download-failed') {
    return offerManualDownload(
      {
        title: translate(NATIVE_MENU_LABELS.updateDownloadFailedTitle),
        message: translate(NATIVE_MENU_LABELS.updateDownloadFailedMessage, {
          version: result.latestVersion,
        }),
        detail: failureDetail(result.message, translate),
      },
      'warning',
    );
  } else if (result.kind === 'relaunch-failed') {
    void show({
      type: 'warning',
      buttons: ['OK'],
      defaultId: 0,
      title: translate(NATIVE_MENU_LABELS.updateRestartFailedTitle),
      message: translate(
        result.reason === 'no-longer-pending'
          ? NATIVE_MENU_LABELS.updateNoLongerReadyMessage
          : NATIVE_MENU_LABELS.updateNotInstalledMessage,
        { version: result.stagedVersion },
      ),
      detail: translate(relaunchFailedDetail(result.reason)),
    });
  } else if (result.kind === 'waiting-for-agents') {
    showWaitingForAgents(result.stagedVersion);
  } else if (result.kind === 'error') {
    return offerManualDownload(
      {
        title: translate(NATIVE_MENU_LABELS.updateCheckFailedTitle),
        message: translate(NATIVE_MENU_LABELS.updateCheckFailedMessage),
        detail:
          result.reason === 'restart-needed'
            ? translate(NATIVE_MENU_LABELS.updateCheckRestartDetail, { releasesUrl })
            : failureDetail(result.message, translate),
      },
      'warning',
    );
  } else {
    const _exhaustive: never = result;
    return _exhaustive;
  }
  return undefined;
}

const OUR_REASONS: ReadonlySet<string> = new Set([
  MANUAL_CHECK_TIMED_OUT_MESSAGE,
  UPDATE_CHECK_FAILED_MESSAGE,
  UPDATE_DOWNLOAD_FAILED_MESSAGE,
]);

function failureDetail(message: string, translate: MenuTranslator): string {
  return OUR_REASONS.has(message) ? translate(message) : message;
}

function relaunchFailedDetail(
  reason: Extract<CheckNowResult, { kind: 'relaunch-failed' }>['reason'],
): string {
  switch (reason) {
    case 'cloud-recovery-held':
      return NATIVE_MENU_LABELS.updateNotInstalledRecoveryHeld;
    case 'cloud-drain-incomplete':
      return NATIVE_MENU_LABELS.updateNotInstalledDrainIncomplete;
    case 'no-longer-pending':
      return NATIVE_MENU_LABELS.updateNoLongerReadyDetail;
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

function manualOfferDetail(
  download: Exclude<Extract<CheckNowResult, { kind: 'available' }>['download'], 'background'>,
  translate: MenuTranslator,
): string | undefined {
  switch (download) {
    case 'manual':
      return translate(NATIVE_MENU_LABELS.updateAvailableDetailManual);
    case 'paused':
      return translate(NATIVE_MENU_LABELS.updateSettingsUnreadable);
    case 'unconfirmed':
      return undefined;
    default: {
      const _exhaustive: never = download;
      return _exhaustive;
    }
  }
}
