import { type ReactNode, Suspense, useLayoutEffect } from 'react';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { McpConsentDialog } from '@/components/McpConsentDialog';
import { mcpConsentStore } from '@/lib/mcp-consent-store';

export function NothingDrawnYet() {
  useLayoutEffect(() => mcpConsentStore.waitForPage(), []);
  return null;
}

export function DesktopWindowPage({ children }: { children: ReactNode }) {
  return (
    <AppErrorBoundary>
      <Suspense fallback={<NothingDrawnYet />}>{children}</Suspense>
      <McpConsentDialog />
    </AppErrorBoundary>
  );
}
