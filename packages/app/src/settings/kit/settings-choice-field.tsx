import type { BaseUIEvent } from '@base-ui/react/types';
import { useLingui } from '@lingui/react/macro';
import { Check } from 'lucide-react';
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useEffectEvent,
  useState,
} from 'react';
import { FieldDescription, FieldItem } from '@/components/ui/base-field';
import { CardRadioGroup, CardRadioItem } from '@/components/ui/base-radio-group';
import type { SettingsConfirmation } from '@/lib/data/settings-write';
import { SettingsSearchRow, useSettingsEntryText } from '@/settings/search/settings-search';
import type { SettingsSearchEntryId } from '@/settings/search/settings-search-entries';
import { SettingsFieldRow } from './settings-row';
import { SettingsRowNote } from './settings-row-note';
import type { SettingsRowWrite } from './settings-row-write';

export interface SettingsChoice {
  readonly value: string;
  readonly label: string;
  readonly lang?: string;
  readonly icon?: ReactNode;
  readonly preview?: ReactNode;
  readonly caption?: ReactNode;
  readonly note?: ReactNode;
  readonly description?: string | null;
}

export type HeldPick = readonly [unsent: string | null, setUnsent: (unsent: string | null) => void];

const BACK_TO_SAVED = '';

export function useSettingsPick<TIntent, TRead>({
  value,
  held,
  write,
  viewOnly,
  intent,
  confirmation,
  onCommitted,
}: {
  readonly value: string;
  readonly held?: HeldPick;
  readonly write: SettingsRowWrite<TIntent, TRead>;
  readonly viewOnly: boolean;
  readonly intent: (value: string) => TIntent;
  readonly confirmation: (value: string) => SettingsConfirmation;
  readonly onCommitted?: (committed: { readonly from: string; readonly to: string }) => void;
}) {
  const own = useState<string | null>(null);
  const [unsent, setUnsent] = held ?? own;
  const shown = unsent || value;

  const pick = (next: string, closingPage = false) => {
    setUnsent(null);
    if (next === value) return;
    const sent = write.commit(intent(next), { closingPage, confirmation: confirmation(next) });
    if (sent) onCommitted?.({ from: value, to: next });
  };

  const commitHeld = (closingPage = false): boolean => {
    if (viewOnly || unsent === null) return false;
    pick(shown, closingPage);
    return true;
  };

  const commitOnLeave = useEffectEvent((closingPage: boolean) => commitHeld(closingPage));
  useEffect(() => {
    const onPageHide = () => commitOnLeave(true);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      commitOnLeave(false);
    };
  }, []);

  return {
    shown,
    pick,
    hold: (next: string) => setUnsent(next === value ? BACK_TO_SAVED : next),
    commitHeld,
  };
}

export function commitOnLeaving(commitHeld: () => void, popup?: RefObject<HTMLElement | null>) {
  return (control: HTMLElement | null) => {
    if (control === null) return;
    const onBlur = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && (control.contains(next) || popup?.current?.contains(next))) {
        return;
      }
      commitHeld();
    };
    control.addEventListener('blur', onBlur, true);
    return () => control.removeEventListener('blur', onBlur, true);
  };
}

function fromChoice(event: { readonly target: EventTarget }): boolean {
  return event.target instanceof Element && event.target.closest('[role="radio"]') !== null;
}

function ChoiceText({ choice }: { readonly choice: SettingsChoice }) {
  return <span lang={choice.lang}>{choice.label}</span>;
}

export interface SettingsChoiceFieldBodyProps<TIntent, TRead> {
  readonly value: string;
  readonly entry: SettingsSearchEntryId;
  readonly choices: readonly SettingsChoice[];
  readonly intent: (value: string) => TIntent;
  readonly write: SettingsRowWrite<TIntent, TRead>;
  readonly viewOnly: boolean;
  readonly note?: ReactNode;
}

export function SettingsChoiceFieldBody<TIntent, TRead>(
  props: SettingsChoiceFieldBodyProps<TIntent, TRead>,
) {
  return (
    <SettingsSearchRow entry={props.entry}>
      <ChoiceFieldBody {...props} />
    </SettingsSearchRow>
  );
}

function ChoiceFieldBody<TIntent, TRead>({
  value,
  entry,
  choices,
  intent,
  write,
  viewOnly,
  note,
}: SettingsChoiceFieldBodyProps<TIntent, TRead>) {
  const { t } = useLingui();
  const text = useSettingsEntryText(entry);
  const label = text.label;
  const { shown, pick, hold, commitHeld } = useSettingsPick({
    value,
    write,
    viewOnly,
    intent,
    confirmation: (picked) => {
      const choice = choices.find((option) => option.value === picked)?.label ?? picked;
      return t`${label} set to ${choice}`;
    },
  });
  const savedChoice = choices.find((choice) => choice.value === value);
  const pickOnClick = (choice: SettingsChoice) => (event: MouseEvent<HTMLElement>) => {
    if (fromChoice(event)) pick(choice.value);
  };
  const radioGroup = {
    value: shown,
    onValueChange: hold,
    onKeyDown: (event: BaseUIEvent<KeyboardEvent<HTMLDivElement>>) => {
      if (!fromChoice(event)) {
        event.preventBaseUIHandler();
        return;
      }
      if (event.key === 'Enter') commitHeld();
    },
    onFocus: (event: { readonly target: EventTarget }) => {
      if (!fromChoice(event)) commitHeld();
    },
    ref: commitOnLeaving(commitHeld),
  };

  return (
    <SettingsFieldRow
      entry={entry}
      description={text.description}
      status={write.status}
      viewOnly={viewOnly}
      note={note}
      value={savedChoice === undefined ? value : <ChoiceText choice={savedChoice} />}
      control={
        <CardRadioGroup {...radioGroup}>
          {choices.map((choice) => (
            <FieldItem
              key={choice.value}
              onClick={pickOnClick(choice)}
              className={choice.note === undefined ? undefined : 'flex min-w-0 flex-col'}
            >
              <CardRadioItem value={choice.value}>
                <span className="relative block overflow-hidden rounded-md border border-border/60">
                  {choice.preview}
                  <span
                    aria-hidden="true"
                    className="absolute end-1.5 top-1.5 hidden size-4 items-center justify-center rounded-full bg-primary text-primary-foreground group-data-checked/card-radio:flex"
                  >
                    <Check className="size-3" />
                  </span>
                </span>
                <span className="flex flex-col gap-0.5 px-0.5 pb-0.5">
                  <span className="flex items-center gap-1.5 text-1sm font-medium text-foreground">
                    {choice.icon}
                    <ChoiceText choice={choice} />
                  </span>
                  {choice.caption}
                </span>
                {choice.description == null ? null : (
                  <FieldDescription hidden>{choice.description}</FieldDescription>
                )}
              </CardRadioItem>
              {choice.note === undefined ? null : (
                <FieldDescription>
                  <SettingsRowNote>{choice.note}</SettingsRowNote>
                </FieldDescription>
              )}
            </FieldItem>
          ))}
        </CardRadioGroup>
      }
    />
  );
}
