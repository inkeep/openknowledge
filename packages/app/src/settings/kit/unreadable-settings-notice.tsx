import type { UnreadableSettings } from '@inkeep/openknowledge-core/settings';
import { Trans } from '@lingui/react/macro';
import { TriangleAlert } from 'lucide-react';
import type { SettingPer } from '@/settings/root/setting-names';
import { SettingsSearchOmitted } from '@/settings/search/settings-search';
import { UnreadableFileRepair } from './unusable-setting-note';

type UnreadablePlace = UnreadableSettings & { readonly per: SettingPer };

export function UnreadableSettingsNotice({
  unreadable,
}: {
  readonly unreadable: readonly UnreadablePlace[];
}) {
  return (
    <SettingsSearchOmitted>
      {unreadable.map((problem) => (
        <FileNotice key={problem.per} unreadable={problem} />
      ))}
    </SettingsSearchOmitted>
  );
}

function FileNotice({ unreadable }: { readonly unreadable: UnreadablePlace }) {
  return (
    <div className="mb-12 flex items-start gap-2 rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-sm text-warning">
      <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
      <div className="flex min-w-0 flex-col gap-0.5 wrap-anywhere">
        <p className="font-medium">
          {unreadable.per === 'brain' ? (
            <Trans>This brain's settings file can't be read</Trans>
          ) : (
            <Trans>This device's settings file can't be read</Trans>
          )}
        </p>
        <p>
          <UnreadableFileRepair {...unreadable} />
        </p>
      </div>
    </div>
  );
}
