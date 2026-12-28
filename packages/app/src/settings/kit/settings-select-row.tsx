import { useLingui } from '@lingui/react/macro';
import { type ReactNode, useRef } from 'react';
import { Field, FieldLabel } from '@/components/ui/base-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/base-select';
import type { SettingsConfirmation } from '@/lib/data/settings-write';
import { SettingsSearchRow, useSettingsEntryText } from '@/settings/search/settings-search';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';
import {
  SettingsActionRow,
  SettingsSearchedText,
  SettingsViewOnlyRow,
} from './settings-action-row';
import { commitOnLeaving, type HeldPick, useSettingsPick } from './settings-choice-field';
import { SettingsRowControl, SettingsRowDescription, viewOnlyStatus } from './settings-row';
import { SettingsFieldNote } from './settings-row-note';
import type { SettingsRowWrite } from './settings-row-write';
import { SettingsViewOnlySwitch } from './settings-view-only-focus';

export const NO_PICK = '';

export interface SettingsSelectOption {
  readonly value: string;
  readonly label: string;
  readonly lang?: string;
}

function OptionText({ option }: { readonly option: SettingsSelectOption }) {
  return option.lang === undefined ? (
    option.label
  ) : (
    <span lang={option.lang} className="inline-block first-letter:uppercase">
      {option.label}
    </span>
  );
}

export interface SettingsSelectRowBodyProps<TIntent, TRead> {
  readonly value: string;
  readonly held?: HeldPick;
  readonly entry: SettingsSearchEntryId;
  readonly description?: string;
  readonly options: readonly SettingsSelectOption[];
  readonly unlisted?: SettingsSelectOption;
  readonly placeholder?: string;
  readonly note?: ReactNode;
  readonly write: SettingsRowWrite<TIntent, TRead>;
  readonly viewOnly: boolean;
  readonly intent: (value: string) => TIntent;
  readonly onPick?: (pick: { readonly from: string; readonly to: string }) => void;
  readonly confirmation?: (picked: string) => SettingsConfirmation;
}

export function SettingsSelectRowBody<TIntent, TRead>(
  props: SettingsSelectRowBodyProps<TIntent, TRead>,
) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <SelectRowBody {...props} />
    </SettingsSearchRow>
  );
}

function SelectRowBody<TIntent, TRead>({
  value,
  held,
  entry,
  description: givenDescription,
  options,
  unlisted,
  placeholder,
  note,
  write,
  viewOnly,
  intent,
  onPick,
  confirmation,
}: SettingsSelectRowBodyProps<TIntent, TRead>) {
  const { t } = useLingui();
  const text = useSettingsEntryText(entry);
  const label = text.label;
  const description = givenDescription ?? text.description;
  const list = useRef<HTMLDivElement>(null);
  const optionOf = (value: string) =>
    options.find((option) => option.value === value) ??
    (unlisted?.value === value ? unlisted : undefined);
  const textOf = (value: string) => {
    const option = optionOf(value);
    return option === undefined ? value : <OptionText option={option} />;
  };
  const { shown, pick, hold, commitHeld } = useSettingsPick({
    value,
    held,
    write,
    viewOnly,
    intent,
    confirmation: (picked) => {
      if (confirmation !== undefined) return confirmation(picked);
      const choice = optionOf(picked)?.label ?? picked;
      return t`${label} set to ${choice}`;
    },
    onCommitted: onPick,
  });

  return (
    <SettingsViewOnlySwitch
      viewOnly={viewOnly}
      view={
        <SettingsViewOnlyRow
          entry={entry}
          label={label}
          description={description}
          value={textOf(value)}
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
                <Select<string>
                  value={shown}
                  onValueChange={(next, details) => {
                    if (next === null) return;
                    if (details.reason === 'item-press') pick(next);
                    else hold(next);
                  }}
                  onOpenChange={(open, details) => {
                    if (open) return;
                    if (details.reason === 'focus-out' || details.reason === 'outside-press') {
                      commitHeld();
                    }
                  }}
                >
                  <SelectTrigger
                    ref={commitOnLeaving(commitHeld, list)}
                    className="w-fit max-w-full min-w-48"
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && commitHeld()) event.preventDefault();
                    }}
                  >
                    <SelectValue placeholder={placeholder}>
                      {shown === NO_PICK && placeholder !== undefined ? null : textOf(shown)}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent ref={list}>
                    {options.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        <OptionText option={option} />
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingsRowControl>
            }
          >
            <FieldLabel nativeLabel={false} render={<span />}>
              <SettingsSearchedText>{label}</SettingsSearchedText>
            </FieldLabel>
            {description === undefined ? null : (
              <SettingsRowDescription>{description}</SettingsRowDescription>
            )}
            <SettingsFieldNote>{note}</SettingsFieldNote>
          </SettingsActionRow>
        </Field>
      }
    />
  );
}
