import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import type { FieldPathByValue, FieldValues } from 'react-hook-form';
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
import { useSettingsPick } from './settings-choice-field';
import { SettingsRowControl, SettingsRowDescription, viewOnlyStatus } from './settings-row';
import { SettingsFieldNote } from './settings-row-note';
import type { SettingsRowWrite } from './settings-row-write';
import { SettingsViewOnlySwitch } from './settings-view-only-focus';

export type SettingsSwitchRowBodyProps<
  TValues extends FieldValues,
  TIntent,
  TRead,
> = SettingsRowName & SwitchRowBodyShape<TValues, TIntent, TRead>;

interface SwitchRowBodyShape<TValues extends FieldValues, TIntent, TRead> {
  readonly name: FieldPathByValue<TValues, boolean>;
  readonly icon?: ReactNode;
  readonly description?: ReactNode;
  readonly badge?: ReactNode;
  readonly note?: ReactNode;
  readonly write: SettingsRowWrite<TIntent, TRead>;
  readonly viewOnly: boolean;
  readonly readOnly?: boolean;
  readonly intent: (value: boolean) => TIntent;
}

export function SettingsSwitchRowBody<TValues extends FieldValues, TIntent, TRead>(
  props: SettingsSwitchRowBodyProps<TValues, TIntent, TRead>,
) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <SwitchRowBody {...props} />
    </SettingsSearchRow>
  );
}

function SwitchRowBody<TValues extends FieldValues, TIntent, TRead>(
  props: SettingsSwitchRowBodyProps<TValues, TIntent, TRead>,
) {
  const { name, entry, icon, badge, description, note, write, viewOnly, intent } = props;
  const readOnly = props.readOnly ?? false;
  const { t } = useLingui();
  const text = useSettingsRowName(props);
  const label = text.label;
  const shownDescription = description ?? text.description;
  const { value, committed, pick, onBlur, ref, status } = useSettingsPick<
    TValues,
    boolean,
    TIntent,
    TRead
  >({
    name,
    write,
    viewOnly,
    intent,
    confirmation: (on) => (on ? t`${label} turned on` : t`${label} turned off`),
  });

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
          value={committed === true ? t`On` : t`Off`}
          note={note}
          status={viewOnlyStatus(status)}
        />
      }
      editable={
        <Field>
          <SettingsActionRow
            entry={entry}
            action={
              <SettingsRowControl status={status}>
                <Switch
                  checked={value === true}
                  onCheckedChange={readOnly ? undefined : pick}
                  aria-readonly={readOnly || undefined}
                  onBlur={onBlur}
                  inputRef={ref}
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
