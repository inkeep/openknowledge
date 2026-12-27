import { isCloudWebShell } from '@inkeep/openknowledge-core/launcher-shell';
import { I18nProvider } from '@lingui/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from 'next-themes';
import { type ReactNode, StrictMode, startTransition } from 'react';
import { createRoot } from 'react-dom/client';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { afterBodyStylesheets } from '@/lib/after-body-stylesheets';
import { installBrowserSaveShortcutGuard } from '@/lib/browser-save-shortcut';
import { installCloudDiagnosticsAccountReset } from '@/lib/cloud-diagnostics-storage';
import { installContactEmailStore } from '@/lib/contact-email-store';
import { queryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import { startupLanguageReady } from '@/lib/startup-language';
import { installTextHistoryGuard } from '@/lib/text-history-guard';
import { installThemeColorMeta } from '@/lib/theme-color-meta';
import { installTranslatedPageTextGuard } from '@/lib/translated-page-text';
import { sentryRootOptions } from './sentry';

export const cloudWebShellPage =
  typeof document !== 'undefined' && window.okDesktop === undefined && isCloudWebShell(document);

export function installPageGuards() {
  installContactEmailStore();
  installCloudDiagnosticsAccountReset();
  installBrowserSaveShortcutGuard();
  installTextHistoryGuard();
  if (window.okDesktop === undefined) {
    installThemeColorMeta();
    installTranslatedPageTextGuard();
  }
}

const LANGUAGE_WAIT_MS = 3_000;

export function renderApp(content: ReactNode, agentDetection?: ReactNode) {
  const root = document.getElementById('root');
  if (!root) throw new Error('Root element not found');
  const app = (
    <StrictMode>
      <I18nProvider i18n={i18n}>
        <QueryClientProvider client={queryClient}>
          {agentDetection}
          <ThemeProvider
            attribute="class"
            defaultTheme="system"
            enableSystem
            storageKey="ok-theme-v1"
          >
            <TooltipProvider>{content}</TooltipProvider>
          </ThemeProvider>
        </QueryClientProvider>
      </I18nProvider>
    </StrictMode>
  );
  const languageReady = startupLanguageReady(LANGUAGE_WAIT_MS);
  afterBodyStylesheets(window, async () => {
    await languageReady;
    const draw = () => createRoot(root, sentryRootOptions).render(app);
    if (cloudWebShellPage) startTransition(draw);
    else draw();
  });
}
