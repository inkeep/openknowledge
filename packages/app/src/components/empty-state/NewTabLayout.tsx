import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import type { ComponentProps, ReactNode } from 'react';
import { useListedCloudBrainName } from '@/cloud-web/use-listed-cloud-brain-name';
import { renderEntityName } from '@/components/entity-name';
import { HOME_GREETING_CLASS } from '@/components/home/home-heading';
import { useBrowserBrainName } from '@/lib/brain-capabilities';
import { useShownBrain } from '@/lib/brain-scope';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { queryClient } from '@/lib/data/query-client';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { useShownBrainName } from '@/lib/shown-brain-listing';
import { cn } from '@/lib/utils';
import { folderBrainSettingsPlace } from '@/settings/root/folder-brain-settings-place';
import { localBrainRecordReadOptions } from '@/settings/root/local-brain-record';

type HeadingContent = 'ask' | 'brain-name';

export function NewTabLayout({
  children,
  description,
  heading = 'ask',
  ...props
}: Omit<ComponentProps<'div'>, 'className'> & {
  readonly description?: ReactNode;
  readonly heading?: HeadingContent;
}) {
  return (
    <div className="my-auto flex w-full max-w-2xl flex-col gap-8 py-12" {...props}>
      <div className="flex flex-col gap-2">
        <NewTabHeading content={heading} />
        {description === undefined ? null : (
          <p className="text-center text-sm text-muted-foreground">{description}</p>
        )}
      </div>
      {children}
    </div>
  );
}

function NewTabHeading({ content }: { content: HeadingContent }) {
  const shown = useShownBrain();
  const bootstrapName = useBrowserBrainName();
  switch (shown?.kind) {
    case 'cloud':
      return <CloudBrainHeading content={content} brain={shown.brain} enteredName={shown.name} />;
    case 'local':
      return (
        <LocalBrainHeading
          key={shown.brain.brainId}
          content={content}
          brainId={shown.brain.brainId}
        />
      );
    default:
      return <BrainHeading content={content} brainName={bootstrapName} />;
  }
}

function CloudBrainHeading({
  content,
  brain,
  enteredName,
}: {
  content: HeadingContent;
  brain: CloudBrainRef;
  enteredName: string;
}) {
  return (
    <BrainHeading content={content} brainName={useListedCloudBrainName(brain) ?? enteredName} />
  );
}

function LocalBrainHeading({
  content,
  brainId,
}: {
  content: HeadingContent;
  brainId: DeviceBrainId;
}) {
  const listedName = useShownBrainName();
  const { data: record, isFetchedAfterMount } = useQuery(
    localBrainRecordReadOptions(folderBrainSettingsPlace({ host: 'device', brainId })),
    queryClient,
  );
  const brainName = listedName ?? record?.name ?? null;
  if (brainName === null && !isFetchedAfterMount) return <HeadingSpace />;
  return <BrainHeading content={content} brainName={brainName} />;
}

function HeadingSpace() {
  return (
    <div aria-hidden="true" className={HOME_GREETING_CLASS}>
      {'\u00a0'}
    </div>
  );
}

function BrainHeading({
  content,
  brainName,
}: {
  content: HeadingContent;
  brainName: string | null;
}) {
  if (content === 'brain-name' && brainName === null) return <HeadingSpace />;
  return (
    <h2 className={cn(HOME_GREETING_CLASS, 'wrap-anywhere')}>
      {brainName === null ? (
        <Trans>What would you like to build?</Trans>
      ) : content === 'brain-name' ? (
        renderEntityName(brainName)
      ) : (
        renderLocalizedMessage(msg({ message: 'What would you like to build in {brainName}?' }), {
          brainName: renderEntityName(brainName),
        })
      )}
    </h2>
  );
}
