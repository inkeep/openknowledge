import { PICKER_LOCALES } from '@inkeep/openknowledge-core/i18n/locales';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { ModeCardArt } from '@/components/mode-card-art';
import { COLOR_THEMES } from '@/lib/color-themes';
import { paintForTheme, type SlotMode } from '@/lib/theme-paint';
import { SettingsActionGroup } from './settings-action-row';
import { type SettingsChoice, SettingsChoiceFieldBody } from './settings-choice-field';
import type { SettingsFieldStatus, SettingsRowWrite } from './settings-row-write';
import { SettingsRowsSection } from './settings-section';
import { SettingsSectionLayout, SettingsSectionStack } from './settings-section-layout';
import { type SettingsSelectOption, SettingsSelectRowBody } from './settings-select-row';
import { SettingsSwitchRowBody } from './settings-switch-row';

function themeCard(mode: SlotMode, label: string): SettingsChoice {
  const paint = paintForTheme(COLOR_THEMES[0], mode);
  return { value: mode, label, preview: <ModeCardArt art={{ kind: 'single', paint }} /> };
}

const THEMES: readonly SettingsChoice[] = [themeCard('light', 'Light'), themeCard('dark', 'Dark')];

const LANGUAGES: readonly SettingsSelectOption[] = [
  { value: 'system', label: 'System' },
  ...PICKER_LOCALES.map((locale) => ({
    value: locale,
    label: new Intl.DisplayNames([locale], { type: 'language' }).of(locale) ?? locale,
    lang: locale,
  })),
];

function Preferences({
  status,
  viewOnly,
  note,
}: {
  readonly status: SettingsFieldStatus;
  readonly viewOnly: boolean;
  readonly note?: string;
}) {
  const [theme, setTheme] = useState('light');
  const [language, setLanguage] = useState('system');
  const [wordWrap, setWordWrap] = useState(true);
  const [previewTabs, setPreviewTabs] = useState(false);
  const section = { viewOnly, location: 'Account settings', open: () => {} };
  const row = { viewOnly, note };
  function writeTo<Value>(keep: (value: Value) => void): SettingsRowWrite<Value, void> {
    return {
      commit: (value) => {
        keep(value);
        return true;
      },
      status,
      saving: false,
    };
  }
  return (
    <div className="max-w-xl">
      <SettingsSectionStack>
        <SettingsRowsSection {...section} entry="appearance.themes">
          <SettingsChoiceFieldBody
            {...row}
            value={theme}
            write={writeTo(setTheme)}
            entry="appearance.theme"
            choices={THEMES}
            intent={(picked) => picked}
          />
        </SettingsRowsSection>
        <SettingsRowsSection {...section} entry="appearance.editor">
          <SettingsActionGroup>
            <SettingsSelectRowBody
              {...row}
              value={language}
              write={writeTo(setLanguage)}
              entry="appearance.language"
              options={LANGUAGES}
              intent={(picked) => picked}
            />
            <SettingsSwitchRowBody
              {...row}
              value={wordWrap}
              write={writeTo(setWordWrap)}
              entry="appearance.wordWrap"
              description="Wrap long lines in the markdown source editor"
              intent={(on) => on}
            />
            <SettingsSwitchRowBody
              {...row}
              value={previewTabs}
              write={writeTo(setPreviewTabs)}
              entry="appearance.previewTabs"
              intent={(on) => on}
            />
          </SettingsActionGroup>
        </SettingsRowsSection>
      </SettingsSectionStack>
    </div>
  );
}

const meta = {
  title: 'Settings kit/Rows',
  component: Preferences,
  subcomponents: {
    SettingsRowsSection,
    SettingsSectionLayout,
    SettingsSectionStack,
    SettingsChoiceFieldBody,
    SettingsSelectRowBody,
    SettingsSwitchRowBody,
  },
  parameters: { layout: 'padded' },
  args: { status: 'idle', viewOnly: false },
  argTypes: {
    status: { control: 'inline-radio', options: ['idle', 'saved', 'not-saved', 'unconfirmed'] },
  },
} satisfies Meta<typeof Preferences>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Saved: Story = { args: { status: 'saved' } };

export const NotSaved: Story = { args: { status: 'not-saved' } };

export const WithNote: Story = {
  args: { note: "The saved value can't be used, so the default is in effect." },
};

export const ViewOnly: Story = { args: { viewOnly: true } };
