import '@/lib/older-browsers';
import '@/lib/zod-jitless';
import '@/lib/react-commit-hook';
import './sentry';

import '@/lib/perf/scheduler-polyfill-shim';

import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import { BaseToaster } from '@/components/ui/base-toast';
import { WelcomeApp } from '@/components/welcome/WelcomeApp';
import { reportPageAccountChanged } from '@/lib/brain-session-ended';
import { installClientFetchWrapper } from '@/lib/client-fetch';
import { sweepPersistedResources } from '@/lib/data/persisted-resources';
import { requestStoragePersistence } from '@/lib/request-storage-persistence';
import { installPageGuards, renderApp } from './render-app';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import 'katex/dist/katex.min.css';
import './globals.css';

installClientFetchWrapper({
  onPageAccountChanged: () => reportPageAccountChanged('account-request'),
});
sweepPersistedResources();
void requestStoragePersistence();
installPageGuards();

renderApp(
  <>
    <AppErrorBoundary>
      <WelcomeApp />
    </AppErrorBoundary>
    <BrainAccountRecoveryDialog withoutEdits />
    <BaseToaster />
  </>,
);
