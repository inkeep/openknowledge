import { ThemeProvider } from 'next-themes';
import { type ReactNode, StrictMode } from 'react';
import { TooltipProvider } from '@/components/ui/base-tooltip';
import { WindowReportHost } from '@/components/WindowReportHost';

export function ReportWindow({ children }: { children: ReactNode }) {
  return (
    <StrictMode>
      <ThemeProvider attribute="class" defaultTheme="light">
        <TooltipProvider>
          <WindowReportHost>{children}</WindowReportHost>
        </TooltipProvider>
      </ThemeProvider>
    </StrictMode>
  );
}
