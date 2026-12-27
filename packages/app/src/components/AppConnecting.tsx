import { Trans, useLingui } from '@lingui/react/macro';
import { CloudOffIcon } from 'lucide-react';
import { ConnectingBanner, cloudGaveUpCopy } from '@/components/ConnectingBanner';
import { ReportBugAction } from '@/components/ReportBugAction';
import { Button } from '@/components/ui/base-button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/base-empty';
import { ElectronDragStrip } from '@/components/ui/electron-drag-strip';
import { useDocumentContext } from '@/editor/DocumentContext';
import { isCloudBrain } from '@/lib/cloud-connection-copy';

function CloudGaveUp() {
  const { t } = useLingui();
  const { collabLastError, retryCollab } = useDocumentContext();
  return (
    <Empty className="h-dvh p-8">
      <ElectronDragStrip testId="cloud-gave-up-drag-strip" />
      <EmptyHeader role="alert">
        <EmptyMedia
          variant="icon"
          className="size-11 rounded-xl text-muted-foreground [&_svg:not([class*='size-'])]:size-5.5"
        >
          <CloudOffIcon aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle
          render={<h1>{t`Couldn't open this brain`}</h1>}
          className="font-semibold text-lg"
        />
        <EmptyDescription>{cloudGaveUpCopy(collabLastError)}</EmptyDescription>
      </EmptyHeader>
      <div className="w-full max-w-sm">
        <EmptyContent>
          <Button onClick={retryCollab}>
            <Trans>Try again</Trans>
          </Button>
        </EmptyContent>
        <ReportBugAction request={{ kind: 'page' }} />
      </div>
    </Empty>
  );
}

export function AppConnecting() {
  const { collabTerminal } = useDocumentContext();
  if (collabTerminal && isCloudBrain()) return <CloudGaveUp />;
  return <ConnectingBanner />;
}
