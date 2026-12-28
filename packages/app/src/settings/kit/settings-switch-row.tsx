import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { Field, FieldLabel } from '@/components/ui/base-field';
import { Switch } from '@/components/ui/base-switch';
import {
  type SettingsRowName,
  SettingsSearchRow,
  useSettingsRowName,
} from '@/settings/search/settings-search';
import {
  SettingsActionRow,
  SettingsSearchedText,
  SettingsViewOnlyRow,
} from './settings-action-row';
import { SettingsRowControl, SettingsRowDescription, viewOnlyStatus } from './settings-row';
import { SettingsFieldNote } from './settings-row-note';
import type { SettingsRowWrite } from './settings-row-write';
import { SettingsViewOnlySwitch } from './settings-view-only-focus';

export type SettingsSwitchRowBodyProps<TIntent, TRead> = SettingsRowName &
  SwitchRowBodyShape<TIntent, TRead>;

interface SwitchRowBodyShape<TIntent, TRead> {
  readonly value: boolean;
  readonly icon?: ReactNode;
  readonly description?: ReactNode;
  readonly badge?: ReactNode;
  readonly note?: ReactNode;
  readonly write: SettingsRowWrite<TIntent, TRead>;
  readonly viewOnly: boolean;
  readonly readOnly?: boolean;
  readonly intent: (value: boolean) => TIntent;
}

export function SettingsSwitchRowBody<TIntent, TRead>(
  props: SettingsSwitchRowBodyProps<TIntent, TRead>,
) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <SwitchRowBody {...props} />
    </SettingsSearchRow>
  );
}

function SwitchRowBody<TIntent, TRead>(props: SettingsSwitchRowBodyProps<TIntent, TRead>) {
  const { value, entry, icon, badge, description, note, write, viewOnly, intent } = props;
  const readOnly = props.readOnly ?? false;
  const { t } = useLingui();
  const text = useSettingsRowName(props);
  const label = text.label;
  const shownDescription = description ?? text.description;
  const flip = (on: boolean) => {
    write.commit(intent(on), {
      confirmation: on ? t`${label} turned on` : t`${label} turned off`,
    });
  };

  const shownLabel =
    badge === undefined && icon === undefined ? (
      <SettingsSearchedText>{label}</SettingsSearchedText>
    ) : (
      <span className="inline-flex items-center gap-2">
        {icon}
        <SettingsSearchedText>{label}</SettingsSearchedText>
        {badge}
      </span>
    );
  return (
    <SettingsViewOnlySwitch
      viewOnly={viewOnly}
      view={
        <SettingsViewOnlyRow
          entry={entry}
          label={shownLabel}
          description={shownDescription}
          value={value ? t`On` : t`Off`}
          note={note}
          status={viewOnlyStatus(write.status)}
        />
      }
      editable={
        <Field>
          <SettingsActionRow
            entry={entry}
            action={
              <SettingsRowControl status={write.status}>
                <Switch
                  checked={value}
                  onCheckedChange={readOnly ? undefined : flip}
                  aria-readonly={readOnly || undefined}
                />
              </SettingsRowControl>
            }
          >
            <FieldLabel>{shownLabel}</FieldLabel>
            {shownDescription === undefined ? null : (
              <SettingsRowDescription>{shownDescription}</SettingsRowDescription>
            )}
            <SettingsFieldNote>{note}</SettingsFieldNote>
          </SettingsActionRow>
        </Field>
      }
    />
  );
}
