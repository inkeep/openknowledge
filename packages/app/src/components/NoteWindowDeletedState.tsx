import { Trans } from '@lingui/react/macro';
import { useEffect, useRef } from 'react';
import { ReportBugAction } from '@/components/ReportBugAction';
import { UserText } from '@/components/UserText';
import { Button } from '@/components/ui/base-button';
import { useLocalSingleFileHost } from '@/lib/local-single-file-host';

export function NoteWindowDeletedState({ documentPath }: { documentPath: string }) {
  const singleFileHost = useLocalSingleFileHost();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    (closeButtonRef.current ?? headingRef.current)?.focus();
  }, []);

  return (
    <div
      data-testid="note-window-deleted-state"
      className="subtle-scrollbar flex h-full flex-1 flex-col items-center justify-center-safe gap-3 overflow-y-auto p-8 text-center"
    >
      <h2
        ref={headingRef}
        tabIndex={-1}
        className="font-medium text-base text-foreground outline-none"
      >
        {singleFileHost === null ? (
          <Trans>This document was deleted</Trans>
        ) : (
          <Trans>This file was moved or deleted</Trans>
        )}
      </h2>
      <p className="max-w-md break-all text-muted-foreground text-sm">
        <UserText>{documentPath}</UserText>
      </p>
      <div className="w-full max-w-sm">
        {singleFileHost !== 'browser' && (
          <Button
            ref={closeButtonRef}
            variant="secondary"
            onClick={() => {
              window.close();
            }}
          >
            <Trans>Close window</Trans>
          </Button>
        )}
        <ReportBugAction request={{ kind: 'page' }} />
      </div>
    </div>
  );
}
