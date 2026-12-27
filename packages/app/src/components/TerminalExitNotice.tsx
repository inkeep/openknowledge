import { useLingui } from '@lingui/react/macro';
import type { Ref } from 'react';
import { ReportBugAction } from '@/components/ReportBugAction';
import { Button } from '@/components/ui/base-button';
import { isTerminalWindow } from '@/lib/note-window-mode';

type TerminalStartFailureReason =
  | 'not-started'
  | 'unknown-session'
  | 'host-unavailable'
  | 'host-exited'
  | 'launch-unsupported'
  | 'agent-folder-unavailable';

export type TerminalExitInfo =
  | {
      readonly phase: 'exit';
      readonly exitCode: number | null;
      readonly signal: number | null;
      readonly error?: string;
      readonly hostExited?: true;
    }
  | {
      readonly phase: 'start';
      readonly reason: TerminalStartFailureReason;
      readonly detail?: undefined;
    }
  | {
      readonly phase: 'start';
      readonly reason?: undefined;
      readonly detail?: string;
    };

interface TerminalExitNoticeProps {
  readonly info: TerminalExitInfo;
  readonly onRestart: () => void;
  readonly actionRef?: Ref<HTMLButtonElement>;
}

export function TerminalExitNotice({ info, onRestart, actionRef }: TerminalExitNoticeProps) {
  const { t } = useLingui();

  const startFailureCopy = (reason: TerminalStartFailureReason): string => {
    switch (reason) {
      case 'host-unavailable':
        return t`The terminal background service isn't running.`;
      case 'host-exited':
        return t`The terminal background service stopped before the shell could start.`;
      case 'unknown-session':
        return t`This terminal session is no longer available.`;
      case 'not-started':
        return t`The shell for this session was never started.`;
      case 'launch-unsupported':
        return t`The terminal can't run this command in the configured shell.`;
      case 'agent-folder-unavailable':
        return t`The folder this agent works in couldn't be prepared.`;
    }
  };

  const stoppedUnexpectedly =
    info.phase === 'exit' && (info.error != null || info.hostExited === true);
  const failed = info.phase === 'start' || stoppedUnexpectedly;
  let message: string;
  if (info.phase === 'start') {
    message = t`The terminal couldn't start.`;
  } else if (stoppedUnexpectedly) {
    message = t`The terminal stopped unexpectedly.`;
  } else if (info.signal != null && info.signal !== 0) {
    message = t`The terminal session ended (signal ${info.signal}).`;
  } else if (info.exitCode !== null && info.exitCode !== 0) {
    message = t`The terminal session ended (exit code ${info.exitCode}).`;
  } else {
    message = t`The terminal session ended.`;
  }

  const reasonCopy =
    info.phase !== 'start' || info.reason === undefined ? null : startFailureCopy(info.reason);

  return (
    <div className="subtle-scrollbar absolute inset-0 z-20 flex flex-col items-center justify-center-safe overflow-y-auto bg-background/90 dark:bg-transparent p-6 text-center">
      <div className="flex max-w-full flex-col items-center rounded-md bg-background p-4">
        <div role="alert" className="flex max-w-full flex-col items-center gap-3">
          <p className="max-w-sm text-sm font-medium text-muted-foreground">{message}</p>
          {reasonCopy !== null ? (
            <p className="max-w-sm text-sm text-muted-foreground">{reasonCopy}</p>
          ) : info.phase === 'start' && info.detail !== undefined && info.detail !== '' ? (
            <p className="max-w-sm break-words font-mono text-muted-foreground text-xs">
              {info.detail}
            </p>
          ) : null}
          <Button
            ref={actionRef}
            size="sm"
            variant="outline"
            className="uppercase font-mono"
            onClick={onRestart}
          >
            {info.phase === 'start' ? t`Try again` : t`Restart terminal`}
          </Button>
        </div>
        {failed && isTerminalWindow() && (
          <ReportBugAction request={{ kind: 'page' }} className="[&>[aria-live]]:static" />
        )}
      </div>
    </div>
  );
}
