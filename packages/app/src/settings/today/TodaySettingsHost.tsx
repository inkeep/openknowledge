import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { FilesToolbarActionContext } from '@/components/files-toolbar-action';
import {
  LocalBrowserBrainNameContext,
  useLocalBrainMismatch,
  useLocalFilesConfirmed,
} from '@/lib/brain-capabilities';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { BrainSettingsOpenerContext } from '@/settings/open-brain-settings';
import { localBrainRecordReadOptions } from '@/settings/root/local-brain-record';
import { SettingsRoot } from '@/settings/root/settings-root';
import { BrainSettingsLink } from './BrainSettingsLink';
import { BrainSettingsPanel } from './BrainSettingsPanel';
import { openBrainSettingsPanel } from './brain-settings-panel-store';
import { windowSettingsPlace } from './connection';

export function TodaySettingsHost({ children }: { readonly children: ReactNode }) {
  const [place] = useState(windowSettingsPlace);
  const singleFile = useSingleFileMode();
  const mismatch = useLocalBrainMismatch();
  const localFiles = useLocalFilesConfirmed();
  const enabled = !window.okDesktop && !singleFile && localFiles;
  const { data, isFetched } = useQuery({
    ...localBrainRecordReadOptions(place),
    enabled,
    select: (brain) => escapeNameForDisplay(brain.name),
  });
  const name = !enabled ? undefined : isFetched ? data : null;
  return (
    <SettingsRoot place={place}>
      <BrainSettingsOpenerContext value={openBrainSettingsPanel}>
        <LocalBrowserBrainNameContext value={name}>
          <FilesToolbarActionContext value={<BrainSettingsLink />}>
            {children}
          </FilesToolbarActionContext>
          {!mismatch && <BrainSettingsPanel />}
        </LocalBrowserBrainNameContext>
      </BrainSettingsOpenerContext>
    </SettingsRoot>
  );
}
