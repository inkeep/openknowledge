import { createContext, type ReactNode, use } from 'react';
import { type FieldValues, FormProvider, useForm } from 'react-hook-form';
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
  if (section === null) throw new Error('A settings field renders inside a SettingsSectionForm.');
  return section;
}

interface SettingsSectionFormProps<TValues extends FieldValues> extends SettingsSectionPlace {
  readonly entry: SettingsSearchEntryId;
  readonly searchUnit?: SettingsSectionSearchUnit;
  readonly hideTitle?: boolean;
  readonly description?: ReactNode;
  readonly values: TValues;
  readonly viewOnly?: boolean;
  readonly children: ReactNode;
}

export function SettingsSectionForm<TValues extends FieldValues>({
  entry,
  searchUnit,
  hideTitle = false,
  description,
  values,
  viewOnly = false,
  location,
  open,
  children,
}: SettingsSectionFormProps<TValues>) {
  const form = useForm<TValues>({ values, resetOptions: { keepDirtyValues: true } });
  return (
    <SettingsSectionContext value={{ viewOnly, location, open }}>
      <FormProvider {...form}>
        <SettingsSectionLayout
          entry={entry}
          searchUnit={searchUnit}
          hideTitle={hideTitle}
          description={description}
        >
          {children}
        </SettingsSectionLayout>
      </FormProvider>
    </SettingsSectionContext>
  );
}
