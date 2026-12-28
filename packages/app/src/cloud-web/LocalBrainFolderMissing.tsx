import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { Link } from '@tanstack/react-router';
import { FolderSearchIcon } from 'lucide-react';
import { useState } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { cn } from '@/lib/utils';
import { isPlainActivation } from './brain-switch';
import type { FolderMissingInputs } from './local-brain-page-inputs';
import { ShellPageState } from './ShellPageState';
import { usePresentedRoute } from './use-shell-location';

export function LocalBrainFolderMissing({
  brainName,
  folder,
  findFolder,
  deleteAction,
  tryAgain,
  retryPending = false,
  goHome,
}: FolderMissingInputs) {
  const { brainPath } = usePresentedRoute();
  const [finding, setFinding] = useState(false);
  const [refused, setRefused] = useState(false);
  return (
    <ShellPageState
      kind="recovery"
      icon={<FolderSearchIcon aria-hidden="true" />}
      arrivalPath={brainPath}
      announcement="alert"
      unopened
      title={renderLocalizedMessage(msg({ message: "Couldn't find the folder for {brainName}" }), {
        brainName: renderEntityName(brainName),
      })}
      description={
        <>
          <p>
            <Trans>
              It was at{' '}
              <span dir="ltr" className="font-mono break-all">
                {folder}
              </span>
              .
            </Trans>
          </p>
          <p>
            <Trans>
              It may have been moved, renamed or deleted, or it may be on a drive or network share
              that isn't connected.
            </Trans>
          </p>
          <p>
            <Trans>
              Put the original folder back in the same place to reopen this brain with its comments
              and history.
            </Trans>
          </p>
        </>
      }
    >
      <div className="flex flex-wrap justify-center gap-2">
        {findFolder === undefined ? null : (
          <Button
            disabled={finding}
            focusableWhenDisabled
            onClick={async () => {
              setRefused(false);
              setFinding(true);
              const answer = await findFolder().finally(() => setFinding(false));
              setRefused(answer === 'refused');
            }}
          >
            <Trans>Find folder</Trans>
          </Button>
        )}
        <Button
          variant={findFolder === undefined ? 'default' : 'outline-mono'}
          pending={retryPending}
          onClick={tryAgain}
        >
          {retryPending ? <Trans>Retrying</Trans> : <Trans>Try again</Trans>}
        </Button>
        <Link
          to="/this-device/"
          activeOptions={{ exact: true }}
          className={cn(buttonVariants({ variant: 'outline-mono' }))}
          onClick={(event) => {
            if (!isPlainActivation(event)) return;
            event.preventDefault();
            goHome();
          }}
        >
          <Trans>Go to Home</Trans>
        </Link>
      </div>
      {refused ? (
        <p role="alert" className="text-destructive wrap-anywhere">
          <Trans>
            That isn't {renderEntityName(brainName)}'s folder, so nothing was changed. Choose the
            folder {renderEntityName(brainName)} is in now.
          </Trans>
        </p>
      ) : null}
      {deleteAction === undefined ? null : (
        <div className="min-h-8 pointer-coarse:min-h-11">{retryPending ? null : deleteAction}</div>
      )}
    </ShellPageState>
  );
}
