import '@/lib/older-browsers';
import '@/lib/zod-jitless';
// STOP: react-commit-hook must be imported above react-dom/client, which looks for the hook once, as it loads.
import '@/lib/react-commit-hook';
import './sentry';

import '@/lib/perf/scheduler-polyfill-shim';

import { isLauncherShell } from '@inkeep/openknowledge-core/launcher-shell';
import { brainPathPrefix } from '@inkeep/openknowledge-core/utils/asset-href';
import { focusManager } from '@tanstack/react-query';
import { Suspense } from 'react';
import { DesktopWindowPage } from '@/cloud-web/desktop-window/DesktopWindowPage';
import { PageOnceLoaded } from '@/cloud-web/desktop-window/PageOnceLoaded';
import { preloadCloudHome } from '@/cloud-web/remembered-landing';
import { installShellClients } from '@/cloud-web/shell-data';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { AcpHarnessAgentDetection } from '@/components/acp/AcpHarnessAgentDetection';
import { DocumentHostRoot, preloadDocumentHostApp } from '@/components/desktop-root-app';
import { sayFileDidNotOpen } from '@/components/file-tree-local-only';
import { LeaveRequestDialog } from '@/components/LeaveRequestDialog';
import { installCreationTimingUnloadHandler } from '@/components/launcher/creation-timing';
import { installCreationUnloadHandler } from '@/components/launcher/creation-watch';
import { LazyEditorApp } from '@/components/lazy-editor-app';
import { BaseToaster } from '@/components/ui/base-toast';
import { WindowReportHost } from '@/components/WindowReportHost';
import { startDisplayLockCrashKeyReporter } from '@/editor/display-lock-crash-key';
import { lazyModule, lazyWithPreload } from '@/lib/lazy-with-preload';
import { toast } from '@/lib/toast';
import { cloudWebShellPage, installPageGuards, renderApp } from './render-app';
import '@/lib/desktop-bridge-types';
import { installCloudBugReportSendToasts } from '@/components/CloudBugReportSendToast';
import { installPasteWithoutFormattingMenuRoute } from '@/editor/clipboard/plain-paste-request';
import { CancelledImportNotices } from '@/editor/image-upload/cancelled-import-notices';
import { installCloudUploadUnloadHandlers } from '@/editor/image-upload/cloud-upload-queue';
import { holdBrainAdmission } from '@/lib/brain-admission';
import {
  brainSessionSigningOut,
  getBrainSessionRevision,
  reportBrainAccountChanged,
  reportBrainSessionEnded,
  reportBrainSessionRestored,
  reportPageAccountChanged,
} from '@/lib/brain-session-ended';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { installCloudStartup } from '@/lib/cloud-startup';
import { installCrashInviteListener } from '@/lib/crash-invite-store';
import { recordPageBrainOpened } from '@/lib/data/opened-brains';
import { sweepPersistedResources } from '@/lib/data/persisted-resources';
import { queryClient } from '@/lib/data/query-client';
import { sayLinkDidNotOpen } from '@/lib/external-link';
import { installEditHistoryMenuRoute } from '@/lib/file-op-shortcut';
import { installBugReportSendToasts } from '@/lib/install-bug-report-send-toasts';
import { installClientLogForwarder } from '@/lib/install-client-log-forwarder';
import { installOnboardingToastListener } from '@/lib/install-onboarding-toast';
import { installServerDriftListener } from '@/lib/install-server-drift-listener';
import { installLocalDiagnosticRecorder } from '@/lib/local-diagnostics/install-recorder';
import { installMcpConsentListener } from '@/lib/mcp-consent-store';
import { installOfflineAssetFallback } from '@/lib/offline-assets';
import {
  registerOfflineServiceWorker,
  saveEnteredBrainForOffline,
} from '@/lib/offline-service-worker';
import { installOwnLinkHandOffInThisPage } from '@/lib/own-link-hand-off';
import { watchScreenLock } from '@/lib/page-polling';
import { initWebVitals } from '@/lib/perf';
import {
  installColdMountInstrumentation,
  shouldInstallColdMountInstrumentation,
} from '@/lib/perf/cold-mount-instrumentation';
import { installPointerPositionTracker } from '@/lib/pointer-position';
import { installRelaunchStateBridge } from '@/lib/relaunch-store';
import { requestStoragePersistence } from '@/lib/request-storage-persistence';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import { installUpdateNoticesBridge } from '@/lib/update-notices-store';
import { installWindowControlsReserve } from '@/lib/window-controls-reserve';
import { browserDeviceSettings } from '@/settings/root/browser-device-settings';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import 'katex/dist/katex.min.css';
import './globals.css';

const desktopBridge = typeof window === 'undefined' ? undefined : window.okDesktop;
const desktopKind = desktopBridge?.windowKind ?? null;

const CloudWebRoot = lazyWithPreload(() =>
  import('@/cloud-web/CloudWebRoot').then((mod) => ({ default: mod.CloudWebRoot })),
);

const desktopWindowApp = lazyModule(() =>
  import('@/cloud-web/desktop-window/desktop-window-app').then((mod) => mod.desktopWindowApp),
);

const TerminalWindowPage = lazyWithPreload(() =>
  import('@/cloud-web/desktop-window/terminal-window-page').then((mod) => ({
    default: mod.TerminalWindowPage,
  })),
);

if (cloudWebShellPage) {
  installCloudStartup();
  installLocalDiagnosticRecorder(browserDeviceSettings.follow);
  void CloudWebRoot.preload();
  if (brainPathPrefix(window.location.pathname) !== null) void LazyEditorApp.preload();
} else if (desktopKind === null) {
  preloadDocumentHostApp({
    launcherShell: isLauncherShell(document),
    pathname: window.location.pathname,
    search: window.location.search,
  });
} else if (desktopKind === 'terminal') {
  void TerminalWindowPage.preload();
} else {
  void desktopWindowApp.load();
}

installClientFetchWrapper({
  onBrainUnauthorized: reportBrainSessionEnded,
  onBrainAccessRefused: holdBrainAdmission,
  onBrainEntered: cloudWebShellPage
    ? (brainPath) => {
        if (brainSessionSigningOut()) return;
        saveEnteredBrainForOffline(brainPath);
        void requestStoragePersistence();
      }
    : undefined,
  onBrainAuthorized: reportBrainSessionRestored,
  onBrainAccountChanged: () => reportBrainAccountChanged('project-request'),
  onPageAccountChanged: () => reportPageAccountChanged('account-request'),
  getBrainSessionRevision,
});

if (typeof document === 'undefined' || !isLauncherShell(document)) installClientLogForwarder();
installCloudUploadUnloadHandlers();
if (cloudWebShellPage) {
  installShellClients();
  if (window.location.pathname === '/') void preloadCloudHome().catch(() => undefined);
  installCreationUnloadHandler();
  installCreationTimingUnloadHandler();
}
if (desktopKind === null && !cloudWebShellPage && !isLauncherShell(document))
  recordPageBrainOpened();

sweepPersistedResources();
if (!cloudWebShellPage) void requestStoragePersistence();
registerOfflineServiceWorker();
installOfflineAssetFallback();

if (shouldInstallColdMountInstrumentation()) {
  installColdMountInstrumentation();
}
if (import.meta.env.DEV || import.meta.env.MODE === 'test') {
  initWebVitals();
}

installUpdateNoticesBridge();

installPageGuards();

if (typeof window !== 'undefined' && window.okDesktop !== undefined) {
  installPointerPositionTracker();
  installOwnLinkHandOffInThisPage({
    fileNotOpened: sayFileDidNotOpen,
    linkNotOpened: sayLinkDidNotOpen,
  });
  if (window.okDesktop.platform !== 'darwin') installWindowControlsReserve();
}

installRelaunchStateBridge();

if (typeof window !== 'undefined') {
  installServerDriftListener({ bridge: window.okDesktop });
}

if (typeof window !== 'undefined') {
  installMcpConsentListener({ bridge: window.okDesktop });
}

if (typeof window !== 'undefined') {
  installOnboardingToastListener({ bridge: window.okDesktop });
  window.okDesktop?.spellcheck.onChangeProblem((message) =>
    toast.show({ title: message, tone: 'error' }),
  );
}

if (typeof window !== 'undefined') {
  installCrashInviteListener({ bridge: window.okDesktop });
}

if (typeof window !== 'undefined' && window.okDesktop?.menu != null) {
  installEditHistoryMenuRoute(window.okDesktop.menu);
  installPasteWithoutFormattingMenuRoute(window.okDesktop.menu);
}

if (typeof window !== 'undefined') {
  installBugReportSendToasts({ bridge: window.okDesktop });
  if (window.okDesktop === undefined) installCloudBugReportSendToasts();
}

routeQueryFocusToReturns(focusManager);
watchScreenLock(queryClient);

function pageRoot() {
  if (cloudWebShellPage)
    return (
      <AppErrorBoundary>
        <CloudWebRoot />
      </AppErrorBoundary>
    );
  if (desktopBridge === undefined || desktopKind === null)
    return (
      <DocumentHostRoot
        launcherShell={isLauncherShell(document)}
        pathname={window.location.pathname}
        search={window.location.search}
      />
    );
  if (desktopKind === 'terminal')
    return (
      <AppErrorBoundary>
        <Suspense fallback={null}>
          <TerminalWindowPage />
        </Suspense>
      </AppErrorBoundary>
    );
  return (
    <DesktopWindowPage>
      <PageOnceLoaded load={desktopWindowApp.load} />
    </DesktopWindowPage>
  );
}

startDisplayLockCrashKeyReporter({ root: document });

renderApp(
  <>
    <WindowReportHost>{pageRoot()}</WindowReportHost>
    <BaseToaster />
    <LeaveRequestDialog />
    <CancelledImportNotices />
  </>,
  <AcpHarnessAgentDetection />,
);
