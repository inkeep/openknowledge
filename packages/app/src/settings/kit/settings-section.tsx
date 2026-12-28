import { createContext, type ReactNode, use } from 'react';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';
import { SettingsSectionLayout, type SettingsSectionSearchUnit } from './settings-section-layout';

interface SettingsSectionPlace {
  readonly location: string;
  readonly open: () => void;
}

interface SettingsSectionState extends SettingsSectionPlace {
  readonly viewOnly: boolean;
}

const SettingsSectionContext = createContext<SettingsSectionState | null>(null);

export function useSettingsSection(): SettingsSectionState {
  const section = use(SettingsSectionContext);
  if (section === null) throw new Error('A settings field renders inside a SettingsRowsSection.');
  return section;
}

interface SettingsRowsSectionProps extends SettingsSectionPlace {
  readonly entry: SettingsSearchEntryId;
  readonly searchUnit?: SettingsSectionSearchUnit;
  readonly hideTitle?: boolean;
  readonly description?: ReactNode;
  readonly viewOnly?: boolean;
  readonly children: ReactNode;
}

export function SettingsRowsSection({
  entry,
  searchUnit,
  hideTitle = false,
  description,
  viewOnly = false,
  location,
  open,
  children,
}: SettingsRowsSectionProps) {
  return (
    <SettingsSectionContext value={{ viewOnly, location, open }}>
      <SettingsSectionLayout
        entry={entry}
        searchUnit={searchUnit}
        hideTitle={hideTitle}
        description={description}
      >
        {children}
      </SettingsSectionLayout>
    </SettingsSectionContext>
  );
}
