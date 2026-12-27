import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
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
import { useShownBrainName } from '@/lib/shown-brain-listing';
import { cn } from '@/lib/utils';
import { folderBrainSettingsPlace } from '@/settings/root/folder-brain-settings-place';
import { localBrainRecordReadOptions } from '@/settings/root/local-brain-record';

export function NewTabLayout({
  children,
  description,
  heading = 'ask',
  ...props
}: Omit<ComponentProps<'div'>, 'className'> & {
  readonly description?: ReactNode;
  readonly heading?: 'ask' | 'brain-name';
}) {
  return (
    <div className="my-auto flex w-full max-w-2xl flex-col gap-8 py-12" {...props}>
      <div className="flex flex-col gap-2">
        {heading === 'brain-name' ? (
          <BrainNameHeading />
        ) : (
          <h2 className={HOME_GREETING_CLASS}>
            <Trans>Let's build knowledge.</Trans>
          </h2>
        )}
        {description === undefined ? null : (
          <p className="text-center text-sm text-muted-foreground">{description}</p>
        )}
      </div>
      {children}
    </div>
  );
}

function BrainNameHeading() {
  const shown = useShownBrain();
  const bootstrapName = useBrowserBrainName();
  switch (shown?.kind) {
    case 'cloud':
      return <CloudBrainNameHeading brain={shown.brain} enteredName={shown.name} />;
    case 'local':
      return <LocalBrainNameHeading key={shown.brain.brainId} brainId={shown.brain.brainId} />;
    default:
      return <NameHeading brainName={bootstrapName} />;
  }
}

function CloudBrainNameHeading({
  brain,
  enteredName,
}: {
  brain: CloudBrainRef;
  enteredName: string;
}) {
  return <NameHeading brainName={useListedCloudBrainName(brain) ?? enteredName} />;
}

function LocalBrainNameHeading({ brainId }: { brainId: DeviceBrainId }) {
  const listedName = useShownBrainName();
  const { data: record } = useQuery(
    localBrainRecordReadOptions(folderBrainSettingsPlace({ host: 'device', brainId })),
    queryClient,
  );
  return <NameHeading brainName={listedName ?? record?.name ?? null} />;
}

function NameHeading({ brainName }: { brainName: string | null }) {
  if (brainName === null)
    return (
      <div aria-hidden="true" className={HOME_GREETING_CLASS}>
        {'\u00a0'}
      </div>
    );
  return (
    <h2 className={cn(HOME_GREETING_CLASS, 'wrap-anywhere')}>{renderEntityName(brainName)}</h2>
  );
}
