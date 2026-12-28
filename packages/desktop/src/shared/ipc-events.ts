import type { OkBugReportCrashDetectedEvent } from '@inkeep/openknowledge-core';
import type {
  BackgroundHostStatus,
  CloudAssetStatusEvent,
  CloudCloseBlocked,
  CloudFolderBranchRequest,
  OkAgentChat,
  OkDeepLinkPayload,
  OkHeldChat,
  OkMcpWiringShowPayload,
  OkNoteWindowMainAction,
  OkNotificationToast,
  OkOnboardingToastPayload,
  OkUpdateDownloadedInfo,
  OkUpdateDownloadProgressInfo,
  OkWhatsNewInfo,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { BrainDeletedEvent } from '@inkeep/openknowledge-core/local-brain-deletion';
import type {
  BrainOpenEvent,
  LocalEndpointRead,
  WindowTargetDelivery,
} from '@inkeep/openknowledge-core/shell-bridge';
import type {
  CloudFolderStateEvent,
  OkMenuActionDispatch,
  OkPtyData,
  OkPtyExit,
  OkPtyNotice,
  OkServerRestartedInfo,
  OkUpdateManualCheckInfo,
  OkUpdateRelaunchFailedInfo,
  OkUpdateWaitingForAgentsInfo,
} from './bridge-contract.ts';

export interface EventChannels {
  'ok:spellcheck:problem': { payload: string };
  'ok:spellcheck:changed': { payload: undefined };
  'ok:menu-action': { payload: OkMenuActionDispatch };
  'ok:note-window:main-action': { payload: OkNoteWindowMainAction };
  'ok:update:downloaded': { payload: OkUpdateDownloadedInfo };
  'ok:update:relaunching': { payload: { version: string } };
  'ok:update:fetching-latest': { payload: { version: string } };
  'ok:update:download-progress': { payload: OkUpdateDownloadProgressInfo };
  'ok:update:relaunch-failed': { payload: OkUpdateRelaunchFailedInfo };
  'ok:update:whats-new': { payload: OkWhatsNewInfo };
  'ok:update:whats-new-dismissed': { payload: { version: string } };
  'ok:update:stuck-hint': { payload: { downloadUrl: string } };
  'ok:update:manual-check': { payload: OkUpdateManualCheckInfo };
  'ok:update:waiting-for-agents': { payload: OkUpdateWaitingForAgentsInfo };
  'ok:about:changed': { payload: undefined };
  'ok:deep-link': { payload: OkDeepLinkPayload };
  'ok:mcp-wiring:show': { payload: OkMcpWiringShowPayload };
  'ok:onboarding:toast': {
    payload: OkOnboardingToastPayload;
  };

  'ok:sidebar:expand-all': { payload: undefined };
  'ok:sidebar:collapse-all': { payload: undefined };

  'ok:agents:stopped': { payload: undefined };
  'ok:agents:chat-list': { payload: readonly OkAgentChat[] | null };
  'ok:cloud:folder-state': { payload: CloudFolderStateEvent };
  'ok:cloud:folder-branch-request': { payload: CloudFolderBranchRequest };
  'ok:cloud:asset-status': { payload: CloudAssetStatusEvent };
  'ok:cloud:local-files-changed': { payload: undefined };
  'ok:cloud:background-host-status': { payload: BackgroundHostStatus };
  'ok:cloud:close-blocked': { payload: CloudCloseBlocked };

  'ok:server-restarted': { payload: OkServerRestartedInfo };

  'ok:pty:data': { payload: OkPtyData };
  'ok:pty:exit': { payload: OkPtyExit };
  'ok:pty:notice': { payload: OkPtyNotice };
  'ok:accessibility:changed': {
    payload: { screenReaderActive: boolean; textReadByLine: boolean };
  };
  'ok:screen-lock': { payload: boolean };
  'ok:bug-report:crash-detected': { payload: OkBugReportCrashDetectedEvent };

  'ok:local-brains:deleted': { payload: BrainDeletedEvent };
  'ok:local-brains:open-event': { payload: BrainOpenEvent };
  'ok:shell-window:local-endpoint': { payload: LocalEndpointRead };
  'ok:shell-window:native-fullscreen': { payload: boolean };
  'ok:shell-window:notification-toast': {
    payload: { toast: OkNotificationToast; delivery: number; expiresAt: number };
  };
  'ok:landing:target': { payload: WindowTargetDelivery };
  'ok:agents:open-held-chat': { payload: OkHeldChat };
}
