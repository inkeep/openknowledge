import { type ReactNode, useState } from 'react';
import { type Suggestion, SuggestionField } from '@/components/suggestion-field';

interface SuggestionInputProps {
  id: string;
  value: string;
  onChange: (value: string) => void;
  suggestionsFor: (query: string) => readonly Suggestion[];
  acceptsText?: (text: string) => boolean;
  valueOfText?: (text: string) => string | undefined;
  listLabel: string;
  emptyMessageFor?: (query: string) => string | undefined;
  onListQueryChange?: (query: string | null) => void;
  hasChoices?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  ariaInvalid?: boolean;
  ariaDescribedBy?: string;
  dataPropAutofocus?: string;
  className?: string;
  onSubmit?: () => void;
}

export type SuggestionFieldProps = Omit<
  SuggestionInputProps,
  | 'suggestionsFor'
  | 'acceptsText'
  | 'valueOfText'
  | 'listLabel'
  | 'emptyMessageFor'
  | 'onListQueryChange'
  | 'hasChoices'
>;

export function SuggestionInput({
  value,
  onChange,
  acceptsText,
  valueOfText,
  emptyMessageFor,
  ariaInvalid,
  ariaDescribedBy,
  dataPropAutofocus,
  onSubmit,
  ...fieldProps
}: SuggestionInputProps): ReactNode {
  const [draft, setDraft] = useState<string | null>(null);

  const settle = (): boolean => {
    setDraft(null);
    if (draft === null) return true;
    const text = draft.trim() === '' ? '' : draft;
    if (text === value) return true;
    const accepted = acceptsText?.(text) !== false;
    if (accepted) onChange(text);
    return accepted;
  };

  return (
    <SuggestionField
      {...fieldProps}
      value={draft ?? value}
      onValueChange={setDraft}
      onPick={(item) => {
        setDraft(null);
        onChange(item.value);
      }}
      onDismiss={() => setDraft(null)}
      isNamedBy={(item, query) => [query, query.trim(), valueOfText?.(query)].includes(item.value)}
      messageFor={emptyMessageFor}
      aria-invalid={ariaInvalid}
      aria-describedby={ariaDescribedBy}
      data-prop-autofocus={dataPropAutofocus}
      onBlur={settle}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return;
        const settled = settle();
        if (onSubmit === undefined) return;
        event.preventDefault();
        if (settled) onSubmit();
      }}
    />
  );
}
