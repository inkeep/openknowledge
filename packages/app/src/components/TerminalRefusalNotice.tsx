import { useLingui } from '@lingui/react/macro';
import { ReportBugAction } from '@/components/ReportBugAction';
import { Button } from '@/components/ui/base-button';
import { isTerminalWindow } from '@/lib/note-window-mode';

interface TerminalRefusalNoticeProps {
  readonly onClose?: () => void;
}

export function TerminalRefusalNotice({ onClose }: TerminalRefusalNoticeProps) {
  const { t } = useLingui();

  return (
    <div className="subtle-scrollbar absolute inset-0 z-20 flex flex-col items-center justify-center-safe overflow-y-auto bg-background/90 p-6 text-center text-foreground">
      <div role="alert" className="flex flex-col items-center gap-3">
        <p className="max-w-sm text-sm">
          {t`There's no brain folder for this window, so a terminal can't start here.`}
        </p>
        {onClose ? (
          <Button size="sm" variant="secondary" onClick={onClose}>
            {t`Close terminal`}
          </Button>
        ) : null}
      </div>
      {isTerminalWindow() && <ReportBugAction request={{ kind: 'page' }} />}
    </div>
  );
}
